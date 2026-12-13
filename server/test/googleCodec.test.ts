import { describe, expect, it } from "vitest";
import { GoogleRequest, GoogleResponse } from "../src/core/format/google";
import { GOOGLE_REPLAY_RULES, isValidThoughtSignature, normalizeGoogleToolId, requiresToolCallId } from "../src/core/context/protocols/google";
import { googleFailure, GoogleResponseError } from "../src/core/format/google/errors";
import { googleThinkingConfig } from "../src/core/format/google/thinking";
import { parseRequest, buildRequest, parseStream } from "../src/core/format";
import { BlockAccumulator, collectStream, fabricateStream, generationBinder, type StreamEvent } from "../src/core/ir/stream";
import { newGenerationTurn, type ContentPart, type Message } from "../src/core/ir/content";
import type { AssistantSource, BlockBinding, PartReplay } from "../src/core/ir/producer";
import type { CarrierRef, ClientReplaySealer } from "../src/core/envelope/types";
import { ENVELOPE_MARKERS } from "../src/core/envelope/markers";
import { ReplayKeyring } from "../src/security/replayKeys";
import { createReplayEnvelope } from "../src/core/envelope/restore";
import { MalformedStreamError } from "../src/core/ir/toolArguments";
import type { RequestData } from "../src/core/ir/request";

// Card C8 dev probes, written by the implementing agent in the same context
// (no separate-context test subagent was available in this session). Synthetic
// values and keys only; no network.

const SOURCE: AssistantSource = { protocol: "google_generative_ai", provider: "p1_probe", model: "gemini-3-pro-preview" };
const TURN = "t".repeat(32);
const CARRIER = Buffer.from(ENVELOPE_MARKERS.MAGIC + "\x01payload-bytes").toString("base64");
const SIG = (n: number) => Buffer.from("signature-" + n).toString("base64");
const USAGE = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };

async function* from<T>(items: T[]): AsyncGenerator<T> { for (const item of items) yield item; }
async function drain<T>(gen: AsyncIterable<T>): Promise<T[]> { const out: T[] = []; for await (const x of gen) out.push(x); return out; }
const sse = (...chunks: unknown[]): string[] => chunks.map(c => `data: ${JSON.stringify(c)}\n\n`);
const chunk = (parts: unknown[], extra: Record<string, unknown> = {}) => ({ candidates: [{ content: { role: "model", parts }, index: 0, ...extra }] });
const events = (lines: string[]) => drain(parseStream("google_generative_ai", from(lines)));
const replay = (thoughtSignature: string): PartReplay => ({ kind: "google_signature", thoughtSignature });
const owned = (ordinal: number, r?: PartReplay, call?: BlockBinding["call"]): BlockBinding =>
  ({ source: SOURCE, turn: TURN, ordinal, ...(r ? { replay: r } : {}), ...(call ? { call } : {}) });
const req = (messages: Message[], extra: Partial<RequestData> = {}) =>
  buildRequest("google_generative_ai", { requestedService: "svc", messages, params: {}, stream: false, ...extra });

function fakeSealer(): ClientReplaySealer & { finished: number[][] } {
  const finished: number[][] = [];
  return {
    finished,
    closeBlock: (_part: ContentPart, binding: BlockBinding) => [`B${binding.ordinal}`],
    finish: (ordinals: readonly number[]) => { finished.push([...ordinals]); return [`E${ordinals.join(",")}`]; },
  };
}

describe("C8 rules: google_generative_ai", () => {
  it("validates thought signatures as padded base64 (BVA on length and alphabet)", () => {
    expect(["", "abc", "a_b=", "abc=d", 5].map(isValidThoughtSignature)).toEqual([false, false, false, false, false]);
    expect(["abcd", "ab==", "abc=", SIG(1)].map(isValidThoughtSignature)).toEqual([true, true, true, true]);
  });
  it("requires call ids on Gemini >= 3 and claude/gpt-oss behind Google (EP)", () => {
    expect(["gemini-2.5-flash", "gemini-3-pro-preview", "gemini-live-3-x", "claude-x", "gpt-oss-120b", "gemma-3"].map(requiresToolCallId))
      .toEqual([false, true, true, true, true, false]);
  });
  it("accepts a signature on thought, text, call and Google native parts only (decision table)", () => {
    const r = GOOGLE_REPLAY_RULES;
    const ok = replay("abcd");
    expect(r.isValidReplay({ type: "reasoning", text: "" }, ok)).toBe(true);
    expect(r.isValidReplay({ type: "text", text: "x" }, ok)).toBe(true);
    expect(r.isValidReplay({ type: "tool_use", id: "a", name: "f", input: {} }, ok)).toBe(true);
    expect(r.isValidReplay({ type: "opaque", family: "google_generative_ai", value: {} }, ok)).toBe(true);
    expect(r.isValidReplay({ type: "opaque", family: "anthropic", value: {} }, ok)).toBe(false);
    expect(r.isValidReplay({ type: "image", source: { kind: "url", url: "u" } }, ok)).toBe(false);
    expect(r.isValidReplay({ type: "text", text: "x" }, replay("not base64!"))).toBe(false);
    expect(r.isValidReplay({ type: "reasoning", text: "x" }, { kind: "anthropic_signature", signature: "abcd" })).toBe(false);
  });
  it("normalizes ids, needs dummies on Gemini >= 3 and detects signature rejections on 400", () => {
    const r = GOOGLE_REPLAY_RULES;
    expect(normalizeGoogleToolId("a.b/c")).toBe("a_b_c");
    expect(normalizeGoogleToolId("x".repeat(65))).toHaveLength(64);
    expect([r.prefixBound, r.foreignReasoningFirst, r.needsDummySignature("gemini-3-flash"), r.needsDummySignature("gemini-2.5-pro")])
      .toEqual([false, false, true, false]);
    expect(r.isReplayRejection(400, "Function call is missing a thought_signature")).toBe(true);
    expect(r.isReplayRejection(400, "invalid thoughtSignature")).toBe(true);
    expect(r.isReplayRejection(500, "thought_signature")).toBe(false);
  });
});

describe("C8 upstream response parse (buffered)", () => {
  const body = {
    responseId: "r1", modelVersion: "gemini-3-pro-preview",
    ...chunk([
      { thought: true, text: "think", thoughtSignature: SIG(1) },
      { text: "a" }, { text: "", thoughtSignature: SIG(2) },
      { functionCall: { id: "c1", name: "f", args: { x: 1 } }, thoughtSignature: SIG(3) },
      { functionCall: { name: "f", args: {} } },
      { inlineData: { mimeType: "image/png", data: "AAAA" }, thoughtSignature: SIG(4) },
    ], { finishReason: "STOP" }),
    usageMetadata: { promptTokenCount: 10, toolUsePromptTokenCount: 2, candidatesTokenCount: 5, thoughtsTokenCount: 3, cachedContentTokenCount: 4, totalTokenCount: 20 },
  };
  const res = GoogleResponse.parse(body);
  it("keeps every part with its own signature as event replay (pending binding), tails close their block", () => {
    const sigs = res.content.map(p => ("binding" in p ? (p.binding?.replay as { thoughtSignature?: string } | undefined)?.thoughtSignature : undefined));
    expect(res.content.map(p => p.type)).toEqual(["reasoning", "text", "tool_use", "tool_use", "opaque"]);
    expect(sigs).toEqual([SIG(1), SIG(2), SIG(3), undefined, SIG(4)]);
    expect((res.content[4] as { value: unknown }).value).toEqual({ inlineData: { mimeType: "image/png", data: "AAAA" } });
  });
  it("synthesizes a missing call id, maps STOP with calls to tool_use and folds usage inclusively", () => {
    expect((res.content[2] as { id: string }).id).toBe("c1");
    expect((res.content[3] as { id: string }).id).toMatch(/^call-/);
    expect(res.stopReason).toBe("tool_use");
    expect(res.usage).toEqual({ promptTokens: 12, completionTokens: 8, totalTokens: 20, cachedInputTokens: 4, reasoningTokens: 3 });
    expect([res.id, res.model]).toEqual(["r1", "gemini-3-pro-preview"]);
  });
  it("replaces a duplicate call id", () => {
    const r = GoogleResponse.parse(chunk([{ functionCall: { id: "d", name: "f" } }, { functionCall: { id: "d", name: "g" } }], { finishReason: "STOP" }));
    const ids = r.content.map(p => (p as { id: string }).id);
    expect(ids[0]).toBe("d");
    expect(ids[1]).not.toBe("d");
  });
  it("maps stop reasons: MAX_TOKENS->length (calls pruned), SAFETY->content_filter, blocked prompt->content_filter", () => {
    const len = GoogleResponse.parse(chunk([{ text: "x" }, { functionCall: { name: "f" } }], { finishReason: "MAX_TOKENS" }));
    expect([len.stopReason, len.content.map(p => p.type)]).toEqual(["length", ["text"]]);
    expect(GoogleResponse.parse(chunk([], { finishReason: "SAFETY" })).stopReason).toBe("content_filter");
    const blocked = GoogleResponse.parse({ promptFeedback: { blockReason: "SAFETY" } });
    expect([blocked.stopReason, blocked.content]).toEqual(["content_filter", []]);
  });
  it("throws a classified failure for malformed or other stops and in-body errors", () => {
    expect(() => GoogleResponse.parse(chunk([], { finishReason: "MALFORMED_FUNCTION_CALL" }))).toThrow(GoogleResponseError);
    try { GoogleResponse.parse(chunk([], { finishReason: "OTHER" })); } catch (e) {
      expect((e as GoogleResponseError).failure).toMatchObject({ status: 502, message: "upstream stopped: OTHER" });
    }
    expect(googleFailure({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "quota" } })).toEqual({ message: "quota", status: 429, retryable: true });
    expect(googleFailure({ status: "INVALID_ARGUMENT", message: "bad" })).toMatchObject({ status: 400, retryable: false });
    expect(googleFailure({ code: 503, message: "x" })).toMatchObject({ status: 503, retryable: true });
  });
});

describe("C8 upstream stream parse", () => {
  it("SSE: true deltas extend one block and a signature-only tail closes it", async () => {
    const ev = await events(sse(chunk([{ text: "Hel" }]), chunk([{ text: "lo" }]), chunk([{ text: "", thoughtSignature: SIG(1) }], { finishReason: "STOP" })));
    const { data } = await collectStream(from(ev));
    expect(data.content).toMatchObject([{ type: "text", text: "Hello", binding: { replay: replay(SIG(1)) } }]);
  });
  it("distinct parts of one frame and a later signed part never merge or overwrite (state transitions)", async () => {
    const ev = await events(sse(
      chunk([{ text: "a", thoughtSignature: SIG(1) }]), chunk([{ text: "b", thoughtSignature: SIG(2) }]),
      chunk([{ text: "c" }, { text: "d" }]), chunk([{ thought: true, text: "t" }]), chunk([{ text: "e" }], { finishReason: "STOP" })));
    const { data } = await collectStream(from(ev));
    expect(data.content.map(p => [p.type, (p as { text: string }).text, ("binding" in p ? (p.binding?.replay as any)?.thoughtSignature : undefined)]))
      .toEqual([["text", "a", SIG(1)], ["text", "b", SIG(2)], ["text", "c", undefined], ["text", "d", undefined], ["reasoning", "t", undefined], ["text", "e", undefined]]);
  });
  it("a function call is emitted whole and closes the open block", async () => {
    const ev = await events(sse(chunk([{ text: "x" }]), chunk([{ functionCall: { id: "c", name: "f", args: { a: 1 } }, thoughtSignature: SIG(5) }], { finishReason: "STOP" })));
    expect(ev.map(e => e.type)).toEqual(["start", "text_start", "text_delta", "text_stop", "tool_start", "tool_args_delta", "tool_stop", "text_stop", "finish"].filter((_, i) => i !== 7));
    expect(ev.find(e => e.type === "tool_stop")).toMatchObject({ replay: replay(SIG(5)) });
    expect(ev.at(-1)).toMatchObject({ type: "finish", stopReason: "tool_use" });
  });
  it("chunked JSON array (split inside strings with braces and escapes) parses like SSE", async () => {
    const body = JSON.stringify([chunk([{ text: 'q"}]{' }]), chunk([{ text: "!" }], { finishReason: "STOP" })]);
    const parts = [body.slice(0, 7), body.slice(7, 40), body.slice(40)];
    const { data } = await collectStream(from(await events(parts)));
    expect(data.content).toEqual([{ type: "text", text: 'q"}]{!' }]);
  });
  it("EOF without a finish reason is incomplete; an error chunk is a classified failure", async () => {
    expect((await events(sse(chunk([{ text: "x" }])))).at(-1)).toMatchObject({ type: "finish", incomplete: true });
    expect((await events(sse(chunk([{ text: "x" }]), { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "slow down" } }))).at(-1))
      .toMatchObject({ type: "finish", failure: { status: 429, retryable: true }, incomplete: true });
  });
  it("a non-JSON frame is a malformed stream", async () => {
    await expect(events(["data: {oops\n\n"])).rejects.toBeInstanceOf(MalformedStreamError);
  });
});

describe("C8 upstream request render", () => {
  const target = { upstreamModel: "gemini-3-pro-preview" };
  it("restores owned signatures on every part kind, never invents one, keeps empty parts only when signed", () => {
    const body = req([
      { role: "user", content: [{ type: "text", text: "hi" }] },
      { role: "assistant", content: [
        { type: "reasoning", text: "t", binding: owned(0, replay(SIG(1))) },
        { type: "reasoning", text: "carried" },
        { type: "reasoning", text: "", binding: owned(1) },
        { type: "text", text: "", binding: owned(2, replay(SIG(2))) },
        { type: "text", text: "plain" },
        { type: "opaque", family: "google_generative_ai", value: { inlineData: { mimeType: "image/png", data: "AA" } }, binding: owned(3, replay(SIG(3))) },
        { type: "reasoning", text: "", redacted: true, signature: "x" },
      ] },
    ]).render(target);
    expect((body.contents as any[])[1]).toEqual({ role: "model", parts: [
      { thought: true, text: "t", thoughtSignature: SIG(1) }, { thought: true, text: "carried" },
      { text: "", thoughtSignature: SIG(2) }, { text: "plain" },
      { inlineData: { mimeType: "image/png", data: "AA" }, thoughtSignature: SIG(3) },
    ] });
  });
  it("call ids: sent on Gemini 3, omitted for an owned call without native id (and its result), never on Gemini 2.5", () => {
    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: "go" }] },
      { role: "assistant", content: [
        { type: "tool_use", id: "h1", name: "f", input: { a: 1 }, binding: owned(0, replay("skip_thought_signature_validator")) },
        { type: "tool_use", id: "h2", name: "g", input: {}, binding: owned(1, undefined, { publicId: "h2" }) },
      ] },
      { role: "user", content: [
        { type: "tool_result", toolUseId: "h1", content: [{ type: "text", text: "r1" }] },
        { type: "tool_result", toolUseId: "h2", content: [{ type: "text", text: "r2" }], isError: true },
      ] },
    ];
    const g3 = req(messages).render(target).contents as any[];
    expect(g3[1].parts).toEqual([
      { functionCall: { name: "f", args: { a: 1 }, id: "h1" }, thoughtSignature: "skip_thought_signature_validator" },
      { functionCall: { name: "g", args: {} } },
    ]);
    expect(g3[2]).toEqual({ role: "user", parts: [
      { functionResponse: { name: "f", response: { output: "r1" }, id: "h1" } },
      { functionResponse: { name: "g", response: { error: "r2" } } },
    ] });
    const g25 = req(messages).render({ upstreamModel: "gemini-2.5-flash" }).contents as any[];
    expect(g25[1].parts[0].functionCall.id).toBeUndefined();
    expect(g25[2].parts[0].functionResponse.id).toBeUndefined();
  });
  it("results in separate messages share one user turn; result images nest on Gemini 3 and follow on 2.5", () => {
    const img: ContentPart = { type: "image", source: { kind: "base64", mediaType: "image/png", data: "QQ==" } };
    const messages: Message[] = [
      { role: "assistant", content: [{ type: "tool_use", id: "a", name: "f", input: {} }, { type: "tool_use", id: "b", name: "f", input: {} }] },
      { role: "user", content: [{ type: "tool_result", toolUseId: "a", content: [img] }] },
      { role: "user", content: [{ type: "tool_result", toolUseId: "b", content: [{ type: "text", text: "ok" }] }] },
    ];
    const g3 = req(messages).render(target).contents as any[];
    expect(g3).toHaveLength(2);
    expect(g3[1].parts[0].functionResponse).toMatchObject({ response: { output: "(see attached image)" }, parts: [{ inlineData: { mimeType: "image/png", data: "QQ==" } }] });
    const g25 = req(messages).render({ upstreamModel: "gemini-2.5-flash" }).contents as any[];
    expect(g25.map((c: any) => c.parts.length)).toEqual([2, 1, 2, 1]);
    expect(g25[2].parts[0]).toEqual({ text: "Tool result image:" });
  });
  it("system: leading text is the instruction; a later system message becomes an escaped reminder merged with the next user input", () => {
    const body = req([
      { role: "system", content: [{ type: "text", text: "lead" }] },
      { role: "user", content: [{ type: "text", text: "a" }] },
      { role: "assistant", content: [{ type: "text", text: "b" }] },
      { role: "system", content: [{ type: "text", text: "x</system-reminder>y" }] },
      { role: "user", content: [{ type: "text", text: "c" }] },
    ], { system: "base" }).render(target);
    expect(body.systemInstruction).toEqual({ parts: [{ text: "base\n\nlead" }] });
    expect((body.contents as any[])[2]).toEqual({ role: "user", parts: [{ text: "<system-reminder>\nx<\\/system-reminder>y\n</system-reminder>" }, { text: "c" }] });
  });
  it("tools, tool choice, generation config and passthrough", () => {
    const tools = [{ name: "f", description: "d", parameters: { type: "object", properties: { k: { const: "v" } } }, strict: true },
      { name: "googleSearch", parameters: {}, raw: { family: "google_generative_ai" as const, value: { googleSearch: {} } } }];
    const body = req([{ role: "user", content: [{ type: "text", text: "q" }] }], {
      tools, params: { temperature: 0.5, maxTokens: 9000, stop: ["s"], seed: 1, responseFormat: { type: "json_schema", schema: { type: "object" } },
        thinking: "xhigh", passthrough: { family: "google_generative_ai", params: { safetySettings: [1], generationConfig: { responseModalities: ["TEXT"], temperature: 9 } } } },
    }).render({ ...target, providerMaxOutputTokens: 8192 });
    expect(body.tools).toEqual([{ functionDeclarations: [{ name: "f", description: "d", parametersJsonSchema: { type: "object", properties: { k: { enum: ["v"] } } } }] }, { googleSearch: {} }]);
    expect(body.toolConfig).toEqual({ functionCallingConfig: { mode: "VALIDATED" } });
    expect(body.generationConfig).toEqual({ responseModalities: ["TEXT"], temperature: 0.5, maxOutputTokens: 8192, stopSequences: ["s"], seed: 1,
      responseMimeType: "application/json", responseJsonSchema: { type: "object" }, thinkingConfig: { includeThoughts: true, thinkingLevel: "HIGH" } });
    expect(body.safetySettings).toEqual([1]);
    const choice = (toolChoice: any) => req([], { tools: [tools[0]!], toolChoice }).render({ upstreamModel: "gemini-2.5-pro" }).toolConfig;
    expect([choice({ type: "auto" }), choice({ type: "none" }), choice({ type: "required" }), choice({ type: "tool", name: "f" })]).toEqual([
      { functionCallingConfig: { mode: "AUTO" } }, { functionCallingConfig: { mode: "NONE" } }, { functionCallingConfig: { mode: "ANY" } },
      { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["f"] } }]);
  });
  it("thinking tables (pi-ai) per model family", () => {
    expect(googleThinkingConfig("high", "gemini-2.5-pro")).toEqual({ includeThoughts: true, thinkingBudget: 32768 });
    expect(googleThinkingConfig("minimal", "gemini-2.5-flash-lite")).toEqual({ includeThoughts: true, thinkingBudget: 512 });
    expect(googleThinkingConfig("auto", "gemini-2.5-flash")).toEqual({ includeThoughts: true, thinkingBudget: -1 });
    expect(googleThinkingConfig("disabled", "gemini-2.5-flash")).toEqual({ thinkingBudget: 0 });
    expect(googleThinkingConfig("disabled", "gemini-3-pro-preview")).toEqual({ thinkingLevel: "LOW" });
    expect(googleThinkingConfig("disabled", "gemini-3-flash-preview")).toEqual({ thinkingLevel: "MINIMAL" });
    expect(googleThinkingConfig("enabled", "gemini-3-flash-preview")).toEqual({ includeThoughts: true });
    expect(googleThinkingConfig({ budget: 777 }, "gemini-3-pro-preview")).toEqual({ includeThoughts: true, thinkingBudget: 777 });
  });
  it("rejects what Gemini cannot express: n > 1, foreign raw tools, arbitrary URLs, foreign file ids", () => {
    const user = (part: ContentPart): Message[] => [{ role: "user", content: [part] }];
    expect(() => req([], { params: { n: 2 } }).render(target)).toThrow();
    expect(() => req([], { tools: [{ name: "w", parameters: {}, raw: { family: "openai_responses", value: {} } }] }).render(target)).toThrow();
    expect(() => req(user({ type: "image", source: { kind: "url", url: "https://example.com/a.png" } })).render(target)).toThrow();
    expect(() => req(user({ type: "file", source: { kind: "file_id", id: "f", family: "openai_completion" } })).render(target)).toThrow();
    expect((req(user({ type: "image", source: { kind: "url", url: "gs://b/a.png" } })).render(target).contents as any[])[0].parts)
      .toEqual([{ fileData: { fileUri: "gs://b/a.png" } }]);
  });
});

describe("C8 client request parse (Google ingress)", () => {
  it("extracts carriers before normalization (direct and companions), strips raw signatures, records none from user turns", () => {
    const carriers: CarrierRef[] = [];
    const parsed = GoogleRequest.parse({
      model: "models/svc",
      systemInstruction: { parts: [{ text: "sys" }] },
      contents: [
        { role: "user", parts: [{ text: "q", thoughtSignature: CARRIER }] },
        { role: "model", parts: [
          { thought: true, text: "t", thoughtSignature: CARRIER },
          { text: "", thoughtSignature: CARRIER },
          { text: "raw", thoughtSignature: SIG(1) },
          { functionCall: { id: "c1", name: "f", args: { a: 1 } }, thoughtSignature: CARRIER },
        ] },
        { role: "user", parts: [{ functionResponse: { id: "c1", name: "f", response: { output: "done" } } }] },
        { role: "model", parts: [{ text: "", thoughtSignature: CARRIER }] },
      ],
    }, undefined, { carriers });
    expect(carriers).toEqual([
      { run: 0, value: CARRIER, directPart: 0 }, { run: 0, value: CARRIER }, { run: 0, value: CARRIER, directPart: 2 }, { run: 1, value: CARRIER },
    ]);
    expect(parsed.requestedService).toBe("svc");
    expect(parsed.system).toBe("sys");
    expect(JSON.stringify(parsed.messages)).not.toContain("thoughtSignature");
    expect(parsed.messages[1]!.content).toEqual([
      { type: "reasoning", text: "t" }, { type: "text", text: "raw" }, { type: "tool_use", id: "c1", name: "f", input: { a: 1 } }]);
    expect(parsed.messages[2]!.content).toEqual([{ type: "tool_result", toolUseId: "c1", content: [{ type: "text", text: "done" }] }]);
  });
  it("pairs id-less results with id-less calls by name; parses params, tools and native fields", () => {
    const parsed = parseRequest("google_generative_ai", {
      contents: [
        { role: "model", parts: [{ functionCall: { name: "f" } }, { functionCall: { name: "f" } }] },
        { role: "user", parts: [{ functionResponse: { name: "f", response: { error: "boom" } } }, { functionResponse: { name: "f", response: { x: 1 } } },
          { inlineData: { mimeType: "application/pdf", data: "UEQ=" } }, { fileData: { fileUri: "gs://b/x" } }] },
      ],
      tools: [{ functionDeclarations: [{ name: "f", parametersJsonSchema: { type: "object" } }] }, { codeExecution: {} }],
      toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["f"] } },
      generationConfig: { temperature: 0.1, maxOutputTokens: 5, thinkingConfig: { thinkingBudget: 0, includeThoughts: false }, responseModalities: ["TEXT"] },
      safetySettings: [{ category: "x" }],
    });
    const [a, b] = parsed.messages[0]!.content as { id: string }[];
    const results = parsed.messages[1]!.content;
    expect(results.slice(0, 2)).toEqual([
      { type: "tool_result", toolUseId: a!.id, content: [{ type: "text", text: "boom" }], isError: true },
      { type: "tool_result", toolUseId: b!.id, content: [{ type: "text", text: '{"x":1}' }] }]);
    expect(results.slice(2)).toEqual([{ type: "file", source: { kind: "base64", mediaType: "application/pdf", data: "UEQ=" } },
      { type: "opaque", family: "google_generative_ai", value: { fileData: { fileUri: "gs://b/x" } }, required: true }]);
    expect(parsed.toolChoice).toEqual({ type: "tool", name: "f" });
    expect(parsed.tools?.map(t => t.name)).toEqual(["f", "codeExecution"]);
    expect(parsed.params).toMatchObject({ temperature: 0.1, maxTokens: 5, thinking: "disabled", includeThoughts: false,
      passthrough: { family: "google_generative_ai", params: { safetySettings: [{ category: "x" }], generationConfig: { responseModalities: ["TEXT"] } } } });
  });
});

describe("C8 client response render", () => {
  const content: ContentPart[] = [
    { type: "reasoning", text: "t", binding: owned(0, replay(SIG(1))) },
    { type: "text", text: "a", binding: owned(1) },
    { type: "tool_use", id: "c", name: "f", input: { x: 1 }, binding: owned(2, replay(SIG(2)), { publicId: "c", nativeId: "c" }) },
  ];
  const res = new GoogleResponse({ id: "r", model: "up", created: 1, content, stopReason: "tool_use", usage: { promptTokens: 3, completionTokens: 5, totalTokens: 8, reasoningTokens: 2 } });
  it("unsealed: native shape, no private bytes, STOP for tool_use", () => {
    const out = res.renderSelf("svc") as any;
    expect(out).toEqual({ candidates: [{ content: { role: "model", parts: [{ thought: true, text: "t" }, { text: "a" }, { functionCall: { id: "c", name: "f", args: { x: 1 } } }] },
      finishReason: "STOP", index: 0 }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 3, totalTokenCount: 8, thoughtsTokenCount: 2 },
      modelVersion: "svc", responseId: "r" });
  });
  it("sealed: one value per block on its own part, end record as companion; hidden thoughts become companions", () => {
    const sealer = fakeSealer();
    expect((res.renderSelf("svc", { sealer }) as any).candidates[0].content.parts).toEqual([
      { thought: true, text: "t", thoughtSignature: "B0" }, { text: "a", thoughtSignature: "B1" },
      { functionCall: { id: "c", name: "f", args: { x: 1 } }, thoughtSignature: "B2" }, { text: "", thoughtSignature: "E0,1,2" }]);
    expect((res.renderSelf("svc", { sealer: fakeSealer(), includeThoughts: false } as any) as any).candidates[0].content.parts[0])
      .toEqual({ text: "", thoughtSignature: "B0" });
  });
  const streamOf = (ctx: Record<string, unknown>, serialize = GoogleResponse.serializeStream) =>
    drain(serialize(fabricateStream({ id: "r", model: "up", created: 1, content, stopReason: "tool_use", usage: USAGE }, 1e9), { model: "svc", ...ctx }));
  it("SSE sealed: tails after streamed blocks, whole call with its value, end before finishReason", async () => {
    const lines = await streamOf({ sealer: fakeSealer(), blocks: new BlockAccumulator(generationBinder(SOURCE, TURN)) });
    const chunks = lines.map(l => JSON.parse(l.slice("data: ".length)));
    const parts = chunks.flatMap(c => c.candidates[0].content.parts);
    expect(parts).toEqual([{ thought: true, text: "t" }, { thought: true, text: "", thoughtSignature: "B0" }, { text: "a" }, { text: "", thoughtSignature: "B1" },
      { functionCall: { id: "c", name: "f", args: { x: 1 } }, thoughtSignature: "B2" }, { text: "", thoughtSignature: "E0,1,2" }]);
    expect(chunks.at(-1).candidates[0].finishReason).toBe("STOP");
    expect(chunks.slice(0, -1).every(c => c.candidates[0].finishReason === undefined)).toBe(true);
  });
  it("JSON array: closed only after the terminal chunk; unsealed carries no signature", async () => {
    const text = (await streamOf({}, GoogleResponse.serializeJsonArrayStream)).join("");
    const array = JSON.parse(text);
    expect(array.at(-1).candidates[0].finishReason).toBe("STOP");
    expect(text).not.toContain("thoughtSignature");
    const truncated = (await drain(GoogleResponse.serializeJsonArrayStream(from<StreamEvent>([
      { type: "start", id: "r", model: "m", created: 1 }, { type: "text_delta", text: "x", index: 0 }, { type: "finish", stopReason: null, incomplete: true }]), { model: "svc" }))).join("");
    expect(truncated.endsWith("]")).toBe(false);
  });
});

describe("C8 system: Gemini generation -> sealed Google client -> echoed request -> native replay", () => {
  it("restores each part's own signature only for the same producer", () => {
    const keyring = new ReplayKeyring(Buffer.alloc(32, 7));
    const env = createReplayEnvelope(keyring);
    const binding = keyring.clientBinding(1, "a".repeat(64));
    const source: AssistantSource = { ...SOURCE, provider: keyring.producerKey(1, "https://generativelanguage.googleapis.com/v1beta") };
    const upstream = GoogleResponse.parse(chunk([
      { thought: true, text: "think", thoughtSignature: SIG(1) }, { text: "answer", thoughtSignature: SIG(2) },
      { functionCall: { name: "f", args: { q: 1 } }, thoughtSignature: SIG(3) }], { finishReason: "STOP" }));
    const turn = newGenerationTurn();
    const stamped = upstream.withSource(source, turn);
    const client = stamped.renderSelf("svc", { sealer: env.createSealer(binding, source, turn) }) as any;
    const sent = JSON.stringify(client);
    for (const n of [1, 2, 3]) expect(sent).not.toContain(SIG(n));
    const modelTurn = client.candidates[0].content;
    const callId = modelTurn.parts.find((p: any) => p.functionCall).functionCall.id;
    const carriers: CarrierRef[] = [];
    const next = GoogleRequest.parse({ contents: [
      { role: "user", parts: [{ text: "q" }] }, modelTurn,
      { role: "user", parts: [{ functionResponse: { id: callId, name: "f", response: { output: "r" } } }] }] }, undefined, { carriers });
    expect(carriers.length).toBe(4);
    const restored = env.restoreProvenance(next.messages, carriers, binding);
    const rendered = req(restored).render({ upstreamModel: SOURCE.model }).contents as any[];
    expect(rendered[1].parts.map((p: any) => p.thoughtSignature)).toEqual([SIG(1), SIG(2), SIG(3)]);
    expect(env.restoreProvenance(next.messages, carriers, keyring.clientBinding(2, "b".repeat(64)))[1]!.content.some(p => "binding" in p && p.binding)).toBe(false);
  });
});
