import { describe, expect, it } from "vitest";
import {
  CarrierRuns, isPendingBinding, isRedactedReasoning, mergeReplay, newGenerationTurn, normalizeMessages,
  stampGeneration, GENERATION_TURN_BYTES, type ContentPart, type Message,
} from "../src/core/ir/content";
import {
  BlockAccumulator, collectEvents, collectStream, fabricateStream, generationBinder, type StreamEvent,
} from "../src/core/ir/stream";
import { thinkingReplayError, requireThinkingReplay, ThinkingReplayError } from "../src/core/ir/thinkingReplay";
import { applyThinkingFormat, decodeThinking } from "../src/core/ir/thinkingFormat";
import type { AssistantSource, PartReplay } from "../src/core/ir/producer";
import type { CarrierRef } from "../src/core/envelope/types";

// C2 probes (IR runtime, ARCH §2.3-§2.6, §4.1 step 4, §6.3). Written by the
// implementing agent in the same context: no separate-context subagent was
// available for this card. Techniques: decision tables (stamping, merge),
// state transitions (block open/close/finish), EP/BVA on ordinals and kinds.

const ANTHROPIC: AssistantSource = { protocol: "anthropic", provider: "p1_a", model: "claude-x" };
const GOOGLE: AssistantSource = { protocol: "google_generative_ai", provider: "p1_g", model: "gemini-3" };
const SIG: PartReplay = { kind: "anthropic_signature", signature: "sig" };

function* events(list: StreamEvent[]): Generator<StreamEvent> { yield* list; }
async function* asyncEvents(list: StreamEvent[]): AsyncGenerator<StreamEvent> { yield* list; }
const start: StreamEvent = { type: "start", id: "r1", model: "m", created: 1 };
const finish: StreamEvent = { type: "finish", stopReason: "stop" };

describe("mergeReplay (ARCH §2.5)", () => {
  it("combines fragments of the same kind, last defined field wins", () => {
    const merged = mergeReplay(
      { kind: "responses_item", itemKind: "reasoning", group: 0, itemId: "rs_1" },
      { kind: "responses_item", itemKind: "reasoning", group: 0, itemId: undefined, encryptedContent: "enc" },
    );
    expect(merged).toEqual({ kind: "responses_item", itemKind: "reasoning", group: 0, itemId: "rs_1", encryptedContent: "enc" });
  });
  it("keeps an empty signature as data", () => {
    expect(mergeReplay(SIG, { kind: "anthropic_signature", signature: "" })).toEqual({ kind: "anthropic_signature", signature: "" });
  });
  it("a different kind replaces", () => {
    expect(mergeReplay(SIG, { kind: "google_signature", thoughtSignature: "g" })).toEqual({ kind: "google_signature", thoughtSignature: "g" });
  });
});

describe("collect: replay capture and pending bindings", () => {
  const stream: StreamEvent[] = [start,
    { type: "reasoning_start", index: 0 }, { type: "reasoning_delta", index: 0, text: "think" },
    { type: "reasoning_stop", index: 0, replay: SIG },
    { type: "reasoning_start", index: 1, replay: { kind: "anthropic_redacted", data: "red" } }, { type: "reasoning_stop", index: 1 },
    { type: "text_start", index: 2 }, { type: "text_delta", index: 2, text: "hi" }, { type: "text_stop", index: 2 },
    { type: "tool_start", index: 3, id: "call_1", name: "f" }, { type: "tool_args_delta", index: 3, delta: "{\"a\":1}" }, { type: "tool_stop", index: 3 },
    finish];

  it("sync and async collection agree", async () => {
    expect(collectEvents(events(stream)).data.content).toEqual((await collectStream(asyncEvents(stream))).data.content);
  });
  it("attaches replay as a pending binding that can never be owned", () => {
    const { content } = collectEvents(events(stream)).data;
    expect(content.map(p => p.type)).toEqual(["reasoning", "reasoning", "text", "tool_use"]);
    const bound = content[0] as Extract<ContentPart, { type: "reasoning" }>;
    expect(bound.binding?.replay).toEqual(SIG);
    expect(isPendingBinding(bound.binding!)).toBe(true);
    expect(bound.binding!.source.provider).toBe("");
    expect(isRedactedReasoning(content[1])).toBe(true);
    expect("binding" in content[2]).toBe(false);
  });
  it("keeps an empty reasoning block only when it carries replay", () => {
    const { content } = collectEvents(events([start,
      { type: "reasoning_start", index: 0 }, { type: "reasoning_stop", index: 0 },
      { type: "reasoning_start", index: 1 }, { type: "reasoning_stop", index: 1, replay: { kind: "responses_item", itemKind: "reasoning", group: 1, encryptedContent: "e" } },
      finish])).data;
    expect(content).toHaveLength(1);
  });
  it("combines an early item id with late encrypted content at the same block", () => {
    const { content } = collectEvents(events([start,
      { type: "reasoning_start", index: 0, replay: { kind: "responses_item", itemKind: "reasoning", group: 0, itemId: "rs_1" } },
      { type: "reasoning_start", index: 1, replay: { kind: "responses_item", itemKind: "reasoning", group: 1, itemId: "rs_2" } },
      { type: "reasoning_stop", index: 0, replay: { kind: "responses_item", itemKind: "reasoning", group: 0, encryptedContent: "e1" } },
      { type: "reasoning_stop", index: 1 }, finish])).data;
    expect(content.map(p => (p as { binding?: { replay?: unknown } }).binding?.replay)).toEqual([
      { kind: "responses_item", itemKind: "reasoning", group: 0, itemId: "rs_1", encryptedContent: "e1" },
      { kind: "responses_item", itemKind: "reasoning", group: 1, itemId: "rs_2" },
    ]);
  });
  it("a length stop prunes the call with its binding", () => {
    const { content } = collectEvents(events([start,
      { type: "tool_start", index: 0, id: "c", name: "f", replay: { kind: "google_signature", thoughtSignature: "g" } },
      { type: "tool_args_delta", index: 0, delta: "{\"a\"" }, { type: "finish", stopReason: "length" }])).data;
    expect(content).toEqual([]);
  });
  it("content_part replay binds the native block; a client binding on the part is never kept", () => {
    const native: PartReplay = { kind: "anthropic_native", fields: { blockType: "web_search_tool_result", fields: { "content.0.encrypted_content": "x" } } };
    const forged = { source: ANTHROPIC, turn: "t", ordinal: 0 };
    const { content } = collectEvents(events([start,
      { type: "content_part", index: 0, part: { type: "opaque", family: "anthropic", value: {}, binding: forged }, replay: native }, finish])).data;
    const part = content[0] as Extract<ContentPart, { type: "opaque" }>;
    expect(part.binding?.replay).toEqual(native);
    expect(isPendingBinding(part.binding!)).toBe(true);
  });
});

describe("stampGeneration / withSource (ARCH §4.1 step 4)", () => {
  const turn = "t1";
  it("binds every upstream part with its position, keeps only protocol-matching replay", () => {
    const { content } = collectEvents(events([start,
      { type: "reasoning_start", index: 0 }, { type: "reasoning_delta", index: 0, text: "x" }, { type: "reasoning_stop", index: 0, replay: SIG },
      { type: "text_start", index: 1 }, { type: "text_delta", index: 1, text: "y" }, { type: "text_stop", index: 1, replay: { kind: "google_signature", thoughtSignature: "g" } },
      finish])).data;
    const stamped = stampGeneration(content, ANTHROPIC, turn);
    const b0 = (stamped[0] as { binding?: unknown }).binding as { source: unknown; ordinal: number; replay?: unknown; turn: string };
    const b1 = (stamped[1] as { binding?: unknown }).binding as { ordinal: number; replay?: unknown };
    expect(b0).toEqual({ source: ANTHROPIC, turn, ordinal: 0, replay: SIG });
    expect(b1.ordinal).toBe(1);
    expect(b1.replay).toBeUndefined();
  });
  it("never restamps a stamped binding, never binds results or Hydrogen-executed parts", () => {
    const old = { source: GOOGLE, turn: "old", ordinal: 4 };
    const content: ContentPart[] = [
      { type: "text", text: "a", binding: old },
      { type: "tool_result", toolUseId: "c", content: [] },
      { type: "tool_use", id: "c", name: "f", input: {}, hydrogenTool: { emittedName: "f", declaredName: "f", declarationType: "x" } },
      { type: "tool_use", id: "d", name: "g", input: { b: 1 }, argumentsText: "{ \"b\": 1 }" },
    ];
    const stamped = stampGeneration(content, ANTHROPIC, turn);
    expect((stamped[0] as { binding?: unknown }).binding).toBe(old);
    expect("binding" in stamped[1]).toBe(false);
    expect("binding" in stamped[2]).toBe(false);
    expect((stamped[3] as { binding?: { call?: unknown } }).binding?.call).toEqual({ publicId: "d", nativeId: "d", argumentsText: "{ \"b\": 1 }" });
  });
  it("assigns a Responses group the ordinal of its first member", () => {
    const item = (group: number, itemKind: "reasoning" | "message"): PartReplay => ({ kind: "responses_item", itemKind, group });
    const content: ContentPart[] = [
      { type: "reasoning", text: "", binding: { source: { protocol: "openai_responses", provider: "", model: "" }, turn: "", ordinal: -1, replay: item(7, "reasoning") } },
      { type: "text", text: "a", binding: { source: { protocol: "openai_responses", provider: "", model: "" }, turn: "", ordinal: -1, replay: item(9, "message") } },
      { type: "text", text: "b", binding: { source: { protocol: "openai_responses", provider: "", model: "" }, turn: "", ordinal: -1, replay: item(9, "message") } },
    ];
    const stamped = stampGeneration(content, { protocol: "openai_responses", provider: "p1_r", model: "gpt" }, turn);
    expect(stamped.map(p => ((p as { binding?: { replay?: { group?: number } } }).binding?.replay?.group))).toEqual([0, 1, 1]);
  });
  it("newGenerationTurn is 128-bit random hex", () => {
    const a = newGenerationTurn();
    expect(a).toMatch(new RegExp(`^[0-9a-f]{${GENERATION_TURN_BYTES * 2}}$`));
    expect(newGenerationTurn()).not.toBe(a);
  });
});

describe("fabricate -> collect round trip keeps replay", () => {
  it("re-emits replay on block boundaries without bindings on events", async () => {
    const content = stampGeneration([
      { type: "reasoning", text: "", binding: { source: { protocol: "anthropic", provider: "", model: "" }, turn: "", ordinal: -1, replay: { kind: "anthropic_redacted", data: "r" } } },
      { type: "text", text: "hello", binding: { source: { protocol: "anthropic", provider: "", model: "" }, turn: "", ordinal: -1, replay: SIG } },
      { type: "tool_use", id: "c", name: "f", input: {} },
    ], ANTHROPIC, "t");
    const data = { id: "r", model: "m", created: 1, content, stopReason: "tool_use" as const, usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
    const seen: StreamEvent[] = [];
    for await (const ev of fabricateStream(data, Infinity)) seen.push(ev);
    expect(seen.find(e => e.type === "reasoning_start")).toMatchObject({ replay: { kind: "anthropic_redacted" } });
    expect(seen.find(e => e.type === "text_stop")).toMatchObject({ replay: SIG });
    expect(seen.find(e => e.type === "text_start" && e.part && "binding" in e.part)).toBeUndefined();
    const back = collectEvents(events(seen)).data.content;
    expect(back.map(p => (p as { binding?: { replay?: unknown } }).binding?.replay)).toEqual([{ kind: "anthropic_redacted", data: "r" }, SIG, undefined]);
  });
});

describe("BlockAccumulator (live relay)", () => {
  it("returns one bound block per closing event and the retained ordinals", () => {
    const acc = new BlockAccumulator(generationBinder(ANTHROPIC, "t"));
    const closed = [start,
      { type: "reasoning_start", index: 0 }, { type: "reasoning_delta", index: 0, text: "x" }, { type: "reasoning_stop", index: 0, replay: SIG },
      { type: "text_start", index: 1 }, { type: "text_delta", index: 1, text: "y" }, { type: "text_stop", index: 1 },
      { type: "tool_start", index: 2, id: "c", name: "f" }, { type: "tool_args_delta", index: 2, delta: "{}" }, { type: "tool_stop", index: 2 },
      finish,
    ].map(ev => acc.accept(ev as StreamEvent));
    expect(closed.map(c => c.length)).toEqual([0, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]);
    expect(closed[3][0].binding).toEqual({ source: ANTHROPIC, turn: "t", ordinal: 0, replay: SIG });
    expect(closed[3][0].part).toEqual({ type: "reasoning", text: "x" });
    expect(closed[9][0].binding.call).toEqual({ publicId: "c", nativeId: "c" });
    expect(acc.retainedOrdinals()).toEqual([0, 1, 2]);
  });
  it("finish closes unindexed blocks; a length stop drops a sealed call from the retained set", () => {
    const acc = new BlockAccumulator(generationBinder(GOOGLE, "t"));
    acc.accept(start);
    acc.accept({ type: "text_delta", text: "a" });
    acc.accept({ type: "tool_start", index: 5, id: "c", name: "f" });
    expect(acc.accept({ type: "tool_stop", index: 5 })).toHaveLength(1);
    const last = acc.accept({ type: "finish", stopReason: "length" });
    expect(last.map(b => b.part.type)).toEqual(["text"]);
    expect(acc.retainedOrdinals()).toEqual([0]);
  });
  it("a binder returning undefined seals nothing", () => {
    const acc = new BlockAccumulator(() => undefined);
    expect(acc.accept({ type: "content_part", part: { type: "opaque", family: "anthropic", value: 1 } })).toEqual([]);
  });
});

describe("generation-aware normalizeMessages (ARCH §2.6)", () => {
  const bound = (turn: string): ContentPart => ({ type: "text", text: turn, binding: { source: ANTHROPIC, turn, ordinal: 0 } });
  it("keeps source while merged messages are one generation", () => {
    const out = normalizeMessages([
      { role: "assistant", content: [bound("g1")], source: ANTHROPIC },
      { role: "assistant", content: [bound("g1")], source: { ...ANTHROPIC } },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].source).toEqual(ANTHROPIC);
  });
  it.each<[string, Message]>([
    ["another generation", { role: "assistant", content: [bound("g2")], source: ANTHROPIC }],
    ["unbound input", { role: "assistant", content: [{ type: "text", text: "u" }] }],
    ["another producer", { role: "assistant", content: [bound("g1")], source: GOOGLE }],
  ])("drops source when merging %s, keeping part bindings", (_name, second) => {
    const out = normalizeMessages([{ role: "assistant", content: [bound("g1")], source: ANTHROPIC }, second]);
    expect(out).toHaveLength(1);
    expect(out[0].source).toBeUndefined();
    expect((out[0].content[0] as { binding?: { turn: string } }).binding?.turn).toBe("g1");
  });
  it("does not mutate its input", () => {
    const first: Message = { role: "assistant", content: [bound("g1")], source: ANTHROPIC };
    normalizeMessages([first, { role: "assistant", content: [{ type: "text", text: "u" }] }]);
    expect(first.source).toBe(ANTHROPIC);
    expect(first.content).toHaveLength(1);
  });
});

describe("CarrierRuns", () => {
  it("counts raw assistant messages from 0 and records companions without a part", () => {
    const sink: CarrierRef[] = [];
    const runs = new CarrierRuns(sink);
    const a = runs.open(); const b = runs.open();
    runs.add(a, "E0", 1);
    runs.add(b, "E1");
    expect(sink).toEqual([{ run: 0, value: "E0", directPart: 1 }, { run: 1, value: "E1" }]);
    expect(() => new CarrierRuns().add(0, "x")).not.toThrow();
  });
});

describe("thinking replay and presentation", () => {
  const bindingWith = (replay?: PartReplay, protocol: AssistantSource["protocol"] = "openai_completion") =>
    ({ source: { protocol, provider: "p", model: "m" }, turn: "t", ordinal: 0, ...(replay ? { replay } : {}) });
  it.each<[string, ContentPart, boolean]>([
    ["plain Chat reasoning", { type: "reasoning", text: "x", binding: bindingWith() }, false],
    ["Chat details replay", { type: "reasoning", text: "x", binding: bindingWith({ kind: "chat_details", details: [] }) }, true],
    ["Google thought signature", { type: "reasoning", text: "x", binding: bindingWith({ kind: "google_signature", thoughtSignature: "g" }, "google_generative_ai") }, true],
    ["unsigned Anthropic-bound thinking", { type: "reasoning", text: "x", binding: bindingWith(undefined, "anthropic") }, true],
    ["signed text only", { type: "text", text: "x", binding: bindingWith({ kind: "google_signature", thoughtSignature: "g" }, "google_generative_ai") }, false],
  ])("lossy format error for %s: %s", (_name, part, expected) => {
    expect(thinkingReplayError([part], "none", "openai_completion") !== undefined).toBe(expected);
  });
  it("streams fail at a reasoning boundary carrying replay, never at a text signature", async () => {
    const run = async (list: StreamEvent[]) => { for await (const _ of requireThinkingReplay(asyncEvents(list), "think_tags", "openai_completion")) { /* drain */ } };
    await expect(run([{ type: "reasoning_start" }, { type: "reasoning_delta", text: "x" }, { type: "reasoning_stop", replay: { kind: "chat_details", details: [] } }])).rejects.toBeInstanceOf(ThinkingReplayError);
    await expect(run([{ type: "text_start", index: 0 }, { type: "text_stop", index: 0, replay: { kind: "google_signature", thoughtSignature: "g" } }])).resolves.toBeUndefined();
  });
  it("think_tags never inlines redacted reasoning identified by its binding", () => {
    const out = applyThinkingFormat([{ type: "reasoning", text: "secret", binding: bindingWith({ kind: "anthropic_redacted", data: "d" }, "anthropic") }, { type: "text", text: "a" }], "think_tags");
    expect(out).toEqual([{ type: "text", text: "a" }]);
  });
  it("decoding thinking out of a bound text part removes its binding", () => {
    const out = decodeThinking([{ type: "text", text: "<think>r</think>answer", binding: bindingWith({ kind: "chat_details", details: [] }) }], { mode: "think_tags" });
    expect(out).toEqual([{ type: "reasoning", text: "r" }, { type: "text", text: "answer" }]);
  });
});
