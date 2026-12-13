/**
 * Independent black-box follow-up review tests for the Anthropic protocol update.
 *  A  prewarm exemption: an empty answer is valid ONLY for Anthropic ingress,
 *     max_tokens 0, and an upstream reply with content [] + stop_reason max_tokens
 *     + usage.output_tokens 0.
 *  B  provider test (`POST /admin/api/providers/test`) resolves the Anthropic
 *     version header from body, then stored row, then the 2023-06-01 default.
 *  C  admin bench (`POST /admin/api/bench/chat`, ingress anthropic) parses the
 *     body by the bench request's own `anthropic-version` header.
 * Expectations derive from the requirements and Anthropic's public docs, not the
 * implementation. Loopback-only upstream, synthetic keys, temporary DATA_DIR.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GA, message, usage, type Wire } from "./fixtures/anthropicGa";

/** Every literal the cases share. */
const F = Object.freeze({
  tmpPrefix: "hydrogen-review-anthropic-followup-",
  adminUser: "admin",
  adminPassword: "synthetic-followup-admin-password",
  sessionSecret: "synthetic-followup-session-secret-0123456789",
  sessionCookie: "hydrogen_session",
  storedKey: "synthetic-followup-stored-provider-key",
  formKey: "synthetic-followup-form-key",
  legacyUpstreamModel: "claude-sonnet-4-5-20250929",
  chatUpstreamModel: "followup-chat-up",
  providers: {
    legacy: "followup-anthropic-legacy",
    latest: "followup-anthropic-latest",
    chat: "followup-openai-chat",
    testLatest: "followup-test-stored-latest",
    testNull: "followup-test-stored-null",
  },
  services: { legacy: "followup-pw-legacy", latest: "followup-pw-latest", chatOnly: "followup-openai-only" },
  model: "followup-model",
  unsupportedVersion: "2099-01-01",
  temperature: 0.5,
  benchMaxTokens: 64,
  blankError: /answer|empty|blank|content/i,
  urls: {
    messages: "/v1/messages",
    chat: "/v1/chat/completions",
    login: "/admin/api/login",
    providerTest: "/admin/api/providers/test",
    bench: "/admin/api/bench/chat",
  },
});

let app: FastifyInstance;
let upstream: FastifyInstance;
let c: any;
let secret: string;
let cookie: string;
let dataDir: string;
let origin: string;
let replyMessage: Wire;
const seen: Array<{ method: string; url: string; body: Wire; headers: Wire }> = [];
const providerIds: Record<string, number> = {};

function record(req: any): void {
  seen.push({ method: req.method, url: req.url, body: structuredClone(req.body ?? {}), headers: structuredClone(req.headers) });
}
const messageCalls = () => seen.filter(hit => hit.method === "POST" && hit.url.includes("/messages"));
const modelListCalls = () => seen.filter(hit => hit.method === "GET" && hit.url.includes("/models"));

/** A Messages reply with no content; only the given fields vary per case. */
function emptyReply(stopReason: string, outputTokens: number): Wire {
  return message([], { stop_reason: stopReason, stop_sequence: null,
    usage: { ...usage, output_tokens: outputTokens, output_tokens_details: { thinking_tokens: 0 } } });
}

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), F.tmpPrefix));
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("DATA_DIR", dataDir);
  vi.stubEnv("ALLOW_PRIVATE_UPSTREAMS", "1");
  vi.stubEnv("LOG_PAYLOAD_MAX_CHARS", "0");
  vi.stubEnv("ADMIN_PASSWORD", F.adminPassword);
  vi.stubEnv("SESSION_SECRET", F.sessionSecret);
  upstream = Fastify();
  upstream.post(F.urls.messages, async req => { record(req); return structuredClone(replyMessage); });
  upstream.post(F.urls.chat, async req => {
    record(req);
    return { id: "chat_followup", object: "chat.completion", model: "up", choices: [{ index: 0, message: { role: "assistant", content: GA.answer }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
  });
  const modelList = async (req: any) => {
    record(req);
    return { data: [{ type: "model", id: GA.upstreamModel, display_name: "Synthetic", created_at: "2026-01-01T00:00:00Z" }], has_more: false, first_id: GA.upstreamModel, last_id: GA.upstreamModel };
  };
  upstream.get("/v1/models", modelList);
  upstream.get("/models", modelList);
  // Anything else is recorded too, so a misrouted call is visible rather than silent.
  upstream.setNotFoundHandler(async (req, reply) => { record(req); return reply.code(404).send({ error: "not found" }); });
  await upstream.listen({ host: "127.0.0.1", port: 0 });
  const address = upstream.server.address();
  if (typeof address !== "object" || !address) throw new Error("loopback fixture failed to bind");
  origin = `http://127.0.0.1:${address.port}`;

  const { boot } = await import("../src/composition/container");
  const { buildApp } = await import("../src/app");
  c = await boot();
  const model = c.models.create({ name: F.model });
  const routed = [
    { name: F.providers.legacy, type: "anthropic", anthropicVersion: GA.legacy, baseUrl: origin, upstreamModel: F.legacyUpstreamModel },
    { name: F.providers.latest, type: "anthropic", anthropicVersion: GA.latest, baseUrl: origin, upstreamModel: GA.upstreamModel },
    { name: F.providers.chat, type: "openai_completion", baseUrl: `${origin}/v1`, upstreamModel: F.chatUpstreamModel },
  ];
  for (const { upstreamModel, ...provider } of routed) {
    const created = c.providers.create({ ...provider, apiKey: GA.providerKey });
    providerIds[provider.name] = created.id;
    c.mappings.create({ modelId: model.id, providerId: created.id, upstreamModel });
  }
  for (const [name, version] of [[F.providers.testLatest, GA.latest], [F.providers.testNull, null]] as const) {
    providerIds[name] = c.providers.create({ name, type: "anthropic", anthropicVersion: version, baseUrl: origin, apiKey: F.storedKey }).id;
  }
  const services = [[F.services.legacy, F.providers.legacy], [F.services.latest, F.providers.latest], [F.services.chatOnly, F.providers.chat]];
  for (const [name, provider] of services) {
    c.services.create({ name, definition: { timeoutMs: GA.timeoutMs, steps: [{ model: F.model, provider }] } });
  }
  secret = c.tokens.create({ name: "followup-client" }).secret;
  app = await buildApp(c);
  const login = await app.inject({ method: "POST", url: F.urls.login, payload: { username: F.adminUser, password: F.adminPassword } });
  expect(login.statusCode).toBe(200);
  const session = login.cookies.find(entry => entry.name === F.sessionCookie)!;
  cookie = `${session.name}=${session.value}`;
}, 30_000);

beforeEach(() => { seen.length = 0; replyMessage = message(); });
afterAll(async () => {
  await app?.close();
  await upstream?.close();
  c?.sqlite.close();
  // Only remove the exact mkdtemp-owned directory, never an inherited DATA_DIR.
  if (dataDir && path.dirname(fs.realpathSync(dataDir)) === fs.realpathSync(os.tmpdir()) && path.basename(dataDir).startsWith(F.tmpPrefix)) fs.rmSync(dataDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function postMessages(service: string, extra: Wire = {}) {
  return app.inject({ method: "POST", url: F.urls.messages,
    headers: { authorization: `Bearer ${secret}`, "anthropic-version": GA.latest },
    payload: { model: service, max_tokens: GA.maxTokens, messages: [{ role: "user", content: "Warm the cache." }], ...extra } });
}

const upstreamVersions = [
  { label: `upstream ${GA.legacy}`, service: F.services.legacy, version: GA.legacy },
  { label: `upstream ${GA.latest}`, service: F.services.latest, version: GA.latest },
];

describe("A prewarm exemption (Anthropic ingress, Anthropic upstream)", () => {
  describe.each(upstreamVersions)("$label", ({ service, version }) => {
    it("[EP/DT valid] max_tokens 0 + content [] + stop max_tokens + output_tokens 0 → 200 empty max_tokens message", async () => {
      replyMessage = emptyReply("max_tokens", 0);
      const response = await postMessages(service, { max_tokens: 0 });
      expect(response.statusCode).toBe(200);
      expect(messageCalls()).toHaveLength(1);
      expect(messageCalls()[0].body.max_tokens).toBe(0);
      expect(messageCalls()[0].headers["anthropic-version"]).toBe(version);
      const body = response.json();
      expect(body.content).toEqual([]);
      expect(body.stop_reason).toBe("max_tokens");
      expect(body.usage.output_tokens).toBe(0);
    });

    it.each([
      { label: "[BVA output_tokens=1 just above boundary]", stop: "max_tokens", output: 1 },
      { label: "[BVA output_tokens=2]", stop: "max_tokens", output: 2 },
      { label: "[DT stop_reason end_turn, output_tokens 0]", stop: "end_turn", output: 0 },
      { label: "[DT stop_reason end_turn, output_tokens 1]", stop: "end_turn", output: 1 },
    ])("$label: max_tokens 0 with an empty reply is NOT a success", async ({ stop, output }) => {
      replyMessage = emptyReply(stop, output);
      const response = await postMessages(service, { max_tokens: 0 });
      // The request itself is a valid prewarm, so rejection must come from the reply
      // check after dispatch (retries of a blank answer are permitted).
      expect(messageCalls().length).toBeGreaterThanOrEqual(1);
      expect(response.statusCode).toBeGreaterThanOrEqual(400);
    });

    it.each([
      { label: "[BVA max_tokens=1, output_tokens 0]", output: 0 },
      { label: "[BVA max_tokens=1, output_tokens 1]", output: 1 },
    ])("$label + content [] + stop max_tokens → ordinary blank-answer rule (status ≥ 400)", async ({ output }) => {
      replyMessage = emptyReply("max_tokens", output);
      const response = await postMessages(service, { max_tokens: 1 });
      expect(messageCalls().length).toBeGreaterThanOrEqual(1);
      expect(response.statusCode).toBeGreaterThanOrEqual(400);
      expect(response.payload).toMatch(F.blankError);
    });
  });
});

describe("A prewarm exemption is Anthropic-ingress only", () => {
  describe.each(upstreamVersions)("[DT ingress=Chat Completions] $label", ({ service }) => {
    it.each([
      { label: "max_tokens 0", extra: { max_tokens: 0 } },
      { label: "max_completion_tokens 0", extra: { max_completion_tokens: 0 } },
    ])("Chat client with $label and an empty prewarm upstream reply is NOT a 200 success", async ({ extra }) => {
      replyMessage = emptyReply("max_tokens", 0);
      const response = await app.inject({ method: "POST", url: F.urls.chat, headers: { authorization: `Bearer ${secret}` },
        payload: { model: service, messages: [{ role: "user", content: "Warm the cache." }], ...extra } });
      expect(response.statusCode).not.toBe(200);
      expect(response.statusCode).toBeGreaterThanOrEqual(400);
    });
  });

  it("[DT egress=OpenAI-family only] Anthropic max_tokens 0 → 400 with no upstream call", async () => {
    const response = await postMessages(F.services.chatOnly, { max_tokens: 0 });
    expect(response.statusCode).toBe(400);
    expect(seen).toHaveLength(0);
  });
});

describe("B provider test anthropic-version resolution (Decision Table: stored × body)", () => {
  const cases: Array<{ label: string; stored?: string; body: Wire; expected: string }> = [
    { label: "stored latest + body absent → stored latest", stored: F.providers.testLatest, body: {}, expected: GA.latest },
    { label: "stored latest + body null → default legacy", stored: F.providers.testLatest, body: { anthropicVersion: null }, expected: GA.legacy },
    { label: "stored latest + body legacy → legacy", stored: F.providers.testLatest, body: { anthropicVersion: GA.legacy }, expected: GA.legacy },
    { label: "stored null + body latest → latest", stored: F.providers.testNull, body: { anthropicVersion: GA.latest }, expected: GA.latest },
    { label: "stored null + body absent → legacy", stored: F.providers.testNull, body: {}, expected: GA.legacy },
    { label: "no id + body absent → legacy", body: { apiKey: F.formKey }, expected: GA.legacy },
    { label: "no id + body latest → latest", body: { apiKey: F.formKey, anthropicVersion: GA.latest }, expected: GA.latest },
  ];
  it.each(cases)("[DT] $label", async ({ stored, body, expected }) => {
    const payload = { type: "anthropic", baseUrl: origin, ...(stored ? { id: providerIds[stored] } : {}), ...body };
    const response = await app.inject({ method: "POST", url: F.urls.providerTest, headers: { cookie }, payload });
    expect(response.statusCode).toBe(200);
    const calls = modelListCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0].headers["anthropic-version"]).toBe(expected);
    expect(JSON.stringify(calls[0].headers)).toContain(stored ? F.storedKey : F.formKey);
  });
});

describe("C admin bench parses Anthropic bodies by the bench request's own anthropic-version", () => {
  function bench(extraBody: Wire, version?: string) {
    const serviceId = c.services.getByName(F.services.legacy).id;
    return app.inject({ method: "POST", url: F.urls.bench,
      headers: { cookie, ...(version === undefined ? {} : { "anthropic-version": version }) },
      payload: { target: { kind: "service", serviceId }, ingress: "anthropic",
        body: { model: "bench", max_tokens: F.benchMaxTokens, messages: [{ role: "user", content: "ping" }], ...extraBody } } });
  }
  async function expectAccepted(response: Awaited<ReturnType<typeof bench>>): Promise<Wire> {
    expect(response.statusCode).toBe(200);
    expect(response.json().ok).toBe(true);
    expect(messageCalls()).toHaveLength(1);
    return messageCalls()[0];
  }

  it(`[DT header ${GA.latest} + temperature] → 400 naming temperature, no upstream call`, async () => {
    const response = await bench({ temperature: F.temperature }, GA.latest);
    expect(response.statusCode).toBe(400);
    expect(response.payload).toMatch(/temperature/i);
    expect(seen).toHaveLength(0);
  });

  it("[DT/EP header missing = legacy + temperature] → accepted, upstream body keeps temperature", async () => {
    const hit = await expectAccepted(await bench({ temperature: F.temperature }));
    expect(hit.body.temperature).toBe(F.temperature);
  });

  it(`[DT header ${GA.legacy} + temperature] → accepted, upstream body keeps temperature`, async () => {
    const hit = await expectAccepted(await bench({ temperature: F.temperature }, GA.legacy));
    expect(hit.body.temperature).toBe(F.temperature);
  });

  it(`[EP invalid header ${F.unsupportedVersion}] → 400, no upstream call`, async () => {
    const response = await bench({}, F.unsupportedVersion);
    expect(response.statusCode).toBe(400);
    expect(seen).toHaveLength(0);
  });

  it(`[DT header ${GA.latest} + compatible body] → accepted; upstream gets its configured ${GA.legacy} header`, async () => {
    const hit = await expectAccepted(await bench({}, GA.latest));
    expect(hit.headers["anthropic-version"]).toBe(GA.legacy);
    expect(hit.body).not.toHaveProperty("temperature");
  });
});
