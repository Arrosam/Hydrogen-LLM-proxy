/**
 * C11 probes (Google ingress, ARCH §5.4, §6.2-§6.6, §7, §8). Written by the
 * C11 implementer (no separate-context test agent was available in this
 * session). Black-box through public entry points: a real Fastify app with the
 * proxy controller and the Google controller over fake catalog/upstream, plus
 * the pure error, fuzzy-URL, auth and log-redaction helpers.
 */
import { afterEach, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import { Readable } from "node:stream";
import "../src/core/format";
import { ProxyController, proxyReplay } from "../src/transport/proxyController";
import { GoogleController } from "../src/transport/googleController";
import type { ProxyDeps } from "../src/transport/deps";
import { ServiceFactory } from "../src/execution/serviceFactory";
import { ActiveRequestRegistry } from "../src/observability/activeRequests";
import { ReplayKeyring } from "../src/security/replayKeys";
import { presetReplayPolicy, resolveReplayPolicy } from "../src/core/context/policy";
import { buildErrorBody, buildErrorFrame, pingFrame } from "../src/core/proxy/errors";
import { fuzzyRewriteUrl } from "../src/transport/fuzzyUrl";
import { serializeForLog } from "../src/util/logPayload";
import { redactHeaders } from "../src/observability/redactor";
import { serializeRequest } from "../src/app";
import { ENVELOPE_MARKERS } from "../src/core/envelope/markers";
import type { Catalog } from "../src/catalog/catalog";
import type { Transport } from "../src/core/upstream/transport";
import type { Family } from "../src/core/format/family";
import type { ModelServiceRow, Token } from "../src/db/schema";
import type { ServiceSteps } from "../src/execution/definition";
import type { LogParams } from "../src/observability/requestLogger";

type Json = Record<string, any>;

const DATA = Object.freeze({
  MASTER: Buffer.alloc(32, 0x11),
  KEY: "hy-probe-client-key",
  SERVICE: "svc-google",
  CHAT_SERVICE: "svc-chat",
  /** Buffered (non-stream) probes use an Anthropic producer: see the report on
   * roundtrip.ts sendBuffered, which rejects every buffered Google upstream body. */
  BUFFERED_SERVICE: "svc-anthropic",
  ANTHROPIC_BASE: "https://anthropic.probe.example/v1",
  ANTHROPIC_MODEL: "claude-probe",
  GOOGLE_BASE: "https://gemini.probe.example/v1beta",
  CHAT_BASE: "https://chat.probe.example/v1",
  GOOGLE_MODEL: "gemini-3-pro-probe",
  RAW_SIGNATURE: "RAWGOOGLESIGPROBE0001",
  THOUGHT: "secret plan text",
  ANSWER: "visible answer",
  BODY_MODEL: "models/not-the-path-service",
  JSON_TYPE: "application/json",
  SSE_TYPE: "text/event-stream",
});

const g = (parts: Json[], extra: Json = {}): Json => ({ candidates: [{ content: { role: "model", parts }, index: 0, ...extra }],
  modelVersion: DATA.GOOGLE_MODEL, responseId: "resp-up" });
const usage = { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 };
const sse = (chunks: Json[]): string[] => chunks.map(c => `data: ${JSON.stringify(c)}\n\n`);
const thoughtThenAnswer = (): Json[] => [
  g([{ thought: true, text: DATA.THOUGHT, thoughtSignature: DATA.RAW_SIGNATURE }]),
  g([{ text: DATA.ANSWER }], { finishReason: "STOP" }),
].map((c, i, all) => i === all.length - 1 ? { ...c, usageMetadata: usage } : c);

/** A buffered Anthropic answer: signed thinking, then text. */
const buffered = (): Json => ({ id: "msg_up", type: "message", role: "assistant", model: DATA.ANTHROPIC_MODEL, stop_reason: "end_turn",
  content: [{ type: "thinking", thinking: DATA.THOUGHT, signature: DATA.RAW_SIGNATURE }, { type: "text", text: DATA.ANSWER }],
  usage: { input_tokens: 3, output_tokens: 2 } });

/** A buffered Google answer: a signed thought, then text. */
const googleBuffered = (): Json => ({ ...g([{ thought: true, text: DATA.THOUGHT, thoughtSignature: DATA.RAW_SIGNATURE }, { text: DATA.ANSWER }],
  { finishReason: "STOP" }), usageMetadata: usage });

interface Upstream { urls: string[]; bodies: Json[]; frames: string[]; count?: [number, Json]; google?: Json }

const keyring = new ReplayKeyring(DATA.MASTER);
const ROWS: Record<string, { id: number; baseUrl: string; family: Family }> = {
  google: { id: 41, baseUrl: DATA.GOOGLE_BASE, family: "google_generative_ai" },
  chat: { id: 42, baseUrl: DATA.CHAT_BASE, family: "openai_completion" },
  anthropic: { id: 43, baseUrl: DATA.ANTHROPIC_BASE, family: "anthropic" },
};

function catalog(): Catalog {
  return { exists: () => true, resolve: (model: string, provider: string) => {
    const row = ROWS[provider]!;
    const urls = row.family === "google_generative_ai"
      ? { buffered: `${row.baseUrl}/models/${model}:generateContent`, stream: `${row.baseUrl}/models/${model}:streamGenerateContent?alt=sse` }
      : { buffered: `${row.baseUrl}/messages`, stream: `${row.baseUrl}/messages` };
    return { ok: true, target: { family: row.family, upstreamModel: model, url: urls.buffered, urls, headers: {}, modelName: model, providerName: provider,
      providerId: row.id, endpointIndex: 0, upstream: { type: row.family, baseUrl: row.baseUrl, apiKey: null },
      producer: { protocol: row.family, provider: keyring.producerKey(row.id, row.baseUrl), model },
      policy: resolveReplayPolicy(presetReplayPolicy([row.baseUrl])) } };
  } } as unknown as Catalog;
}

function transport(up: Upstream): Transport {
  return {
    async postJson(url, _h, body) {
      up.urls.push(url); up.bodies.push(structuredClone(body as Json));
      const [status, json] = url.endsWith(":countTokens") ? up.count ?? [200, { totalTokens: 1 }]
        : url.endsWith(":generateContent") ? [200, up.google ?? googleBuffered()] : [200, buffered()];
      return { status, headers: {}, json, text: JSON.stringify(json) };
    },
    async postStream(url, _h, body) {
      up.urls.push(url); up.bodies.push(structuredClone(body as Json));
      return { status: 200, headers: {}, body: Readable.from(up.frames) };
    },
  };
}

const row = (id: number, name: string, def: ServiceSteps): ModelServiceRow => ({ id, name, description: `about ${name}`, kind: "model_service",
  definition: def as unknown, enabled: true, createdAt: new Date() });
const ROWS_SERVICES = [
  row(1, DATA.SERVICE, { timeoutMs: 5000, steps: [{ model: DATA.GOOGLE_MODEL, provider: "google" }] } as ServiceSteps),
  row(2, DATA.CHAT_SERVICE, { timeoutMs: 5000, steps: [{ model: "chat-m", provider: "chat" }] } as ServiceSteps),
  row(3, DATA.BUFFERED_SERVICE, { timeoutMs: 5000, steps: [{ model: DATA.ANTHROPIC_MODEL, provider: "anthropic" }] } as ServiceSteps),
];

class CapturingLogger {
  entries: LogParams[] = [];
  record(p: LogParams): void { this.entries.push(p); }
  capture(value: unknown): string { return JSON.stringify(value ?? null); }
  amendDeliveryFailure(): boolean { return false; }
}

interface Built { app: FastifyInstance; up: Upstream; logger: CapturingLogger }
let built: Built | undefined;
afterEach(async () => { await built?.app.close(); built = undefined; });

function build(opts: { quotaExhausted?: boolean; frames?: string[] } = {}): Built {
  const up: Upstream = { urls: [], bodies: [], frames: opts.frames ?? sse(thoughtThenAnswer()) };
  const services = { list: () => ROWS_SERVICES, getByName: (n: string) => ROWS_SERVICES.find(r => r.name === n),
    get: (id: number) => ROWS_SERVICES.find(r => r.id === id), def: (r: ModelServiceRow) => r.definition } as unknown as ProxyDeps["services"];
  const token: Token = { id: 9, name: "t", keyHash: "probe-hash", keyPrefix: "hy", ownerUserId: null, scopeServices: null,
    maxRequests: opts.quotaExhausted ? 1 : null, maxTokens: null, usedRequests: opts.quotaExhausted ? 1 : 0, usedTokens: 0,
    expiresAt: null, enabled: true, createdAt: new Date() } as Token;
  const tokens = { authenticate: (presented: string) => presented === DATA.KEY ? token : undefined } as unknown as ProxyDeps["tokens"];
  const activeRequests = new ActiveRequestRegistry();
  const t = transport(up);
  const cat = catalog();
  const logger = new CapturingLogger();
  const factory = new ServiceFactory(services, { catalog: cat, transport: t, progress: activeRequests }, 10000);
  const deps: ProxyDeps = { services, factory, tokens, catalog: cat, transport: t as never, logger: logger as never,
    usage: { record: () => undefined } as never, activeRequests, replay: proxyReplay(DATA.MASTER) };
  const app = Fastify({ logger: false });
  new ProxyController(deps, undefined, [new GoogleController(deps)]).register(app);
  built = { app, up, logger };
  return built;
}

const ask = (text = "hi"): Json => ({ model: DATA.BODY_MODEL, contents: [{ role: "user", parts: [{ text }] }] });
const auth = { "x-goog-api-key": DATA.KEY };
const post = (b: Built, url: string, payload: Json, headers: Record<string, string> = auth) => b.app.inject({ method: "POST", url, headers, payload });
const arrayElements = (body: string): Json[] => JSON.parse(body) as Json[];
const sseChunks = (body: string): Json[] => body.split("\n\n").filter(f => f.startsWith("data: ")).map(f => JSON.parse(f.slice(6)));
const partsOf = (chunks: Json[]): Json[] => chunks.flatMap(c => c.candidates?.[0]?.content?.parts ?? []);

describe("C11 routes: generateContent and streamGenerateContent hand off to the chat pipeline", () => {
  it.each(["/v1beta", "/v1"])("%s :generateContent answers a Gemini body named after the path service", async (prefix) => {
    const b = build();
    const res = await post(b, `${prefix}/models/${DATA.BUFFERED_SERVICE}:generateContent`, ask());
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.modelVersion).toBe(DATA.BUFFERED_SERVICE);
    expect(body.candidates[0].finishReason).toBe("STOP");
    expect(JSON.stringify(body)).toContain(DATA.ANSWER);
    expect(JSON.stringify(body)).not.toContain(DATA.RAW_SIGNATURE);
    expect(b.logger.entries.at(-1)?.requestedService).toBe(DATA.BUFFERED_SERVICE);
  });

  it("alt=sse streams SSE data frames; no alt streams one JSON array", async () => {
    let b = build();
    const sseRes = await post(b, `/v1beta/models/${DATA.SERVICE}:streamGenerateContent?alt=sse`, ask());
    expect(sseRes.statusCode).toBe(200);
    expect(sseRes.headers["content-type"]).toContain(DATA.SSE_TYPE);
    expect(partsOf(sseChunks(sseRes.body)).some(p => p.text === DATA.ANSWER)).toBe(true);
    expect(b.up.urls[0]).toContain(":streamGenerateContent");
    await b.app.close();
    b = build();
    const arr = await post(b, `/v1beta/models/${DATA.SERVICE}:streamGenerateContent`, ask());
    expect(arr.statusCode).toBe(200);
    expect(arr.headers["content-type"]).toContain(DATA.JSON_TYPE);
    const elements = arrayElements(arr.body);
    expect(elements.at(-1)!.candidates[0].finishReason).toBe("STOP");
    expect(partsOf(elements).some(p => p.text === DATA.ANSWER)).toBe(true);
  });

  it("a JSON-array stream that fails after a frame ends with an error element and a closed array", async () => {
    const b = build({ frames: sse([g([{ text: "partial" }]), { error: { code: 503, message: "busy", status: "UNAVAILABLE" } }]) });
    const res = await post(b, `/v1beta/models/${DATA.SERVICE}:streamGenerateContent`, ask());
    const elements = arrayElements(res.body);
    expect(elements.at(-1)!.error).toMatchObject({ code: 503, status: "UNAVAILABLE" });
  });

  it("includeThoughts:false hides readable thoughts, still seals them, and the next turn restores the native signature", async () => {
    const b = build();
    const first = { ...ask(), generationConfig: { thinkingConfig: { includeThoughts: false } } };
    const res = await post(b, `/v1beta/models/${DATA.BUFFERED_SERVICE}:generateContent`, first);
    const parts: Json[] = res.json().candidates[0].content.parts;
    expect(JSON.stringify(parts)).not.toContain(DATA.THOUGHT);
    expect(parts.some(p => p.thought === true && p.text)).toBe(false);
    expect(parts.some(p => typeof p.thoughtSignature === "string" && Buffer.from(p.thoughtSignature, "base64").subarray(0, 4).toString("latin1") === ENVELOPE_MARKERS.MAGIC)).toBe(true);
    const second = { contents: [...first.contents, { role: "model", parts }, { role: "user", parts: [{ text: "next" }] }] };
    const again = await post(b, `/v1beta/models/${DATA.BUFFERED_SERVICE}:generateContent`, second);
    expect(again.statusCode).toBe(200);
    expect(JSON.stringify(b.up.bodies[1])).toContain(DATA.RAW_SIGNATURE);
  });

  it("includeThoughts:false on a stream hides thought text but carries the sealed records", async () => {
    const b = build();
    const res = await post(b, `/v1beta/models/${DATA.SERVICE}:streamGenerateContent?alt=sse`, { ...ask(), generationConfig: { thinkingConfig: { includeThoughts: false } } });
    expect(res.body).not.toContain(DATA.THOUGHT);
    expect(partsOf(sseChunks(res.body)).filter(p => p.thoughtSignature).length).toBeGreaterThan(0);
  });
});

describe("C9 fix: buffered (non-stream) requests to a Google upstream", () => {
  const google = DATA.SERVICE;
  it.each([
    ["anthropic", "/v1/messages", { model: google, max_tokens: 64, messages: [{ role: "user", content: "hi" }] }],
    ["openai_completion", "/v1/chat/completions", { model: google, messages: [{ role: "user", content: "hi" }] }],
    ["openai_responses", "/v1/responses", { model: google, input: "hi", store: false }],
    ["google_generative_ai", `/v1beta/models/${google}:generateContent`, ask()],
  ])("%s client: 200 with the answer and no raw signature", async (_family, url, payload) => {
    const b = build();
    const res = await post(b, url, payload as Json, { authorization: `Bearer ${DATA.KEY}` });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain(DATA.ANSWER);
    expect(res.body).not.toContain(DATA.RAW_SIGNATURE);
    expect(b.up.urls[0]).toMatch(/:generateContent$/);
  });

  it("a blocked prompt (promptFeedback, no candidates) is a content_filter stop, not an error", async () => {
    const b = build();
    b.up.google = { promptFeedback: { blockReason: "SAFETY" }, usageMetadata: usage };
    const res = await post(b, "/v1/chat/completions", { model: google, messages: [{ role: "user", content: "hi" }] }, { authorization: `Bearer ${DATA.KEY}` });
    expect(res.statusCode).toBe(200);
    expect(res.json().choices[0].finish_reason).toBe("content_filter");
  });

  it("an in-body error envelope maps to its classified status", async () => {
    const b = build();
    b.up.google = { error: { code: 400, message: "bad arg", status: "INVALID_ARGUMENT" } };
    const res = await post(b, `/v1beta/models/${google}:generateContent`, ask());
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatchObject({ code: 400, message: "bad arg", status: "INVALID_ARGUMENT" });
  });

  it("a failing finishReason maps to the classified malformed-response failure, never an escaped exception", async () => {
    const b = build();
    b.up.google = { ...g([{ text: "x" }], { finishReason: "MALFORMED_FUNCTION_CALL" }), usageMetadata: usage };
    const res = await post(b, `/v1beta/models/${google}:generateContent`, ask());
    expect(res.statusCode).toBe(502);
    expect(res.json().error.message).toBe("Upstream returned a malformed function call");
  });
});

describe("C11 authentication", () => {
  it("x-goog-api-key, ?key= and Bearer bind to the same token; a header beats the query", async () => {
    const b = build();
    const url = `/v1beta/models/${DATA.BUFFERED_SERVICE}:generateContent`;
    expect((await post(b, url, ask())).statusCode).toBe(200);
    expect((await post(b, `${url}?key=${DATA.KEY}`, ask(), {})).statusCode).toBe(200);
    expect(JSON.stringify(b.logger.entries.at(-1)?.http)).not.toContain(DATA.KEY);
    expect((await post(b, url, ask(), { authorization: `Bearer ${DATA.KEY}` })).statusCode).toBe(200);
    const headerWins = await post(b, `${url}?key=${DATA.KEY}`, ask(), { "x-goog-api-key": "wrong" });
    expect(headerWins.statusCode).toBe(401);
    expect(headerWins.json().error).toMatchObject({ code: 401, status: "UNAUTHENTICATED" });
    expect((await post(b, url, ask(), {})).json().error.status).toBe("UNAUTHENTICATED");
  });

  it("?key= is accepted on Google routes only", async () => {
    const b = build();
    const res = await post(b, `/v1/chat/completions?key=${DATA.KEY}`, { model: DATA.CHAT_SERVICE, messages: [{ role: "user", content: "x" }] }, {});
    expect(res.statusCode).toBe(401);
  });

  it("countTokens respects the token but not the generation quota", async () => {
    const b = build({ quotaExhausted: true });
    expect((await post(b, `/v1beta/models/${DATA.BUFFERED_SERVICE}:generateContent`, ask())).statusCode).toBe(429);
    expect((await post(b, `/v1beta/models/${DATA.SERVICE}:countTokens`, ask())).statusCode).toBe(200);
  });
});

describe("C11 countTokens", () => {
  it("a Google first step is forwarded to its :countTokens with the rendered request", async () => {
    const b = build();
    b.up.count = [200, { totalTokens: 77, cachedContentTokenCount: 5, internal: "x" }];
    const res = await post(b, `/v1beta/models/${DATA.SERVICE}:countTokens`, { generateContentRequest: ask("count me") });
    expect(res.json()).toEqual({ totalTokens: 77, cachedContentTokenCount: 5 });
    expect(b.up.urls[0]).toBe(`${DATA.GOOGLE_BASE}/models/${DATA.GOOGLE_MODEL}:countTokens`);
    expect(b.up.bodies[0]!.generateContentRequest.model).toBe(`models/${DATA.GOOGLE_MODEL}`);
    expect(JSON.stringify(b.up.bodies[0])).toContain("count me");
    expect(b.logger.entries.at(-1)?.usage).toBeUndefined();
  });

  it("an upstream countTokens failure is a sanitized Google error", async () => {
    const b = build();
    b.up.count = [429, { error: { code: 429, message: "quota", status: "RESOURCE_EXHAUSTED", details: [{ secret: 1 }] } }];
    const res = await post(b, `/v1beta/models/${DATA.SERVICE}:countTokens`, ask());
    expect(res.statusCode).toBe(429);
    expect(res.json()).toEqual({ error: { code: 429, message: "quota", status: "RESOURCE_EXHAUSTED" } });
  });

  it("any other first step is estimated locally, marked estimated in the log, with no upstream call", async () => {
    const b = build();
    const res = await post(b, `/v1/models/${DATA.CHAT_SERVICE}:countTokens`, ask("some words to count"));
    expect(res.statusCode).toBe(200);
    expect(res.json().totalTokens).toBeGreaterThan(0);
    expect(b.up.urls).toHaveLength(0);
    expect(b.logger.entries.at(-1)?.responseBody).toMatchObject({ estimated: true });
  });
});

describe("C11 model listing and unsupported routes", () => {
  it("GET /v1beta/models and /v1beta/models/{service} show only service names and methods", async () => {
    const b = build();
    const list = (await b.app.inject({ method: "GET", url: "/v1beta/models", headers: auth })).json();
    expect(list.models.map((m: Json) => m.name)).toEqual(ROWS_SERVICES.map(r => `models/${r.name}`));
    expect(list.models[0].supportedGenerationMethods).toEqual(["generateContent", "streamGenerateContent", "countTokens"]);
    for (const secret of [DATA.GOOGLE_MODEL, DATA.ANTHROPIC_MODEL, DATA.GOOGLE_BASE, DATA.ANTHROPIC_BASE]) expect(JSON.stringify(list)).not.toContain(secret);
    const one = await b.app.inject({ method: "GET", url: `/v1/models/${DATA.SERVICE}`, headers: auth });
    expect(one.json().name).toBe(`models/${DATA.SERVICE}`);
    const missing = await b.app.inject({ method: "GET", url: "/v1beta/models/nope", headers: auth });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.status).toBe("NOT_FOUND");
  });

  it("GET /v1/models: Google shape only with Google-style auth; OpenAI and Anthropic shapes unchanged otherwise", async () => {
    const b = build();
    const google = await b.app.inject({ method: "GET", url: "/v1/models", headers: auth });
    expect(google.json().models).toHaveLength(ROWS_SERVICES.length);
    const byQuery = await b.app.inject({ method: "GET", url: `/v1/models?key=${DATA.KEY}` });
    expect(byQuery.json().models).toHaveLength(ROWS_SERVICES.length);
    const openai = await b.app.inject({ method: "GET", url: "/v1/models", headers: { authorization: `Bearer ${DATA.KEY}` } });
    expect(openai.json()).toMatchObject({ object: "list" });
    const anthropic = await b.app.inject({ method: "GET", url: "/v1/models", headers: { "x-api-key": DATA.KEY, "anthropic-version": "2023-06-01" } });
    expect(anthropic.json()).toHaveProperty("has_more", false);
  });

  it.each([
    ["POST", "/v1beta/cachedContents"],
    ["GET", "/v1beta/files"],
    ["POST", `/v1beta/models/${DATA.SERVICE}:embedContent`],
  ])("%s %s is a 404 Google envelope", async (method, url) => {
    const b = build();
    const res = await b.app.inject({ method: method as "GET", url, headers: auth, ...(method === "POST" ? { payload: ask() } : {}) });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toMatchObject({ code: 404, status: "NOT_FOUND" });
  });

  it.each([":generateContent", ":countTokens"])("cachedContent is rejected with 400 (%s, also wrapped)", async (action) => {
    const b = build();
    const cached = { ...ask(), cachedContent: "cachedContents/x" };
    for (const payload of [cached, { generateContentRequest: cached }].slice(0, action === ":countTokens" ? 2 : 1)) {
      const res = await post(b, `/v1beta/models/${DATA.SERVICE}${action}`, payload);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.status).toBe("INVALID_ARGUMENT");
    }
    expect(b.up.urls).toHaveLength(0);
  });

  it("a body-less request is still named after the path service", async () => {
    const b = build();
    const res = await b.app.inject({ method: "POST", url: `/v1beta/models/${DATA.BUFFERED_SERVICE}:generateContent`, headers: auth });
    expect(res.statusCode).toBe(200);
    expect(b.logger.entries.at(-1)?.requestedService).toBe(DATA.BUFFERED_SERVICE);
  });
});

describe("C11 errors, fuzzy URLs and redaction", () => {
  it("Google error envelopes, frames and pings", () => {
    expect(buildErrorBody("google_generative_ai", 503, "m")).toEqual({ error: { code: 503, message: "m", status: "UNAVAILABLE" } });
    expect(buildErrorBody("google_generative_ai", 418, "m").error.status).toBe("INVALID_ARGUMENT");
    expect(buildErrorBody("google_generative_ai", 502, "m").error.status).toBe("INTERNAL");
    expect(JSON.parse(buildErrorFrame("google_generative_ai", 500, "m", "json_array"))).toEqual([{ error: { code: 500, message: "m", status: "INTERNAL" } }]);
    expect(JSON.parse("[{}" + buildErrorFrame("google_generative_ai", 500, "m", "json_array", true))).toHaveLength(2);
    expect(buildErrorFrame("google_generative_ai", 500, "m")).toMatch(/^data: \{"error"/);
    expect(pingFrame("google_generative_ai")).toBe(": ping\n\n");
    expect(pingFrame("google_generative_ai", "json_array").trim()).toBe("");
    expect(buildErrorBody("openai_completion", 400, "m")).toMatchObject({ error: { type: "invalid_request_error" } });
  });

  it.each([
    ["//v1beta/models/s:generateContent?alt=sse", "/v1beta/models/s:generateContent?alt=sse"],
    ["/models/s:streamGenerateContent", "/v1beta/models/s:streamGenerateContent"],
    ["/api/v1/models/s:countTokens", "/v1/models/s:countTokens"],
    ["/v1beta/models/", "/v1beta/models"],
    ["/v1beta/cachedContents", "/v1beta/cachedContents"],
    ["/models", "/v1/models"],
    ["//v1/chat/completions", "/v1/chat/completions"],
  ])("fuzzy %s -> %s", (input, expected) => {
    expect(fuzzyRewriteUrl("POST", input, {})).toBe(expected);
  });

  it("x-goog-api-key, ?key= and replay values never reach a log", () => {
    expect(redactHeaders({ "X-Goog-Api-Key": "k1" })["x-goog-api-key"]).toBe("[redacted]");
    const envelope = Buffer.concat([Buffer.from(ENVELOPE_MARKERS.MAGIC, "latin1"), Buffer.alloc(40, 7)]).toString("base64");
    const logged = serializeForLog({ headers: { "x-goog-api-key": "k2" }, url: "https://h/x?alt=sse&key=k3",
      parts: [{ text: "t", thoughtSignature: "raw-sig" }, { thought: true, text: "", thoughtSignature: envelope }],
      blocks: [{ type: "redacted_thinking", data: "opaque" }, { type: "image", data: "imgdata" }], free: envelope }, 0);
    for (const secret of ["k2", "k3", "raw-sig", envelope, "opaque"]) expect(logged).not.toContain(secret);
    expect(logged).toContain("imgdata");
    expect(logged).toContain("alt=sse");
  });

  it("the Fastify request log serializer masks ?key=", () => {
    const out = serializeRequest({ method: "POST", url: "/v1beta/models/s:generateContent?key=k4&alt=sse", headers: {}, host: "h", ip: "1", socket: { remotePort: 2 } } as unknown as FastifyRequest);
    expect(out.url).not.toContain("k4");
    expect(out.url).toContain("alt=sse");
  });
});