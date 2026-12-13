/**
 * System-level regressions for the re-audit findings fixed on fix/audit-remaining
 * (M-2, M-3, M-4, M-5, M-7, N-1, B-1, B-4). The real container and app run on a
 * temporary DATA_DIR against a local fake upstream with synthetic credentials;
 * nothing reaches a live provider. Techniques: equivalence partitions (JSON vs
 * SSE delivery, service vs raw bench target), decision tables (edited vs
 * unedited echo; direct vs exchanged carriers) and boundaries (one vs two
 * adjacent generations).
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/** Synthetic values the assertions scan for. */
const V = Object.freeze({
  THOUGHT: "Readable unsigned private reasoning text",
  ANSWER: "visible answer",
  SECOND_ANSWER: "second answer",
  T1: "First readable thinking block",
  T2: "Second readable thinking block which differs",
  SIG: "SignatureLettersOnlyPrivateValueAbcdefghijklmnop",
  SIG1: "FirstSignatureLettersOnlyPrivateValueQwerty",
  SIG2: "SecondSignatureLettersOnlyPrivateValueAsdfgh",
  REDACTED: "RedactedThinkingLettersOnlyPrivateBytesZyxwvutsrq",
  NATIVE_HOSTED: "toolu_NativeHostedCallIdentifierLettersOnly",
  ERR_WORDS: "bad arg near ref",
  ERR_PRIVATE: "PrivateErrorValueLettersOnlyQwertyuiopasdfghjklzxcvb",
  ADMIN_PASSWORD: "audit-remaining-admin-password",
  API_KEY: "sk-synthetic-audit-remaining",
});

type Json = Record<string, unknown>;
type Mode = "chat" | "anthropic" | "two-thinking" | "hosted" | "error";

const state: { mode: Mode; chatAnswer: string; bodies: Json[] } = { mode: "chat", chatAnswer: V.ANSWER, bodies: [] };

function sse(type: string, data: Json): string {
  return "event: " + type + "\ndata: " + JSON.stringify({ type, ...data }) + "\n\n";
}

function anthropicStream(blocks: Json[], stop: string): string {
  let out = sse("message_start", { message: { id: "msg_up", type: "message", role: "assistant", model: "up-model", content: [], usage: { input_tokens: 5, output_tokens: 0 } } });
  blocks.forEach((block, index) => {
    if (block.type === "thinking") {
      out += sse("content_block_start", { index, content_block: { type: "thinking", thinking: "" } });
      out += sse("content_block_delta", { index, delta: { type: "thinking_delta", thinking: block.thinking } });
      out += sse("content_block_delta", { index, delta: { type: "signature_delta", signature: block.signature } });
    } else if (block.type === "text") {
      out += sse("content_block_start", { index, content_block: { type: "text", text: "" } });
      out += sse("content_block_delta", { index, delta: { type: "text_delta", text: block.text } });
    } else if (block.type === "tool_use") {
      out += sse("content_block_start", { index, content_block: { ...block, input: {} } });
      out += sse("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
    } else out += sse("content_block_start", { index, content_block: block });
    out += sse("content_block_stop", { index });
  });
  return out + sse("message_delta", { delta: { stop_reason: stop }, usage: { output_tokens: 9 } }) + sse("message_stop", {});
}

function chatUpstream(stream: boolean, res: http.ServerResponse): void {
  if (stream) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const f = (delta: unknown, finish: string | null = null) => "data: " + JSON.stringify({ id: "chatcmpl-up", model: "up", choices: [{ index: 0, delta, finish_reason: finish }] }) + "\n\n";
    res.end(f({ role: "assistant" }) + f({ reasoning_content: V.THOUGHT }) + f({ content: state.chatAnswer }) + f({}, "stop") + "data: [DONE]\n\n");
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ id: "chatcmpl-up", model: "up", choices: [{ index: 0, message: { role: "assistant", content: state.chatAnswer, reasoning_content: V.THOUGHT }, finish_reason: "stop" }],
    usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 } }));
}

function anthropicBlocks(body: Json): { blocks: Json[]; stop: string } {
  const messages = (body.messages ?? []) as Array<{ content: unknown }>;
  const answered = messages.some(m => Array.isArray(m.content) && (m.content as Json[]).some(p => p.type === "tool_result"));
  if (state.mode === "two-thinking") {
    return { stop: "end_turn", blocks: [{ type: "thinking", thinking: V.T1, signature: V.SIG1 }, { type: "text", text: "middle" },
      { type: "thinking", thinking: V.T2, signature: V.SIG2 }, { type: "text", text: V.ANSWER }] };
  }
  if (state.mode === "hosted" && !answered) {
    const name = ((body.tools ?? []) as Array<{ name: string }>)[0]?.name ?? "lookup";
    return { stop: "tool_use", blocks: [{ type: "tool_use", id: V.NATIVE_HOSTED, name, input: { query: "Paris" } }] };
  }
  return { stop: "end_turn", blocks: [{ type: "thinking", thinking: V.THOUGHT, signature: V.SIG }, { type: "redacted_thinking", data: V.REDACTED }, { type: "text", text: V.ANSWER }] };
}

function respond(req: http.IncomingMessage, body: Json, res: http.ServerResponse): void {
  const url = req.url ?? "";
  if (url.endsWith("/tool")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ results: [{ title: "sunny", url: "https://example.invalid/w" }] }));
    return;
  }
  state.bodies.push(body);
  if (state.mode === "error") {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: V.ERR_WORDS + " " + V.ERR_PRIVATE } }));
    return;
  }
  if (url.includes("chat/completions")) { chatUpstream(body.stream === true, res); return; }
  const { blocks, stop } = anthropicBlocks(body);
  if (body.stream === true) { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(anthropicStream(blocks, stop)); return; }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ id: "msg_up", type: "message", role: "assistant", model: "up-model", content: blocks, stop_reason: stop, usage: { input_tokens: 5, output_tokens: 9 } }));
}

/** The assistant message a Chat client assembles from an SSE answer. */
function chatFromSse(text: string): Json {
  let content = "";
  const details: unknown[] = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
    const delta = (JSON.parse(line.slice(6)).choices?.[0]?.delta ?? {}) as Json;
    if (typeof delta.content === "string") content += delta.content;
    if (Array.isArray(delta.reasoning_details)) details.push(...delta.reasoning_details);
  }
  return { role: "assistant", content, reasoning_details: details };
}

/* eslint-disable @typescript-eslint/no-explicit-any */
let c: any;
let app: any;
let upstream: http.Server;
let dataDir: string;
let secret: string;
let token: any;
let port: number;
let parseClientRequest: any;

async function call(method: string, url: string, body?: unknown, headers: Record<string, string> = { authorization: "Bearer " + secret }) {
  const res = await fetch("http://127.0.0.1:" + port + url, { method, headers: { ...headers, "content-type": "application/json", "anthropic-version": "2023-06-01" },
    ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, text: await res.text(), headers: res.headers };
}

/** The production client parser with this deployment's envelope and the token's binding. */
function ingest(family: string, body: Json): { request: { messages: Array<{ role: string; source?: unknown; content: Array<{ binding?: { turn: string } }> }> }; restore: Record<string, number> } {
  return parseClientRequest(family, body, undefined, { envelope: c.replay.envelope, binding: c.replay.keyring.clientBinding(token.id, token.keyHash) });
}

beforeAll(async () => {
  upstream = http.createServer((req, res) => { let raw = ""; req.on("data", chunk => raw += chunk); req.on("end", () => respond(req, raw ? JSON.parse(raw) : {}, res)); });
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + (upstream.address() as AddressInfo).port;
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hydrogen-audit-remaining-"));
  Object.assign(process.env, { DATA_DIR: dataDir, ALLOW_PRIVATE_UPSTREAMS: "1", ADMIN_PASSWORD: V.ADMIN_PASSWORD,
    SESSION_SECRET: "audit-remaining-session-secret-0123456789", SIMULATED_STREAMING_TOKEN_RATE: "2000000", STREAM_COMMIT_GRACE_MS: "600000" });
  ({ parseClientRequest } = await import("../src/core/format/registry"));
  const { boot } = await import("../src/composition/container");
  const { buildApp } = await import("../src/app");
  c = await boot();
  const anth = c.providers.create({ name: "fake-anth", type: "anthropic", baseUrl: base, apiKey: V.API_KEY });
  const chat = c.providers.create({ name: "fake-chat", type: "openai_completion", baseUrl: base, apiKey: V.API_KEY });
  for (const [name, provider] of [["m-anth", anth], ["m-chat", chat]] as const) {
    const model = c.models.create({ name });
    c.mappings.create({ modelId: model.id, providerId: provider.id, upstreamModel: "up-model" });
  }
  c.services.create({ name: "svc-tags", definition: { steps: [{ model: "m-chat", provider: "fake-chat" }], thinkingFormat: "think_tags" } });
  c.services.create({ name: "svc-chat", definition: { steps: [{ model: "m-chat", provider: "fake-chat" }] } });
  c.services.create({ name: "svc-anth", definition: { steps: [{ model: "m-anth", provider: "fake-anth" }] } });
  c.services.create({ name: "svc-disabled", definition: { steps: [{ model: "m-anth", provider: "fake-anth", overrides: { thinking: "disabled" } }], thinkingFormat: "none" } });
  const hosted = c.services.create({ name: "svc-hosted", definition: { steps: [{ model: "m-anth", provider: "fake-anth" }], hostedTools: { streamMode: "all" } } });
  const tool = c.hostedTools.create({ name: "lookup", description: "weather", parameters: { type: "object", properties: { query: { type: "string" } } }, url: base + "/tool",
    bodyTemplate: { q: "x" }, serverTool: { name: "web_search", resultType: "web_search_result", resultPath: "/results" } });
  c.hostedTools.bind(hosted.id, [tool.id]);
  ({ secret, token } = c.tokens.create({ name: "audit-remaining" }));
  app = await buildApp(c);
  await app.listen({ port: 0, host: "127.0.0.1" });
  port = (app.server.address() as AddressInfo).port;
});

afterAll(async () => {
  await app?.close();
  upstream?.close();
  c?.sqlite?.close();
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
});

describe("M-5: a direct carrier authenticates the public value it was supplied beside (ARCH 6.4 step 4)", () => {
  const turn = (assistant: unknown) => ({ model: "svc-anth", max_tokens: 64, messages: [{ role: "user", content: "x" }, { role: "assistant", content: assistant }, { role: "user", content: "y" }] });
  async function answer(): Promise<Json[]> {
    state.mode = "two-thinking";
    const res = await call("POST", "/v1/messages", { model: "svc-anth", max_tokens: 64, messages: [{ role: "user", content: "x" }] });
    expect(res.status).toBe(200);
    return JSON.parse(res.text).content as Json[];
  }

  it("restores the unedited echo of two readable signed thinking blocks", async () => {
    const parsed = ingest("anthropic", turn(await answer()));
    expect(parsed.restore).toMatchObject({ rejected: 0, generations: 1, degradedRuns: 0 });
    expect(parsed.restore.restoredBlocks).toBe(4);
  });

  it("does not restore when the direct carriers of two different thinking blocks are exchanged", async () => {
    const content = await answer();
    const thinking = content.flatMap((block, i) => block.type === "thinking" && block.thinking ? [i] : []);
    expect(thinking).toHaveLength(2);
    const swapped = content.map(block => ({ ...block }));
    swapped[thinking[0]!]!.signature = content[thinking[1]!]!.signature;
    swapped[thinking[1]!]!.signature = content[thinking[0]!]!.signature;
    const parsed = ingest("anthropic", turn(swapped));
    expect(parsed.restore).toMatchObject({ rejected: 0, generations: 0, restoredBlocks: 0, degradedRuns: 1 });
    expect(parsed.request.messages.flatMap(m => m.content).some(p => p.binding)).toBe(false);
  });
});
describe("M-2: an unedited think_tags echo restores its authenticated generation (ARCH 6.4)", () => {
  for (const stream of [false, true]) {
    it(`restores the reasoning and the answer from a ${stream ? "SSE" : "JSON"} answer, and rejects edits`, async () => {
      state.mode = "chat";
      const res = await call("POST", "/v1/chat/completions", { model: "svc-tags", stream, messages: [{ role: "user", content: "x" }] });
      expect(res.status).toBe(200);
      const assistant = stream ? chatFromSse(res.text) : JSON.parse(res.text).choices[0].message as Json;
      expect(String(assistant.content)).toContain(V.THOUGHT);
      const echo = (message: Json) => ({ model: "svc-tags", messages: [{ role: "user", content: "x" }, message, { role: "user", content: "y" }] });
      const parsed = ingest("openai_completion", echo(assistant));
      expect(parsed.restore).toMatchObject({ rejected: 0, generations: 1, restoredBlocks: 2, degradedRuns: 0 });
      const restored = parsed.request.messages.find(m => m.role === "assistant")!.content as Json[];
      expect(restored.map(p => [p.type, p.text])).toEqual([["reasoning", V.THOUGHT], ["text", V.ANSWER]]);
      state.bodies = [];
      expect((await call("POST", "/v1/chat/completions", echo(assistant))).status).toBe(200);
      const sent = (state.bodies[0]!.messages as Json[]).find(m => m.role === "assistant")!;
      expect(sent.content).toBe(V.ANSWER);
      expect(sent.reasoning_content).toBe(V.THOUGHT);
      for (const [from, to] of [[V.ANSWER, "visible answeR"], [V.THOUGHT, V.THOUGHT.toUpperCase()], ["</think>", "</thinK>"]]) {
        const edited = ingest("openai_completion", echo({ ...assistant, content: String(assistant.content).replace(from!, to!) }));
        expect(edited.restore).toMatchObject({ restoredBlocks: 0, degradedRuns: 1 });
      }
    });
  }
});
describe("M-3: reasoning of a disabled thinking level is discarded before the replay-required check (ARCH 4.1 step 4, 6.4)", () => {
  it("delivers the answer alike buffered and streamed", async () => {
    state.mode = "anthropic";
    const request = (stream: boolean) => ({ model: "svc-disabled", stream, messages: [{ role: "user", content: "x" }] });
    const buffered = await call("POST", "/v1/chat/completions", request(false));
    expect(buffered.status).toBe(200);
    expect(JSON.parse(buffered.text).choices[0].message.content).toBe(V.ANSWER);
    const streamed = await call("POST", "/v1/chat/completions", request(true));
    expect(streamed.status).toBe(200);
    expect(chatFromSse(streamed.text).content).toBe(V.ANSWER);
    expect(streamed.text).not.toContain("Stateless continuation with replay-required reasoning");
    for (const text of [buffered.text, streamed.text]) for (const value of [V.THOUGHT, V.SIG, V.REDACTED]) expect(text).not.toContain(value);
  });
});
describe("M-4: normalization preserves boundaries between authenticated generations (ARCH 2.6)", () => {
  it("keeps two independent adjacent Chat generations as two assistant messages", async () => {
    state.mode = "chat";
    const answer = async (text: string): Promise<Json> => {
      state.chatAnswer = text;
      const res = await call("POST", "/v1/chat/completions", { model: "svc-chat", messages: [{ role: "user", content: "x" }] });
      state.chatAnswer = V.ANSWER;
      return JSON.parse(res.text).choices[0].message as Json;
    };
    const first = await answer(V.ANSWER), second = await answer(V.SECOND_ANSWER);
    const parsed = ingest("openai_completion", { model: "svc-chat", messages: [{ role: "user", content: "x" }, first, second, { role: "user", content: "y" }] });
    expect(parsed.restore).toMatchObject({ rejected: 0, generations: 2, restoredBlocks: 4, degradedRuns: 0 });
    const assistants = parsed.request.messages.filter(m => m.role === "assistant");
    expect(assistants).toHaveLength(2);
    const turns = assistants.map(m => [...new Set(m.content.map(p => p.binding?.turn))]);
    expect(turns.every(t => t.length === 1 && t[0])).toBe(true);
    expect(turns[0]![0]).not.toBe(turns[1]![0]);
    expect(assistants.every(m => m.source)).toBe(true);
  });

  it("still merges adjacent unbound messages of one role", async () => {
    const parsed = ingest("openai_completion", { model: "svc-chat", messages: [{ role: "user", content: "x" }, { role: "assistant", content: "a" }, { role: "assistant", content: "b" }, { role: "user", content: "y" }] });
    expect(parsed.request.messages.filter(m => m.role === "assistant")).toHaveLength(1);
  });
});
describe("N-1: an empty assistant item receives its raw run position (ARCH 6.4)", () => {
  it("counts an empty Responses assistant message item like every other assistant-side item", async () => {
    const { OpenAIResponsesRequest } = await import("../src/core/format/responses");
    const carriers: Array<{ run: number }> = [];
    const companion = Buffer.concat([Buffer.from("HYr2"), Buffer.alloc(60, 1)]).toString("base64");
    const parsed = OpenAIResponsesRequest.parse({ input: [{ role: "user", content: "x" }, { type: "message", role: "assistant", content: [] },
      { role: "user", content: "y" }, { type: "reasoning", summary: [], encrypted_content: companion }] }, undefined, { carriers, raw: true });
    expect(parsed.messages.map((m: { role: string }) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(carriers).toEqual([{ run: 1, value: companion }]);
  });
});
describe("M-7: the bench (no client token) renders public content only, never raw provider bytes (ARCH 4.1 step 5, 6.6)", () => {
  for (const kind of ["service", "raw"] as const) for (const stream of [false, true]) {
    it(`${kind} target, ${stream ? "SSE" : "JSON"}`, async () => {
      state.mode = "anthropic";
      const login = await call("POST", "/admin/api/login", { username: "admin", password: V.ADMIN_PASSWORD }, {});
      const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
      const target = kind === "service"
        ? { kind, serviceId: c.services.list().find((s: { name: string }) => s.name === "svc-anth").id }
        : { kind, model: "m-anth", provider: "fake-anth", providerFormat: "anthropic" };
      const res = await call("POST", "/admin/api/bench/chat", { target, ingress: "anthropic", body: { model: "svc-anth", stream, max_tokens: 64, messages: [{ role: "user", content: "x" }] } }, { cookie });
      expect(res.status).toBe(200);
      const shown = stream ? res.text.split("event: bench")[0]! : JSON.stringify(JSON.parse(res.text).response);
      expect(shown).toContain(V.ANSWER);
      expect(shown).toContain(V.THOUGHT);
      expect(shown).not.toContain(V.SIG);
      expect(shown).not.toContain(V.REDACTED);
    });
  }
});
describe("B-1: hosted tool trace events name the model's call by its public handle (ARCH 6.3, 6.6)", () => {
  it("streamed hydrogen.tool.* events and the response's tool_calls traces never carry the native call id", async () => {
    const { publicCallId } = await import("../src/core/format/registry");
    const handle = publicCallId(V.NATIVE_HOSTED);
    state.mode = "hosted";
    const streamed = await call("POST", "/v1/responses", { model: "svc-hosted", stream: true, input: "weather?", tools: [{ type: "web_search" }] });
    expect(streamed.status).toBe(200);
    const events = streamed.text.split("\n").filter(line => line.startsWith("data:")).map(line => JSON.parse(line.slice(5)) as Json);
    const toolEvents = events.filter(event => String(event.type).startsWith("hydrogen.tool."));
    expect(toolEvents.length).toBeGreaterThan(0);
    for (const event of toolEvents) {
      expect(JSON.stringify(event)).not.toContain(V.NATIVE_HOSTED);
      expect(event.model_call_id).toBe(handle);
    }
    const completed = events.find(event => event.type === "response.completed")!.response as Json;
    expect(JSON.stringify((completed.hydrogen as Json).tool_calls)).not.toContain(V.NATIVE_HOSTED);
    const buffered = await call("POST", "/v1/responses", { model: "svc-hosted", input: "weather?", tools: [{ type: "web_search" }] });
    const traces = JSON.parse(buffered.text).hydrogen.tool_calls as Json[];
    expect(traces.filter(t => String(t.type).startsWith("hydrogen.tool.")).map(t => t.model_call_id)).toEqual([handle, handle]);
    expect(JSON.stringify(traces)).not.toContain(V.NATIVE_HOSTED);
  });
});
describe("B-4: provider-invented error text is reflected with opaque-looking runs masked (ARCH 6.6, 7)", () => {
  it("keeps the provider's words and masks a long letters-only value it invented", async () => {
    state.mode = "error";
    for (const stream of [false, true]) {
      const res = await call("POST", "/v1/messages", { model: "svc-anth", stream, max_tokens: 64, messages: [{ role: "user", content: "x" }] });
      expect(res.text).toContain(V.ERR_WORDS);
      expect(res.text).not.toContain(V.ERR_PRIVATE);
    }
  });
});
