/**
 * Charging for output the upstream never priced.
 *
 * Black-box regression suite. A stream's exact token counts arrive in its last
 * frame, so a client that hung up just before that frame -- or a model round
 * interrupted before it -- used to be charged nothing. The estimate functions
 * supply a number for that case, and nothing here may ever replace a count the
 * upstream actually reported.
 *
 * Unit groups cover the three pure functions and `addUsage`; the integration
 * groups drive the real chat-completions streaming route (real Fastify server
 * on loopback, temporary database, fake transport) and `runHostedTools` (fake
 * executor). Synthetic keys only; no upstream network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { PassThrough, Readable } from "node:stream";
import "../src/core/format";
import { estimateRequestTokens, estimateTextTokens, settleUsage } from "../src/core/ir/usageEstimate";
import { addUsage, type Usage } from "../src/core/ir/usage";
import type { StreamEvent } from "../src/core/ir/stream";
import type { Request } from "../src/core/ir/request";
import { buildRequest, buildResponse } from "../src/core/format/registry";
import type { Family } from "../src/core/format/family";
import type { Catalog } from "../src/catalog/catalog";
import type { Transport } from "../src/core/upstream/transport";
import { openDatabase, type OpenedDatabase } from "../src/db";
import { TokenRepo } from "../src/persistence/tokenRepo";
import { ServiceRepo } from "../src/persistence/serviceRepo";
import { ServiceFactory } from "../src/execution/serviceFactory";
import { HostedRunError, runHostedTools } from "../src/execution/hostedToolLoop";
import { HttpToolSchema } from "../src/execution/toolHttp";
import { ProxyController } from "../src/transport/proxyController";
import type { ProxyDeps } from "../src/transport/deps";
import { ActiveRequestRegistry } from "../src/observability/activeRequests";
import { UsageMeter } from "../src/observability/usageMeter";
import type { LogParams } from "../src/observability/requestLogger";

/** Every literal the suite relies on, named once. */
const U = {
  bytesPerToken: 4,
  /** A string at least this long that looks like base64 is charged flat. */
  binaryMinChars: 1024,
  /** Only this many leading chars decide whether it looks like base64. */
  binaryProbeChars: 256,
  binaryTokens: 1024,
  base64Char: "A",
  base64UrlChars: "-_",
  base64StdChars: "+/",
  padding: "==",
  dataPrefix: "data:image/png;base64,",
  nonBase64: [" ", ".", "\n", "中", ":"] as const,
  ascii: "a",
  twoByte: "é",
  threeByte: "中",
  fourByte: "😀",
  huge: 100_000,
  deepLevels: 200_000,
  promptEstimate: 11,
  output: "twelve bytes",
  reported: { promptTokens: 7, completionTokens: 9 },
} as const;

const repeat = (text: string, count: number): string => text.repeat(count);
const tokensOfBytes = (bytes: number): number => Math.ceil(bytes / U.bytesPerToken);

// Technique: Boundary Value Analysis on the UTF-8 byte count around multiples of
// four, and Equivalence Partitioning on character width (1 | 2 | 3 | 4 bytes).
describe("estimateTextTokens: ceil(UTF-8 bytes / 4)", () => {
  it.each([[0, 0], [1, 1], [3, 1], [4, 1], [5, 2], [8, 2], [9, 3]])("%i ASCII bytes -> %i tokens", (bytes, tokens) => {
    expect(estimateTextTokens(repeat(U.ascii, bytes))).toBe(tokens);
  });

  it.each([
    ["one 2-byte char", U.twoByte, 1, 1],
    ["three 2-byte chars (6 bytes)", U.twoByte, 3, 2],
    ["one 3-byte char", U.threeByte, 1, 1],
    ["two 3-byte chars (6 bytes)", U.threeByte, 2, 2],
    ["four 3-byte chars (12 bytes)", U.threeByte, 4, 3],
    ["one 4-byte char", U.fourByte, 1, 1],
    ["two 4-byte chars (8 bytes)", U.fourByte, 2, 2],
  ])("%s counts bytes, not characters", (_label, char, count, tokens) => {
    expect(estimateTextTokens(repeat(char, count))).toBe(tokens);
  });

  it("long ordinary prose is not treated as binary", () => {
    const prose = repeat("lorem ipsum dolor ", U.huge / 10);
    expect(estimateTextTokens(prose)).toBe(tokensOfBytes(prose.length));
  });
});

// Technique: Boundary Value Analysis on the length threshold (1023 | 1024 | 1025)
// and on the probe window (offending char at index 255 | 256).
describe("estimateTextTokens: inline base64 is charged flat", () => {
  it("1023 base64 chars are still priced by bytes", () => {
    expect(estimateTextTokens(repeat(U.base64Char, U.binaryMinChars - 1))).toBe(tokensOfBytes(U.binaryMinChars - 1));
  });

  it.each([U.binaryMinChars, U.binaryMinChars + 1, U.huge])("%i base64 chars count as a flat 1024 tokens", (length) => {
    expect(estimateTextTokens(repeat(U.base64Char, length))).toBe(U.binaryTokens);
  });

  it("a non-base64 char at the last probed position (index 255) makes it text", () => {
    const text = repeat(U.base64Char, U.binaryProbeChars - 1) + U.nonBase64[0] + repeat(U.base64Char, U.huge);
    expect(estimateTextTokens(text)).toBe(tokensOfBytes(text.length));
  });

  it("a non-base64 char just past the probe (index 256) does not: still flat", () => {
    const text = repeat(U.base64Char, U.binaryProbeChars) + U.nonBase64[0] + repeat(U.base64Char, U.huge);
    expect(estimateTextTokens(text)).toBe(U.binaryTokens);
  });
});

// Technique: Decision Table.
//   length >= 1024 | first 256 chars base64-like | data: prefix | expected
//   no             | yes                         | -            | bytes / 4
//   yes            | yes (standard alphabet)     | no           | flat 1024
//   yes            | yes (url-safe alphabet)     | no           | flat 1024
//   yes            | yes (with = padding)        | no           | flat 1024
//   yes            | yes                         | yes          | flat 1024
//   no             | yes                         | yes          | bytes / 4
//   yes            | no (each non-base64 class)  | no           | bytes / 4
describe("estimateTextTokens: what counts as base64", () => {
  it.each([
    ["standard alphabet", U.base64StdChars],
    ["url-safe alphabet", U.base64UrlChars],
    ["padding", U.padding],
  ])("%s characters keep a long string binary", (_label, chars) => {
    expect(estimateTextTokens(chars + repeat(U.base64Char, U.binaryMinChars))).toBe(U.binaryTokens);
  });

  it("a data: URL prefix before long base64 is still flat", () => {
    expect(estimateTextTokens(U.dataPrefix + repeat(U.base64Char, U.huge))).toBe(U.binaryTokens);
  });

  it("a data: URL shorter than 1024 chars in total is priced by bytes", () => {
    const text = U.dataPrefix + repeat(U.base64Char, U.binaryMinChars - U.dataPrefix.length - 1);
    expect(text.length).toBe(U.binaryMinChars - 1);
    expect(estimateTextTokens(text)).toBe(tokensOfBytes(text.length));
  });

  it("a data: URL reaching exactly 1024 chars in total is flat", () => {
    const text = U.dataPrefix + repeat(U.base64Char, U.binaryMinChars - U.dataPrefix.length);
    expect(estimateTextTokens(text)).toBe(U.binaryTokens);
  });

  it.each(U.nonBase64)("a leading %j makes a long string text, priced by bytes", (char) => {
    const text = char + repeat(U.base64Char, U.huge);
    expect(estimateTextTokens(text)).toBe(tokensOfBytes(Buffer.byteLength(text)));
  });
});

// Technique: Equivalence Partitioning on the value kinds a JSON body can hold
// (string | number | boolean | null | array | object | key), plus Boundary Value
// Analysis on nesting depth (flat | very deep).
describe("estimateRequestTokens: every string value, anywhere", () => {
  it.each([
    ["a bare string", repeat(U.ascii, 8), 2],
    ["an empty string", "", 0],
    ["a number", 123456789, 0],
    ["a boolean", true, 0],
    ["null", null, 0],
    ["undefined", undefined, 0],
    ["an empty object", {}, 0],
    ["an empty array", [], 0],
  ])("%s", (_label, body, tokens) => {
    expect(estimateRequestTokens(body)).toBe(tokens);
  });

  it("keys are not counted, only values", () => {
    expect(estimateRequestTokens({ [repeat(U.ascii, U.huge)]: 1, [repeat(U.threeByte, 50)]: null })).toBe(0);
    expect(estimateRequestTokens({ [repeat(U.ascii, U.huge)]: repeat(U.ascii, 4) })).toBe(1);
  });

  it("non-string leaves count zero next to strings", () => {
    expect(estimateRequestTokens({ temperature: 0.7, stream: true, stop: null, max_tokens: 4096, model: repeat(U.ascii, 4) })).toBe(1);
  });

  it("sums each string separately (rounding per string, not over the concatenation)", () => {
    // Two 1-byte strings are 1 token each; concatenated they would be 1 in total.
    expect(estimateRequestTokens([U.ascii, U.ascii])).toBe(2);
    expect(estimateRequestTokens({ a: U.ascii, b: [U.ascii, { c: U.ascii }] })).toBe(3);
  });

  it("walks a realistic chat body: nested arrays and objects", () => {
    const body = {
      model: "up-model",
      messages: [
        { role: "system", content: "You are terse." },
        { role: "user", content: [{ type: "text", text: "What is the weather?" }, { type: "image_url", image_url: { url: U.dataPrefix + repeat(U.base64Char, U.huge) } }] },
      ],
      tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object", properties: { count: { type: "integer" } } } } }],
    };
    const strings = ["up-model", "system", "You are terse.", "user", "text", "What is the weather?", "image_url", U.dataPrefix + repeat(U.base64Char, U.huge), "function", "lookup", "object", "integer"];
    expect(estimateRequestTokens(body)).toBe(strings.reduce((sum, text) => sum + estimateTextTokens(text), 0));
  });

  it("an inline base64 attachment is charged flat inside a body, not by its size", () => {
    expect(estimateRequestTokens({ data: repeat(U.base64Char, U.huge) })).toBe(U.binaryTokens);
  });

  it.each(["object", "array"] as const)("does not overflow the stack on a very deep %s nesting", (kind) => {
    let body: unknown = repeat(U.ascii, 8);
    for (let level = 0; level < U.deepLevels; level++) body = kind === "object" ? { next: body } : [body];
    expect(estimateRequestTokens(body)).toBe(2);
  });
});

// Technique: Decision Table.
//   reported   | incomplete | output | prompt > 0 | completion > 0 | expected
//   yes        | no         | any    | any        | any            | reported, unchanged
//   none       | -          | empty  | -          | -              | zero, incomplete, nothing estimated
//   yes        | yes        | empty  | any        | any            | reported, nothing estimated
//   none       | -          | text   | -          | -              | prompt = estimate, completion = est(output), estimated
//   yes        | yes        | text   | yes        | no             | prompt kept, completion estimated
//   yes        | yes        | text   | no         | yes            | prompt estimated, completion kept
//   yes        | yes        | text   | yes        | yes            | reported, unchanged, not estimated
//   yes        | yes        | text   | no         | no             | both estimated
describe("settleUsage", () => {
  const outputTokens = estimateTextTokens(U.output);
  const incompleteUsage = (promptTokens: number, completionTokens: number): Usage =>
    ({ promptTokens, completionTokens, totalTokens: promptTokens + completionTokens, incomplete: true });

  it.each([
    ["with output", U.output],
    ["without output", ""],
  ])("a complete reported usage is returned unchanged (%s)", (_label, output) => {
    const reported: Usage = { ...U.reported, totalTokens: U.reported.promptTokens + U.reported.completionTokens };
    const settled = settleUsage(reported, U.promptEstimate, output);
    expect(settled).toBe(reported);
    expect(settled).toEqual({ ...U.reported, totalTokens: U.reported.promptTokens + U.reported.completionTokens });
  });

  it("a complete reported usage of all zeros is still trusted over an estimate", () => {
    const reported: Usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    expect(settleUsage(reported, U.promptEstimate, U.output)).toEqual({ promptTokens: 0, completionTokens: 0, totalTokens: 0 });
  });

  it("nothing reported and no output: zero, incomplete, nothing estimated", () => {
    expect(settleUsage(undefined, U.promptEstimate, "")).toEqual({ promptTokens: 0, completionTokens: 0, totalTokens: 0, incomplete: true });
  });

  it("an incomplete reported usage with no output is returned with nothing estimated", () => {
    const settled = settleUsage(incompleteUsage(U.reported.promptTokens, 0), U.promptEstimate, "");
    expect(settled).toEqual(incompleteUsage(U.reported.promptTokens, 0));
    expect(settled.estimated).toBeUndefined();
  });

  it("nothing reported but output observed: both counters are estimated", () => {
    expect(settleUsage(undefined, U.promptEstimate, U.output)).toEqual({
      promptTokens: U.promptEstimate, completionTokens: outputTokens, totalTokens: U.promptEstimate + outputTokens, incomplete: true, estimated: true,
    });
  });

  it("an incomplete usage of zeros with output: both counters are estimated", () => {
    expect(settleUsage(incompleteUsage(0, 0), U.promptEstimate, U.output)).toEqual({
      promptTokens: U.promptEstimate, completionTokens: outputTokens, totalTokens: U.promptEstimate + outputTokens, incomplete: true, estimated: true,
    });
  });

  it("a reported prompt count is kept; only the missing completion is estimated", () => {
    expect(settleUsage(incompleteUsage(U.reported.promptTokens, 0), U.promptEstimate, U.output)).toEqual({
      promptTokens: U.reported.promptTokens, completionTokens: outputTokens, totalTokens: U.reported.promptTokens + outputTokens, incomplete: true, estimated: true,
    });
  });

  it("a reported completion count is kept; only the missing prompt is estimated", () => {
    expect(settleUsage(incompleteUsage(0, U.reported.completionTokens), U.promptEstimate, U.output)).toEqual({
      promptTokens: U.promptEstimate, completionTokens: U.reported.completionTokens, totalTokens: U.promptEstimate + U.reported.completionTokens, incomplete: true, estimated: true,
    });
  });

  it("an incomplete usage with both counters reported is returned unchanged and not marked estimated", () => {
    const reported = incompleteUsage(U.reported.promptTokens, U.reported.completionTokens);
    const settled = settleUsage(reported, U.promptEstimate, U.output);
    expect(settled).toEqual(incompleteUsage(U.reported.promptTokens, U.reported.completionTokens));
    expect(settled.estimated).toBeUndefined();
  });

  // Technique: Boundary Value Analysis on a reported counter (0 | 1).
  it("a counter of exactly 1 counts as reported and is kept", () => {
    expect(settleUsage(incompleteUsage(1, 0), U.promptEstimate, U.output).promptTokens).toBe(1);
    expect(settleUsage(incompleteUsage(0, 1), U.promptEstimate, U.output).completionTokens).toBe(1);
  });

  it("detail counters the upstream reported survive estimation", () => {
    const settled = settleUsage({ ...incompleteUsage(U.reported.promptTokens, 0), cachedInputTokens: 3, cacheCreationInputTokens: 2 }, U.promptEstimate, U.output);
    expect(settled).toMatchObject({ cachedInputTokens: 3, cacheCreationInputTokens: 2, promptTokens: U.reported.promptTokens, estimated: true });
  });

  it("does not mutate the usage it was given", () => {
    const reported = incompleteUsage(0, 0);
    settleUsage(reported, U.promptEstimate, U.output);
    expect(reported).toEqual(incompleteUsage(0, 0));
  });

  it("a zero prompt estimate still charges the observed output", () => {
    expect(settleUsage(undefined, 0, U.output)).toEqual({ promptTokens: 0, completionTokens: outputTokens, totalTokens: outputTokens, incomplete: true, estimated: true });
  });
});

// Technique: Decision Table (truth table) on the two operands' `estimated` flag.
describe("addUsage propagates `estimated`", () => {
  const usage = (estimated?: boolean): Usage => ({ promptTokens: 1, completionTokens: 2, totalTokens: 3, ...(estimated ? { estimated } : {}) });
  it.each([
    [false, false, false],
    [true, false, true],
    [false, true, true],
    [true, true, true],
  ])("left estimated=%s, right estimated=%s -> sum estimated=%s", (left, right, expected) => {
    const sum = addUsage(usage(left), usage(right));
    expect(sum.totalTokens).toBe(6);
    if (expected) expect(sum.estimated).toBe(true);
    else expect("estimated" in sum).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Integration: the chat-completions streaming route
// ---------------------------------------------------------------------------

/** Literals of the proxy integration harness. */
const P = {
  tmpPrefix: "hydrogen-usage-estimate-",
  masterKeyBytes: 32,
  masterKeyFill: 5,
  keyName: "metered-key",
  service: { name: "svc", timeoutMs: 30_000, model: "m", provider: "p" },
  route: "/v1/chat/completions",
  host: "127.0.0.1",
  prompt: "please write a long answer",
  answer: "hello world this is a test",
  filler: " and more",
  reportedUsage: { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 },
  status: { ok: 200, disconnected: 499, badGateway: 502 },
  pumpEveryMs: 20,
  waitTimeoutMs: 5_000,
  factoryLogMaxChars: 10_000,
} as const;

const sse = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;
const FRAMES = {
  role: sse({ id: "c", model: "up", choices: [{ delta: { role: "assistant" } }] }),
  content: (text: string) => sse({ choices: [{ delta: { content: text } }] }),
  finish: sse({ choices: [{ delta: {}, finish_reason: "stop" }], usage: P.reportedUsage }),
  done: "data: [DONE]\n\n",
};

const fakeCatalog = {
  resolve: (model: string, provider: string) => ({ ok: true, target: {
    family: "openai_completion" as Family, upstreamModel: `up-${model}`, url: "http://upstream.invalid", headers: {}, modelName: model, providerName: provider, upstream: {},
  } }),
  exists: () => true,
} as unknown as Catalog;

class CapturingLogger {
  entries: LogParams[] = [];
  record(entry: LogParams): void { this.entries.push(entry); }
  capture(value: unknown): string { return JSON.stringify(value ?? null) ?? "null"; }
  amendDeliveryFailure(): void { /* not under test */ }
}

interface ProxyHarness {
  app: FastifyInstance; port: number; logger: CapturingLogger; secret: string;
  /** The body the fake upstream is currently streaming. */
  upstream: () => PassThrough;
  usedTokens: () => number; usedRequests: () => number;
  close: () => Promise<void>;
}

async function bootProxy(): Promise<ProxyHarness> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), P.tmpPrefix));
  const db: OpenedDatabase = openDatabase(dir);
  const tokens = new TokenRepo(db.db, Buffer.alloc(P.masterKeyBytes, P.masterKeyFill));
  const key = tokens.create({ name: P.keyName });
  const services = new ServiceRepo(db.db);
  services.create({ name: P.service.name, definition: { timeoutMs: P.service.timeoutMs, steps: [{ model: P.service.model, provider: P.service.provider }] } });
  let body = new PassThrough();
  const transport = {
    postStream: async () => { body = new PassThrough(); return { status: P.status.ok, headers: {}, body }; },
    postJson: async () => ({ status: P.status.ok, headers: {}, json: {}, text: "" }),
    getJson: async () => ({ status: P.status.ok, headers: {}, json: {}, text: "" }),
  } as unknown as Transport;
  const activeRequests = new ActiveRequestRegistry();
  const logger = new CapturingLogger();
  const factory = new ServiceFactory(services, { catalog: fakeCatalog, transport, progress: activeRequests }, P.factoryLogMaxChars);
  const deps = { services, factory, tokens, catalog: fakeCatalog, transport, logger, usage: new UsageMeter(tokens), activeRequests } as unknown as ProxyDeps;
  const app = Fastify({ logger: false });
  new ProxyController(deps).register(app);
  await app.listen({ port: 0, host: P.host });
  return {
    app, logger, secret: key.secret, port: (app.server.address() as AddressInfo).port,
    upstream: () => body,
    usedTokens: () => tokens.get(key.token.id)!.usedTokens,
    usedRequests: () => tokens.get(key.token.id)!.usedRequests,
    close: async () => {
      if (!body.destroyed) body.destroy();
      await app.close();
      db.sqlite.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

interface ClientCall { received: () => string; ended: Promise<void>; hangUp: () => void }

/** Open a streaming chat-completions call over a real socket. */
function openStream(h: ProxyHarness): ClientCall {
  const payload = Buffer.from(JSON.stringify({ model: P.service.name, stream: true, messages: [{ role: "user", content: P.prompt }] }));
  let text = "";
  let finish: () => void;
  const ended = new Promise<void>((resolve) => { finish = resolve; });
  const req = http.request(
    { host: P.host, port: h.port, method: "POST", path: P.route,
      headers: { "content-type": "application/json", authorization: `Bearer ${h.secret}`, "content-length": String(payload.length) } },
    (res) => {
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { text += chunk; });
      res.on("end", () => finish());
      res.on("error", () => finish());
    });
  req.on("error", () => finish());
  req.on("close", () => finish());
  req.end(payload);
  return { received: () => text, ended, hangUp: () => req.destroy() };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = (check: () => void): Promise<void> => vi.waitFor(check, { timeout: P.waitTimeoutMs });

/** Wait until the proxy has asked the fake upstream for a stream. */
async function upstreamOpened(h: ProxyHarness, before: PassThrough): Promise<PassThrough> {
  await waitFor(() => expect(h.upstream()).not.toBe(before));
  return h.upstream();
}

// Technique: Decision Table.
//   output relayed | final usage frame | client stays | charged                    | log usage
//   yes            | yes               | yes          | exactly the reported total | reported, not estimated
//   yes            | no (hung up)      | no           | > 0 (estimate)             | estimated + incomplete, 499
//   yes            | no (truncated)    | yes          | > 0 (estimate)             | estimated + incomplete
//   no             | no                | yes          | 0                          | not estimated
describe("integration: chat-completions streaming charges the key", () => {
  let h: ProxyHarness;
  beforeEach(async () => { h = await bootProxy(); });
  afterEach(async () => { await h.close(); });

  it("a stream that completes with a real usage frame is charged exactly the reported total", async () => {
    const before = h.upstream();
    const call = openStream(h);
    const upstream = await upstreamOpened(h, before);
    upstream.end(FRAMES.role + FRAMES.content(P.answer) + FRAMES.finish + FRAMES.done);
    await call.ended;
    await waitFor(() => expect(h.logger.entries).toHaveLength(1));

    expect(call.received()).toContain("[DONE]");
    const [entry] = h.logger.entries;
    expect(entry.httpStatus).toBe(P.status.ok);
    expect(entry.usage).toMatchObject({ promptTokens: P.reportedUsage.prompt_tokens, completionTokens: P.reportedUsage.completion_tokens, totalTokens: P.reportedUsage.total_tokens });
    expect(entry.usage?.estimated).toBeUndefined();
    expect(h.usedTokens()).toBe(P.reportedUsage.total_tokens);
    expect(h.usedRequests()).toBe(1);
  });

  it("a client that hangs up after receiving output, before the final usage frame, is charged a non-zero estimate", async () => {
    const before = h.upstream();
    const call = openStream(h);
    const upstream = await upstreamOpened(h, before);
    upstream.write(FRAMES.role + FRAMES.content(P.answer));
    await waitFor(() => expect(call.received()).toContain(P.answer));
    expect(h.usedTokens()).toBe(0);

    call.hangUp();
    await call.ended;
    // The upstream is still generating; it never gets to send its usage frame.
    const deadline = Date.now() + P.waitTimeoutMs;
    while (!h.logger.entries.length && Date.now() < deadline) {
      if (!upstream.destroyed && !upstream.writableEnded) upstream.write(FRAMES.content(P.filler));
      await sleep(P.pumpEveryMs);
    }

    expect(h.logger.entries).toHaveLength(1);
    const [entry] = h.logger.entries;
    expect(entry.httpStatus).toBe(P.status.disconnected);
    expect(entry.usage?.estimated).toBe(true);
    expect(entry.usage?.incomplete).toBe(true);
    expect(entry.usage?.totalTokens).toBeGreaterThan(0);
    // At least the output the client verifiably received is paid for.
    expect(entry.usage?.completionTokens).toBeGreaterThanOrEqual(estimateTextTokens(P.answer));
    expect(entry.usage?.promptTokens).toBeGreaterThanOrEqual(estimateTextTokens(P.prompt));
    expect(entry.usage?.totalTokens).toBe(entry.usage!.promptTokens + entry.usage!.completionTokens);
    // The security property: the key's meter actually moved, by what was logged.
    await waitFor(() => expect(h.usedTokens()).toBeGreaterThan(0));
    expect(h.usedTokens()).toBe(entry.usage?.totalTokens);
    expect(h.usedRequests()).toBe(1);
  });

  it("an upstream that is cut off after output, with no usage frame, is charged an estimate too", async () => {
    const before = h.upstream();
    const call = openStream(h);
    const upstream = await upstreamOpened(h, before);
    upstream.end(FRAMES.role + FRAMES.content(P.answer));
    await call.ended;
    await waitFor(() => expect(h.logger.entries).toHaveLength(1));

    const [entry] = h.logger.entries;
    expect(entry.httpStatus).not.toBe(P.status.ok);
    expect(entry.usage?.estimated).toBe(true);
    expect(entry.usage?.completionTokens).toBe(estimateTextTokens(P.answer));
    await waitFor(() => expect(h.usedTokens()).toBe(entry.usage?.totalTokens));
    expect(h.usedTokens()).toBeGreaterThan(0);
  });

  it("a stream that produced no output at all is charged nothing", async () => {
    const before = h.upstream();
    const call = openStream(h);
    const upstream = await upstreamOpened(h, before);
    upstream.end();
    await call.ended;
    await waitFor(() => expect(h.logger.entries).toHaveLength(1));

    const [entry] = h.logger.entries;
    expect(entry.httpStatus).toBe(P.status.badGateway);
    expect(entry.usage?.estimated).toBeUndefined();
    expect(entry.usage?.totalTokens ?? 0).toBe(0);
    expect(h.usedTokens()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Integration: runHostedTools
// ---------------------------------------------------------------------------

/** Literals of the hosted-loop fixture. */
const H = {
  family: "openai_responses" as const,
  session: "s",
  hostedCallId: "c1",
  /** The name the loop exposes the bound server tool under. */
  hostedToolName: "provider_server_side_lookup",
  start: { type: "start", id: "up", model: "up", created: 1 } as StreamEvent,
  text: "partial answer text",
  reasoning: "thinking it through",
  toolArgs: '{"count":3}',
  upstreamRequest: { model: "up", input: [{ role: "user", content: "lookup the weather" }] },
  partialUsage: { promptTokens: 7, completionTokens: 0, totalTokens: 7 },
  finalUsage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 },
  status: { cancelled: 499 },
  failure: "synthetic socket reset",
} as const;

const hostedTool = HttpToolSchema.parse({ name: "lookup", parameters: { type: "object", properties: { count: { type: "integer" } }, required: ["count"], additionalProperties: false }, url: "https://adapter.test/run", bodyTemplate: { count: "{{arguments.count}}" }, resultPath: "/result", serverTool: { name: "web_search" } });
const hostedRequest = buildRequest(H.family, { requestedService: "svc", messages: [{ role: "user", content: [{ type: "text", text: "lookup" }] }], tools: [{ name: "web_search", parameters: {}, raw: { family: H.family, value: { type: "web_search" } } }], params: {}, stream: false });
const adapterTransport = () => ({ postStream: vi.fn(async () => ({ status: 200, headers: {}, body: Readable.from(['{"result":{"answer":3}}']) })) });

type Round = () => AsyncGenerator<StreamEvent>;
/** An executor whose streaming rounds replay the given event scripts in order. */
function scriptedExecutor(rounds: Round[]) {
  const stream = vi.fn(async (_request: Request) => ({ attempts: 1, attemptPath: [], result: { ok: true as const, value: {
    family: H.family, modelName: "m", providerName: "p", upstreamModel: "up", upstreamRequest: structuredClone(H.upstreamRequest), dropReasoning: false,
    response: buildResponse(H.family, { id: "up", model: "up", created: 1, content: [], stopReason: "stop", usage: { ...H.finalUsage } }),
    events: rounds.shift()!(),
  } } }));
  return { stream, invoke: vi.fn(async () => { throw new Error("the streaming path must be used"); }) };
}

/** Run the loop on its streaming path and return the HostedRunError it threw. */
async function failureOf(rounds: Round[], signal?: AbortSignal): Promise<HostedRunError> {
  try {
    await runHostedTools(scriptedExecutor(rounds) as never, hostedRequest, [hostedTool], adapterTransport(), { sessionId: H.session, signal, onModelEvent: async () => undefined });
  } catch (error) {
    expect(error).toBeInstanceOf(HostedRunError);
    return error as HostedRunError;
  }
  throw new Error("expected the hosted run to fail");
}

const interrupted: StreamEvent = { type: "finish", stopReason: null, incomplete: true };
const promptEstimate = estimateRequestTokens(H.upstreamRequest);

// Technique: Decision Table.
//   output before the cut  | usage frame seen | how the round ends     | expected usage
//   text deltas            | none             | interrupted (no finish)| prompt + text estimate, estimated
//   text deltas            | none             | caller aborts          | same, status 499
//   text deltas            | none             | stream throws          | same
//   reasoning / tool args  | none             | interrupted            | > 0, estimated
//   text deltas            | partial (prompt) | interrupted            | reported prompt kept, completion estimated
//   none                   | none             | caller aborts          | 0, not estimated
//   none                   | none             | interrupted            | 0, not estimated
//   text deltas            | final            | completes              | exactly the reported usage
describe("integration: runHostedTools charges an interrupted streaming round", () => {
  it("interrupted after text deltas, before any usage/finish frame: usage is a non-zero estimate", async () => {
    const error = await failureOf([async function* () { yield H.start; yield { type: "text_delta", text: H.text }; yield interrupted; }]);
    expect(error.usage.totalTokens).toBeGreaterThan(0);
    expect(error.usage.estimated).toBe(true);
    expect(error.usage).toMatchObject({ promptTokens: promptEstimate, completionTokens: estimateTextTokens(H.text), totalTokens: promptEstimate + estimateTextTokens(H.text), incomplete: true });
    expect(error.calls.at(-1)?.usage).toMatchObject({ estimated: true, totalTokens: error.usage.totalTokens });
  });

  it("aborted by the caller after text deltas: 499 with a non-zero estimated usage", async () => {
    const abort = new AbortController();
    const error = await failureOf([async function* () {
      yield H.start; yield { type: "text_delta", text: H.text };
      abort.abort();
      yield { type: "text_delta", text: H.text };
    }], abort.signal);
    expect(error.statusCode).toBe(H.status.cancelled);
    expect(error.usage.totalTokens).toBeGreaterThan(0);
    expect(error.usage.estimated).toBe(true);
    expect(error.usage.completionTokens).toBeGreaterThanOrEqual(estimateTextTokens(H.text));
  });

  it("the stream failing mid-round after text deltas is charged the same way", async () => {
    const error = await failureOf([async function* () { yield H.start; yield { type: "text_delta", text: H.text }; throw new Error(H.failure); }]);
    expect(error.usage).toMatchObject({ estimated: true, completionTokens: estimateTextTokens(H.text) });
    expect(error.usage.totalTokens).toBeGreaterThan(0);
  });

  it.each([
    ["reasoning deltas", [{ type: "reasoning_start" }, { type: "reasoning_delta", text: H.reasoning }] as StreamEvent[], H.reasoning],
    ["tool-argument deltas", [{ type: "tool_start", index: 0, id: "t1", name: "local" }, { type: "tool_args_delta", index: 0, delta: H.toolArgs }] as StreamEvent[], H.toolArgs],
  ])("%s count as observed output", async (_label, events, output) => {
    const error = await failureOf([async function* () { yield H.start; yield* events; yield interrupted; }]);
    expect(error.usage.estimated).toBe(true);
    expect(error.usage.completionTokens).toBe(estimateTextTokens(output));
  });

  it("a partial usage snapshot is kept; only the missing completion count is estimated", async () => {
    const error = await failureOf([async function* () {
      yield H.start; yield { type: "usage", usage: { ...H.partialUsage } }; yield { type: "text_delta", text: H.text }; yield interrupted;
    }]);
    expect(error.usage).toMatchObject({ promptTokens: H.partialUsage.promptTokens, completionTokens: estimateTextTokens(H.text), totalTokens: H.partialUsage.promptTokens + estimateTextTokens(H.text), estimated: true });
  });

  it("aborted before any output: usage stays 0 and is not estimated", async () => {
    const abort = new AbortController();
    const error = await failureOf([async function* () {
      yield H.start;
      abort.abort();
      yield { type: "text_delta", text: H.text };
    }], abort.signal);
    expect(error.statusCode).toBe(H.status.cancelled);
    expect(error.usage.totalTokens).toBe(0);
    expect(error.usage.estimated).toBeUndefined();
  });

  it("interrupted before any output: usage stays 0 and is not estimated", async () => {
    const error = await failureOf([async function* () { yield H.start; yield interrupted; }]);
    expect(error.usage.totalTokens).toBe(0);
    expect(error.usage.estimated).toBeUndefined();
  });

  it("a round that completes with a usage frame is charged exactly what was reported", async () => {
    const e = scriptedExecutor([async function* () {
      yield H.start; yield { type: "text_delta", text: H.text }; yield { type: "finish", stopReason: "stop", usage: { ...H.finalUsage } };
    }]);
    const run = await runHostedTools(e as never, hostedRequest, [hostedTool], adapterTransport(), { sessionId: H.session, onModelEvent: async () => undefined });
    expect(run.value.response.usage).toMatchObject(H.finalUsage);
    expect(run.value.response.usage.estimated).toBeUndefined();
  });

  // Technique: State Transition.
  //   [round 1 complete, usage reported] --tool runs--> [round 2 streaming] --interrupted after text--> failed:
  //   the reported usage of round 1 and the estimate of round 2 are both charged.
  it("an earlier completed round's reported usage is added to a later interrupted round's estimate", async () => {
    const error = await failureOf([
      async function* () {
        yield H.start;
        yield { type: "tool_start", index: 0, id: H.hostedCallId, name: H.hostedToolName };
        yield { type: "tool_args_delta", index: 0, delta: H.toolArgs };
        yield { type: "tool_stop", index: 0 };
        yield { type: "finish", stopReason: "tool_use", usage: { ...H.finalUsage } };
      },
      async function* () { yield H.start; yield { type: "text_delta", text: H.text }; yield interrupted; },
    ]);
    expect(error.usage.estimated).toBe(true);
    expect(error.usage.totalTokens).toBe(H.finalUsage.totalTokens + promptEstimate + estimateTextTokens(H.text));
  });
});
