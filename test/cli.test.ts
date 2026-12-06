import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";

import { formatBrief, mergeFreeCatalogModels, parseCliArgs, startServer } from "../src/cli.js";
import { readOpenCodeDbUsage } from "../src/node.js";
import { createDb, createTempDir, DAY_START_MS, insertMessage, NOW, recentAt } from "./helpers.js";

const HOUR_MS = 3_600_000;

describe("parseCliArgs", () => {
  it("defaults to help with the documented bind address", () => {
    assert.deepEqual(parseCliArgs([]), { command: "help", host: "127.0.0.1", port: 8788 });
  });

  it("parses the usage command and its database flag", () => {
    assert.deepEqual(parseCliArgs(["usage", "--db", "/tmp/opencode.db"]), {
      command: "usage",
      host: "127.0.0.1",
      port: 8788,
      dbPath: "/tmp/opencode.db",
    });
  });

  it("parses serve flags in either form", () => {
    assert.deepEqual(parseCliArgs(["serve", "--port=9001", "--host", "0.0.0.0"]), {
      command: "serve",
      host: "0.0.0.0",
      port: 9001,
    });
  });

  it("maps help and version shortcuts", () => {
    assert.equal(parseCliArgs(["--help"]).command, "help");
    assert.equal(parseCliArgs(["-h"]).command, "help");
    assert.equal(parseCliArgs(["--version"]).command, "version");
    assert.equal(parseCliArgs(["-v"]).command, "version");
  });

  it("rejects bad input", () => {
    assert.throws(() => parseCliArgs(["bogus"]), /Unknown command/);
    assert.throws(() => parseCliArgs(["usage", "--nope"]), /Unknown option/);
    assert.throws(() => parseCliArgs(["serve", "--port", "abc"]), /Invalid port/);
    assert.throws(() => parseCliArgs(["serve", "--port"]), /Missing value/);
    assert.throws(() => parseCliArgs(["usage", "serve"]), /Unexpected argument/);
  });

  it("accepts the brief flag in both spellings", () => {
    assert.equal(parseCliArgs(["usage", "--brief"]).brief, true);
    assert.equal(parseCliArgs(["usage", "-b"]).brief, true);
    assert.equal(parseCliArgs(["usage"]).brief, undefined);
  });

  it("accepts the all-free flag", () => {
    assert.equal(parseCliArgs(["usage", "--all-free"]).allFree, true);
    assert.equal(parseCliArgs(["usage", "-a"]).allFree, true);
    assert.deepEqual(parseCliArgs(["usage", "--brief", "--all-free"]), {
      command: "usage",
      host: "127.0.0.1",
      port: 8788,
      brief: true,
      allFree: true,
    });
    assert.equal(parseCliArgs(["usage"]).allFree, undefined);
  });
});

describe("mergeFreeCatalogModels", () => {
  it("adds missing free models as zero-used rows without touching observed ones", () => {
    const dbPath = join(createTempDir(), "opencode.db");
    createDb(dbPath, [{ at: DAY_START_MS + HOUR_MS }]);
    const snapshot = readOpenCodeDbUsage({ dbPath, now: NOW });

    const merged = mergeFreeCatalogModels(snapshot, ["mimo-v2.6-flash-free", "big-pickle", "alpha-free"]);

    assert.deepEqual(
      merged.report.free.models.map((model) => [model.model, model.usedObserved]),
      [
        ["mimo-v2.6-flash-free", 1],
        ["alpha-free", 0],
        ["big-pickle", 0],
      ],
    );

    const observed = merged.report.free.models[0];
    assert.equal(observed?.status, "unknown");
    assert.equal(observed?.lastObservationAt, "2026-06-15T01:00:00.000Z");

    const added = merged.report.free.models.find((model) => model.model === "big-pickle");
    assert.deepEqual(added?.tokens, { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
    assert.equal(added?.limitEstimate, null);
    assert.equal(added?.remainingEstimate, null);
    assert.equal(added?.status, "unknown");
    assert.equal(added?.confidence, "low");
    assert.equal(added?.exhaustedObserved, false);

    // Original snapshot is not mutated.
    assert.equal(snapshot.report.free.models.length, 1);
  });
});

describe("formatBrief", () => {
  it("prints quota, reset, and per-model usage on one screen", () => {
    const dbPath = join(createTempDir(), "opencode.db");
    createDb(dbPath, [
      { at: DAY_START_MS + HOUR_MS },
      { at: DAY_START_MS + 2 * HOUR_MS, model: "seaglass-alpha-free" },
      {
        at: DAY_START_MS + 3 * HOUR_MS,
        error: { type: "provider.free-limit", retryAfterMs: 3_600_000 },
      },
    ]);

    const lines = formatBrief(readOpenCodeDbUsage({ dbPath, now: NOW })).split("\n");

    assert.equal(lines.length, 4);
    assert.equal(lines[0], "Free quota · 2026-06-15 UTC · lower bound from opencode.db");
    assert.match(lines[1] ?? "", /^198–398 left of 200–400 · healthy · resets in /);
    assert.match(lines[1] ?? "", /req\/h$/);
    assert.match(lines[2] ?? "", /^ {2}mimo-v2\.6-flash-free {2}1 used · 0 left \(server rejected\)$/);
    assert.match(lines[3] ?? "", /^ {2}seaglass-alpha-free {3}1 used · 198–398 left \(shared bucket\)$/);
  });

  it("flags a rejection that recovered later", () => {
    const dbPath = join(createTempDir(), "opencode.db");
    createDb(dbPath, [
      { at: DAY_START_MS + HOUR_MS },
      { at: DAY_START_MS + 2 * HOUR_MS, error: { type: "provider.free-limit", retryAfterMs: 3_600_000 } },
      { at: DAY_START_MS + 3 * HOUR_MS },
    ]);

    const lines = formatBrief(readOpenCodeDbUsage({ dbPath, now: NOW })).split("\n");

    assert.equal(lines.length, 4);
    assert.match(lines[2] ?? "", /2 used · 198–398 left \(shared bucket\)$/);
    assert.match(lines[3] ?? "", /^1 free-limit rejection recovered later/);
  });

  it("reports an empty day in three lines", () => {
    const dbPath = join(createTempDir(), "opencode.db");
    createDb(dbPath);

    const lines = formatBrief(readOpenCodeDbUsage({ dbPath, now: NOW })).split("\n");

    assert.equal(lines.length, 3);
    assert.match(lines[1] ?? "", /^200–400 left of 200–400 · healthy · resets in /);
    assert.equal(lines[2], "  no free-model requests today");
  });

  it("shows merged zero-used catalog models with the shared bucket range", () => {
    const dbPath = join(createTempDir(), "opencode.db");
    createDb(dbPath, [{ at: DAY_START_MS + HOUR_MS }]);
    const snapshot = mergeFreeCatalogModels(readOpenCodeDbUsage({ dbPath, now: NOW }), [
      "mimo-v2.6-flash-free",
      "big-pickle",
    ]);

    const lines = formatBrief(snapshot).split("\n");

    assert.match(lines[2] ?? "", /^ {2}mimo-v2\.6-flash-free {2}1 used · 199–399 left \(shared bucket\)$/);
    assert.match(lines[3] ?? "", /^ {2}big-pickle {12}0 used · 199–399 left \(shared bucket\)$/);
  });
});

describe("zen-fut serve", () => {
  it("serves health, local usage, and the shared worker endpoints", async () => {
    const dbPath = join(createTempDir(), "opencode.db");
    createDb(dbPath, [{ at: recentAt() }]);

    const server = await startServer({ host: "127.0.0.1", port: 0, dbPath });
    try {
      const health = await fetch(`${server.url}/health`);
      assert.equal(health.status, 200);
      assert.deepEqual(await health.json(), { ok: true, service: "opencode-zen-fut-api" });

      const usage = await fetch(`${server.url}/v1/usage`);
      assert.equal(usage.status, 200);
      const snapshot = (await usage.json()) as {
        dbPath: string;
        report: { free: { usedObserved: number } };
        diagnostics: { lowerBound: boolean };
      };
      assert.equal(snapshot.dbPath, dbPath);
      assert.equal(snapshot.report.free.usedObserved, 1);
      assert.equal(snapshot.diagnostics.lowerBound, true);

      const posted = await fetch(`${server.url}/v1/usage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          observations: [{ at: new Date(recentAt()).toISOString(), model: "mimo-v2.6-flash-free", providerID: "opencode" }],
        }),
      });
      assert.equal(posted.status, 200);
      const report = (await posted.json()) as { free: { usedObserved: number } };
      assert.equal(report.free.usedObserved, 1);

      const missing = await fetch(`${server.url}/nope`);
      assert.equal(missing.status, 404);
      assert.deepEqual(await missing.json(), { error: "not_found" });

      const limits = await fetch(`${server.url}/v1/limits`);
      assert.equal(limits.status, 200);
      const body = (await limits.json()) as {
        research: { baselineDailyRequests: { value: number } };
        models: { source: string; free: unknown[] };
      };
      assert.equal(body.research.baselineDailyRequests.value, 200);
      assert.ok(["live", "fallback"].includes(body.models.source));
      assert.ok(Array.isArray(body.models.free));
    } finally {
      await server.close();
    }
  });

  it("answers 503 while the database is unavailable", async () => {
    const dbPath = join(createTempDir(), "missing.db");
    const server = await startServer({ host: "127.0.0.1", port: 0, dbPath });
    try {
      const usage = await fetch(`${server.url}/v1/usage`);
      assert.equal(usage.status, 503);
      const body = (await usage.json()) as { error: string; message: string };
      assert.equal(body.error, "opencode_db_unavailable");
      assert.match(body.message, /not found/);
    } finally {
      await server.close();
    }
  });

  it("serves a cached snapshot for two seconds", async () => {
    const dbPath = join(createTempDir(), "opencode.db");
    createDb(dbPath, [{ at: recentAt() }]);

    const server = await startServer({ host: "127.0.0.1", port: 0, dbPath });
    try {
      const first = (await (await fetch(`${server.url}/v1/usage`)).json()) as { report: { free: { usedObserved: number } } };
      assert.equal(first.report.free.usedObserved, 1);

      insertMessage(dbPath, { at: recentAt() });

      const cached = (await (await fetch(`${server.url}/v1/usage`)).json()) as { report: { free: { usedObserved: number } } };
      assert.equal(cached.report.free.usedObserved, 1);
    } finally {
      await server.close();
    }
  });
});
