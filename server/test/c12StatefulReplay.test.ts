/**
 * Card C12 probes (ARCH §9.1–§9.2, §11.2): stateful Responses history with
 * private bindings, scoped restore and public sealing, the one-time replay v2
 * migration and its rollback copy, backup format v3 and one keyring per process.
 * Synthetic keys, temporary databases and a local fake Anthropic upstream only.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type Database from "better-sqlite3";
import type { FastifyInstance } from "fastify";
import { boot, type Container } from "../src/composition/container";
import { buildApp } from "../src/app";
import { ServiceStepsSchema } from "../src/execution/definition";
import { openDatabase } from "../src/db";
import { TokenRepo } from "../src/persistence/tokenRepo";
import { CONVERSATION_HISTORY, historyItems, historyMessages, publicHistoryItem, storedHistory, withoutLegacyReplay, withoutRetainedGenerations } from "../src/persistence/conversationHistory";
import { migrateReplayV2, pruneMigrationCopies, REPLAY_V2_MIGRATION } from "../src/persistence/migrations/replayV2";
import { REPLAY_PRESETS_MIGRATION } from "../src/persistence/migrations/replayPresets";
import { ResponsePruner, type ResponsePruneTask } from "../src/persistence/responsePruner";
import { BACKUP_VERSION, BackupError, exportBackup, READABLE_BACKUP_VERSIONS, restoreBackup } from "../src/backup/archive";
import type { BlockBinding } from "../src/core/ir/producer";
import type { Message } from "../src/core/ir/content";

/** Probe data class: every literal the probes share. */
const P = Object.freeze({
  MASTER_KEY: Buffer.alloc(32, 0x2c).toString("base64"),
  SESSION_SECRET: "c12-synthetic-session-secret-0123456789",
  ADMIN_PASSWORD: "c12-synthetic-admin-password",
  PASSPHRASE: "c12-synthetic-backup-passphrase",
  SERVICE: "c12-svc",
  MODEL: "c12-model",
  PROVIDER: "c12-provider",
  UPSTREAM_MODEL: "claude-c12-upstream",
  RAW_SIGNATURE: "RAWC12SIGNATUREaaaa1111",
  RAW_TOOL_ID: "toolu_RAWC12NATIVE01",
  THINKING: "Plan the lookup.",
  ANSWER: "Done.",
  TOOL: "get_weather",
  TOOL_RESULT: "12C",
  /** base64 of the frame magic "HYr2" (ARCH §6.1). */
  SEALED_PREFIX: /^SFlyMg/,
  PUBLIC_CALL: /^hyc_[0-9a-f]{24}$/,
  LEGACY_LOG: { info: () => undefined },
  DAY_MS: 86_400_000,
});

const silentLog = P.LEGACY_LOG;
const tempDir = (): string => fs.mkdtempSync(path.join(os.tmpdir(), "c12-"));

/** A bound part of one generation (ARCH §2.3). */
function bound(turn: string, ordinal: number): BlockBinding {
  return { source: { protocol: "anthropic", provider: "p1_c12", model: P.UPSTREAM_MODEL }, turn, ordinal };
}

describe("C12 D3 history rule (decision table, ARCH §9.1 step 2)", () => {
  const legacy: Message[] = [{ role: "assistant", content: [
    { type: "reasoning", origin: "anthropic", text: "kept as text", signature: "s1" },
    { type: "reasoning", origin: "anthropic", text: "", redacted: true, signature: "opaque" },
    { type: "reasoning", text: "" },
    { type: "reasoning", text: "bound", signature: "s2", binding: bound("t1", 0) },
    { type: "text", text: "answer" },
  ] }];

  it("unbound legacy -> text, redacted/empty removed, bound and other parts untouched", () => {
    const result = withoutLegacyReplay(legacy);
    expect(result.messages).toEqual([{ role: "assistant", content: [
      { type: "reasoning", text: "kept as text" },
      { type: "reasoning", text: "bound", signature: "s2", binding: bound("t1", 0) },
      { type: "text", text: "answer" },
    ] }]);
    expect([result.rewritten, result.removed]).toEqual([1, 2]);
    expect(result.messages[0]!.source).toBeUndefined();
  });

  it("is idempotent and returns the same array when nothing changes", () => {
    const once = withoutLegacyReplay(legacy).messages;
    const twice = withoutLegacyReplay(once);
    expect(twice.messages).toBe(once);
    expect([twice.rewritten, twice.removed]).toEqual([0, 0]);
  });

  it("drops a message emptied only by removals", () => {
    const result = withoutLegacyReplay([{ role: "assistant", content: [{ type: "reasoning", text: "", redacted: true, signature: "x" }] }, { role: "user", content: [{ type: "text", text: "q" }] }]);
    expect(result.messages).toEqual([{ role: "user", content: [{ type: "text", text: "q" }] }]);
  });

  it("conversation items: public view never shows bindings; private load normalizes legacy rows", () => {
    const items = historyItems([{ role: "assistant", content: [
      { type: "reasoning", text: "bound", signature: P.RAW_SIGNATURE, binding: { ...bound("t1", 0), replay: { kind: "anthropic_signature", signature: P.RAW_SIGNATURE } } },
    ] }]);
    expect(JSON.stringify(items.map(publicHistoryItem))).not.toContain(P.RAW_SIGNATURE);
    const legacyItem = { type: "message", role: "assistant", content: [], [CONVERSATION_HISTORY.CANONICAL_FIELD]: legacy };
    const loaded = historyMessages([legacyItem]);
    expect(JSON.stringify(loaded)).not.toContain("opaque");
    expect(loaded[0]!.content[0]).toEqual({ type: "reasoning", text: "kept as text" });
  });

  it("an echoed generation already in the history is not added again; unbound content is never matched", () => {
    const history: Message[] = [{ role: "assistant", content: [{ type: "text", text: "a", binding: bound("t1", 0) }] }];
    const input: Message[] = [
      { role: "assistant", content: [{ type: "text", text: "a", binding: bound("t1", 0) }] },
      { role: "assistant", content: [{ type: "text", text: "a" }, { type: "text", text: "b", binding: bound("t2", 0) }] },
      { role: "user", content: [{ type: "text", text: "q" }] },
    ];
    expect(withoutRetainedGenerations(history, input)).toEqual(input.slice(1));
    expect(withoutRetainedGenerations([], input)).toBe(input);
  });

  it("stored history shows each stamped client call by its public handle, native id kept in the binding", () => {
    const [message] = storedHistory([{ role: "assistant", content: [
      { type: "tool_use", id: P.RAW_TOOL_ID, name: P.TOOL, input: {}, binding: { ...bound("t1", 0), call: { publicId: P.RAW_TOOL_ID, nativeId: P.RAW_TOOL_ID } } },
    ] }]);
    const call = message!.content[0] as { id: string; binding: BlockBinding };
    expect(call.id).toMatch(P.PUBLIC_CALL);
    expect(call.binding.call).toEqual({ publicId: call.id, nativeId: P.RAW_TOOL_ID });
  });
});

/** A legacy stored response row and a legacy canonical conversation item. */
function seedLegacy(sqlite: Database.Database, tokenId: number, rows: number): void {
  const history = JSON.stringify([{ role: "assistant", content: [{ type: "reasoning", origin: "anthropic", text: "old", signature: "legacy-sig" }] }]);
  const insert = sqlite.prepare("INSERT INTO stored_responses (id, token_id, status, background, response_json, input_items_json, history_json, touched_at) VALUES (?, ?, 'completed', 0, ?, '[]', ?, ?)");
  for (let i = 0; i < rows; i++) insert.run(`resp-${i}`, tokenId, JSON.stringify({ id: `resp-${i}`, signature: "legacy-sig" }), history, Date.now());
  sqlite.prepare("INSERT INTO response_conversations (id, token_id, metadata_json, touched_at) VALUES ('conv-1', ?, '{}', ?)").run(tokenId, Date.now());
  sqlite.prepare("INSERT INTO conversation_items (id, conversation_id, item_json) VALUES ('item-1', 'conv-1', ?)")
    .run(JSON.stringify({ type: "message", role: "assistant", content: [], [CONVERSATION_HISTORY.CANONICAL_FIELD]: [{ role: "assistant", content: [{ type: "reasoning", text: "", redacted: true, signature: "legacy-redacted" }, { type: "text", text: "t" }] }] }));
}

describe("C12 one-time migration (ARCH §9.1)", () => {
  // BVA around MIGRATION_BATCH_ROWS: one full batch plus one row.
  const rows = REPLAY_V2_MIGRATION.MIGRATION_BATCH_ROWS + 1;
  let dir: string, sqlite: Database.Database;
  beforeAll(() => {
    dir = tempDir();
    const opened = openDatabase(dir);
    sqlite = opened.sqlite;
    const token = new TokenRepo(opened.db, Buffer.from(P.MASTER_KEY, "base64")).create({ name: "t" }).token;
    seedLegacy(sqlite, token.id, rows);
  });
  afterAll(() => sqlite.close());

  it("copies, rewrites every batch, leaves public JSON alone, sets the marker and logs counts", () => {
    const lines: [Record<string, unknown>, string][] = [];
    const summary = migrateReplayV2(sqlite, dir, { info: (fields, message) => lines.push([fields, message]) }, () => 1_000);
    expect(fs.existsSync(path.join(dir, "pre-replay-v2-1000.sqlite"))).toBe(true);
    expect(summary).toEqual({ rows: rows + 1, partsRewritten: rows, partsRemoved: 1 });
    const histories = sqlite.prepare("SELECT history_json AS h, response_json AS r FROM stored_responses").all() as { h: string; r: string }[];
    expect(histories.every(row => !row.h.includes("legacy-sig") && row.r.includes("legacy-sig"))).toBe(true);
    expect((sqlite.prepare("SELECT item_json AS i FROM conversation_items").get() as { i: string }).i).not.toContain("legacy-redacted");
    expect(sqlite.prepare("SELECT value FROM settings WHERE key = ?").get(REPLAY_V2_MIGRATION.MARKER_KEY)).toEqual({ value: REPLAY_V2_MIGRATION.MARKER_VALUE });
    expect(lines.map(([, message]) => message)).toEqual([REPLAY_V2_MIGRATION.COPY_MESSAGE, REPLAY_V2_MIGRATION.SUMMARY_MESSAGE]);
  });

  it("runs once: a second start changes nothing and takes no second copy", () => {
    expect(migrateReplayV2(sqlite, dir, silentLog, () => 2_000)).toBeUndefined();
    expect(fs.existsSync(path.join(dir, "pre-replay-v2-2000.sqlite"))).toBe(false);
  });

  it("an empty database needs no rollback copy", () => {
    const empty = tempDir();
    const opened = openDatabase(empty);
    expect(migrateReplayV2(opened.sqlite, empty, silentLog)).toEqual({ rows: 0, partsRewritten: 0, partsRemoved: 0 });
    expect(fs.readdirSync(empty).some(name => name.startsWith(REPLAY_V2_MIGRATION.COPY_PREFIX))).toBe(false);
    opened.sqlite.close();
  });

  it("copies expire after the response-retention window, not before; a zero window keeps them", () => {
    const copies = tempDir(), now = 100 * P.DAY_MS;
    for (const at of [now - 31 * P.DAY_MS, now - 30 * P.DAY_MS]) fs.writeFileSync(path.join(copies, `pre-replay-v2-${at}.sqlite`), "");
    fs.writeFileSync(path.join(copies, "pre-replay-v2-notatime.sqlite"), "");
    expect(pruneMigrationCopies(copies, 0, now)).toBe(0);
    expect(pruneMigrationCopies(copies, 30 * P.DAY_MS, now)).toBe(1);
    expect(fs.readdirSync(copies).sort()).toEqual([`pre-replay-v2-${now - 30 * P.DAY_MS}.sqlite`, "pre-replay-v2-notatime.sqlite"]);
  });

  it("the response pruner deletes expired copies with the window its worker applied", async () => {
    const copies = tempDir(), old = Date.now() - 2 * P.DAY_MS;
    fs.writeFileSync(path.join(copies, `pre-replay-v2-${old}.sqlite`), "");
    let reported!: () => void;
    const done = new Promise<void>(resolve => { reported = resolve; });
    const task: ResponsePruneTask = { result: Promise.resolve({ cursor: { ttlMs: P.DAY_MS, responses: null, conversations: null }, responses: 0, conversations: 0, scanned: 0, batches: 0 }), stopped: Promise.resolve(), cancel: () => undefined };
    const pruner = new ResponsePruner(path.join(copies, "hydrogen.db"), () => task);
    pruner.start(() => reported(), () => undefined);
    await done;
    pruner.close();
    expect(fs.readdirSync(copies)).toEqual([]);
  });
});

/** A local Anthropic upstream: one signed thinking block and one tool call, then a text answer. */
function fakeAnthropic(bodies: Record<string, unknown>[]): http.Server {
  return http.createServer((req, res) => {
    let raw = "";
    req.on("data", chunk => { raw += chunk; });
    req.on("end", () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      bodies.push(body);
      const first = !JSON.stringify(body.messages).includes("tool_result");
      const blocks = first
        ? [{ start: { type: "thinking", thinking: "" }, deltas: [{ type: "thinking_delta", thinking: P.THINKING }, { type: "signature_delta", signature: P.RAW_SIGNATURE }] },
           { start: { type: "tool_use", id: P.RAW_TOOL_ID, name: P.TOOL, input: {} }, deltas: [{ type: "input_json_delta", partial_json: '{"city":"Z"}' }] }]
        : [{ start: { type: "text", text: "" }, deltas: [{ type: "text_delta", text: P.ANSWER }] }];
      if (body.stream !== true) {
        const content = first
          ? [{ type: "thinking", thinking: P.THINKING, signature: P.RAW_SIGNATURE }, { type: "tool_use", id: P.RAW_TOOL_ID, name: P.TOOL, input: { city: "Z" } }]
          : [{ type: "text", text: P.ANSWER }];
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "msg_up", type: "message", role: "assistant", model: P.UPSTREAM_MODEL, content, stop_reason: first ? "tool_use" : "end_turn", usage: { input_tokens: 3, output_tokens: 5 } }));
        return;
      }
      const events: [string, unknown][] = [["message_start", { type: "message_start", message: { id: "msg_up", type: "message", role: "assistant", model: P.UPSTREAM_MODEL, content: [], usage: { input_tokens: 3, output_tokens: 0 } } }]];
      blocks.forEach((block, index) => {
        events.push(["content_block_start", { type: "content_block_start", index, content_block: block.start }]);
        for (const delta of block.deltas) events.push(["content_block_delta", { type: "content_block_delta", index, delta }]);
        events.push(["content_block_stop", { type: "content_block_stop", index }]);
      });
      events.push(["message_delta", { type: "message_delta", delta: { stop_reason: first ? "tool_use" : "end_turn" }, usage: { output_tokens: 5 } }], ["message_stop", { type: "message_stop" }]);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(""));
    });
  });
}

/** Booted instance with one Anthropic-backed service and one client key. */
async function instance(upstream: string): Promise<{ c: Container; app: FastifyInstance; key: string; dir: string }> {
  const dir = tempDir();
  Object.assign(process.env, { DATA_DIR: dir, PROXY_MASTER_KEY: P.MASTER_KEY, SESSION_SECRET: P.SESSION_SECRET, ADMIN_PASSWORD: P.ADMIN_PASSWORD, ALLOW_PRIVATE_UPSTREAMS: "true", NODE_ENV: "test" });
  const c = await boot({ log: silentLog });
  const model = c.models.create({ name: P.MODEL });
  const provider = c.providers.create({ name: P.PROVIDER, type: "anthropic", baseUrl: upstream, apiKey: "sk-c12-synthetic" });
  c.mappings.create({ modelId: model.id, providerId: provider.id, upstreamModel: P.UPSTREAM_MODEL });
  c.services.create({ name: P.SERVICE, definition: ServiceStepsSchema.parse({ steps: [{ model: P.MODEL, provider: P.PROVIDER }] }) });
  const key = c.tokens.create({ name: "c12" }).secret;
  return { c, app: await buildApp(c), key, dir };
}

/** The final Responses body of a buffered or streamed create. */
async function create(app: FastifyInstance, key: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await app.inject({ method: "POST", url: "/v1/responses", headers: { authorization: `Bearer ${key}` }, payload: { model: P.SERVICE, reasoning: { effort: "medium" }, ...body } });
  expect(res.statusCode).toBe(200);
  if (!body.stream) return res.json();
  const events = res.body.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)) as Record<string, unknown>);
  return events.find(event => event.type === "response.completed")!.response as Record<string, unknown>;
}

describe.each([false, true])("C12 stateful Responses (system, stream=%s)", stream => {
  const bodies: Record<string, unknown>[] = [];
  const server = fakeAnthropic(bodies);
  const tools = [{ type: "function", name: P.TOOL, parameters: { type: "object", properties: { city: { type: "string" } } } }];
  let ctx: Awaited<ReturnType<typeof instance>>;
  beforeAll(async () => {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    ctx = await instance(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  });
  afterAll(async () => { await ctx.app.close(); ctx.c.sqlite.close(); server.close(); });

  it("seals public output, stores bound history and continues natively by previous_response_id", async () => {
    const first = await create(ctx.app, ctx.key, { input: "weather?", stream, tools });
    const output = first.output as Record<string, unknown>[];
    const text = JSON.stringify(first);
    expect(text).not.toContain(P.RAW_SIGNATURE);
    expect(text).not.toContain(P.RAW_TOOL_ID);
    expect(text).not.toContain(P.UPSTREAM_MODEL);
    expect(output.some(item => item.type === "reasoning" && P.SEALED_PREFIX.test(String(item.encrypted_content)))).toBe(true);
    const call = output.find(item => item.type === "function_call")!;
    const stored = (ctx.c.sqlite.prepare("SELECT history_json AS h FROM stored_responses WHERE id = ?").get(first.id) as { h: string }).h;
    expect(stored).toContain(P.RAW_SIGNATURE);
    expect(stored).toContain(`"publicId":"${String(call.call_id)}","nativeId":"${P.RAW_TOOL_ID}"`);
    expect(call.call_id).toMatch(P.PUBLIC_CALL);
    const inputItems = await ctx.app.inject({ url: `/v1/responses/${String(first.id)}/input_items`, headers: { authorization: `Bearer ${ctx.key}` } });
    expect(inputItems.body).not.toContain(CONVERSATION_HISTORY.CANONICAL_FIELD);

    // Stateful continuation: only the new result, by its public handle.
    await create(ctx.app, ctx.key, { previous_response_id: first.id, stream, tools,
      input: [{ type: "function_call_output", call_id: call.call_id, output: P.TOOL_RESULT }] });
    const upstream = JSON.stringify(bodies.at(-1));
    expect(upstream.split(P.RAW_SIGNATURE).length - 1).toBe(1);
    expect(upstream).toContain(`"tool_use_id":"${P.RAW_TOOL_ID}"`);
    expect(upstream).not.toContain("hyc_");
  });

  it("conversation mode stores the bound turn once and continues natively; items expose no private bytes", async () => {
    const auth = { authorization: `Bearer ${ctx.key}` };
    const conversation = (await ctx.app.inject({ method: "POST", url: "/v1/conversations", headers: auth, payload: {} })).json() as { id: string };
    const first = await create(ctx.app, ctx.key, { conversation: conversation.id, input: "weather?", stream, tools });
    const call = (first.output as Record<string, unknown>[]).find(item => item.type === "function_call")!;
    const items = await ctx.app.inject({ url: `/v1/conversations/${conversation.id}/items`, headers: auth });
    expect(items.body).not.toContain(P.RAW_SIGNATURE);
    expect(items.body).not.toContain(P.RAW_TOOL_ID);
    expect(items.body).not.toContain(CONVERSATION_HISTORY.CANONICAL_FIELD);
    await create(ctx.app, ctx.key, { conversation: conversation.id, stream, tools, input: [{ type: "function_call_output", call_id: call.call_id, output: P.TOOL_RESULT }] });
    const upstream = JSON.stringify(bodies.at(-1));
    expect(upstream.split(P.RAW_SIGNATURE).length - 1).toBe(1);
    expect(upstream).toContain(`"tool_use_id":"${P.RAW_TOOL_ID}"`);
  });
});

describe("C12 container and backup (ARCH §3, §9.2)", () => {
  let ctx: Awaited<ReturnType<typeof instance>>;
  beforeAll(async () => { ctx = await instance("https://api.anthropic.com"); });
  afterAll(async () => { await ctx.app.close(); ctx.c.sqlite.close(); });

  it("boot runs both replay migrations and shares one keyring with the catalog", () => {
    const marker = (key: string) => ctx.c.settings.get(key);
    expect(marker(REPLAY_V2_MIGRATION.MARKER_KEY)).toBe(REPLAY_V2_MIGRATION.MARKER_VALUE);
    expect(marker(REPLAY_PRESETS_MIGRATION.MARKER_KEY)).toBe(REPLAY_PRESETS_MIGRATION.MARKER_VALUE);
    const resolved = ctx.c.catalog.resolve(P.MODEL, P.PROVIDER);
    if (!resolved.ok) throw new Error("catalog did not resolve the probe pair");
    const provider = ctx.c.providers.list().find(row => row.name === P.PROVIDER)!;
    expect(resolved.target.producer?.provider).toBe(ctx.c.replay!.keyring.producerKey(provider.id, provider.baseUrl));
  });

  it("exports format v3; restores v2 and v3; refuses other versions before touching data", async () => {
    expect(BACKUP_VERSION).toBe(3);
    expect(READABLE_BACKUP_VERSIONS).toEqual([2, 3]);
    const pkg = await exportBackup(ctx.c.sqlite, ctx.c.config.masterKey, { passphrase: P.PASSPHRASE, includeLogs: true, includeImageCache: false, appVersion: "c12" });
    expect(pkg.version).toBe(3);
    await expect(restoreBackup(ctx.c.sqlite, ctx.c.config.masterKey, { ...pkg, version: 4 }, P.PASSPHRASE, silentLog)).rejects.toThrow(/unsupported backup version 4/);
    // Version 2 passes the version gate; this edited package then fails integrity, not the version check.
    await expect(restoreBackup(ctx.c.sqlite, ctx.c.config.masterKey, { ...pkg, version: 2 }, P.PASSPHRASE, silentLog)).rejects.toThrow(BackupError);
    await expect(restoreBackup(ctx.c.sqlite, ctx.c.config.masterKey, { ...pkg, version: 2 }, P.PASSPHRASE, silentLog)).rejects.not.toThrow(/unsupported/);
  });

  it("round-trips replay_policy and re-runs the history rewrite inside the restore", async () => {
    const provider = ctx.c.providers.list().find(row => row.name === P.PROVIDER)!;
    ctx.c.providers.update(provider.id, { replayPolicy: { foreignThinking: "drop" } });
    const token = ctx.c.tokens.list()[0]!;
    seedLegacy(ctx.c.sqlite, token.id, 1);
    const pkg = await exportBackup(ctx.c.sqlite, ctx.c.config.masterKey, { passphrase: P.PASSPHRASE, includeLogs: true, includeImageCache: false, appVersion: "c12" });
    expect(JSON.stringify(pkg.tables.stored_responses)).toContain("legacy-sig");
    await restoreBackup(ctx.c.sqlite, ctx.c.config.masterKey, pkg, P.PASSPHRASE, silentLog);
    const history = (ctx.c.sqlite.prepare("SELECT history_json AS h FROM stored_responses WHERE id = 'resp-0'").get() as { h: string }).h;
    expect(history).not.toContain("legacy-sig");
    expect(ctx.c.providers.list().find(row => row.name === P.PROVIDER)!.replayPolicy).toEqual({ foreignThinking: "drop" });
  });
});
