import { createHash } from "node:crypto";
import { isTable, getTableName } from "drizzle-orm";
import * as schema from "../db/schema";
import type Database from "better-sqlite3";
import { STATS_CACHE_SETTINGS_KEY } from "../persistence/statsCache";
import { decryptSecret, encryptSecret } from "../security/crypto";
import { decryptProviderKey, encryptProviderKey } from "../security/providerKeys";
import { openWithPassphrase, sealWithPassphrase, type SealedPayload } from "../security/passphrase";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { applyReplayPresets } from "../persistence/migrations/replayPresets";
import { consoleMigrationLog, rewriteReplayHistory, type MigrationLog } from "../persistence/migrations/replayV2";

/**
 * Full-instance backup: export every row to one portable package, restore it to
 * get the instance back exactly as it was.
 *
 * Two things make this more than a table dump:
 *
 * 1. Provider API keys and private session snapshots are encrypted under
 *    PROXY_MASTER_KEY, which lives outside
 *    the database. Copying the ciphertext would produce a package that only
 *    restores onto the machine that wrote it -- precisely the machine you no
 *    longer have. So keys are decrypted on export, sealed under the admin's
 *    passphrase, and re-encrypted under the *target's* master key on restore.
 *
 * 2. Rows are read and written through the raw sqlite connection rather than the
 *    ORM. A backup must reproduce stored values exactly; going through drizzle's
 *    type mapping would round-trip timestamps through Date and JSON columns
 *    through parse/stringify, and each conversion is a chance to change what was
 *    stored. Raw values move across untouched.
 */

/** Version written on export. Bumped for a change that makes older packages
 * unreadable, or (3) for data an older Hydrogen would silently drop or misread:
 * replay bindings in private history and `providers.replay_policy` (ARCH §9.2).
 * An older Hydrogen reads exactly its own version and so refuses this one. */
export const BACKUP_VERSION = 3;
/** Versions this server restores. Version 2 lacks the replay data; restoring
 * it re-runs the replay migrations (ARCH §9.1, §9.2). */
export const READABLE_BACKUP_VERSIONS: readonly number[] = Object.freeze([2, BACKUP_VERSION]);
/** A bounded export always fits the 512 MiB restore envelope, including escaping. */
export const MAX_BACKUP_BYTES = 128 * 1024 * 1024;
export const BACKUP_FORMAT = "hydrogen-backup";

/**
 * Every table, ordered so a parent is always written before its children.
 * Restore inserts in this order and deletes in reverse, which is what keeps the
 * foreign keys satisfied at every point (they stay ON: a restore that needs them
 * off is a restore that is corrupting something).
 *
 * `image_cache` comes last and is opt-in (see {@link CACHE_TABLES}): it is
 * neither configuration nor history, and every row can be rebuilt by re-running
 * OCR. Carrying it is only ever a way to spare the target that cost.
 */
const TABLES = [
  "users",
  // Before `providers`, which references it. The ordering comment above is not
  // decorative: restore inserts in this order with foreign keys ON, so a
  // provider carrying a proxy_id would fail to insert if its proxy came later.
  "proxies",
  "providers",
  "provider_available_models",
  "models",
  "model_providers",
  "model_services",
  "tokens",
  "hosted_tools",
  "service_tools",
  "response_conversations",
  "conversation_items",
  "stored_responses",
  "response_events",
  "request_logs",
  "settings",
  "image_cache",
] as const;

const schemaTables = Object.values(schema).filter(isTable).map(getTableName).sort();
if (JSON.stringify(schemaTables) !== JSON.stringify([...TABLES].sort())) {
  throw new Error("Backup table manifest is out of sync with the database schema");
}

type TableName = (typeof TABLES)[number];

/** Tables holding history rather than configuration; skippable on export. */
const LOG_TABLES: ReadonlySet<string> = new Set(["request_logs", "response_conversations", "conversation_items", "stored_responses", "response_events"]);

/**
 * Tables holding a cache of what an upstream reported rather than anything the
 * user configured. Carried in a package when present, but never required on the
 * way back in: a package written before the table existed must still restore,
 * and re-testing the provider rebuilds the contents anyway.
 */
const DERIVED_TABLES: ReadonlySet<string> = new Set(["provider_available_models"]);

/**
 * Content-addressed caches: exported only when asked for, never required on the
 * way back in.
 *
 * Off by default, because the cache is the one table whose size is bounded by a
 * byte budget rather than by how much the instance is configured to do -- at the
 * default 64 MB it can dwarf every other table combined, and the exporter holds
 * the whole package in memory. Including it buys exactly one thing: the target
 * does not have to re-run OCR on images it has already seen.
 *
 * Restoring one is safe on any instance because the hash covers the image bytes
 * and a version tag, not the instance that wrote them; a foreign row either
 * matches an image byte-for-byte or is never looked up.
 */
const CACHE_TABLES: ReadonlySet<string> = new Set(["image_cache"]);

/**
 * Configuration tables that did not exist when BACKUP_VERSION 1 shipped. A
 * package written before them has no key for them, which is a normal old
 * package rather than a truncated one -- so they are exported and restored like
 * any other configuration, but their absence is not an error. Without this,
 * adding a table would reject every backup anyone had already taken.
 */
const POST_V1_TABLES: ReadonlySet<string> = new Set(["proxies", "hosted_tools", "service_tools"]);

/** The configuration tables a valid package must carry (everything but history
 * and re-fetchable caches). A package missing any of these is rejected, so a
 * truncated or hand-edited file can never delete the target's accounts and
 * leave nothing to log back in with. */
const REQUIRED_TABLES: readonly TableName[] = TABLES.filter(
  (t) => !LOG_TABLES.has(t) && !DERIVED_TABLES.has(t) && !CACHE_TABLES.has(t) && !POST_V1_TABLES.has(t),
);

/** The provider columns that hold master-key-encrypted material. Never exported:
 * they are replaced by the sealed plaintext and rebuilt on restore. */
const PROVIDER_KEY_COLUMNS = ["key_ciphertext", "key_iv", "key_tag"] as const;

/** And for egress proxy passwords, added after BACKUP_VERSION 1: sealed as
 * plaintext under the passphrase, re-encrypted under the target's master key on
 * restore, exactly like a provider key. A proxy restored without this would
 * carry ciphertext no key on the target can open. */
const PROXY_PASSWORD_COLUMNS = ["password_ciphertext", "password_iv", "password_tag"] as const;

/** Same treatment for client-token secrets (stored since v1.5.2 so issued keys
 * can be copied again): sealed as plaintext, re-encrypted under the target's
 * master key on restore. Hash-only tokens simply have nothing to seal. */
const TOKEN_KEY_COLUMNS = ["key_ciphertext", "key_iv", "key_tag"] as const;

/**
 * Settings keys that describe *this* database rather than its configuration, so
 * they neither leave in an export nor get replaced on restore.
 * - `master_key_check`: the sentinel proving which master key encrypted this
 *   instance's secrets; a foreign one would make the server reject its own key.
 * - `session_epoch`: the instance-wide session cutoff; it is bumped on restore,
 *   so a value carried in from the source would be meaningless here.
 * - `stats_cache`: incremental usage counters over THIS instance's request_logs
 *   (keyed by local row ids); foreign counters would describe a different log.
 */
const LOCAL_ONLY_SETTINGS: ReadonlySet<string> = new Set(["master_key_check", "session_epoch", STATS_CACHE_SETTINGS_KEY]);

type Row = Record<string, unknown>;
type SnapshotTable = "stored_responses" | "response_conversations";
const SNAPSHOT_TABLES: readonly SnapshotTable[] = ["stored_responses", "response_conversations"];

export interface BackupPackage {
  format: typeof BACKUP_FORMAT;
  version: number;
  createdAt: number;
  appVersion: string;
  includesLogs: boolean;
  /** Descriptive metadata for the UI only. Absent in packages written before the
   * image cache was exportable, so restore decides from the table's presence
   * rather than trusting this flag. */
  includesImageCache: boolean;
  /** Row counts, so the UI can describe a package before restoring it. */
  counts: Record<string, number>;
  /** Instance secrets and private session snapshots, sealed under the passphrase. */
  secrets: SealedPayload;
  tables: Record<string, Row[]>;
}

/** The shape sealed inside `secrets`. */
interface SecretPayload {
  integrity: string;
  toolHeaders?: { id: number; headers: string }[];
  providerKeys: { id: number; apiKey: string }[];
  /** Absent in packages written before v1.5.2. */
  tokenKeys?: { id: number; secret: string }[];
  /** Absent in packages written before egress proxies existed. */
  proxyPasswords?: { id: number; password: string }[];
  /** One entry per exported session row, including null snapshots. Absent in
   * packages written before snapshots were made portable. */
  sessionSnapshots?: { table: SnapshotTable; id: string; snapshot: string | null }[];
}

export class BackupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackupError";
  }
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function checkSnapshotJson(snapshot: string): void {
  try {
    const parsed: unknown = JSON.parse(snapshot);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
  } catch { throw new BackupError("Malformed sealed session snapshot"); }
}

function decryptSnapshot(value: unknown, masterKey: Buffer, legacy = false): string {
  let snapshot: string;
  try {
    if (typeof value !== "string") throw new Error();
    snapshot = decryptSecret(JSON.parse(value), masterKey);
  } catch {
    throw new BackupError(legacy
      ? "Legacy session snapshot cannot be decrypted with this instance's master key; export a new backup from the source instance"
      : "Could not decrypt the saved session snapshot for export");
  }
  checkSnapshotJson(snapshot);
  return snapshot;
}

/** Authenticate/validate every session secret before deleting target rows.
 * New packages bind each sealed record to its table and ID, including explicit
 * nulls. Old non-null ciphertext is usable only with the original master key. */
function restoredSessionSecrets(pkg: BackupPackage, secrets: SecretPayload, masterKey: Buffer): Map<SnapshotTable, Map<string, string | null>> {
  const plaintext = new Map<SnapshotTable, Map<string, string | null>>(SNAPSHOT_TABLES.map(table => [table, new Map()]));
  if (secrets.sessionSnapshots !== undefined) {
    if (!Array.isArray(secrets.sessionSnapshots)) throw new BackupError("Malformed sealed session snapshots");
    for (const value of secrets.sessionSnapshots) {
      if (!value || !SNAPSHOT_TABLES.includes(value.table) || typeof value.id !== "string" || !value.id ||
          !(value.snapshot === null || typeof value.snapshot === "string")) throw new BackupError("Malformed sealed session snapshot");
      const entries = plaintext.get(value.table)!;
      if (entries.has(value.id)) throw new BackupError("Duplicate sealed session snapshot");
      if (value.snapshot !== null) checkSnapshotJson(value.snapshot);
      entries.set(value.id, value.snapshot);
    }
  }
  const encrypted = new Map<SnapshotTable, Map<string, string | null>>();
  for (const table of SNAPSHOT_TABLES) {
    const entries = plaintext.get(table)!;
    const restored = new Map<string, string | null>();
    for (const row of pkg.tables[table] ?? []) {
      if (!row || typeof row.id !== "string" || !row.id || restored.has(row.id)) throw new BackupError("Invalid session snapshot row identifier");
      let snapshot: string | null;
      if (secrets.sessionSnapshots !== undefined) {
        if (!entries.has(row.id)) throw new BackupError("Missing sealed session snapshot");
        if (row.service_snapshot_secret != null) throw new BackupError("Session snapshot ciphertext must not accompany sealed snapshots");
        snapshot = entries.get(row.id)!;
        entries.delete(row.id);
      } else snapshot = row.service_snapshot_secret == null ? null : decryptSnapshot(row.service_snapshot_secret, masterKey, true);
      restored.set(row.id, snapshot === null ? null : JSON.stringify(encryptSecret(snapshot, masterKey)));
    }
    if (entries.size) throw new BackupError("Sealed session snapshot does not match an exported row");
    encrypted.set(table, restored);
  }
  return encrypted;
}

/** Export every table to a package whose secrets only `passphrase` can open. */
export async function exportBackup(
  sqlite: Database.Database,
  masterKey: Buffer,
  opts: { passphrase: string; includeLogs: boolean; includeImageCache: boolean; appVersion: string },
): Promise<BackupPackage> {
  let bytes = 0;
  const createdAt = Date.now();
  const tables: Record<string, Row[]> = {};
  const counts: Record<string, number> = {};
  const providerKeys: SecretPayload["providerKeys"] = [];
  const tokenKeys: NonNullable<SecretPayload["tokenKeys"]> = [];
  const proxyPasswords: NonNullable<SecretPayload["proxyPasswords"]> = [];
  const toolHeaders: NonNullable<SecretPayload["toolHeaders"]> = [];
  const sessionSnapshots: NonNullable<SecretPayload["sessionSnapshots"]> = [];

  const collect = () => {
    for (const table of TABLES) {
      if (LOG_TABLES.has(table) && !opts.includeLogs) continue;
      if (CACHE_TABLES.has(table) && !opts.includeImageCache) continue;
      // Reject a huge table before materializing even its first potentially huge
      // payload row. JSON escaping is accounted for by the per-row check below.
      const columns = sqlite.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all() as Array<{ name: string }>;
      const measured = sqlite.prepare(`SELECT coalesce(sum(${columns.map(col => `coalesce(length(cast(${quoteIdent(col.name)} as blob)),0)`).join("+")}),0) AS bytes FROM ${quoteIdent(table)}`).get() as { bytes: number };
      if (measured.bytes > MAX_BACKUP_BYTES / 2 - bytes) throw new BackupError("Backup exceeds the safe export budget; export without logs or shorten retention first");
      const rows: Row[] = [];
      for (const raw of sqlite.prepare(`SELECT * FROM ${quoteIdent(table)}`).iterate()) {
        const row = raw as Row;
        bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
        if (bytes > MAX_BACKUP_BYTES / 2) throw new BackupError("Backup exceeds the safe export budget; export without logs or shorten retention first");
        rows.push(row);
      }

      if (table === "hosted_tools") {
        for (const row of rows) {
          toolHeaders.push({ id: row.id as number, headers: decryptSecret(JSON.parse(row.headers_secret as string), masterKey) });
          delete row.headers_secret;
        }
      }

      if (table === "providers") {
        for (const row of rows) {
          const apiKey = decryptProviderKey(
            {
              keyCiphertext: (row.key_ciphertext as string | null) ?? null,
              keyIv: (row.key_iv as string | null) ?? null,
              keyTag: (row.key_tag as string | null) ?? null,
            },
            masterKey,
          );
          if (apiKey != null) providerKeys.push({ id: row.id as number, apiKey });
          for (const col of PROVIDER_KEY_COLUMNS) delete row[col];
        }
      }

      if (table === "proxies") {
        for (const row of rows) {
          const ciphertext = (row.password_ciphertext as string | null) ?? null;
          const iv = (row.password_iv as string | null) ?? null;
          const tag = (row.password_tag as string | null) ?? null;
          if (ciphertext && iv && tag) {
            proxyPasswords.push({ id: row.id as number, password: decryptSecret({ ciphertext, iv, tag }, masterKey) });
          }
          for (const col of PROXY_PASSWORD_COLUMNS) delete row[col];
        }
      }

      if (table === "tokens") {
        for (const row of rows) {
          const ciphertext = (row.key_ciphertext as string | null) ?? null;
          const iv = (row.key_iv as string | null) ?? null;
          const tag = (row.key_tag as string | null) ?? null;
          if (ciphertext && iv && tag) {
            const secret = decryptSecret({ ciphertext, iv, tag }, masterKey);
            tokenKeys.push({ id: row.id as number, secret });
          }
          for (const col of TOKEN_KEY_COLUMNS) delete row[col];
        }
      }

      if (table === "stored_responses" || table === "response_conversations") {
        for (const row of rows) {
          sessionSnapshots.push({ table, id: row.id as string,
            snapshot: row.service_snapshot_secret == null ? null : decryptSnapshot(row.service_snapshot_secret, masterKey) });
          delete row.service_snapshot_secret;
        }
      }

      if (table === "settings") {
        const kept = rows.filter((r) => !LOCAL_ONLY_SETTINGS.has(String(r.key)));
        tables[table] = kept;
        counts[table] = kept.length;
        continue;
      }

      tables[table] = rows;
      counts[table] = rows.length;
    }
  };
  // Background expiry can commit between table reads. A readonly WAL snapshot
  // keeps parents, items/events and sealed session records from one database
  // state, without holding the writer through the asynchronous passphrase KDF.
  sqlite.transaction(collect).deferred();

  const metadata = { format: BACKUP_FORMAT as typeof BACKUP_FORMAT, version: BACKUP_VERSION, createdAt, appVersion: opts.appVersion,
    includesLogs: opts.includeLogs, includesImageCache: opts.includeImageCache, counts };
  const integrity = backupDigest({ ...metadata, tables });
  const secrets = await sealWithPassphrase(JSON.stringify({ integrity, providerKeys, tokenKeys, proxyPasswords, toolHeaders, sessionSnapshots } satisfies SecretPayload), opts.passphrase);
  const pkg = { ...metadata, secrets, tables };
  if (Buffer.byteLength(JSON.stringify(pkg)) > MAX_BACKUP_BYTES) throw new BackupError("Backup exceeds the safe export budget");
  return pkg;
}

/** Hash every table and all restore-affecting metadata. Sorting object keys
 * makes round-tripping through a JSON formatter harmless; array order matters. */
function backupDigest(pkg: Omit<BackupPackage, "secrets">): string {
  const hash = createHash("sha256");
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) { hash.update("["); for (const item of value) { visit(item); hash.update(","); } hash.update("]"); }
    else if (value && typeof value === "object") {
      hash.update("{");
      for (const key of Object.keys(value).sort()) { hash.update(JSON.stringify(key)); hash.update(":"); visit((value as Row)[key]); hash.update(","); }
      hash.update("}");
    } else hash.update(JSON.stringify(value) ?? "null");
  };
  visit({ format: pkg.format, version: pkg.version, createdAt: pkg.createdAt, appVersion: pkg.appVersion,
    includesLogs: pkg.includesLogs, includesImageCache: pkg.includesImageCache, counts: pkg.counts, tables: pkg.tables });
  return hash.digest("hex");
}

/** Reject anything that isn't a package we wrote, before touching the database. */
function validate(pkg: unknown): asserts pkg is BackupPackage {
  if (!pkg || typeof pkg !== "object") throw new BackupError("not a backup file");
  const p = pkg as Partial<BackupPackage>;
  if (p.format !== BACKUP_FORMAT) throw new BackupError("not a Hydrogen backup file");
  if (typeof p.version !== "number" || !READABLE_BACKUP_VERSIONS.includes(p.version)) {
    throw new BackupError(`unsupported backup version ${String(p.version)} (this server reads versions ${READABLE_BACKUP_VERSIONS.join(", ")})`);
  }
  if (!p.secrets || typeof p.secrets !== "object") throw new BackupError("malformed backup: missing sealed secrets");
  if (!p.tables || typeof p.tables !== "object") throw new BackupError("malformed backup: missing table data");
  for (const [name, rows] of Object.entries(p.tables)) {
    if (!TABLES.includes(name as TableName)) throw new BackupError(`malformed backup: unknown table "${name}"`);
    if (!Array.isArray(rows)) throw new BackupError(`malformed backup: table "${name}" is not a list of rows`);
  }
  // A config table missing entirely would let restore wipe the target's accounts
  // and repopulate nothing -- reject before touching the database.
  for (const t of REQUIRED_TABLES) {
    if (!Array.isArray(p.tables[t])) throw new BackupError(`malformed backup: missing required table "${t}"`);
  }
  if (!p.tables.users?.some(row => row.role === "admin" && (row.enabled === 1 || row.enabled === true) && typeof row.password_hash === "string" && row.password_hash.startsWith("$argon2"))) {
    throw new BackupError("malformed backup: at least one enabled admin with a valid password hash is required");
  }
}

export interface RestoreReport {
  restored: Record<string, number>;
  includedLogs: boolean;
  /** True when the package carried an image cache, and so replaced the target's.
   * False leaves whatever the target had already cached exactly where it was. */
  includedImageCache: boolean;
  providerKeysRestored: number;
}

/**
 * Replace the entire database with `pkg`. All-or-nothing: one transaction, so a
 * package that fails halfway leaves the instance exactly as it was rather than
 * half-overwritten. The replay data migrations run inside it (ARCH §9.1, §9.2):
 * an older package restores its settings without their markers, and history
 * written by any version may still hold legacy replay fields.
 */
export async function restoreBackup(
  sqlite: Database.Database,
  masterKey: Buffer,
  pkg: unknown,
  passphrase: string,
  log: MigrationLog = consoleMigrationLog,
): Promise<RestoreReport> {
  validate(pkg);

  // Open the secrets first: a wrong passphrase must fail before we delete
  // anything, not after.
  const secrets = JSON.parse(await openWithPassphrase(pkg.secrets, passphrase)) as SecretPayload;
  if (!secrets.integrity || secrets.integrity !== backupDigest(pkg)) throw new BackupError("Backup table data or metadata has been modified");
  const keyById = new Map<number, string>();
  for (const { id, apiKey } of secrets.providerKeys ?? []) keyById.set(id, apiKey);
  // Absent in pre-v1.5.2 packages: their tokens restore hash-only, exactly as
  // they were on the instance that wrote the package.
  const tokenKeyById = new Map<number, string>();
  for (const { id, secret } of secrets.tokenKeys ?? []) tokenKeyById.set(id, secret);
  // Absent in packages written before egress proxies: those restore their
  // proxies password-less, which is exactly what the source instance had.
  const proxyPasswordById = new Map<number, string>();
  for (const { id, password } of secrets.proxyPasswords ?? []) proxyPasswordById.set(id, password);
  const toolHeadersById = new Map((secrets.toolHeaders ?? []).map(value => [value.id, value.headers]));
  const sessionSecrets = restoredSessionSecrets(pkg, secrets, masterKey);

  const restored: Record<string, number> = {};

  const run = sqlite.transaction(() => {
    // Children first, so nothing is ever orphaned mid-restore. Only clear tables
    // the package will repopulate: a config-only package (no request_logs, no
    // image_cache) must leave the target's history and cached descriptions in
    // place, not wipe them and put nothing back.
    for (const table of [...TABLES].reverse()) {
      if (!(table in pkg.tables)) continue;
      if (table === "settings") {
        const keep = [...LOCAL_ONLY_SETTINGS].map(() => "?").join(",");
        sqlite.prepare(`DELETE FROM ${quoteIdent(table)} WHERE "key" NOT IN (${keep})`).run(...LOCAL_ONLY_SETTINGS);
        continue;
      }
      sqlite.prepare(`DELETE FROM ${quoteIdent(table)}`).run();
    }

    for (const table of TABLES) {
      const rows = pkg.tables[table];
      if (!rows?.length) {
        restored[table] = 0;
        continue;
      }
      let written = 0;
      for (const row of rows) {
        const values: Row = { ...row };
        if (table === "stored_responses" || table === "response_conversations") {
          values.service_snapshot_secret = sessionSecrets.get(table)!.get(values.id as string)!;
        }
        if (table === "hosted_tools") {
          const headers = toolHeadersById.get(values.id as number);
          if (headers === undefined) throw new BackupError("Missing sealed tool headers");
          values.headers_secret = JSON.stringify(encryptSecret(headers, masterKey));
        }
        if (table === "stored_responses" && (values.status === "queued" || values.status === "in_progress")) {
          values.status = "failed";
          values.response_json = JSON.stringify({ ...JSON.parse(values.response_json as string), status: "failed", error: { code: "backup_restored", message: "Execution was not replayed after restoring a backup" } });
        }

        if (table === "settings" && LOCAL_ONLY_SETTINGS.has(String(values.key))) continue;

        if (table === "providers") {
          // Rebuild the key columns under THIS instance's master key, which is
          // what makes the package portable between installs.
          const apiKey = keyById.get(values.id as number);
          const cols = apiKey
            ? encryptProviderKey(apiKey, masterKey)
            : { keyCiphertext: null, keyIv: null, keyTag: null };
          values.key_ciphertext = cols.keyCiphertext;
          values.key_iv = cols.keyIv;
          values.key_tag = cols.keyTag;
        }

        if (table === "proxies") {
          // Same rebuild for proxy passwords.
          const password = proxyPasswordById.get(values.id as number);
          const blob = password != null ? encryptSecret(password, masterKey) : null;
          values.password_ciphertext = blob?.ciphertext ?? null;
          values.password_iv = blob?.iv ?? null;
          values.password_tag = blob?.tag ?? null;
        }

        if (table === "tokens") {
          // Same rebuild for stored client-token secrets.
          const secret = tokenKeyById.get(values.id as number);
          const blob = secret != null ? encryptSecret(secret, masterKey) : null;
          values.key_ciphertext = blob?.ciphertext ?? null;
          values.key_iv = blob?.iv ?? null;
          values.key_tag = blob?.tag ?? null;
        }

        const columns = Object.keys(values);
        const sql =
          `INSERT INTO ${quoteIdent(table)} (${columns.map(quoteIdent).join(", ")}) ` +
          `VALUES (${columns.map(() => "?").join(", ")})`;
        try {
          sqlite.prepare(sql).run(columns.map((c) => values[c] as never));
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          throw new BackupError(`could not restore table "${table}": ${msg}`);
        }
        written++;
      }
      restored[table] = written;
    }
    // Invalidation is part of the restore transaction, not optional follow-up
    // bookkeeping that can fail after replacing the accounts.
    sqlite.prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run("session_epoch", String(Date.now()));
    // The legacy-field rewrite is idempotent (bound parts never change) and
    // re-sets its marker; the presets keep their own run-once marker, so a
    // restored manual policy is never overwritten.
    rewriteReplayHistory(sqlite, log);
    applyReplayPresets(drizzle(sqlite, { schema }), log);
  });

  run();

  return {
    restored,
    includedLogs: Array.isArray(pkg.tables.request_logs),
    // The table's presence, not the flag: a hand-assembled package can carry the
    // rows without the metadata, and the caller has to re-check the budget
    // whenever rows actually landed.
    includedImageCache: Array.isArray(pkg.tables.image_cache),
    providerKeysRestored: keyById.size,
  };
}
