import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";

import { parseCliArgs, startServer } from "../src/cli.js";
import { createDb, createTempDir, insertMessage, recentAt } from "./helpers.js";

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
