import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** Fixed instant used as "now" so every window assertion is deterministic. */
export const NOW = "2026-06-15T12:00:00.000Z";
export const NOW_MS = Date.parse(NOW);
/** Start of the UTC day that NOW falls inside. */
export const DAY_START_MS = Date.UTC(2026, 5, 15);

/**
 * A timestamp inside the *current* UTC day, for endpoints that read the clock
 * themselves. Stays within [dayStart, now] no matter when the tests run.
 */
export function recentAt(): number {
  const now = Date.now();
  const date = new Date(now);
  const dayStart = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  return Math.max(dayStart, now - 60_000);
}

export interface SeedRow {
  at?: number;
  model?: string | null;
  providerID?: string | null;
  error?: { type: string; status?: number; retryAfterMs?: number };
  tokens?: {
    input?: number;
    output?: number;
    reasoning?: number;
    total?: number;
    cache?: { read?: number; write?: number };
  };
}

const trackedDirs: string[] = [];

export function createTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "zen-fut-"));
  trackedDirs.push(dir);
  return dir;
}

export function cleanupTempDirs(): void {
  while (trackedDirs.length) {
    const dir = trackedDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

function buildData(row: SeedRow): string {
  const data: Record<string, unknown> = {};
  if (row.model !== null) {
    const model: { id?: string; providerID?: string } = { id: row.model ?? "mimo-v2.6-flash-free" };
    if (row.providerID !== null) model.providerID = row.providerID ?? "opencode";
    data.model = model;
  }
  if (row.error) data.error = row.error;
  if (row.tokens) data.tokens = row.tokens;
  return JSON.stringify(data);
}

function insertRows(db: DatabaseSync, rows: readonly SeedRow[]): string[] {
  const last = db.prepare("SELECT COALESCE(MAX(seq), -1) AS seq FROM session_message").get() as { seq: number };
  const statement = db.prepare(
    "INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data)" +
      " VALUES (?, ?, 'assistant', ?, ?, ?, ?)",
  );
  return rows.map((row, index) => {
    const at = row.at ?? DAY_START_MS + 3_600_000;
    const id = randomUUID();
    statement.run(id, "ses-1", last.seq + 1 + index, at, at, buildData(row));
    return id;
  });
}

/** Create a database with the same shape OpenCode writes. */
export function createDb(path: string, rows: readonly SeedRow[] = [], partTypes: readonly string[] = []): void {
  const db = new DatabaseSync(path);
  try {
    db.exec(
      "CREATE TABLE session_message (" +
        " id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER," +
        " time_created INTEGER, time_updated INTEGER, data TEXT)",
    );
    db.exec(
      "CREATE TABLE session_part (" +
        " message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, call_id TEXT," +
        " time_created INTEGER, time_updated INTEGER, data TEXT)",
    );
    const ids = insertRows(db, rows);
    const parts = db.prepare(
      "INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data)" +
        " VALUES (?, ?, ?, ?, NULL, ?, ?, ?)",
    );
    const firstMessageId = ids[0] ?? null;
    partTypes.forEach((type, index) => {
      parts.run(firstMessageId, "ses-1", index, type, DAY_START_MS, DAY_START_MS, JSON.stringify({ type }));
    });
  } finally {
    db.close();
  }
}

/** Append one assistant message row to an existing database. */
export function insertMessage(path: string, row: SeedRow = {}): void {
  const db = new DatabaseSync(path);
  try {
    insertRows(db, [row]);
  } finally {
    db.close();
  }
}
