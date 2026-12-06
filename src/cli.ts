#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { emptyTokens, quotaStatus } from "./core.js";
import { fetchZenModelCatalog } from "./models.js";
import { readOpenCodeDbUsage, resolveOpenCodeDbPath } from "./node.js";
import { ZEN_LIMIT_RESEARCH } from "./research.js";
import type {
  FreeUsageReport,
  ModelUsageReport,
  OpenCodeDbSnapshot,
  ZenModelCatalog,
} from "./types.js";
import worker from "./worker.js";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8788;
const DB_CACHE_MS = 2_000;
const MODEL_CACHE_MS = 6 * 60 * 60 * 1000;
const PACKAGE_NAME = "opencode-zen-fut-api";

export type CliCommand = "usage" | "serve" | "help" | "version";

export interface CliArgs {
  command: CliCommand;
  dbPath?: string;
  host: string;
  port: number;
  brief?: boolean;
  allFree?: boolean;
}

export interface ServeOptions {
  dbPath?: string;
  host: string;
  port: number;
}

export interface RunningServer {
  url: string;
  close: () => Promise<void>;
}

const HELP = `zen-fut - evidence-driven OpenCode Zen free usage tracker

Usage:
  zen-fut usage [--db <path>] [--brief] [--all-free]
                                            print today's usage report from opencode.db
  zen-fut serve [--db <path>] [--host <addr>] [--port <n>]
  zen-fut help                              show this help
  zen-fut version                           show the package version

Options:
  --db <path>    path to opencode.db (default: $OPENCODE_DB or the OpenCode data dir)
  --brief, -b    one-screen summary instead of the full JSON snapshot
  --all-free, -a include every known free Zen model, even with 0 usage today
  --host <addr>  bind address for serve (default: ${DEFAULT_HOST})
  --port <n>     port for serve (default: ${DEFAULT_PORT})

Endpoints served by "zen-fut serve":
  GET  /health
  GET  /v1/usage    automatic report from your local opencode.db
  GET  /v1/limits   research snapshot + live Zen free-model catalog
  POST /v1/usage    analyze supplied observations
`;

function readPackageVersion(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 5; depth++) {
    const candidate = join(dir, "package.json");
    if (existsSync(candidate)) {
      try {
        const pkg = JSON.parse(readFileSync(candidate, "utf8")) as { name?: string; version?: string };
        if (pkg.name === PACKAGE_NAME) return pkg.version ?? "0.0.0";
      } catch {
        // Keep walking upward.
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return "0.0.0";
}

function readValue(argv: readonly string[], index: number, flag: string, inline?: string): [string, number] {
  if (inline !== undefined) return [inline, index];
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`Missing value for ${flag}`);
  return [value, index + 1];
}

/** Parse `zen-fut` arguments. Throws on unknown commands, flags, or values. */
export function parseCliArgs(argv: readonly string[]): CliArgs {
  let command: CliCommand | undefined;
  let dbPath: string | undefined;
  let host = DEFAULT_HOST;
  let port = DEFAULT_PORT;
  let brief = false;
  let allFree = false;

  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "-h" || arg === "--help") return { command: "help", host, port };
    if (arg === "-v" || arg === "--version") return { command: "version", host, port };
    if (arg === "-b" || arg === "--brief") {
      brief = true;
      continue;
    }
    if (arg === "-a" || arg === "--all-free") {
      allFree = true;
      continue;
    }

    const equals = arg.indexOf("=");
    const flag = equals === -1 ? arg : arg.slice(0, equals);
    const inline = equals === -1 ? undefined : arg.slice(equals + 1);

    if (flag === "--db" || flag === "--host" || flag === "--port") {
      const [value, next] = readValue(argv, index, flag, inline);
      index = next;
      if (flag === "--db") dbPath = value;
      else if (flag === "--host") host = value;
      else {
        const parsed = Number(value);
        if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65_535) throw new Error(`Invalid port: ${value}`);
        port = parsed;
      }
      continue;
    }

    if (flag.startsWith("-")) throw new Error(`Unknown option: ${flag}`);
    if (command !== undefined) throw new Error(`Unexpected argument: ${flag}`);
    if (flag !== "usage" && flag !== "serve" && flag !== "help" && flag !== "version") {
      throw new Error(`Unknown command: ${flag}`);
    }
    command = flag;
  }

  const args: CliArgs = { command: command ?? "help", host, port };
  if (dbPath !== undefined) args.dbPath = dbPath;
  if (brief) args.brief = true;
  if (allFree) args.allFree = true;
  return args;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function humanizeDuration(totalSeconds: number): string {
  const seconds = Math.max(0, Math.round(totalSeconds));
  const hours = Math.floor(seconds / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m`;
  return `${seconds}s`;
}

function formatRange(min: number, max: number): string {
  return min === max ? String(min) : `${min}–${max}`;
}

function roundPercent(value: number): number {
  return Math.round(Math.min(100, Math.max(0, value)) * 10) / 10;
}

function zeroModelReport(model: string): ModelUsageReport {
  return {
    model,
    usedObserved: 0,
    limitEstimate: null,
    remainingEstimate: null,
    remainingPercent: null,
    status: "unknown",
    exhaustedObserved: false,
    bucket: null,
    confidence: "low",
    tokens: emptyTokens(),
    lastObservationAt: null,
  };
}

/**
 * Include known free models that have no rows today so the report answers
 * "what about model X?" without inventing a per-model limit.
 */
export function mergeFreeCatalogModels(snapshot: OpenCodeDbSnapshot, modelIds: readonly string[]): OpenCodeDbSnapshot {
  const present = new Set(snapshot.report.free.models.map((model) => model.model));
  const additions = modelIds
    .filter((modelId) => !present.has(modelId))
    .sort((a, b) => a.localeCompare(b))
    .map((modelId) => zeroModelReport(modelId));

  if (additions.length === 0) return snapshot;

  return {
    ...snapshot,
    report: {
      ...snapshot.report,
      free: {
        ...snapshot.report.free,
        models: [...snapshot.report.free.models, ...additions],
      },
    },
  };
}

/**
 * The report's status is judged against the lowest limit in the estimate range,
 * so it can read "depleted" while the same report says 0-68 left. Only surface
 * a status word when every limit in the range agrees on it.
 */
function statusAcrossRange(free: FreeUsageReport["free"]): string | null {
  const limitMax = free.effectiveDailyLimitRange.max;
  const optimisticPercent = limitMax > 0 ? roundPercent((free.remainingRange.max / limitMax) * 100) : 0;
  return quotaStatus(optimisticPercent) === free.status ? free.status : null;
}

function formatModelLine(model: ModelUsageReport, free: FreeUsageReport["free"], width: number): string {
  const used = `${model.usedObserved} used`;
  let left: string;
  if (model.exhaustedObserved) {
    left = "0 left (server rejected)";
  } else if (model.limitEstimate !== null && model.remainingEstimate !== null) {
    left = `${model.remainingEstimate} left of ${model.limitEstimate}`;
  } else {
    // No per-model override is published, so the model rides the IP's default bucket.
    left = `${formatRange(free.remainingRange.min, free.remainingRange.max)} left (shared bucket)`;
  }
  return `${model.model.padEnd(width)}  ${used} · ${left}`;
}

/**
 * One-screen summary: how much free quota is left, and per model.
 *
 * Per-model limits are hidden server-side, so most models honestly fall back to
 * the shared daily bucket and show the estimate range instead of a false exact.
 */
export function formatBrief(snapshot: OpenCodeDbSnapshot): string {
  const free = snapshot.report.free;
  const lines = [`Free quota · ${free.window.startedAt.slice(0, 10)} UTC · lower bound from opencode.db`];

  const headline = [
    `${formatRange(free.remainingRange.min, free.remainingRange.max)} left of ` +
      formatRange(free.effectiveDailyLimitRange.min, free.effectiveDailyLimitRange.max),
    statusAcrossRange(free) ?? "",
    `resets in ${humanizeDuration(free.window.secondsUntilReset)}`,
    free.rate.source === "insufficient-data" ? "no traffic yet" : `${free.rate.observedRequestsPerHour} req/h`,
  ].filter(Boolean);
  lines.push(headline.join(" · "));

  if (free.models.length) {
    const width = Math.max(...free.models.map((model) => model.model.length));
    for (const model of free.models) lines.push(`  ${formatModelLine(model, free, width)}`);
  } else {
    lines.push("  no free-model requests today");
  }

  const transient = snapshot.diagnostics.transientFreeLimitRows;
  if (transient > 0) {
    lines.push(
      `${transient} free-limit rejection${transient === 1 ? "" : "s"} recovered later — ` +
        "treated as short-window, not exhaustion",
    );
  }

  return lines.join("\n");
}

type UsageResult = { ok: true; snapshot: OpenCodeDbSnapshot } | { ok: false; message: string };

interface LocalCaches {
  usage: () => Promise<UsageResult>;
  catalog: () => Promise<ZenModelCatalog>;
}

function createLocalCaches(dbPath?: string): LocalCaches {
  let usageEntry: { at: number; result: UsageResult } | null = null;
  let catalogEntry: { at: number; catalog: ZenModelCatalog } | null = null;

  return {
    async usage() {
      const now = Date.now();
      if (usageEntry && now - usageEntry.at < DB_CACHE_MS) return usageEntry.result;
      let result: UsageResult;
      try {
        const options = dbPath === undefined ? {} : { dbPath };
        result = { ok: true, snapshot: readOpenCodeDbUsage(options) };
      } catch (error) {
        result = { ok: false, message: error instanceof Error ? error.message : String(error) };
      }
      usageEntry = { at: now, result };
      return result;
    },
    async catalog() {
      const now = Date.now();
      if (catalogEntry && now - catalogEntry.at < MODEL_CACHE_MS) return catalogEntry.catalog;
      const catalog = await fetchZenModelCatalog();
      catalogEntry = { at: now, catalog };
      return catalog;
    },
  };
}

async function handle(request: Request, caches: LocalCaches): Promise<Response> {
  const url = new URL(request.url);

  if (request.method === "GET" && url.pathname === "/v1/usage") {
    const result = await caches.usage();
    if (!result.ok) {
      return json({ error: "opencode_db_unavailable", message: result.message }, 503);
    }
    return json(result.snapshot);
  }

  if (request.method === "GET" && url.pathname === "/v1/limits") {
    const models = await caches.catalog();
    return json({ research: ZEN_LIMIT_RESEARCH, models });
  }

  // /health, POST /v1/usage, and 404 share the hosted worker's exact shapes.
  return worker.fetch(request);
}

const SKIPPED_HEADERS = new Set(["connection", "content-length", "host", "transfer-encoding"]);

async function toRequest(request: IncomingMessage): Promise<Request> {
  const host = typeof request.headers.host === "string" ? request.headers.host : `${DEFAULT_HOST}:${DEFAULT_PORT}`;
  const url = new URL(request.url ?? "/", `http://${host}`);
  const headers = new Headers();
  for (const [key, value] of Object.entries(request.headers)) {
    if (value === undefined || SKIPPED_HEADERS.has(key)) continue;
    if (Array.isArray(value)) for (const item of value) headers.append(key, item);
    else headers.set(key, value);
  }

  const method = request.method ?? "GET";
  if (method === "GET" || method === "HEAD") return new Request(url, { method, headers });

  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array));
  const body = Buffer.concat(chunks);

  const init: RequestInit = { method, headers };
  if (body.length > 0) init.body = body;
  return new Request(url, init);
}

async function send(response: ServerResponse, payload: Response): Promise<void> {
  const headers: Record<string, string> = {};
  payload.headers.forEach((value, key) => {
    headers[key] = value;
  });
  const body = Buffer.from(await payload.arrayBuffer());
  response.writeHead(payload.status, headers);
  response.end(body);
}

/** Start the local HTTP API. Resolves once the socket is accepting connections. */
export function startServer(options: ServeOptions): Promise<RunningServer> {
  const caches = createLocalCaches(options.dbPath);
  const server = createServer((request, response) => {
    void (async () => {
      try {
        await send(response, await handle(await toRequest(request), caches));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!response.headersSent) {
          response.writeHead(500, {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
          });
        }
        response.end(JSON.stringify({ error: "internal_error", message }, null, 2));
      }
    })();
  });

  return new Promise((resolve, reject) => {
    const onError = (error: Error) => reject(error);
    server.once("error", onError);
    server.listen(options.port, options.host, () => {
      server.removeListener("error", onError);
      server.on("error", (error) => {
        process.stderr.write(`zen-fut server error: ${error.message}\n`);
      });
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : options.port;
      resolve({
        url: `http://${options.host}:${port}`,
        close: () =>
          new Promise<void>((done) => {
            server.closeIdleConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}

async function main(argv: readonly string[]): Promise<number> {
  let args: CliArgs;
  try {
    args = parseCliArgs(argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n\n${HELP}`);
    return 1;
  }

  if (args.command === "help") {
    process.stdout.write(HELP);
    return 0;
  }

  if (args.command === "version") {
    process.stdout.write(`${readPackageVersion()}\n`);
    return 0;
  }

  if (args.command === "usage") {
    try {
      const options = args.dbPath === undefined ? {} : { dbPath: args.dbPath };
      let snapshot = readOpenCodeDbUsage(options);
      if (args.allFree) {
        const catalog = await fetchZenModelCatalog();
        snapshot = mergeFreeCatalogModels(
          snapshot,
          catalog.free.map((model) => model.id),
        );
      }
      const output = args.brief ? formatBrief(snapshot) : JSON.stringify(snapshot, null, 2);
      process.stdout.write(`${output}\n`);
      return 0;
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      return 1;
    }
  }

  try {
    const options: ServeOptions = { host: args.host, port: args.port };
    if (args.dbPath !== undefined) options.dbPath = args.dbPath;
    const server = await startServer(options);
    const resolved = resolveOpenCodeDbPath(args.dbPath);
    process.stderr.write(`zen-fut serving on ${server.url} (db: ${resolved.path})\n`);
    const shutdown = () => {
      void server.close().then(() => {
        process.exit(0);
      });
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    await new Promise<never>(() => {});
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }

  return 0;
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isMainModule()) {
  void main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
