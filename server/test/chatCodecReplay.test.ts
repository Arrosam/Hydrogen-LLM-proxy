import { describe, expect, it } from "vitest";
import { OpenAICompletionRequest, OpenAICompletionResponse } from "../src/core/format/completion";
import { COMPLETION_REPLAY, COMPLETION_REPLAY_RULES, normalizeCompletionToolId } from "../src/core/context/protocols/completion";
import { BlockAccumulator, fabricateStream, generationBinder, type StreamEvent } from "../src/core/ir/stream";
import type { ContentPart, Message } from "../src/core/ir/content";
import type { AssistantSource, BlockBinding, PartReplay } from "../src/core/ir/producer";
import type { CarrierRef, ClientReplaySealer } from "../src/core/envelope/types";
import { ENVELOPE_MARKERS } from "../src/core/envelope/markers";
import { DEFAULT_REPLAY_POLICY } from "../src/core/context/policy";

// Card C6 dev probes (self-written by the implementing agent; no separate-context
// test subagent was available in this session).

const SOURCE: AssistantSource = { protocol: "openai_completion", provider: "p1_probe", model: "m-1" };
const TURN = "t".repeat(32);
const CARRIER = Buffer.from(ENVELOPE_MARKERS.MAGIC + "\x01payload-bytes").toString("base64");
const TARGET = { upstreamModel: "up" };

async function* from<T>(items: T[]): AsyncGenerator<T> { for (const item of items) yield item; }
async function drain<T>(gen: AsyncIterable<T>): Promise<T[]> { const out: T[] = []; for await (const x of gen) out.push(x); return out; }
const sse = (...chunks: unknown[]): string[] => [...chunks.map(c => `data: ${JSON.stringify(c)}\n\n`), "data: [DONE]\n\n"];
const frames = (lines: string[]): Record<string, any>[] =>
  lines.filter(l => !l.includes("[DONE]")).map(l => JSON.parse(l.slice("data: ".length)));
const bound = (ordinal: number, replay?: PartReplay): BlockBinding => ({ source: SOURCE, turn: TURN, ordinal, ...(replay ? { replay } : {}) });

/** Records what was sealed; values are opaque labels (codecs never open them). */
function fakeSealer(): ClientReplaySealer & { finished: number[][] } {
  const finished: number[][] = [];
  return {
    finished,
    closeBlock: (_part: ContentPart, binding: BlockBinding) => [`B${binding.ordinal}`],
    finish: (ordinals: readonly number[]) => { finished.push([...ordinals]); return [`E${ordinals.join(",")}`]; },
  };
}

describe("C6 rules: openai_completion", () => {
  it("normalizes ids to the charset and the 40-char limit (BVA 40/41)", () => {
    expect(normalizeCompletionToolId("call.a/b")).toBe("call_a_b");
    expect(normalizeCompletionToolId("x".repeat(40))).toHaveLength(40);
    expect(normalizeCompletionToolId("x".repeat(41))).toHaveLength(COMPLETION_REPLAY.MAX_TOOL_ID_LENGTH);
  });
  it("keeps composite {call_id}|{item_id} ids unique like pi-ai", () => {
    expect(normalizeCompletionToolId("call_1|fc_2")).toBe("call_1_fc_2");
    const long = "call_abc|" + "+/=".repeat(200);
    const a = normalizeCompletionToolId(long);
    expect(a.length).toBeLessThanOrEqual(40);
    expect(a).toMatch(/^call_abc_[a-z0-9]+$/);
    expect(normalizeCompletionToolId(long + "x")).not.toBe(a);
  });
  it("validates chat_details only on reasoning with a non-empty object list (decision table)", () => {
    const details: PartReplay = { kind: "chat_details", details: [{ type: "reasoning.encrypted", data: "x" }] };
    const r = COMPLETION_REPLAY_RULES;
    expect(r.isValidReplay({ type: "reasoning", text: "" }, details)).toBe(true);
    expect(r.isValidReplay({ type: "text", text: "a" }, details)).toBe(false);
    expect(r.isValidReplay({ type: "reasoning", text: "" }, { kind: "chat_details", details: [] })).toBe(false);
    expect(r.isValidReplay({ type: "reasoning", text: "" }, { kind: "chat_details", details: ["s"] })).toBe(false);
    expect(r.isValidReplay({ type: "reasoning", text: "" }, { kind: "anthropic_signature", signature: "s" })).toBe(false);
  });
  it("has no prefix binding, reordering or dummy signatures; detects replay rejections on 400 only", () => {
    const r = COMPLETION_REPLAY_RULES;
    expect([r.protocol, r.prefixBound, r.foreignReasoningFirst, r.needsDummySignature("gemini-3"), r.maxToolIdLength])
      .toEqual(["openai_completion", false, false, false, 40]);
    expect(r.isReplayRejection(400, "The reasoning_content in the thinking mode must be passed back")).toBe(true);
    expect(r.isReplayRejection(400, "invalid reasoning_details")).toBe(true);
    expect(r.isReplayRejection(500, "reasoning_content")).toBe(false);
    expect(r.isReplayRejection(400, "bad temperature")).toBe(false);
  });
});

describe("C6 O7: client tool_calls[].index is the call ordinal", () => {
  const toolIndexes = (lines: string[]) => frames(lines).flatMap(f => f.choices?.[0]?.delta?.tool_calls ?? []).map((c: any) => c.index);
  it("fabricated [text, tool, tool] streams indexes 0,1 (not content positions 1,2)", async () => {
    const content: ContentPart[] = [{ type: "text", text: "hi" },
      { type: "tool_use", id: "a", name: "f", input: { x: 1 } }, { type: "tool_use", id: "b", name: "g", input: {} }];
    const data = { id: "r", model: "m", created: 1, content, stopReason: "tool_use" as const, usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } };
    const idx = toolIndexes(await drain(OpenAICompletionResponse.serializeStream(fabricateStream(data, 1e9), { model: "m" })));
    expect([...new Set(idx)]).toEqual([0, 1]);
  });
  it("relayed block indexes (1, then 3) map to 0, 1 for start and args alike", async () => {
    const events: StreamEvent[] = [{ type: "start", id: "r", model: "m", created: 1 },
      { type: "tool_start", index: 1, id: "a", name: "f" }, { type: "tool_args_delta", index: 1, delta: "{}" },
      { type: "tool_start", index: 3, id: "b", name: "g" }, { type: "tool_args_delta", index: 3, delta: "{}" },
      { type: "finish", stopReason: "tool_use" }];
    expect(toolIndexes(await drain(OpenAICompletionResponse.serializeStream(from(events), { model: "m" })))).toEqual([0, 0, 1, 1]);
  });
});

describe("C6 client request parse: carriers", () => {
  const body = {
    model: "svc",
    messages: [
      { role: "user", content: "q" },
      { role: "assistant", content: "first" },
      { role: "user", content: "q2" },
      { role: "assistant", content: "second", reasoning_content: "R",
        reasoning_details: [
          { type: "reasoning.encrypted", data: "opaque-by-format", index: 0, format: ENVELOPE_MARKERS.CHAT_DETAIL_FORMAT },
          { type: "reasoning.encrypted", data: CARRIER, index: 1 },
          { type: "reasoning.text", text: "detail alias" },
        ] },
    ],
  };
  it("collects carriers with the raw assistant run and keeps them out of the model input", () => {
    const carriers: CarrierRef[] = [];
    const req = OpenAICompletionRequest.parse(body, undefined, { carriers });
    expect(carriers).toEqual([{ run: 1, value: "opaque-by-format" }, { run: 1, value: CARRIER }]);
    const last = req.messages.filter(m => m.role === "assistant").at(-1)!;
    expect(JSON.stringify(last)).not.toContain(CARRIER);
    // the plain field wins over detail text: no double count
    expect(last.content.filter(p => p.type === "reasoning").map(p => (p as { text: string }).text)).toEqual(["R"]);
  });
  it("strips carriers even without a sink, and plain details give readable text only", () => {
    const req = OpenAICompletionRequest.parse({ model: "s", messages: [{ role: "assistant", content: "a",
      reasoning_details: [{ type: "reasoning.text", text: "T", id: "rs_raw" }, { type: "x", data: CARRIER }] }] });
    const parts = req.messages[0].content;
    expect(parts.find(p => p.type === "reasoning")).toEqual({ type: "reasoning", text: "T" });
    expect(JSON.stringify(parts)).not.toContain(CARRIER);
  });
});

describe("C6 upstream render", () => {
  const owned: PartReplay = { kind: "chat_details", details: [{ type: "reasoning.encrypted", data: "native", index: 0 }] };
  const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "q" }] }, { role: "assistant", content: [
    { type: "reasoning", text: "think", binding: bound(0, owned) },
    { type: "reasoning", text: "", binding: bound(1, { kind: "anthropic_redacted", data: "secret" }) },
    { type: "text", text: "a" },
    { type: "tool_use", id: "c1", name: "f", input: {} }] },
  { role: "user", content: [{ type: "tool_result", toolUseId: "c1", content: [{ type: "text", text: "r" }] }] }];
  const assistantOf = (policy?: typeof DEFAULT_REPLAY_POLICY): Record<string, unknown> =>
    (new OpenAICompletionRequest({ requestedService: "s", messages, params: {}, stream: false })
      .render({ ...TARGET, ...(policy ? { replayPolicy: policy } : {}) }).messages as Record<string, unknown>[])[1];
  it("writes exactly the configured field and owned details verbatim; never redacted bytes", () => {
    for (const field of ["reasoning_content", "reasoning", "reasoning_text"] as const) {
      const entry = assistantOf({ ...DEFAULT_REPLAY_POLICY, chatReasoningField: field });
      expect(Object.keys(entry).filter(k => k.startsWith("reasoning") && k !== "reasoning_details")).toEqual([field]);
      expect(entry[field]).toBe("think");
      expect(entry.reasoning_details).toEqual((owned as { details: unknown[] }).details);
      expect(JSON.stringify(entry)).not.toContain("secret");
    }
  });
  it("without a resolved policy keeps the pre-rewrite three spellings (coexistence until C13)", () => {
    const entry = assistantOf();
    expect([entry.reasoning_content, entry.reasoning, entry.reasoning_text]).toEqual(["think", "think", "think"]);
  });
});

describe("C6 upstream parse: native details and block indexes", () => {
  const chunks = [
    { id: "c", model: "m", choices: [{ delta: { reasoning: "a", reasoning_details: [{ type: "reasoning.text", text: "a", index: 0 }] } }] },
    { choices: [{ delta: { reasoning_details: [{ type: "reasoning.text", text: "b", index: 0 }, { type: "reasoning.encrypted", data: "ENC", index: 1 }] } }] },
    { choices: [{ delta: { content: "hi" } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: "f", arguments: "{}" } }] } }] },
    { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
  ];
  const expectedDetails = [{ type: "reasoning.text", text: "ab", index: 0 }, { type: "reasoning.encrypted", data: "ENC", index: 1 }];
  it("assembles details by index through completion onto reasoning_stop; field text counted once", async () => {
    const events = await drain(OpenAICompletionResponse.parseStream(from(sse(...chunks))));
    expect(events.filter(e => e.type === "reasoning_delta").map(e => (e as { text: string }).text)).toEqual(["a"]);
    const stop = events.find(e => e.type === "reasoning_stop") as Extract<StreamEvent, { type: "reasoning_stop" }>;
    expect(stop.replay).toEqual({ kind: "chat_details", details: expectedDetails });
    const idx = (t: string) => (events.find(e => e.type === t) as { index: number }).index;
    expect(new Set([idx("reasoning_start"), idx("text_delta"), idx("tool_start")]).size).toBe(3);
    const types = events.map(e => e.type);
    expect(types.indexOf("tool_stop")).toBeLessThan(types.indexOf("finish"));
  });
  it("a cut-off stream closes no block", async () => {
    const events = await drain(OpenAICompletionResponse.parseStream(from(sse(...chunks.slice(0, 3)).slice(0, -1))));
    expect(events.some(e => e.type === "reasoning_stop" || e.type === "text_stop")).toBe(false);
    expect(events.at(-1)).toMatchObject({ type: "finish", incomplete: true });
  });
  it("a buffered body yields the same parts with pending replay on the reasoning part", () => {
    const res = OpenAICompletionResponse.parse({ id: "c", model: "m", choices: [{ finish_reason: "tool_calls", message: {
      reasoning: "ab", reasoning_details: expectedDetails, content: "hi", tool_calls: [{ id: "call_1", function: { name: "f", arguments: "{}" } }] } }] });
    expect(res.content.map(p => p.type)).toEqual(["reasoning", "text", "tool_use"]);
    const reasoning = res.content[0] as { text: string; binding?: BlockBinding };
    expect(reasoning.text).toBe("ab");
    expect(reasoning.binding?.replay).toEqual({ kind: "chat_details", details: expectedDetails });
  });
});

describe("C6 client render with a sealer", () => {
  const content: ContentPart[] = [{ type: "reasoning", text: "r" }, { type: "text", text: "a" }, { type: "tool_use", id: "c1", name: "f", input: {} }];
  const data = { id: "r", model: "m", created: 1, content, stopReason: "tool_use" as const, usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 } };
  const isCarrier = (d: any) => d.type === "reasoning.encrypted" && d.format === ENVELOPE_MARKERS.CHAT_DETAIL_FORMAT;
  it("buffered: one record per bound block, then the end record; never the raw native details", () => {
    const res = new OpenAICompletionResponse(data).withSource(SOURCE, TURN);
    const details = (res.renderSelf("svc", { sealer: fakeSealer() }) as any).choices[0].message.reasoning_details;
    expect(details.every(isCarrier)).toBe(true);
    expect(details.map((d: any) => [d.data, d.index])).toEqual([["B0", 0], ["B1", 1], ["B2", 2], ["E0,1,2", 3]]);
  });
  it("buffered: unbound content needs no carrier", () => {
    const msg = (new OpenAICompletionResponse(data).renderSelf("svc", { sealer: fakeSealer() }) as any).choices[0].message;
    expect(msg.reasoning_details).toBeUndefined();
  });
  it("stream: records as blocks close, end before finish_reason, detail indexes monotonic", async () => {
    const sealer = fakeSealer();
    const lines = await drain(OpenAICompletionResponse.serializeStream(fabricateStream(data, 1e9),
      { model: "svc", sealer, blocks: new BlockAccumulator(generationBinder(SOURCE, TURN)) }));
    const fs = frames(lines);
    const details = fs.flatMap(f => f.choices?.[0]?.delta?.reasoning_details ?? []);
    expect(details.every(isCarrier)).toBe(true);
    expect(details.map((d: any) => d.index)).toEqual(details.map((_: unknown, i: number) => i));
    expect(details.at(-1).data).toBe("E0,1,2");
    const finishAt = fs.findIndex(f => f.choices?.[0]?.finish_reason);
    const lastDetailAt = fs.findLastIndex(f => f.choices?.[0]?.delta?.reasoning_details);
    expect(lastDetailAt).toBeLessThan(finishAt);
  });
  it("stream: an incomplete finish issues no end record", async () => {
    const sealer = fakeSealer();
    const events: StreamEvent[] = [{ type: "start", id: "r", model: "m", created: 1 },
      { type: "text_delta", text: "a", index: 0 }, { type: "finish", stopReason: null, incomplete: true }];
    await drain(OpenAICompletionResponse.serializeStream(from(events),
      { model: "svc", sealer, blocks: new BlockAccumulator(generationBinder(SOURCE, TURN)) }));
    expect(sealer.finished).toEqual([]);
  });
});
