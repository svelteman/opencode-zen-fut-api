import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import {
  candidateDbPaths,
  defaultDbPath,
  readOpenCodeDbUsage,
  resolveOpenCodeDbPath,
} from "../src/node.js";
import { cleanupTempDirs, createDb, createTempDir, DAY_START_MS, NOW, NOW_MS } from "./helpers.js";

const HOUR_MS = 3_600_000;
const originalXdg = process.env.XDG_DATA_HOME;
const originalOpenCodeDb = process.env.OPENCODE_DB;

afterEach(() => {
  cleanupTempDirs();
  if (originalXdg === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = originalXdg;
  if (originalOpenCodeDb === undefined) delete process.env.OPENCODE_DB;
  else process.env.OPENCODE_DB = originalOpenCodeDb;
});

describe("readOpenCodeDbUsage", () => {
  it("counts one observation per assistant message row", () => {
    const dbPath = join(createTempDir(), "opencode.db");
    createDb(dbPath, [
      { at: DAY_START_MS + HOUR_MS },
      { at: DAY_START_MS + 2 * HOUR_MS },
      { at: DAY_START_MS + 3 * HOUR_MS },
    ]);

    const snapshot = readOpenCodeDbUsage({ dbPath, now: NOW });

    assert.equal(snapshot.dbPath, dbPath);
    assert.equal(snapshot.observations.length, 3);
    assert.equal(snapshot.report.free.usedObserved, 3);
    assert.equal(snapshot.report.source.countedObservations, 3);
    assert.equal(snapshot.diagnostics.ignoredRows, 0);
    assert.equal(snapshot.diagnostics.lowerBound, true);
    for (const observation of snapshot.observations) {
      assert.equal(observation.outcome, "completed");
      assert.equal(observation.counted, true);
      assert.equal(observation.source, "opencode-db");
      assert.equal(observation.providerID, "opencode");
    }
  });

  it("scopes rows to the current UTC day and to `now`", () => {
    const dbPath = join(createTempDir(), "opencode.db");
    createDb(dbPath, [
      { at: DAY_START_MS - 1 },
      { at: DAY_START_MS },
      { at: DAY_START_MS + HOUR_MS },
      { at: NOW_MS + 1 },
    ]);

    const snapshot = readOpenCodeDbUsage({ dbPath, now: NOW });

    assert.equal(snapshot.observations.length, 2);
    // Rows outside the window never reach the reader, so they are not "ignored".
    assert.equal(snapshot.diagnostics.ignoredRows, 0);
    assert.equal(snapshot.report.free.window.startedAt, "2026-06-15T00:00:00.000Z");
  });

  it("ignores non-free models, other providers, and rows without a model", () => {
    const dbPath = join(createTempDir(), "opencode.db");
    createDb(dbPath, [
      { at: DAY_START_MS + HOUR_MS, model: "gpt-5.5" },
      { at: DAY_START_MS + HOUR_MS, providerID: "anthropic" },
      { at: DAY_START_MS + HOUR_MS, model: null },
      { at: DAY_START_MS + HOUR_MS, model: "custom-model" },
      { at: DAY_START_MS + 2 * HOUR_MS },
    ]);

    const snapshot = readOpenCodeDbUsage({ dbPath, now: NOW });

    assert.equal(snapshot.observations.length, 1);
    assert.equal(snapshot.observations[0]?.model, "mimo-v2.6-flash-free");
    assert.equal(snapshot.diagnostics.ignoredRows, 4);
    assert.equal(snapshot.report.free.usedObserved, 1);
  });

  it("treats additional free model IDs as free", () => {
    const dbPath = join(createTempDir(), "opencode.db");
    createDb(dbPath, [{ at: DAY_START_MS + HOUR_MS, model: "custom-model" }]);

    const snapshot = readOpenCodeDbUsage({ dbPath, now: NOW, freeModelIds: ["custom-model"] });

    assert.equal(snapshot.report.free.usedObserved, 1);
    assert.equal(snapshot.diagnostics.ignoredRows, 0);
  });

  it("records free-limit rejections without counting them", () => {
    const dbPath = join(createTempDir(), "opencode.db");
    createDb(dbPath, [
      { at: DAY_START_MS + HOUR_MS },
      { at: DAY_START_MS + 2 * HOUR_MS, error: { type: "provider.free-limit", status: 429, retryAfterMs: 22_481_000 } },
    ]);

    const snapshot = readOpenCodeDbUsage({ dbPath, now: NOW });

    assert.equal(snapshot.observations.length, 2);
    assert.equal(snapshot.report.free.usedObserved, 1);
    assert.equal(snapshot.report.free.exhaustionEventsObserved, 1);
    assert.equal(snapshot.report.source.limitEvents, 1);
    assert.equal(snapshot.diagnostics.freeLimitRows, 1);
    assert.equal(snapshot.diagnostics.transientFreeLimitRows, 0);

    const rejected = snapshot.observations.find((observation) => observation.outcome === "free-limit");
    assert.equal(rejected?.counted, false);
    assert.equal(rejected?.retryAfterSeconds, 22_481);

    const model = snapshot.report.free.models.find((entry) => entry.model === "mimo-v2.6-flash-free");
    assert.equal(model?.exhaustedObserved, true);
    assert.equal(model?.status, "depleted");
    assert.equal(model?.remainingEstimate, 0);
  });

  it("treats a rejection followed by later successes as transient", () => {
    const dbPath = join(createTempDir(), "opencode.db");
    createDb(dbPath, [
      { at: DAY_START_MS + HOUR_MS },
      { at: DAY_START_MS + 2 * HOUR_MS, error: { type: "provider.free-limit", retryAfterMs: 3_600_000 } },
      { at: DAY_START_MS + 3 * HOUR_MS },
    ]);

    const snapshot = readOpenCodeDbUsage({ dbPath, now: NOW });

    assert.equal(snapshot.diagnostics.freeLimitRows, 1);
    assert.equal(snapshot.diagnostics.transientFreeLimitRows, 1);
    assert.equal(snapshot.report.free.usedObserved, 2);
    assert.equal(snapshot.report.free.exhaustionEventsObserved, 0);
    assert.equal(snapshot.report.free.anyModelExhaustedObserved, false);

    const model = snapshot.report.free.models.find((entry) => entry.model === "mimo-v2.6-flash-free");
    assert.equal(model?.exhaustedObserved, false);
    assert.notEqual(model?.status, "depleted");
    assert.equal(model?.remainingEstimate, null);
    assert.match(snapshot.diagnostics.note, /treated as a short-window rejection/);
  });

  it("counts provider errors as consumed requests", () => {
    const dbPath = join(createTempDir(), "opencode.db");
    createDb(dbPath, [
      { at: DAY_START_MS + HOUR_MS },
      { at: DAY_START_MS + 2 * HOUR_MS, error: { type: "provider.transport", status: 502 } },
    ]);

    const snapshot = readOpenCodeDbUsage({ dbPath, now: NOW });

    const failed = snapshot.observations.find((observation) => observation.outcome === "provider-error");
    assert.equal(failed?.counted, true);
    assert.equal(snapshot.diagnostics.providerErrorRows, 1);
    assert.equal(snapshot.diagnostics.freeLimitRows, 0);
    assert.equal(snapshot.report.free.usedObserved, 2);
  });

  it("maps OpenCode token JSON onto TokenUsage", () => {
    const dbPath = join(createTempDir(), "opencode.db");
    createDb(dbPath, [
      {
        at: DAY_START_MS + HOUR_MS,
        tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 100, write: 3 } },
      },
      { at: DAY_START_MS + 2 * HOUR_MS },
    ]);

    const snapshot = readOpenCodeDbUsage({ dbPath, now: NOW });

    assert.deepEqual(snapshot.observations[0]?.tokens, {
      input: 10,
      output: 5,
      reasoning: 2,
      cacheRead: 100,
      cacheWrite: 3,
      total: 120,
    });
    assert.equal(snapshot.observations[1]?.tokens, undefined);
    assert.equal(snapshot.report.free.tokens.input, 10);
    assert.equal(snapshot.report.free.tokens.cacheRead, 100);
    assert.equal(snapshot.report.free.tokens.total, 120);
  });

  it("passes analysis options through", () => {
    const dbPath = join(createTempDir(), "opencode.db");
    createDb(dbPath, [{ at: DAY_START_MS + HOUR_MS }]);

    const snapshot = readOpenCodeDbUsage({ dbPath, now: NOW, ipState: "new", coverage: "complete" });

    assert.equal(snapshot.report.free.effectiveDailyLimitEstimate, 400);
    assert.equal(snapshot.report.free.ipState, "new");
    assert.equal(snapshot.report.source.coverage, "complete");
  });

  it("reports step-finish part rows when the schema has them", () => {
    const dbPath = join(createTempDir(), "opencode.db");
    createDb(dbPath, [{ at: DAY_START_MS + HOUR_MS }], ["step-finish", "step-finish", "text"]);

    const snapshot = readOpenCodeDbUsage({ dbPath, now: NOW });

    assert.equal(snapshot.diagnostics.stepFinishRows, 2);
    assert.equal(snapshot.observations.length, 1);
  });

  it("reports zero step-finish rows for OpenCode's current schema", () => {
    const dbPath = join(createTempDir(), "opencode.db");
    createDb(dbPath, [{ at: DAY_START_MS + HOUR_MS }]);

    const snapshot = readOpenCodeDbUsage({ dbPath, now: NOW });

    assert.equal(snapshot.diagnostics.stepFinishRows, 0);
    assert.match(snapshot.diagnostics.note, /No step-finish parts exist/);
  });

  it("throws a helpful error when the database is missing", () => {
    const dbPath = join(createTempDir(), "missing.db");

    assert.throws(
      () => readOpenCodeDbUsage({ dbPath, now: NOW }),
      (error: unknown) => error instanceof Error && /not found/.test(error.message) && error.message.includes(dbPath),
    );
  });
});

describe("resolveOpenCodeDbPath", () => {
  it("prefers an explicit path even when the file is missing", () => {
    const resolved = resolveOpenCodeDbPath("/definitely/missing/opencode.db");

    assert.equal(resolved.path, "/definitely/missing/opencode.db");
    assert.equal(resolved.exists, false);
  });

  it("honors OPENCODE_DB over every fallback", () => {
    const dbPath = join(createTempDir(), "opencode.db");
    createDb(dbPath);
    process.env.OPENCODE_DB = dbPath;
    process.env.XDG_DATA_HOME = join(createTempDir(), "xdg");

    const resolved = resolveOpenCodeDbPath();

    assert.equal(resolved.path, dbPath);
    assert.equal(resolved.exists, true);
  });

  it("falls back to XDG_DATA_HOME", () => {
    delete process.env.OPENCODE_DB;
    const xdg = join(createTempDir(), "xdg");
    mkdirSync(join(xdg, "opencode"), { recursive: true });
    const dbPath = join(xdg, "opencode", "opencode.db");
    createDb(dbPath);
    process.env.XDG_DATA_HOME = xdg;

    const resolved = resolveOpenCodeDbPath();

    assert.equal(resolved.path, dbPath);
    assert.equal(resolved.exists, true);
    assert.ok(candidateDbPaths().includes(dbPath));
  });

  it("falls back to the conventional per-user path", () => {
    delete process.env.OPENCODE_DB;
    delete process.env.XDG_DATA_HOME;

    const resolved = resolveOpenCodeDbPath();

    assert.equal(resolved.path, defaultDbPath());
    assert.ok(candidateDbPaths().includes(defaultDbPath()));
    assert.ok(defaultDbPath().endsWith("opencode/opencode.db") || existsSync(defaultDbPath()));
  });
});
