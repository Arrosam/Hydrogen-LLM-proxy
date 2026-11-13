/** Public Messages API through real Fastify wiring and loopback-only upstream. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseStream } from "../src/core/format";
import { buildResponse } from "../src/core/format/registry";
import { collectStream } from "../src/core/ir/stream";
import {
  GA, browserCall, browserState, browserToolset, citations, clientTool, message, nativeCall, nativeFrames,
  nativeResults, outputConfig, request, searchResult, signedTurn, source, sse, textDocument, usage, type Wire,
} from "./fixtures/anthropicGa";

let app: FastifyInstance;
let upstream: FastifyInstance;
let c: any;
let secret: string;
let dataDir: string;
let replyMessage: Wire;
const seen: Array<{ body: Wire; headers: Wire }> = [];
const SERVICES = Object.freeze({ native: GA.service, reliable: "ga-reliable", legacy: "ga-pinned-legacy", latest: "ga-pinned-latest", chat: "ga-cross-chat", responses: "ga-cross-responses" });

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hydrogen-anthropic-ga-"));
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("DATA_DIR", dataDir);
  vi.stubEnv("ALLOW_PRIVATE_UPSTREAMS", "1");
  vi.stubEnv("LOG_PAYLOAD_MAX_CHARS", "0");
  vi.stubEnv("ADMIN_PASSWORD", "synthetic-ga-admin-password");
  vi.stubEnv("SESSION_SECRET", "synthetic-ga-session-secret-0123456789");
  upstream = Fastify();
  upstream.post("/v1/messages", async (req, reply) => {
    const body = req.body as Wire;
    seen.push({ body: structuredClone(body), headers: structuredClone(req.headers) });
    if (body.stream === true) return reply.header("content-type", "text/event-stream").send(nativeFrames(replyMessage).map(sse).join(""));
    return structuredClone(replyMessage);
  });
  const chatAnswer = async (req: any) => {
    seen.push({ body: structuredClone(req.body), headers: structuredClone(req.headers) });
    return { id: "chat_ga", object: "chat.completion", model: "up", choices: [{ index: 0, message: { role: "assistant", content: GA.answer }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
  };
  upstream.post("/v1/chat/completions", chatAnswer);
  upstream.post("/v1/responses", async req => {
    seen.push({ body: structuredClone(req.body), headers: structuredClone(req.headers) });
    return { id: "resp_ga", object: "response", status: "completed", model: "up", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: GA.answer }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
  });
  await upstream.listen({ host: "127.0.0.1", port: 0 });
  const address = upstream.server.address();
  if (typeof address !== "object" || !address) throw new Error("loopback fixture failed to bind");
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  const { boot } = await import("../src/composition/container");
  const { buildApp } = await import("../src/app");
  c = await boot();
  const model = c.models.create({ name: GA.model });
  const providers = [
    { name: "ga-provider", type: "anthropic" },
    { name: "ga-legacy-provider", type: "anthropic", extraHeaders: { "anthropic-version": GA.legacy } },
    { name: "ga-latest-provider", type: "anthropic", extraHeaders: { "Anthropic-Version": GA.latest } },
    { name: "ga-chat-provider", type: "openai_completion" },
    { name: "ga-responses-provider", type: "openai_responses" },
  ];
  for (const provider of providers) {
    const created = c.providers.create({ ...provider, baseUrl, apiKey: GA.providerKey });
    // Older model accepts non-default sampling under legacy; latest rejection is
    // version-driven, not accidentally the modern model's separate restriction.
    c.mappings.create({ modelId: model.id, providerId: created.id, upstreamModel: "claude-sonnet-4-5-20250929" });
  }
  const services = [
    { name: SERVICES.native, provider: "ga-provider" },
    { name: SERVICES.reliable, provider: "ga-provider", reliableStreaming: true },
    { name: SERVICES.legacy, provider: "ga-legacy-provider" },
    { name: SERVICES.latest, provider: "ga-latest-provider" },
    { name: SERVICES.chat, provider: "ga-chat-provider" },
    { name: SERVICES.responses, provider: "ga-responses-provider" },
  ];
  for (const service of services) c.services.create({ name: service.name, definition: {
    timeoutMs: GA.timeoutMs, ...(service.reliableStreaming ? { reliableStreaming: true } : {}),
    steps: [{ model: GA.model, provider: service.provider }],
  } });
  secret = c.tokens.create({ name: "ga-client" }).secret;
  app = await buildApp(c);
}, 30_000);

beforeEach(() => { seen.length = 0; replyMessage = message(); });
afterAll(async () => {
  await app?.close();
  await upstream?.close();
  c?.sqlite.close();
  // Only remove the exact mkdtemp-owned directory, never an inherited DATA_DIR.
  if (dataDir && path.dirname(fs.realpathSync(dataDir)) === fs.realpathSync(os.tmpdir()) && path.basename(dataDir).startsWith("hydrogen-anthropic-ga-")) fs.rmSync(dataDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function post(extra: Wire = {}, headers: Record<string, string> = {}, model: string = SERVICES.native) {
  return app.inject({ method: "POST", url: "/v1/messages", headers: { authorization: `Bearer ${secret}`, "anthropic-version": GA.latest, ...headers }, payload: request({ model, ...extra }) });
}
async function assertInvalid(extra: Wire, expected: RegExp, headers: Record<string, string> = {}, model: string = SERVICES.native): Promise<void> {
  const response = await post(extra, headers, model);
  expect(response.statusCode).toBe(400);
  expect(response.payload).toMatch(expected);
  expect(seen).toHaveLength(0);
}

async function parsedStream(payload: string): Promise<Wire> {
  const result = await collectStream(parseStream("anthropic", source([payload])));
  expect(result.incomplete).toBe(false);
  return buildResponse("anthropic", result.data).render("anthropic", GA.service);
}

describe("EP UC1: authentication and trusted upstream attribution", () => {
  it.each(["bearer", "x-api-key"] as const)("accepts %s client auth without forwarding the client credential", async form => {
    const headers = form === "bearer" ? { authorization: `Bearer ${secret}` } : { "x-api-key": secret };
    const response = await app.inject({ method: "POST", url: "/v1/messages", headers: { ...headers, "anthropic-version": GA.latest }, payload: request() });
    expect(response.statusCode).toBe(200);
    expect(seen).toHaveLength(1);
    const serializedHeaders = JSON.stringify(seen[0].headers);
    expect(serializedHeaders).not.toContain(secret);
    expect(serializedHeaders).toContain(GA.providerKey);
  });

  it.each([{}, { authorization: "Bearer synthetic-wrong-token" }, { "x-api-key": "synthetic-wrong-token" }])("rejects unauthenticated/invalid credential %j before provider", async headers => {
    const response = await app.inject({ method: "POST", url: "/v1/messages", headers, payload: request() });
    expect(response.statusCode).toBe(401);
    expect(seen).toHaveLength(0);
  });

  it("never allows client workspace/profile attribution headers to cross", async () => {
    const response = await post({}, { "anthropic-user-profile-id": "client-profile-fixture", "anthropic-workspace-id": "client-workspace-fixture" });
    expect(response.statusCode).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0].headers["anthropic-user-profile-id"]).toBeUndefined();
    expect(seen[0].headers["anthropic-workspace-id"]).toBeUndefined();
    expect(JSON.stringify(seen[0].headers)).not.toContain(secret);
  });

  it.each(["thread_fixture", { id: "thread_fixture" }])("explicitly rejects unsupported non-null thread=%j", async thread => {
    await assertInvalid({ thread }, /thread/i);
  });

  it("treats null thread as absent rather than requiring beta behavior", async () => {
    const response = await post({ thread: null });
    expect(response.statusCode).toBe(200);
  });
});

describe("Decision Table R1–R5 UC2: migration rejection is explicit and version gated", () => {
  const sampling = [{ temperature: 0 }, { temperature: 1 }, { top_p: 0.99 }, { top_p: 1 }, { top_k: 0 }, { top_k: 1 }];
  it.each(sampling)("latest rejects removed sampling key even at default: %j", async extra => {
    await assertInvalid(extra, new RegExp(Object.keys(extra)[0]));
  });
  it.each(sampling)("legacy forwards the original sampling value: %j", async extra => {
    const response = await post(extra, { "anthropic-version": GA.legacy });
    expect(response.statusCode).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0].body).toMatchObject(extra);
  });

  it("rejects assistant-direct document on latest", async () => {
    await assertInvalid({ messages: [{ role: "user", content: "Read" }, { role: "assistant", content: [textDocument] }] }, /document|assistant/i);
  });
  it("keeps legacy direct assistant document compatibility", async () => {
    const messages = [{ role: "user", content: [{ type: "text", text: "Read" }] }, { role: "assistant", content: [textDocument] }];
    const response = await post({ messages }, { "anthropic-version": GA.legacy });
    expect(response.statusCode).toBe(200);
    expect(seen[0].body.messages).toEqual(messages);
  });

  for (const nested of [false, true]) {
    it(`BVA UC2: latest rejects one user citation (${nested ? "inside search_result" : "direct"})`, async () => {
      const text = { type: "text", text: "Cited user content", citations: [citations[0]] };
      const block = nested ? { ...searchResult, content: [text] } : text;
      await assertInvalid({ messages: [{ role: "user", content: [block] }] }, /citation/i);
    });
    it(`BVA UC2: latest accepts zero user citations (${nested ? "inside search_result" : "direct"})`, async () => {
      const text = { type: "text", text: "Uncited user content", citations: [] };
      const block = nested ? { ...searchResult, content: [text] } : text;
      expect((await post({ messages: [{ role: "user", content: [block] }] })).statusCode).toBe(200);
    });
    it(`legacy keeps a nonempty user citation (${nested ? "search_result" : "direct"})`, async () => {
      const text = { type: "text", text: "Legacy cited user content", citations: [citations[0]] };
      const block = nested ? { ...searchResult, content: [text] } : text;
      expect((await post({ messages: [{ role: "user", content: [block] }] }, { "anthropic-version": GA.legacy })).statusCode).toBe(200);
    });
  }

  it("accepts assistant citations and citation enablement on user documents/search results", async () => {
    const messages = [{ role: "user", content: [textDocument, searchResult] }, { role: "assistant", content: [{ type: "text", text: "Claim", citations: [citations[0]] }] }, { role: "user", content: [{ type: "text", text: "Continue" }] }];
    const response = await post({ messages });
    expect(response.statusCode).toBe(200);
    expect(seen[0].body.messages).toEqual(messages);
  });

  it("accepts document nested in native assistant web_fetch result on latest", async () => {
    const messages = [{ role: "user", content: [{ type: "text", text: "Fetch" }] }, { role: "assistant", content: [nativeCall, nativeResults[2]] }, { role: "user", content: [{ type: "text", text: "Continue" }] }];
    const response = await post({ messages });
    expect(response.statusCode).toBe(200);
    expect(seen[0].body.messages).toEqual(messages);
  });
});

describe("State Transition UC3–UC9: full public transport fidelity", () => {
  for (const mode of ["json", "stream", "reliable"] as const) {
    it(`preserves native blocks, citations, metadata and usage in ${mode}`, async () => {
      const content = [nativeCall, nativeResults[2], ...citations.map((citation, index) => ({ type: "text", text: `Claim ${index}.`, citations: [citation] }))];
      replyMessage = message(content);
      const response = await post({ stream: mode !== "json" }, {}, mode === "reliable" ? SERVICES.reliable : SERVICES.native);
      expect(response.statusCode).toBe(200);
      const body = mode === "json" ? response.json() : await parsedStream(response.payload);
      expect(body.content).toEqual(content);
      for (const key of ["diagnostics", "container", "stop_reason", "stop_sequence", "stop_details", "usage"]) expect(body[key]).toEqual(replyMessage[key]);
    });
  }

  it("keeps positioned system plus signed history through routing without edits", async () => {
    const messages = [
      { role: "user", content: [{ type: "text", text: "Fetch" }] },
      { role: "system", content: [{ type: "text", text: "Appended system notice" }] },
      { role: "assistant", content: signedTurn },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_programmatic", content: [textDocument, searchResult, { type: "tool_reference", tool_name: "lookup" }] }] },
    ];
    const response = await post({ system: "Top-level stable instruction", messages, tools: [{ ...clientTool, strict: true, input_examples: [{ query: "green" }], eager_input_streaming: false }], thinking: { type: "between_tools" } });
    expect(response.statusCode).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0].body.messages).toEqual(messages);
    expect(seen[0].body.system).toBe("Top-level stable instruction");
    expect(seen[0].body.thinking).toEqual({ type: "between_tools" });
    expect(seen[0].body.tools).toEqual([{ ...clientTool, strict: true, input_examples: [{ query: "green" }], eager_input_streaming: false }]);
  });

  it("keeps a toolset member result with structured browser state", async () => {
    const result = { type: "tool_result", tool_use_id: browserCall.id, toolset_name: "browser", content: [browserState], is_error: false };
    const messages = [{ role: "user", content: [{ type: "text", text: "Look" }] }, { role: "assistant", content: [browserCall] }, { role: "user", content: [result] }];
    const response = await post({ tools: [browserToolset], messages });
    expect(response.statusCode).toBe(200);
    expect(seen[0].body.messages).toEqual(messages);
    expect(seen[0].body.tools).toEqual([browserToolset]);
  });

  it("forwards GA request diagnostics/cache/container/output_config independently", async () => {
    const options = { diagnostics: { previous_message_id: "msg_previous_fixture" }, cache_control: { type: "ephemeral", ttl: "1h" }, container: "container_fixture", output_config: outputConfig };
    expect((await post(options)).statusCode).toBe(200);
    expect(seen[0].body).toMatchObject(options);
  });
});

describe("BVA/Decision Table R6–R10 UC8: prewarming without weakening blank-answer validation", () => {
  it("rejects max_tokens=-1 before upstream", async () => { await assertInvalid({ max_tokens: -1 }, /max_tokens/i); });
  it("allows protocol-valid zero-token empty response and preserves cache usage", async () => {
    const warmUsage = { ...usage, output_tokens: 0, output_tokens_details: { thinking_tokens: 0 } };
    replyMessage = message([], { stop_reason: "max_tokens", stop_sequence: null, usage: warmUsage });
    const response = await post({ max_tokens: 0, system: [{ type: "text", text: "Stable cached prompt", cache_control: { type: "ephemeral" } }] });
    expect(response.statusCode).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0].body.max_tokens).toBe(0);
    expect(response.json()).toMatchObject({ content: [], stop_reason: "max_tokens", usage: warmUsage });
  });
  it("keeps max_tokens=1 and its normal generated answer", async () => {
    const response = await post({ max_tokens: 1 });
    expect(response.statusCode).toBe(200);
    expect(seen[0].body.max_tokens).toBe(1);
    expect(response.json().content).toEqual(replyMessage.content);
  });
  it.each([
    { stream: true }, { thinking: { type: "enabled", budget_tokens: 1024 } },
    { output_config: outputConfig }, { tool_choice: { type: "any" }, tools: [clientTool] },
    { tool_choice: { type: "tool", name: "lookup" }, tools: [clientTool] },
  ])("rejects incompatible prewarm configuration separately: %j", async extra => {
    await assertInvalid({ max_tokens: 0, ...extra }, /max_tokens|pre.?warm|zero|0/i);
  });
  it.each([1, GA.maxTokens])("does not accept a positive-token blank response at max_tokens=%s", async max_tokens => {
    replyMessage = message([], { stop_reason: "end_turn", stop_sequence: null });
    const response = await post({ max_tokens });
    expect(response.statusCode).toBeGreaterThanOrEqual(400);
    expect(response.payload).toMatch(/answer|empty|blank/i);
  });
  it("does not accept malformed provider JSON as a zero-token prewarm", async () => {
    replyMessage = { arbitrary: "not a Message" };
    expect((await post({ max_tokens: 0 })).statusCode).toBeGreaterThanOrEqual(400);
  });
});

describe("Decision Table R12 UC5/UC7: reject unfaithful cross-family before dispatch", () => {
  for (const model of [SERVICES.chat, SERVICES.responses]) {
    it.each([
      { thinking: { type: "between_tools" } },
      { tools: [{ ...clientTool, defer_loading: true }] },
      { tools: [{ ...clientTool, allowed_callers: ["code_execution_20260120"] }] },
      { tools: [browserToolset], messages: [{ role: "assistant", content: [browserCall] }] },
      { messages: [{ role: "assistant", content: [nativeCall, nativeResults[2]] }] },
    ])(`${model} rejects native semantics instead of dropping them: %j`, async extra => {
      await assertInvalid(extra, /support|convert|represent|native|family|thinking|tool/i, {}, model);
    });
  }
});
