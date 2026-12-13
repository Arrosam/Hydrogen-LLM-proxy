import { describe, expect, it } from "vitest";
import "../src/core/format";
import { AnthropicRequest, AnthropicResponse } from "../src/core/format/anthropic";
import {
  ANTHROPIC_REPLAY, ANTHROPIC_REPLAY_RULES, extractNativeFields, mergeNativeFields, normalizeAnthropicToolId,
} from "../src/core/context/protocols/anthropic";
import { BlockAccumulator, collectStream, type StreamContext, type StreamEvent } from "../src/core/ir/stream";
import type { ContentPart, ReasoningPart } from "../src/core/ir/content";
import type { BlockBinding, PartReplay } from "../src/core/ir/producer";
import type { CarrierRef, ClientReplaySealer } from "../src/core/envelope/types";

// C5 probes (ARCH §4.2 rules, §5.1, §6.2-§6.4). Written by the implementing
// agent (no separate-context test agent was available); black-box over the
// card's public surface. Techniques: EP and BVA for tool ids and carrier
// values, decision tables for replay validity and rejection detection, state
// transitions for the client stream's block lifecycle.

const SOURCE = Object.freeze({ protocol: "anthropic" as const, provider: "p1_test", model: "claude-test" });
const bind = (ordinal: number, replay?: PartReplay): BlockBinding => ({ source: SOURCE, turn: "t1", ordinal, ...(replay ? { replay } : {}) });
/** A Hydrogen carrier: standard base64 starting with the frozen magic. */
const carrier = (tag: string): string => Buffer.from("HYr2" + "\x01" + tag.padEnd(16, "x"), "latin1").toString("base64");
const search = (encrypted = "ENC") => ({ type: "web_search_tool_result", tool_use_id: "srvtoolu_1",
  content: [{ type: "web_search_result", url: "https://example.test", title: "t", encrypted_content: encrypted }] });

/** Records every sealed block; returns one value per call (plus extras on demand). */
function fakeSealer(fragments = 1) {
  const closed: Array<{ part: ContentPart; binding: BlockBinding }> = [];
  const finished: number[][] = [];
  const sealer: ClientReplaySealer = {
    closeBlock(part, binding) { closed.push({ part, binding }); return Array.from({ length: fragments }, (_, i) => `E${binding.ordinal}.${i}`); },
    finish(ordinals) { finished.push([...ordinals]); return ["END"]; },
  };
  return { sealer, closed, finished };
}

async function* from(events: StreamEvent[]): AsyncGenerator<StreamEvent> { yield* events; }
async function collectText(gen: AsyncGenerator<string>): Promise<Array<Record<string, any>>> {
  const out: Array<Record<string, any>> = [];
  for await (const chunk of gen) for (const line of chunk.split("\n")) if (line.startsWith("data: ")) out.push(JSON.parse(line.slice(6)));
  return out;
}

describe("C5 rules: tool ids (EP/BVA)", () => {
  it.each([
    ["toolu_01AbC-9", "toolu_01AbC-9"],
    ["call.1:x y", "call_1_x_y"],
    ["a".repeat(64), "a".repeat(64)],
    ["a".repeat(65), "a".repeat(64)],
    ["", ""],
  ])("normalizes %j", (input, expected) => {
    expect(normalizeAnthropicToolId(input)).toBe(expected);
    expect(ANTHROPIC_REPLAY_RULES.normalizeToolId(input)).toBe(expected);
  });

  it("declares the Anthropic rule constants", () => {
    expect(ANTHROPIC_REPLAY_RULES).toMatchObject({ protocol: "anthropic", prefixBound: true, foreignReasoningFirst: true, maxToolIdLength: 64 });
    expect(ANTHROPIC_REPLAY_RULES.needsDummySignature("claude-sonnet-4")).toBe(false);
  });
});

describe("C5 rules: isValidReplay decision table", () => {
  const reasoning = (text: string): ContentPart => ({ type: "reasoning", text });
  const opaque: ContentPart = { type: "opaque", family: "anthropic", value: extractNativeFields(search()).value };
  const native = (fields: Record<string, unknown>, blockType = "web_search_tool_result"): PartReplay => ({ kind: "anthropic_native", fields: { blockType, fields } });
  it.each<[string, ContentPart, PartReplay, boolean]>([
    ["signature on reasoning", reasoning("t"), { kind: "anthropic_signature", signature: "sig" }, true],
    ["empty signature is replay data", reasoning("t"), { kind: "anthropic_signature", signature: "" }, true],
    ["signature on text", { type: "text", text: "t" }, { kind: "anthropic_signature", signature: "sig" }, false],
    ["redacted, empty text", reasoning(""), { kind: "anthropic_redacted", data: "d" }, true],
    ["redacted with readable text", reasoning("t"), { kind: "anthropic_redacted", data: "d" }, false],
    ["redacted with empty data", reasoning(""), { kind: "anthropic_redacted", data: "" }, false],
    ["native allowlisted path", opaque, native({ "content.0.encrypted_content": "ENC" }), true],
    ["native path not allowlisted", opaque, native({ "content.0.url": "x" }), false],
    ["native container missing", opaque, native({ "content.5.encrypted_content": "ENC" }), false],
    ["native wrong block type", opaque, native({ "content.0.encrypted_content": "ENC" }, "text"), false],
    ["native non-string value", opaque, native({ "content.0.encrypted_content": 1 }), false],
    ["foreign kind", reasoning("t"), { kind: "google_signature", thoughtSignature: "AAAA" }, false],
  ])("%s", (_name, part, replay, expected) => {
    expect(ANTHROPIC_REPLAY_RULES.isValidReplay(part, replay)).toBe(expected);
  });
});

describe("C5 rules: replay rejection detector", () => {
  it.each<[number, string, boolean]>([
    [400, "messages.1.content.0.thinking.signature: Field required", true],
    [400, "Invalid `signature` in `thinking` block", true],
    [400, "thinking blocks in the latest assistant message cannot be modified", true],
    [400, "redacted_thinking block is invalid", true],
    [400, "content[].thinking in the thinking mode must be passed back to the API", true],
    [400, "\"thinking\" is not supported for this model", false],
    [400, "max_tokens: field required", false],
    [500, "signature verification backend failed", false],
    [399, "signature", false],
  ])("status %i %j -> %s", (status, message, expected) => {
    expect(ANTHROPIC_REPLAY_RULES.isReplayRejection(status, message)).toBe(expected);
  });
});

describe("C5 rules: native private fields", () => {
  it("extracts without mutating and merges back", () => {
    const block = search();
    const { value, native } = extractNativeFields(block);
    expect(block.content[0]!.encrypted_content).toBe("ENC");
    expect(JSON.stringify(value)).not.toContain("ENC");
    expect(native).toEqual({ blockType: "web_search_tool_result", fields: { "content.0.encrypted_content": "ENC" } });
    expect(mergeNativeFields(value, native!)).toEqual(block);
  });

  it("returns the block itself when nothing is private, and ignores foreign paths on merge", () => {
    const plain = { type: "text", citations: [{ type: "char_location", cited_text: "x" }] };
    expect(extractNativeFields(plain)).toEqual({ value: plain });
    const merged = mergeNativeFields({ type: "text", citations: [{}] }, { blockType: "text", fields: { "citations.0.url": "x", "citations.0.encrypted_index": "I" } });
    expect(merged).toEqual({ type: "text", citations: [{ encrypted_index: "I" }] });
    expect(mergeNativeFields({ type: "other" }, { blockType: "text", fields: {} })).toEqual({ type: "other" });
    expect(ANTHROPIC_REPLAY.NATIVE_PRIVATE_FIELDS.web_search_tool_result).toContain("content.*.encrypted_content");
  });
});

describe("C5 codec: upstream parse carries replay on block-closing events", () => {
  const body = {
    id: "msg_1", type: "message", role: "assistant", model: "claude-test", stop_reason: "tool_use",
    usage: { input_tokens: 3, output_tokens: 5 },
    content: [
      { type: "thinking", thinking: "think", signature: "SIG" },
      { type: "redacted_thinking", data: "RED" },
      { type: "text", text: "hello", citations: [{ type: "web_search_result_location", url: "u", cited_text: "c", encrypted_index: "IDX" }] },
      { type: "tool_use", id: "toolu_1", name: "f", input: { a: 1 } },
    ],
  };

  it("buffered events() equal the buffered parse after collection", async () => {
    const events = [...AnthropicResponse.events(body)];
    const collected = await collectStream(from(events));
    expect(collected.incomplete).toBe(false);
    const parsed = AnthropicResponse.parse(body);
    expect(collected.data.content).toEqual(parsed.content);
    expect(collected.data.stopReason).toBe(parsed.stopReason);
  });

  it("puts the native replay on stop events (and redacted on start)", () => {
    const events = [...AnthropicResponse.events(body)];
    const replays = events.filter(e => "replay" in e && e.replay).map(e => [e.type, (e as { replay: PartReplay }).replay]);
    expect(replays).toEqual([
      ["reasoning_stop", { kind: "anthropic_signature", signature: "SIG" }],
      ["reasoning_start", { kind: "anthropic_redacted", data: "RED" }],
      ["reasoning_stop", { kind: "anthropic_redacted", data: "RED" }],
      ["text_stop", { kind: "anthropic_native", fields: { blockType: "text", fields: { "citations.0.encrypted_index": "IDX" } } }],
    ]);
  });

  it("accumulates a streamed signature, keeping an empty one as replay data", async () => {
    const sse = (signatures: string[]) => [
      `event: message_start\ndata: {"type":"message_start","message":{"id":"m","model":"x","usage":{"input_tokens":1}}}\n\n`,
      `event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"","signature":""}}\n\n`,
      ...signatures.map(s => `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"${s}"}}\n\n`),
      `event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n`,
      `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
    ];
    for (const [parts, expected] of [[["AB", "CD"], "ABCD"], [[], ""]] as const) {
      const events: StreamEvent[] = [];
      for await (const ev of AnthropicResponse.parseStream((async function* () { yield* sse([...parts]); })())) events.push(ev);
      const stop = events.find(e => e.type === "reasoning_stop") as Extract<StreamEvent, { type: "reasoning_stop" }>;
      expect(stop.replay).toEqual({ kind: "anthropic_signature", signature: expected });
    }
  });
});

describe("C5 codec: native private fields leave the public part", () => {
  const body = { id: "m", model: "x", stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 }, content: [search()] };

  it("moves allowlisted fields from the opaque part onto the content_part replay", () => {
    const ev = [...AnthropicResponse.events(body)].find(e => e.type === "content_part") as Extract<StreamEvent, { type: "content_part" }>;
    expect(JSON.stringify(ev.part)).not.toContain("ENC");
    expect(ev.replay).toEqual({ kind: "anthropic_native", fields: { blockType: "web_search_tool_result", fields: { "content.0.encrypted_content": "ENC" } } });
  });

  it("unsealed client output and the upstream render restore them; sealed output never shows them", () => {
    const parsed = AnthropicResponse.parse(body);
    expect((parsed.renderSelf("m") as { content: unknown[] }).content).toEqual([search()]);
    const upstream = new AnthropicRequest({ requestedService: "s", messages: [{ role: "assistant", content: parsed.content }], params: {}, stream: false })
      .render({ upstreamModel: "x" }) as { messages: Array<{ content: unknown[] }> };
    expect(upstream.messages[0]!.content).toEqual([search()]);
    expect(JSON.stringify(parsed.renderSelf("m", { sealer: fakeSealer().sealer }))).not.toContain("ENC");
  });

  it("a foreign (unbound) opaque part reaches the upstream without private fields", () => {
    const { binding: _pending, ...foreign } = AnthropicResponse.parse(body).content[0] as ContentPart & { binding?: unknown };
    const upstream = new AnthropicRequest({ requestedService: "s", messages: [{ role: "assistant", content: [foreign as ContentPart] }], params: {}, stream: false })
      .render({ upstreamModel: "x" });
    expect(JSON.stringify(upstream)).not.toContain("ENC");
  });
});

describe("C5 codec: upstream render from bindings", () => {
  const render = (content: ContentPart[]) => new AnthropicRequest({ requestedService: "s", messages: [{ role: "assistant", content }], params: {}, stream: false })
    .render({ upstreamModel: "claude-test" }) as { messages: Array<{ content: unknown[] }> };

  it("restores owned signature / redacted bytes / native fields, ignoring pre-rewrite fields", () => {
    const signed: ReasoningPart = { type: "reasoning", text: "t", signature: "OLD", binding: bind(0, { kind: "anthropic_signature", signature: "NEW" }) };
    const redacted: ReasoningPart = { type: "reasoning", text: "", binding: bind(1, { kind: "anthropic_redacted", data: "RED" }) };
    const pub = extractNativeFields(search());
    const opaque: ContentPart = { type: "opaque", family: "anthropic", value: pub.value, binding: bind(2, { kind: "anthropic_native", fields: pub.native! }) };
    const text: ContentPart = { type: "text", text: "x", citations: [{ type: "web_search_result_location", url: "u" }],
      binding: bind(3, { kind: "anthropic_native", fields: { blockType: "text", fields: { "citations.0.encrypted_index": "IDX" } } }) };
    expect(render([signed, redacted, opaque, text]).messages[0]!.content).toEqual([
      { type: "thinking", thinking: "t", signature: "NEW" },
      { type: "redacted_thinking", data: "RED" },
      search(),
      { type: "text", text: "x", citations: [{ type: "web_search_result_location", url: "u", encrypted_index: "IDX" }] },
    ]);
  });

  it("carries foreign (unbound) readable thinking unsigned", () => {
    expect(render([{ type: "reasoning", text: "foreign" }, { type: "text", text: "a" }]).messages[0]!.content)
      .toEqual([{ type: "thinking", thinking: "foreign" }, { type: "text", text: "a" }]);
  });
});

describe("C5 codec: client ingress carrier extraction", () => {
  const E1 = carrier("one"), E2 = carrier("two"), E3 = carrier("three"), E4 = carrier("four");
  const body = { model: "svc", max_tokens: 10, messages: [
    { role: "user", content: [{ type: "text", text: "q" }, { type: "thinking", thinking: "", signature: carrier("user") }] },
    { role: "assistant", content: [
      { type: "thinking", thinking: "readable", signature: E1 },
      { type: "text", text: "answer" },
      { type: "thinking", thinking: "", signature: E2 },
    ] },
    { role: "user", content: [{ type: "text", text: "next" }] },
    { role: "assistant", content: [{ type: "redacted_thinking", data: E3 }, { type: "thinking", thinking: "raw", signature: "rawsig" }, { type: "thinking", thinking: "", signature: E4 }] },
  ] };

  it("records direct and companion values per assistant run and removes carrier syntax", () => {
    const carriers: CarrierRef[] = [];
    const req = AnthropicRequest.parse(body, undefined, { carriers });
    expect(carriers).toEqual([
      { run: 0, directPart: 0, value: E1 },
      { run: 0, value: E2 },
      { run: 1, value: E3 },
      { run: 1, value: E4 },
    ]);
    expect(req.messages[1]!.content).toEqual([{ type: "reasoning", text: "readable" }, { type: "text", text: "answer" }]);
    // A raw signature keeps its pre-rewrite handling until card C13.
    expect(req.messages[3]!.content).toEqual([{ type: "reasoning", origin: "anthropic", text: "raw", signature: "rawsig" }]);
    expect(JSON.stringify(req.messages)).not.toMatch(/SFlyMg/);
  });

  it("still strips carriers without a sink, and never records a user-message value", () => {
    const req = AnthropicRequest.parse(body);
    expect(JSON.stringify(req.messages)).not.toContain(E1);
    expect(req.messages[0]!.content).toEqual([{ type: "text", text: "q" }]);
  });

  it.each(["SFly", "SFlyMw==", "notbase64!!", ""])("leaves a non-carrier value %j untouched (BVA)", value => {
    const carriers: CarrierRef[] = [];
    const req = AnthropicRequest.parse({ model: "s", max_tokens: 1, messages: [{ role: "assistant", content: [{ type: "thinking", thinking: "t", signature: value }] }] }, undefined, { carriers });
    expect(carriers).toEqual([]);
    expect((req.messages[0]!.content[0] as ReasoningPart).signature).toBe(value);
  });
});

describe("C5 codec: buffered client render with a sealer", () => {
  const response = (content: ContentPart[]) => new AnthropicResponse({ id: "msg_1", model: "m", created: 0, content, stopReason: "stop", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });

  it("places sealed values in signature/data/companions and appends the end record", () => {
    const { sealer, closed, finished } = fakeSealer(2);
    const pub = extractNativeFields(search());
    const out = response([
      { type: "reasoning", text: "t", signature: "RAW", origin: "anthropic", binding: bind(0, { kind: "anthropic_signature", signature: "RAW" }) },
      { type: "reasoning", text: "", redacted: true, signature: "RAWRED", binding: bind(1, { kind: "anthropic_redacted", data: "RAWRED" }) },
      { type: "text", text: "hi", binding: bind(2) },
      { type: "opaque", family: "anthropic", value: search(), binding: bind(3, { kind: "anthropic_native", fields: pub.native! }) },
      { type: "text", text: "unbound" },
    ]).renderSelf("m", { sealer }) as { content: unknown[] };
    const c = (v: string) => ({ type: "thinking", thinking: "", signature: v });
    expect(out.content).toEqual([
      { type: "thinking", thinking: "t", signature: "E0.0" }, c("E0.1"),
      { type: "redacted_thinking", data: "E1.0" }, c("E1.1"),
      { type: "text", text: "hi" }, c("E2.0"), c("E2.1"),
      pub.value, c("E3.0"), c("E3.1"),
      { type: "text", text: "unbound" },
      c("END"),
    ]);
    expect(JSON.stringify(out)).not.toMatch(/RAW|ENC/);
    expect(finished).toEqual([[0, 1, 2, 3]]);
    // The sealer sees the PUBLIC part; private bytes travel only in the binding.
    expect(JSON.stringify(closed.map(({ part: { binding: _b, ...shown } }) => shown))).not.toContain("ENC");
  });

  it("a redacted block without a sealed value disappears; no bound block means no end record", () => {
    const sealer: ClientReplaySealer = { closeBlock: () => [], finish: () => { throw new Error("no finish for unbound output"); } };
    const out = response([{ type: "reasoning", text: "", redacted: true, signature: "R" }, { type: "text", text: "a" }]).renderSelf("m", { sealer }) as { content: unknown[] };
    expect(out.content).toEqual([{ type: "text", text: "a" }]);
  });

  it("a pending (unstamped) binding is presented without private bytes and never sealed", () => {
    const { sealer, closed } = fakeSealer();
    const parsed = AnthropicResponse.parse({ id: "m", model: "x", stop_reason: "end_turn", usage: {}, content: [{ type: "thinking", thinking: "t", signature: "RAW" }] });
    expect((parsed.renderSelf("m", { sealer }) as { content: unknown[] }).content).toEqual([{ type: "thinking", thinking: "t" }]);
    expect(closed).toEqual([]);
  });

  it("without a sealer renders exactly as before", () => {
    const out = response([{ type: "reasoning", text: "t", signature: "S", origin: "anthropic", binding: bind(0) }]).renderSelf("m") as { content: unknown[] };
    expect(out.content).toEqual([{ type: "thinking", thinking: "t", signature: "S" }]);
  });
});

describe("C5 codec: client stream with a sealer (state transitions)", () => {
  const stream = (stopReason: "stop" | "length"): StreamEvent[] => [
    { type: "start", id: "msg_1", model: "m", created: 0 },
    { type: "reasoning_start", index: 0, signature: "", origin: "anthropic" },
    { type: "reasoning_delta", index: 0, text: "think" },
    { type: "reasoning_stop", index: 0, signature: "RAWSIG", origin: "anthropic", replay: { kind: "anthropic_signature", signature: "RAWSIG" } },
    { type: "reasoning_start", index: 1, signature: "RAWRED", redacted: true, origin: "anthropic", replay: { kind: "anthropic_redacted", data: "RAWRED" } },
    { type: "reasoning_stop", index: 1, signature: "RAWRED", redacted: true, origin: "anthropic", replay: { kind: "anthropic_redacted", data: "RAWRED" } },
    { type: "text_start", index: 2 },
    { type: "text_delta", index: 2, text: "hi" },
    { type: "text_stop", index: 2 },
    { type: "tool_start", index: 3, id: "toolu_1", name: "f" },
    { type: "tool_args_delta", index: 3, delta: "{}" },
    { type: "tool_stop", index: 3 },
    { type: "finish", stopReason, usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } },
  ];
  /** The shared accumulator, binding every block of one test generation. */
  const blocks = () => new BlockAccumulator((ordinal, _part, replay) => bind(ordinal, replay));

  it("emits sealed values at block close, companions after text/tool, and the end before message_delta", async () => {
    const { sealer, finished } = fakeSealer();
    const ctx: StreamContext = { model: "m", sealer, blocks: blocks() };
    const frames = await collectText(AnthropicResponse.serializeStream(from(stream("stop")), ctx));
    const text = JSON.stringify(frames);
    expect(text).not.toMatch(/RAWSIG|RAWRED/);
    const sigs = frames.filter(f => f.delta?.type === "signature_delta").map(f => f.delta.signature);
    expect(sigs).toEqual(["E0.0", "E2.0", "E3.0", "END"]);
    const redacted = frames.find(f => f.content_block?.type === "redacted_thinking");
    expect(redacted?.content_block.data).toBe("E1.0");
    const endAt = frames.findIndex(f => f.delta?.signature === "END");
    expect(frames.findIndex(f => f.type === "message_delta")).toBeGreaterThan(endAt);
    expect(finished).toEqual([[0, 1, 2, 3]]);
    // Every started block is stopped exactly once, at unique indexes.
    const starts = frames.filter(f => f.type === "content_block_start").map(f => f.index);
    const stops = frames.filter(f => f.type === "content_block_stop").map(f => f.index);
    expect(new Set(starts).size).toBe(starts.length);
    expect([...stops].sort()).toEqual([...starts].sort());
  });

  it("a length stop commits no tool call in the end record", async () => {
    const { sealer, finished } = fakeSealer();
    await collectText(AnthropicResponse.serializeStream(from(stream("length")), { model: "m", sealer, blocks: blocks() } as StreamContext));
    expect(finished).toEqual([[0, 1, 2]]);
  });

  it("an incomplete stream issues no end record", async () => {
    const { sealer, finished } = fakeSealer();
    const events = stream("stop").slice(0, -1).concat({ type: "finish", stopReason: "stop", incomplete: true } as StreamEvent);
    await collectText(AnthropicResponse.serializeStream(from(events), { model: "m", sealer, blocks: blocks() } as StreamContext));
    expect(finished).toEqual([]);
  });

  it("without a block source the stream renders as before (raw signature, no companions)", async () => {
    const { sealer, closed } = fakeSealer();
    const frames = await collectText(AnthropicResponse.serializeStream(from(stream("stop")), { model: "m", sealer }));
    expect(frames.filter(f => f.delta?.type === "signature_delta").map(f => f.delta.signature)).toEqual(["RAWSIG"]);
    expect(closed).toEqual([]);
  });
});
