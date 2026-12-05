import { existsSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { analyzeZenFreeUsage, utcDayStart } from "./core.js";
import { isFreeZenModel } from "./models.js";
import type {
  ObservationOutcome,
  OpenCodeDbReadOptions,
  OpenCodeDbSnapshot,
  TokenUsage,
  UsageObservation,
} from "./types.js";

const DB_FILENAME = "opencode.db";
const DEFAULT_PROVIDER_IDS = ["opencode"];

interface MessageError {
  type?: string;
  message?: string;
  status?: number;
  retryAfterMs?: number;
}

interface RawTokens {
  input?: number;
  output?: number;
  reasoning?: number;
  total?: number;
  cache?: { read?: number; write?: number };
}

interface MessageData {
  model?: { id?: string; providerID?: string };
  error?: MessageError;
  tokens?: RawTokens;
}

interface MessageRow {
  time_created: number | bigint;
  data: string;
}

export interface ResolvedOpenCodeDbPath {
  path: string;
  exists: boolean;
}

/** The conventional per-user location OpenCode falls back to. */
export function defaultDbPath(): string {
  return join(homedir(), ".local", "share", "opencode", DB_FILENAME);
}

/**
 * Every location OpenCode may store its SQLite database, highest priority first.
 *
 * `OPENCODE_DB` is honored first, then `XDG_DATA_HOME`, then the platform
 * convention, then the `~/.local/share` fallback.
 */
export function candidateDbPaths(): string[] {
  const home = homedir();
  const candidates: string[] = [];

  const xdg = process.env.XDG_DATA_HOME;
  if (xdg) candidates.push(join(xdg, "opencode", DB_FILENAME));

  if (platform() === "darwin") {
    candidates.push(join(home, "Library", "Application Support", "opencode", DB_FILENAME));
  } else if (platform() === "win32") {
    const localAppData = process.env.LOCALAPPDATA ?? join(home, "AppData", "Local");
    candidates.push(join(localAppData, "opencode", DB_FILENAME));
  }

  candidates.push(defaultDbPath());
  return candidates;
}

/**
 * Resolve the database path without touching the filesystem more than needed.
 *
 * An explicit path or `OPENCODE_DB` always wins, even when the file is missing,
 * so the caller reports the path it was actually asked to read.
 */
export function resolveOpenCodeDbPath(explicit?: string): ResolvedOpenCodeDbPath {
  if (explicit) return { path: explicit, exists: existsSync(explicit) };

  const fromEnv = process.env.OPENCODE_DB;
  if (fromEnv) return { path: fromEnv, exists: existsSync(fromEnv) };

  const candidates = candidateDbPaths();
  const existing = candidates.find((candidate) => existsSync(candidate));
  if (existing) return { path: existing, exists: true };

  // Nothing exists: report the conventional default rather than a stale XDG guess.
  return { path: defaultDbPath(), exists: false };
}

function parseMessageData(json: string): MessageData | null {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as MessageData;
  } catch {
    return null;
  }
}

function countOf(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function mapTokens(raw: RawTokens | undefined): Partial<TokenUsage> | undefined {
  if (!raw) return undefined;
  const input = countOf(raw.input);
  const output = countOf(raw.output);
  const reasoning = countOf(raw.reasoning);
  const cacheRead = countOf(raw.cache?.read);
  const cacheWrite = countOf(raw.cache?.write);
  const total = countOf(raw.total) || input + output + reasoning + cacheRead + cacheWrite;
  return { input, output, reasoning, cacheRead, cacheWrite, total };
}

function countStepFinishRows(db: DatabaseSync): number {
  try {
    const row = db.prepare("SELECT COUNT(*) AS c FROM session_part WHERE type = 'step-finish'").get() as
      | { c: number | bigint }
      | undefined;
    return row ? Number(row.c) : 0;
  } catch {
    // Older databases may not have a session_part table at all.
    return 0;
  }
}

function observationTime(observation: UsageObservation): number {
  const at = observation.at;
  const time = at instanceof Date ? at.getTime() : new Date(at).getTime();
  return Number.isFinite(time) ? time : Number.NaN;
}

/**
 * A `provider.free-limit` rejection followed by later successes on the same
 * model is a short-window/burst rejection, not the daily reservoir running dry.
 *
 * Demote it so it cannot mark the model depleted. It still does not count
 * toward quota, because the server rejected it before tracking.
 *
 * @returns how many observations were demoted.
 */
function demoteTransientRejections(observations: UsageObservation[]): number {
  const lastSuccessAt = new Map<string, number>();
  for (const observation of observations) {
    if (observation.outcome !== "completed") continue;
    const time = observationTime(observation);
    if (!Number.isFinite(time)) continue;
    const previous = lastSuccessAt.get(observation.model);
    if (previous === undefined || time > previous) lastSuccessAt.set(observation.model, time);
  }

  let demoted = 0;
  for (const observation of observations) {
    if (observation.outcome !== "free-limit") continue;
    const rejectedAt = observationTime(observation);
    const successAt = lastSuccessAt.get(observation.model);
    if (!Number.isFinite(rejectedAt) || successAt === undefined || successAt <= rejectedAt) continue;
    observation.outcome = "provider-error";
    demoted++;
  }
  return demoted;
}

function buildNote(stepFinishRows: number, transientFreeLimitRows: number): string {
  const schema =
    stepFinishRows === 0
      ? "No step-finish parts exist in session_part, so counts come from session_message rows instead."
      : `session_part exposes ${stepFinishRows} step-finish rows; counts still come from session_message rows.`;
  const transient =
    transientFreeLimitRows === 0
      ? ""
      : ` ${transientFreeLimitRows} free-limit rejection${
          transientFreeLimitRows === 1 ? " was" : "s were"
        } followed by later successes and treated as a short-window rejection rather than exhaustion.`;
  return [
    "One observation equals one assistant message row, which is one inference request.",
    "Rows are kept only for the tracked provider IDs and free Zen models.",
    "Free-limit rejections are recorded but not counted because the server rejects them before tracking.",
    schema + transient,
    "This is a lower bound: it cannot see other clients behind the same public IP or Zen calls made outside this database.",
  ].join(" ");
}

/**
 * Read today's Zen free usage out of OpenCode's local SQLite database.
 *
 * Each assistant message row is one inference request, which is the unit Zen's
 * free limiter increments. Rows are scoped to the current UTC day.
 */
export function readOpenCodeDbUsage(options: OpenCodeDbReadOptions = {}): OpenCodeDbSnapshot {
  const now = new Date(options.now ?? Date.now());
  if (!Number.isFinite(now.getTime())) throw new Error("options.now is not a valid date");

  const resolved = resolveOpenCodeDbPath(options.dbPath);
  if (!resolved.exists) {
    throw new Error(
      `OpenCode database not found at ${resolved.path}. Set OPENCODE_DB or pass dbPath to point at opencode.db.`,
    );
  }

  const providerIDs = new Set(options.providerIDs ?? DEFAULT_PROVIDER_IDS);
  const dayStartMs = utcDayStart(now).getTime();
  const nowMs = now.getTime();

  const db = new DatabaseSync(resolved.path, { readOnly: true });
  try {
    const rows = db
      .prepare(
        "SELECT time_created, data FROM session_message" +
          " WHERE type = 'assistant' AND time_created >= ? AND time_created <= ?",
      )
      .all(dayStartMs, nowMs) as unknown as MessageRow[];

    const observations: UsageObservation[] = [];
    let ignoredRows = 0;
    let providerErrorRows = 0;
    let freeLimitRows = 0;

    for (const row of rows) {
      const atMs = typeof row.time_created === "number" ? row.time_created : Number(row.time_created);
      const data = typeof row.data === "string" ? parseMessageData(row.data) : null;
      const model = data?.model?.id;
      const providerID = data?.model?.providerID;

      if (!data || !model || !providerID || !providerIDs.has(providerID) || !isFreeZenModel(model, options.freeModelIds)) {
        ignoredRows++;
        continue;
      }

      const error = data.error;
      let outcome: ObservationOutcome;
      let counted: boolean;
      let retryAfterSeconds: number | undefined;

      if (error?.type === "provider.free-limit") {
        outcome = "free-limit";
        counted = false;
        freeLimitRows++;
        if (typeof error.retryAfterMs === "number" && Number.isFinite(error.retryAfterMs)) {
          retryAfterSeconds = Math.max(0, Math.ceil(error.retryAfterMs / 1000));
        }
      } else if (error) {
        outcome = "provider-error";
        counted = true;
        providerErrorRows++;
      } else {
        outcome = "completed";
        counted = true;
      }

      const observation: UsageObservation = {
        at: new Date(atMs),
        model,
        providerID,
        outcome,
        counted,
        source: "opencode-db",
      };
      if (retryAfterSeconds !== undefined) observation.retryAfterSeconds = retryAfterSeconds;
      const tokens = mapTokens(data.tokens);
      if (tokens) observation.tokens = tokens;
      observations.push(observation);
    }

    const stepFinishRows = countStepFinishRows(db);
    const transientFreeLimitRows = demoteTransientRejections(observations);
    const report = analyzeZenFreeUsage(observations, options);

    return {
      dbPath: resolved.path,
      observations,
      report,
      diagnostics: {
        stepFinishRows,
        providerErrorRows,
        freeLimitRows,
        transientFreeLimitRows,
        ignoredRows,
        lowerBound: true,
        note: buildNote(stepFinishRows, transientFreeLimitRows),
      },
    };
  } finally {
    db.close();
  }
}
