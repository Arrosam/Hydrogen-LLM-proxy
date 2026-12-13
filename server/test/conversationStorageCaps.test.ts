/**
 * Storage ceilings on conversations.
 *
 * Black-box regression suite. The conversation state routes are exempt from
 * request quotas, so without ceilings one API key could create conversations,
 * and grow each of them, without end. Two bounds close that:
 *  - a key may hold only MAX_CONVERSATIONS_PER_KEY conversations (429 beyond),
 *  - a conversation's stored item bytes plus the JSON size of newly supplied
 *    items may not exceed MAX_HISTORY_CONTEXT_BYTES (413 beyond), on creation
 *    and on append; a refused append stores nothing.
 *
 * Temporary databases and synthetic keys only; HTTP goes through app.inject().
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "../src/core/format";
import { openDatabase, type OpenedDatabase } from "../src/db";
import { TokenRepo } from "../src/persistence/tokenRepo";
import { ServiceRepo } from "../src/persistence/serviceRepo";
import { HostedToolRepo } from "../src/persistence/hostedToolRepo";
import { MAX_CONVERSATIONS_PER_KEY, ResponseRepo, ResponseStateError, type WireItem } from "../src/persistence/responseRepo";
import { MAX_HISTORY_CONTEXT_BYTES } from "../src/persistence/conversationHistory";
import { ResponsesController } from "../src/transport/responsesController";
import type { ProxyDeps } from "../src/transport/deps";

/** Every literal the suite relies on, named once. */
const C = {
  tmpPrefix: "hydrogen-conversation-caps-",
  masterKeyBytes: 32,
  masterKeyFill: 6,
  keyNames: { first: "first-key", second: "second-key" },
  expected: { conversationsPerKey: 1000, contextBytes: 25 * 1024 * 1024 },
  status: { ok: 200, tooMany: 429, tooLarge: 413 },
  routes: { conversations: "/v1/conversations" },
  /** Mirrors the production app's request body limit (server/src/app.ts). */
  httpBodyLimit: 25 * 1024 * 1024,
  fill: "x",
  smallText: "hello",
  /** A stored first item, small next to the ceiling. */
  seedBytes: 1024 * 1024,
  /** Just over half the ceiling: one fits, two do not. */
  overHalfBytes: 13 * 1024 * 1024,
  /** A third of the ceiling rounded up: two fit, three do not. */
  overThirdBytes: 9 * 1024 * 1024,
  /** JSON.stringify of a one-item array adds `[` and `]`. */
  arrayOverhead: 2,
  pageLimit: 100,
  timeoutMs: 60_000,
} as const;

type IssuedKey = ReturnType<TokenRepo["create"]>;

let opened: OpenedDatabase, dir: string, repo: ResponseRepo, tokens: TokenRepo;
let first: IssuedKey, second: IssuedKey;
let itemSeq = 0;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), C.tmpPrefix));
  opened = openDatabase(dir);
  tokens = new TokenRepo(opened.db, Buffer.alloc(C.masterKeyBytes, C.masterKeyFill));
  first = tokens.create({ name: C.keyNames.first });
  second = tokens.create({ name: C.keyNames.second });
  repo = new ResponseRepo(opened.db, () => 0);
});

afterEach(() => {
  opened.sqlite.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const message = (text: string, id = `item_${++itemSeq}`): WireItem => ({ id, type: "message", role: "user", content: text });
/** A message item whose own JSON is exactly `bytes` long (ASCII, so chars = bytes). */
function itemOfJsonBytes(bytes: number): WireItem {
  const empty = message("");
  return { ...empty, content: C.fill.repeat(bytes - Buffer.byteLength(JSON.stringify(empty))) };
}
/** One item such that JSON.stringify([item]) is exactly `bytes` long. */
const itemsOfJsonBytes = (bytes: number): WireItem[] => [itemOfJsonBytes(bytes - C.arrayOverhead)];
const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

const held = (key: IssuedKey): number =>
  (opened.sqlite.prepare("SELECT count(*) AS n FROM response_conversations WHERE token_id = ?").get(key.token.id) as { n: number }).n;
/** Create `count` empty conversations for `key`, returning their ids. */
const fill = (key: IssuedKey, count: number): string[] =>
  Array.from({ length: count }, () => repo.createConversation(key.token.id, {}).id);
const storedItems = (id: string, key: IssuedKey): WireItem[] => repo.items(id, key.token.id, { order: "asc", limit: C.pageLimit }).data;

/** The ResponseStateError a call threw, or undefined if it returned. */
function stateErrorOf(call: () => unknown): ResponseStateError | undefined {
  try { call(); } catch (error) {
    expect(error).toBeInstanceOf(ResponseStateError);
    return error as ResponseStateError;
  }
  return undefined;
}

// Technique: Equivalence Partitioning on the documented constants.
describe("published ceilings", () => {
  it("are 1000 conversations per key and 25 MiB of context", () => {
    expect(MAX_CONVERSATIONS_PER_KEY).toBe(C.expected.conversationsPerKey);
    expect(MAX_HISTORY_CONTEXT_BYTES).toBe(C.expected.contextBytes);
  });
});

// Technique: Boundary Value Analysis on conversations held by one key
// (cap - 1 held -> the cap-th | cap held -> cap + 1).
describe("ResponseRepo: conversations per key", () => {
  it("with cap - 1 held, the conversation reaching the cap is created", () => {
    fill(first, MAX_CONVERSATIONS_PER_KEY - 1);
    expect(stateErrorOf(() => repo.createConversation(first.token.id, {}))).toBeUndefined();
    expect(held(first)).toBe(MAX_CONVERSATIONS_PER_KEY);
  }, C.timeoutMs);

  it("with the cap held, the next one is refused with 429 and nothing is stored", () => {
    fill(first, MAX_CONVERSATIONS_PER_KEY);
    const refused = stateErrorOf(() => repo.createConversation(first.token.id, {}, [message(C.smallText)]));
    expect(refused?.statusCode).toBe(C.status.tooMany);
    expect(refused?.message).toBeTruthy();
    expect(held(first)).toBe(MAX_CONVERSATIONS_PER_KEY);
    // Every further attempt is refused too, not only the first.
    expect(stateErrorOf(() => repo.createConversation(first.token.id, {}))?.statusCode).toBe(C.status.tooMany);
  }, C.timeoutMs);
});

// Technique: Decision Table.
//   key A held | key B held | request by | expected
//   cap        | 0          | B          | created
//   cap        | 0          | A          | 429
//   cap        | cap        | B          | 429 (its own share, counted independently)
describe("ResponseRepo: the cap is counted per key", () => {
  it("another key is unaffected by a saturated key, and has its own full share", () => {
    fill(first, MAX_CONVERSATIONS_PER_KEY);
    expect(stateErrorOf(() => repo.createConversation(first.token.id, {}))?.statusCode).toBe(C.status.tooMany);
    expect(stateErrorOf(() => repo.createConversation(second.token.id, {}))).toBeUndefined();
    fill(second, MAX_CONVERSATIONS_PER_KEY - 1);
    expect(stateErrorOf(() => repo.createConversation(second.token.id, {}))?.statusCode).toBe(C.status.tooMany);
    expect(held(second)).toBe(MAX_CONVERSATIONS_PER_KEY);
  }, C.timeoutMs);
});

// Technique: State Transition.
//   [cap held] --delete one--> [cap - 1 held] --create--> [cap held] --create--> 429
describe("ResponseRepo: deleting a conversation frees a slot", () => {
  it("at the cap, one deletion lets exactly one new conversation in", () => {
    const ids = fill(first, MAX_CONVERSATIONS_PER_KEY);
    expect(stateErrorOf(() => repo.createConversation(first.token.id, {}))?.statusCode).toBe(C.status.tooMany);
    repo.deleteConversation(ids[0], first.token.id);
    expect(stateErrorOf(() => repo.createConversation(first.token.id, {}))).toBeUndefined();
    expect(stateErrorOf(() => repo.createConversation(first.token.id, {}))?.statusCode).toBe(C.status.tooMany);
  }, C.timeoutMs);

  it("a deletion by another key frees nothing for the saturated key", () => {
    fill(first, MAX_CONVERSATIONS_PER_KEY);
    const [other] = fill(second, 1);
    repo.deleteConversation(other, second.token.id);
    expect(stateErrorOf(() => repo.createConversation(first.token.id, {}))?.statusCode).toBe(C.status.tooMany);
  }, C.timeoutMs);
});

// Technique: Boundary Value Analysis on the new items' JSON size at creation
// (limit - 1 | limit | limit + 1), stored bytes being 0.
describe("ResponseRepo: context bytes at creation", () => {
  it.each([MAX_HISTORY_CONTEXT_BYTES - 1, MAX_HISTORY_CONTEXT_BYTES])("items whose JSON is %i bytes are accepted", (bytes) => {
    const items = itemsOfJsonBytes(bytes);
    expect(jsonBytes(items)).toBe(bytes);
    const created = repo.createConversation(first.token.id, {}, items);
    expect(storedItems(created.id, first)).toHaveLength(1);
  }, C.timeoutMs);

  it("items one byte over the limit are refused with 413 and no conversation is created", () => {
    const items = itemsOfJsonBytes(MAX_HISTORY_CONTEXT_BYTES + 1);
    expect(jsonBytes(items)).toBe(MAX_HISTORY_CONTEXT_BYTES + 1);
    const refused = stateErrorOf(() => repo.createConversation(first.token.id, {}, items));
    expect(refused?.statusCode).toBe(C.status.tooLarge);
    expect(refused?.message).toBeTruthy();
    expect(held(first)).toBe(0);
  }, C.timeoutMs);

  it("the size is the sum over all supplied items, not the largest one", () => {
    const items = [itemOfJsonBytes(C.overHalfBytes), itemOfJsonBytes(C.overHalfBytes)];
    expect(stateErrorOf(() => repo.createConversation(first.token.id, {}, items))?.statusCode).toBe(C.status.tooLarge);
    expect(held(first)).toBe(0);
  }, C.timeoutMs);
});

// Technique: Boundary Value Analysis on stored bytes + new items' JSON size at append
// (limit | limit + 1), and State Transition for what a refusal leaves behind:
//   [seeded] --append too large--> 413, [seeded] unchanged --small append--> [seeded + 1]
describe("ResponseRepo: context bytes on append", () => {
  /** A conversation holding one item whose stored JSON is exactly `seedBytes`. */
  const seeded = (): { id: string; storedBytes: number } => {
    const seed = itemOfJsonBytes(C.seedBytes);
    return { id: repo.createConversation(first.token.id, {}, [seed]).id, storedBytes: jsonBytes(seed) };
  };

  it("an append that brings stored + new exactly to the limit is accepted", () => {
    const { id, storedBytes } = seeded();
    const items = itemsOfJsonBytes(MAX_HISTORY_CONTEXT_BYTES - storedBytes);
    expect(storedBytes + jsonBytes(items)).toBe(MAX_HISTORY_CONTEXT_BYTES);
    expect(repo.appendItems(id, first.token.id, items)).toHaveLength(1);
    expect(storedItems(id, first)).toHaveLength(2);
  }, C.timeoutMs);

  it("an append one byte over the limit is refused with 413, stores nothing and leaves the conversation usable", () => {
    const { id, storedBytes } = seeded();
    const before = storedItems(id, first);
    const revision = repo.conversation(id, first.token.id)!.revision;
    const items = itemsOfJsonBytes(MAX_HISTORY_CONTEXT_BYTES - storedBytes + 1);
    expect(storedBytes + jsonBytes(items)).toBe(MAX_HISTORY_CONTEXT_BYTES + 1);

    const refused = stateErrorOf(() => repo.appendItems(id, first.token.id, items));
    expect(refused?.statusCode).toBe(C.status.tooLarge);
    expect(storedItems(id, first)).toEqual(before);
    expect(repo.conversation(id, first.token.id)!.revision).toBe(revision);

    // Still usable: readable for replay, and a small append goes through.
    expect(repo.allItems(id, first.token.id)).toHaveLength(1);
    expect(repo.appendItems(id, first.token.id, [message(C.smallText)])).toHaveLength(1);
    expect(storedItems(id, first)).toHaveLength(2);
  }, C.timeoutMs);

  it("a refused multi-item append stores none of its items, not a prefix", () => {
    const { id } = seeded();
    const items = [message(C.smallText), itemOfJsonBytes(MAX_HISTORY_CONTEXT_BYTES)];
    expect(stateErrorOf(() => repo.appendItems(id, first.token.id, items))?.statusCode).toBe(C.status.tooLarge);
    expect(storedItems(id, first)).toHaveLength(1);
  }, C.timeoutMs);

  it("stored bytes accumulate across appends: the append that would cross the limit is the one refused", () => {
    const id = repo.createConversation(first.token.id, {}, [itemOfJsonBytes(C.overThirdBytes)]).id;
    expect(repo.appendItems(id, first.token.id, [itemOfJsonBytes(C.overThirdBytes)])).toHaveLength(1);
    expect(stateErrorOf(() => repo.appendItems(id, first.token.id, [itemOfJsonBytes(C.overThirdBytes)]))?.statusCode).toBe(C.status.tooLarge);
    expect(storedItems(id, first)).toHaveLength(2);
  }, C.timeoutMs);

  it("the limit is per conversation: a full one does not restrict another of the same key", () => {
    const full = repo.createConversation(first.token.id, {}, [itemOfJsonBytes(C.overHalfBytes)]).id;
    const other = repo.createConversation(first.token.id, {}).id;
    const items = [itemOfJsonBytes(C.overHalfBytes)];
    expect(stateErrorOf(() => repo.appendItems(full, first.token.id, items))?.statusCode).toBe(C.status.tooLarge);
    expect(repo.appendItems(other, first.token.id, items)).toHaveLength(1);
  }, C.timeoutMs);
});

// The same bounds through the public HTTP surface.
describe("HTTP: /v1/conversations", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    const masterKey = Buffer.alloc(C.masterKeyBytes, C.masterKeyFill);
    const deps = {
      tokens, services: new ServiceRepo(opened.db),
      logger: { capture: JSON.stringify, record: vi.fn() },
    } as unknown as ProxyDeps;
    app = Fastify({ bodyLimit: C.httpBodyLimit });
    new ResponsesController(deps, repo, new HostedToolRepo(opened.db, masterKey)).register(app);
    await app.ready();
  });
  afterEach(async () => { await app.close(); });

  const auth = (key: IssuedKey) => ({ authorization: `Bearer ${key.secret}` });
  const create = (key: IssuedKey, payload: Record<string, unknown> = {}) =>
    app.inject({ method: "POST", url: C.routes.conversations, headers: auth(key), payload });
  const append = (key: IssuedKey, id: string, items: WireItem[]) =>
    app.inject({ method: "POST", url: `${C.routes.conversations}/${id}/items`, headers: auth(key), payload: { items } });
  const listed = async (key: IssuedKey, id: string): Promise<WireItem[]> =>
    ((await app.inject({ url: `${C.routes.conversations}/${id}/items?limit=${C.pageLimit}`, headers: auth(key) })).json() as { data: WireItem[] }).data;
  const expectErrorBody = (res: { json: () => unknown }): void => {
    const body = res.json() as { error?: { message?: unknown } };
    expect(typeof body.error?.message).toBe("string");
    expect(body.error?.message).toBeTruthy();
  };

  // Technique: Boundary Value Analysis (the cap-th | cap + 1) + State Transition (delete frees a slot).
  it("POST /v1/conversations: the 1000th is created, the next is 429 with an error body, another key still succeeds, a DELETE frees a slot", async () => {
    const ids = fill(first, MAX_CONVERSATIONS_PER_KEY - 1);
    expect((await create(first)).statusCode).toBe(C.status.ok);

    const refused = await create(first);
    expect(refused.statusCode).toBe(C.status.tooMany);
    expectErrorBody(refused);
    expect(held(first)).toBe(MAX_CONVERSATIONS_PER_KEY);

    expect((await create(second)).statusCode).toBe(C.status.ok);

    const deleted = await app.inject({ method: "DELETE", url: `${C.routes.conversations}/${ids[0]}`, headers: auth(first) });
    expect(deleted.statusCode).toBe(C.status.ok);
    expect((await create(first)).statusCode).toBe(C.status.ok);
    expect((await create(first)).statusCode).toBe(C.status.tooMany);
  }, C.timeoutMs);

  // Technique: State Transition ([one large item] --second large append--> 413, unchanged --small append--> ok).
  it("POST /v1/conversations/:id/items: an append crossing 25 MiB is 413 with an error body, stores nothing, and the conversation stays usable", async () => {
    const created = await create(first, { items: [itemOfJsonBytes(C.overHalfBytes)] });
    expect(created.statusCode).toBe(C.status.ok);
    const { id } = created.json() as { id: string };

    const refused = await append(first, id, [itemOfJsonBytes(C.overHalfBytes)]);
    expect(refused.statusCode).toBe(C.status.tooLarge);
    expectErrorBody(refused);
    expect(await listed(first, id)).toHaveLength(1);

    expect((await append(first, id, [message(C.smallText)])).statusCode).toBe(C.status.ok);
    expect(await listed(first, id)).toHaveLength(2);
  }, C.timeoutMs);

  // Technique: Equivalence Partitioning (well under the limit) -- control for the two cases above.
  it("control: small conversations and appends are accepted", async () => {
    const created = await create(first, { items: [message(C.smallText)] });
    expect(created.statusCode).toBe(C.status.ok);
    const { id } = created.json() as { id: string };
    expect((await append(first, id, [message(C.smallText)])).statusCode).toBe(C.status.ok);
    expect(await listed(first, id)).toHaveLength(2);
  });
});
