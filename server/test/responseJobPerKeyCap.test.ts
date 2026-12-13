/**
 * Responses job limit: per API key as well as global.
 *
 * Black-box regression suite. The controller bounds the number of concurrently
 * active response jobs. A global bound alone lets one API key occupy every
 * slot and starve all other callers, so a single key may hold only a share of
 * them: the request that would exceed the share is refused with 429 while
 * other keys can still start jobs, and a finished job gives its slot back.
 *
 * The controller is built over a temporary database with a fake executor whose
 * model call is held open per invocation, so `background: true` requests stay
 * active without holding any connection. No network, synthetic keys only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import "../src/core/format";
import { openDatabase, type OpenedDatabase } from "../src/db";
import { buildResponse } from "../src/core/format/registry";
import { fabricateStream } from "../src/core/ir/stream";
import type { Request } from "../src/core/ir/request";
import { TokenRepo } from "../src/persistence/tokenRepo";
import { ServiceRepo } from "../src/persistence/serviceRepo";
import { ResponseRepo } from "../src/persistence/responseRepo";
import { HostedToolRepo } from "../src/persistence/hostedToolRepo";
import { ServiceFactory } from "../src/execution/serviceFactory";
import { prepareServerTools } from "../src/execution/serverTools";
import type { InvokeOptions } from "../src/execution/modelService";
import type { Invocation } from "../src/execution/outcome";
import { ResponsesController } from "../src/transport/responsesController";
import { ProxyController } from "../src/transport/proxyController";
import type { ProxyDeps } from "../src/transport/deps";
import { ActiveRequestRegistry } from "../src/observability/activeRequests";
import { UsageMeter } from "../src/observability/usageMeter";

/** Every literal the suite relies on, named once. */
const J = {
  tmpPrefix: "hydrogen-job-per-key-cap-",
  masterKeyBytes: 32,
  masterKeyFill: 4,
  /** Active jobs one API key may hold. */
  perKeyCap: 8,
  /** Active jobs the whole controller may hold. */
  globalCap: 32,
  service: { name: "svc", timeoutMs: 1_000, model: "m", provider: "p" },
  upstream: { family: "openai_responses" as const, id: "upstream-id", model: "up", created: 1, text: "done" },
  usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 },
  route: "/v1/responses",
  input: "hello",
  keyNames: { first: "first-key", second: "second-key" },
  status: { ok: 200, tooMany: 429 },
  jobState: { completed: "completed" },
  waitTimeoutMs: 3_000,
} as const;

/** Keys needed to fill the global cap with every key exactly at its own cap. */
const KEYS_TO_FILL_GLOBAL = J.globalCap / J.perKeyCap;

type IssuedKey = ReturnType<TokenRepo["create"]>;

let db: OpenedDatabase, dir: string, app: FastifyInstance, tokens: TokenRepo;
let first: IssuedKey, second: IssuedKey;
/** One release function per model call currently held open. */
let held: Array<() => void>;
/** When false, model calls complete immediately. */
let holdOpen: boolean;

const background = (key: IssuedKey) =>
  app.inject({
    method: "POST",
    url: J.route,
    headers: { authorization: `Bearer ${key.secret}` },
    payload: { model: J.service.name, input: J.input, background: true, store: true },
  });

/** Start `count` background jobs for `key`, asserting each one is accepted. */
async function startAccepted(key: IssuedKey, count: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const res = await background(key);
    expect(res.statusCode).toBe(J.status.ok);
    ids.push((res.json() as { id: string }).id);
  }
  return ids;
}

/** Wait until `count` model calls are parked, i.e. that many jobs are truly running. */
const waitForHeld = (count: number) =>
  vi.waitFor(() => expect(held.length).toBe(count), { timeout: J.waitTimeoutMs });

const releaseOne = (): void => held.shift()?.();
const releaseAll = (): void => { holdOpen = false; while (held.length) releaseOne(); };

const statusOf = async (key: IssuedKey, id: string): Promise<string> =>
  ((await app.inject({ url: `${J.route}/${id}`, headers: { authorization: `Bearer ${key.secret}` } })).json() as { status: string }).status;

/** How many of the given jobs have reached the completed state. */
const completedAmong = async (key: IssuedKey, ids: string[]): Promise<number> =>
  (await Promise.all(ids.map((id) => statusOf(key, id)))).filter((status) => status === J.jobState.completed).length;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), J.tmpPrefix));
  db = openDatabase(dir);
  const masterKey = Buffer.alloc(J.masterKeyBytes, J.masterKeyFill);
  tokens = new TokenRepo(db.db, masterKey);
  first = tokens.create({ name: J.keyNames.first });
  second = tokens.create({ name: J.keyNames.second });
  const services = new ServiceRepo(db.db);
  const tools = new HostedToolRepo(db.db, masterKey);
  const repo = new ResponseRepo(db.db, () => 0, Date.now, masterKey);
  services.create({ name: J.service.name, definition: { timeoutMs: J.service.timeoutMs, steps: [{ model: J.service.model, provider: J.service.provider }] } });
  held = [];
  holdOpen = true;

  const invoke = async (request: Request, options: InvokeOptions = {}): Promise<Invocation> => {
    const serverTools = prepareServerTools(request, options.serverTools);
    if (holdOpen) await new Promise<void>((resolve) => { held.push(resolve); });
    return { attempts: 1, attemptPath: [], result: { ok: true, value: {
      family: J.upstream.family, providerName: J.service.provider, modelName: J.service.model, upstreamModel: J.upstream.model, upstreamRequest: {}, serverTools,
      response: buildResponse(J.upstream.family, { id: J.upstream.id, model: J.upstream.model, created: J.upstream.created, content: [{ type: "text", text: J.upstream.text }], stopReason: "stop", usage: { ...J.usage } }),
    } } };
  };
  const executor = {
    invoke: (request: Request, _overrides: unknown, options?: InvokeOptions) => invoke(request, options),
    prepareTools: (request: Request, _overrides: unknown, options?: InvokeOptions) => prepareServerTools(request, options?.serverTools),
    stream: async (request: Request, _overrides: unknown, options?: InvokeOptions) => {
      const inv = await invoke(request, options);
      if (!inv.result.ok) throw new Error("fixture");
      return { ...inv, result: { ok: true, value: { ...inv.result.value, dropReasoning: false, events: fabricateStream(inv.result.value.response.data(), Infinity) } } };
    },
  };
  const transport = { postStream: vi.fn() } as unknown as ProxyDeps["transport"];
  const captureFactory = new ServiceFactory(services, { catalog: {} as ProxyDeps["catalog"], transport }, J.service.timeoutMs, null, tools);
  const deps = {
    services, tokens, transport,
    factory: { forRow: () => ({ executor }), snapshot: captureFactory.snapshot.bind(captureFactory), fromSnapshot: () => ({ executor }) },
    logger: { capture: JSON.stringify, record: vi.fn() },
    usage: new UsageMeter(tokens),
    activeRequests: new ActiveRequestRegistry(),
  } as unknown as ProxyDeps;
  app = Fastify();
  const controller = new ResponsesController(deps, repo, tools);
  controller.register(app);
  new ProxyController(deps, controller).register(app);
});

afterEach(async () => {
  // Let every parked model call return so closing the app cannot hang on a job.
  releaseAll();
  await app.close();
  db.sqlite.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// Technique: Boundary Value Analysis on the per-key cap (cap - 1 | cap | cap + 1).
describe("per-key cap on active response jobs", () => {
  it("control: a background request is accepted and stays active while the model call is held", async () => {
    const [id] = await startAccepted(first, 1);
    await waitForHeld(1);
    expect(await statusOf(first, id)).not.toBe(J.jobState.completed);
  });

  it("with cap - 1 jobs active, the request reaching the cap is accepted", async () => {
    await startAccepted(first, J.perKeyCap - 1);
    expect((await background(first)).statusCode).toBe(J.status.ok);
    await waitForHeld(J.perKeyCap);
  });

  it("with the cap reached, the next request from the same key is refused with 429", async () => {
    await startAccepted(first, J.perKeyCap);
    const refused = await background(first);
    expect(refused.statusCode).toBe(J.status.tooMany);
    // The refused request started nothing: exactly the cap is running.
    await waitForHeld(J.perKeyCap);
  });

  it("every further request from the saturated key is refused, not only the first one", async () => {
    await startAccepted(first, J.perKeyCap);
    for (let i = 0; i < 2; i++) expect((await background(first)).statusCode).toBe(J.status.tooMany);
  });
});

// Technique: Decision Table.
//   key A active | key B active | global active | request by | expected
//   cap          | 0            | cap           | B          | accepted
//   cap          | 0            | cap           | A          | 429 (above)
//   cap          | cap - 1      | 2*cap - 1     | B          | accepted
//   cap          | cap          | 2*cap         | B          | 429
//   cap (x4 keys)| -            | global cap    | fresh key  | 429 (global bound)
describe("the cap is counted per key, and the global bound still holds", () => {
  it("a second key starts a job while the first key is at its cap", async () => {
    await startAccepted(first, J.perKeyCap);
    expect((await background(first)).statusCode).toBe(J.status.tooMany);
    expect((await background(second)).statusCode).toBe(J.status.ok);
    await waitForHeld(J.perKeyCap + 1);
  });

  it("the second key has its own full share and is then refused independently", async () => {
    await startAccepted(first, J.perKeyCap);
    await startAccepted(second, J.perKeyCap);
    expect((await background(second)).statusCode).toBe(J.status.tooMany);
    expect((await background(first)).statusCode).toBe(J.status.tooMany);
    await waitForHeld(J.perKeyCap * 2);
  });

  it("control: once the global bound is full, a key with no jobs of its own is refused too", async () => {
    const others = Array.from({ length: KEYS_TO_FILL_GLOBAL - 2 }, (_, i) => tokens.create({ name: `filler-key-${i}` }));
    for (const key of [first, second, ...others]) await startAccepted(key, J.perKeyCap);
    await waitForHeld(J.globalCap);
    const fresh = tokens.create({ name: "fresh-key" });
    expect((await background(fresh)).statusCode).toBe(J.status.tooMany);
  });
});

// Technique: State Transition.
//   [cap active] --one job completes--> [cap - 1 active] --new request--> accepted,
//   [cap active] again --new request--> 429; all complete --> a full share is free.
describe("a finished job frees capacity for its key", () => {
  it("at the cap, one job finishing lets exactly one new job in", async () => {
    const ids = await startAccepted(first, J.perKeyCap);
    await waitForHeld(J.perKeyCap);
    expect((await background(first)).statusCode).toBe(J.status.tooMany);

    releaseOne();
    await vi.waitFor(async () => expect(await completedAmong(first, ids)).toBe(1), { timeout: J.waitTimeoutMs });
    // The slot is returned when the job settles, which may trail the stored
    // status by a tick: retry until the request is let in.
    await vi.waitFor(async () => expect((await background(first)).statusCode).toBe(J.status.ok), { timeout: J.waitTimeoutMs });
    await waitForHeld(J.perKeyCap);

    expect((await background(first)).statusCode).toBe(J.status.tooMany);
  });

  it("after every job completes, the key can fill its whole share again", async () => {
    const ids = await startAccepted(first, J.perKeyCap);
    await waitForHeld(J.perKeyCap);
    while (held.length) releaseOne();
    await vi.waitFor(async () => expect(await completedAmong(first, ids)).toBe(J.perKeyCap), { timeout: J.waitTimeoutMs });

    await vi.waitFor(async () => expect((await background(first)).statusCode).toBe(J.status.ok), { timeout: J.waitTimeoutMs });
    await startAccepted(first, J.perKeyCap - 1);
    expect((await background(first)).statusCode).toBe(J.status.tooMany);
  });

  it("a job finishing for one key does not free capacity for another saturated key", async () => {
    await startAccepted(first, J.perKeyCap);
    await waitForHeld(J.perKeyCap);
    const secondIds = await startAccepted(second, J.perKeyCap);
    await waitForHeld(J.perKeyCap * 2);

    // Calls are parked in start order, so the most recent one belongs to `second`.
    held.pop()?.();
    await vi.waitFor(async () => expect(await completedAmong(second, secondIds)).toBe(1), { timeout: J.waitTimeoutMs });
    expect((await background(first)).statusCode).toBe(J.status.tooMany);
  });
});
