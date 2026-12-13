import fs from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import type { Message } from "../../core/ir/content";
import { CONVERSATION_HISTORY, withoutLegacyReplay } from "../conversationHistory";

/** Data class of the one-time replay data migration (ARCH §9.1, D3, O5). */
export const REPLAY_V2_MIGRATION = Object.freeze({
  /** Settings key of the run-once marker. */
  MARKER_KEY: "data.replay_version",
  /** Marker value once stored history holds no legacy replay fields. */
  MARKER_VALUE: "2",
  /** Rows rewritten per transaction (resumable; a crash keeps finished batches). */
  MIGRATION_BATCH_ROWS: 100,
  /** Pre-migration copy: `<DATA_DIR>/pre-replay-v2-<epoch ms>.sqlite`. */
  COPY_PREFIX: "pre-replay-v2-",
  COPY_SUFFIX: ".sqlite",
  COPY_MESSAGE: "replay v2 pre-migration copy written",
  SUMMARY_MESSAGE: "replay v2 migration complete",
});

/** Pino-compatible numeric level of an info line written before the app logger exists. */
const CONSOLE_LOG_LEVEL = Object.freeze({ INFO: 30 });

/** The log sink the startup data migrations write to (pino/Fastify compatible). */
export interface MigrationLog {
  info(fields: Record<string, unknown>, message: string): void;
}

/** One JSON line per entry on stdout, shaped like the server's pino output; used
 * where migrations run before the Fastify logger exists (boot, backup restore). */
export const consoleMigrationLog: MigrationLog = {
  info(fields, message) {
    // eslint-disable-next-line no-console
    console.log(JSON.stringify({ level: CONSOLE_LOG_LEVEL.INFO, time: Date.now(), ...fields, msg: message }));
  },
};

/** Counts of one history rewrite. */
export interface ReplayV2Summary {
  /** Rows (stored responses + conversation items) whose history changed. */
  rows: number;
  /** Reasoning parts reduced to readable text. */
  partsRewritten: number;
  /** Redacted or empty reasoning parts removed. */
  partsRemoved: number;
}

/** One table's rewrite: how to page its rows and rewrite one stored value. */
interface HistoryTable {
  /** Rows after a cursor in key order, at most a limit. */
  page: string;
  update: string;
  /** The rewritten column value, or undefined when it is unchanged. */
  rewrite(value: string, summary: ReplayV2Summary): string | undefined;
}

/** Fold one rewrite into the summary; the rewritten history or undefined. */
function rewriteHistory(history: unknown, summary: ReplayV2Summary): Message[] | undefined {
  if (!Array.isArray(history)) return undefined;
  const result = withoutLegacyReplay(history as Message[]);
  summary.partsRewritten += result.rewritten;
  summary.partsRemoved += result.removed;
  return result.messages === history ? undefined : result.messages;
}

const HISTORY_TABLES: readonly HistoryTable[] = [
  {
    page: "SELECT rowid AS cursor, history_json AS value FROM stored_responses WHERE rowid > ? ORDER BY rowid LIMIT ?",
    update: "UPDATE stored_responses SET history_json = ? WHERE rowid = ?",
    rewrite(value, summary) {
      const history = rewriteHistory(JSON.parse(value), summary);
      return history && JSON.stringify(history);
    },
  },
  {
    page: "SELECT sequence AS cursor, item_json AS value FROM conversation_items WHERE sequence > ? ORDER BY sequence LIMIT ?",
    update: "UPDATE conversation_items SET item_json = ? WHERE sequence = ?",
    rewrite(value, summary) {
      const item = JSON.parse(value) as Record<string, unknown>;
      const history = rewriteHistory(item[CONVERSATION_HISTORY.CANONICAL_FIELD], summary);
      return history && JSON.stringify({ ...item, [CONVERSATION_HISTORY.CANONICAL_FIELD]: history });
    },
  },
];

/**
 * Apply {@link withoutLegacyReplay} to every private canonical history
 * (`stored_responses.history_json`, the canonical snapshot inside
 * `conversation_items.item_json`) in batches of MIGRATION_BATCH_ROWS, one
 * transaction per batch, then set the marker and log the counts. Public stored
 * JSON (`response_json`, `response_events`) is the presentation already
 * delivered and is never rewritten (§9.1 step 3). Runs regardless of the
 * marker; inside an enclosing transaction every batch becomes a savepoint.
 */
export function rewriteReplayHistory(sqlite: Database.Database, log: MigrationLog): ReplayV2Summary {
  const m = REPLAY_V2_MIGRATION;
  const summary: ReplayV2Summary = { rows: 0, partsRewritten: 0, partsRemoved: 0 };
  for (const table of HISTORY_TABLES) {
    const page = sqlite.prepare(table.page), update = sqlite.prepare(table.update);
    let cursor = 0, done = false;
    const batch = sqlite.transaction(() => {
      const rows = page.all(cursor, m.MIGRATION_BATCH_ROWS) as { cursor: number; value: string }[];
      for (const row of rows) {
        const value = table.rewrite(row.value, summary);
        if (value !== undefined) { update.run(value, row.cursor); summary.rows++; }
        cursor = row.cursor;
      }
      done = rows.length < m.MIGRATION_BATCH_ROWS;
    });
    while (!done) batch.immediate();
  }
  sqlite.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(m.MARKER_KEY, m.MARKER_VALUE);
  log.info({ ...summary }, m.SUMMARY_MESSAGE);
  return summary;
}

/** Whether any private history exists that the migration could change. */
function hasStoredHistory(sqlite: Database.Database): boolean {
  return !!sqlite.prepare("SELECT 1 FROM stored_responses UNION ALL SELECT 1 FROM conversation_items LIMIT 1").get();
}

function copyName(at: number): string {
  return REPLAY_V2_MIGRATION.COPY_PREFIX + String(at) + REPLAY_V2_MIGRATION.COPY_SUFFIX;
}

/** The pre-migration copies in a data directory with the time each was taken. */
function migrationCopies(dataDir: string): { file: string; at: number }[] {
  const m = REPLAY_V2_MIGRATION;
  let names: string[];
  try { names = fs.readdirSync(dataDir); } catch { return []; }
  return names.flatMap(name => {
    if (!name.startsWith(m.COPY_PREFIX) || !name.endsWith(m.COPY_SUFFIX)) return [];
    const at = Number(name.slice(m.COPY_PREFIX.length, -m.COPY_SUFFIX.length));
    return Number.isSafeInteger(at) && name === copyName(at) ? [{ file: path.join(dataDir, name), at }] : [];
  });
}

/**
 * The one-time startup migration of ARCH §9.1, run after the drizzle migrations
 * and before serving. Without the marker it first writes the rollback copy
 * (`VACUUM INTO`; skipped when no private history exists, and not repeated when
 * an interrupted run already left one), then rewrites every history and sets
 * the marker. Returns undefined when the marker was already set.
 */
export function migrateReplayV2(sqlite: Database.Database, dataDir: string, log: MigrationLog, now: () => number = Date.now): ReplayV2Summary | undefined {
  const m = REPLAY_V2_MIGRATION;
  if (sqlite.prepare("SELECT 1 FROM settings WHERE key = ?").get(m.MARKER_KEY)) return undefined;
  if (hasStoredHistory(sqlite) && !migrationCopies(dataDir).length) {
    const name = copyName(now());
    sqlite.prepare("VACUUM INTO ?").run(path.join(dataDir, name));
    log.info({ file: name }, m.COPY_MESSAGE);
  }
  return rewriteReplayHistory(sqlite, log);
}

/** Delete pre-migration copies older than the response-retention window
 * (ARCH §9.1 step 1). A window of zero or less keeps them. Returns the count. */
export function pruneMigrationCopies(dataDir: string, retentionMs: number | undefined, now: number): number {
  if (!retentionMs || retentionMs <= 0) return 0;
  let deleted = 0;
  for (const copy of migrationCopies(dataDir)) {
    if (now - copy.at <= retentionMs) continue;
    fs.rmSync(copy.file, { force: true });
    deleted++;
  }
  return deleted;
}
