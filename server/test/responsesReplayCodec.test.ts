import { describe, expect, it } from "vitest";
import { OpenAIResponsesRequest, OpenAIResponsesResponse } from "../src/core/format/responses";
import { RESPONSES_REPLAY, RESPONSES_REPLAY_RULES, normalizeResponsesToolId } from "../src/core/context/protocols/responses";
import { DEFAULT_REPLAY_POLICY } from "../src/core/context/policy";
import { project } from "../src/core/context/project";
import { createReplayEnvelope } from "../src/core/envelope/restore";
import { isEnvelopeValue } from "../src/core/envelope/recognize";
import type { CarrierRef } from "../src/core/envelope/types";
import { ReplayKeyring } from "../src/security/replayKeys";
import { newGenerationTurn, normalizeMessages, stampGeneration, type ContentPart, type Message } from "../src/core/ir/content";
import type { AssistantSource, PartReplay } from "../src/core/ir/producer";
import { BlockAccumulator, collectStream, generationBinder, type StreamEvent } from "../src/core/ir/stream";

/**
 * C7 probes (self-written by the implementing agent; no separate-context test
 * agent was available): Responses replay rules, upstream capture, owned/carried
 * upstream render, include, client carrier extraction, sealed buffered and
 * streamed client output, terminal deduplication and a full client round trip.
 * Synthetic keys and bytes only.
 */

const RAW = "enc-raw-private-bytes";
const SOURCE: AssistantSource = { protocol: "openai_responses", provider: "p1_test", model: "gpt-x" };
const keyring = new ReplayKeyring(Buffer.alloc(32, 7));
const envelope = createReplayEnvelope(keyring);
const clientBinding = keyring.clientBinding(1, "hash-1");

const body = (output: unknown[]) => ({ id: "resp_u", model: "gpt-x", status: "completed", created_at: 5, output, usage: { input_tokens: 3, output_tokens: 4 } });
const reasoningItem = { type: "reasoning", id: "rs_up", summary: [{ type: "summary_text", text: "think" }], encrypted_content: RAW };
const messageItem = { type: "message", id: "msg_up", role: "assistant", content: [{ type: "output_text", text: "answer", annotations: [] }] };
const callItem = { type: "function_call", id: "fc_up", call_id: "call_1", name: "lookup", arguments: '{"q":1}' };
const replayOf = (part: ContentPart): PartReplay | undefined => ("binding" in part ? part.binding?.replay : undefined);
const wire = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
async function* source<T>(values: T[]) { yield* values; }
async function* events(list: StreamEvent[]) { yield* list; }
async function drain(gen: AsyncGenerator<string>): Promise<string[]> { const out: string[] = []; for await (const s of gen) out.push(s); return out; }
const frames = (sse: string[]) => sse.map(s => JSON.parse(s.split("\ndata: ")[1]!) as Record<string, any>);

describe("C7 Responses replay rules", () => {
  it.each([
    ["call_abc", "call_abc"], ["a b.c", "a_b_c"], ["id__", "id"], ["x".repeat(64), "x".repeat(64)],
    ["y".repeat(65), "y".repeat(64)], ["z".repeat(63) + "!!", "z".repeat(63)],
  ])("normalizes %s", (input, expected) => expect(normalizeResponsesToolId(input)).toBe(expected));

  it("declares the protocol flags", () => {
    expect(RESPONSES_REPLAY_RULES).toMatchObject({ protocol: "openai_responses", prefixBound: false, foreignReasoningFirst: false, maxToolIdLength: 64 });
    expect(RESPONSES_REPLAY_RULES.needsDummySignature("gpt-5")).toBe(false);
  });

  const reasoning: ContentPart = { type: "reasoning", text: "t" };
  const text: ContentPart = { type: "text", text: "t" };
  const call: ContentPart = { type: "tool_use", id: "c", name: "n", input: {} };
  const item = (extra: Record<string, unknown>): PartReplay => ({ kind: "responses_item", itemKind: "reasoning", group: 0, ...extra } as PartReplay);
  it.each([
    [reasoning, item({}), true],
    [reasoning, item({ itemId: "rs_1", encryptedContent: "", summary: [], content: [{ type: "reasoning_text", text: "t" }] }), true],
    [text, item({ itemKind: "message", itemId: "msg_1" }), true],
    [call, item({ itemKind: "function_call", group: 3 }), true],
    [text, item({}), false],
    [reasoning, item({ itemKind: "message" }), false],
    [call, item({ itemKind: "message" }), false],
    [reasoning, item({ itemKind: "other" }), false],
    [reasoning, item({ group: -1 }), false],
    [reasoning, item({ group: 1.5 }), false],
    [reasoning, item({ itemId: "" }), false],
    [text, item({ itemKind: "message", encryptedContent: "x" }), false],
    [call, item({ itemKind: "function_call", summary: [] }), false],
    [reasoning, item({ summary: ["text"] }), false],
    [reasoning, item({ encryptedContent: 1 }), false],
    [reasoning, { kind: "anthropic_signature", signature: "s" } as PartReplay, false],
  ])("isValidReplay decision table row %#", (part, replay, expected) => {
    expect(RESPONSES_REPLAY_RULES.isValidReplay(part, replay)).toBe(expected);
  });

  it.each([
    [404, "Item with id 'rs_1' not found. Items are not persisted when store is set to false.", true],
    [400, "The encrypted content for item rs_1 could not be verified.", true],
    [400, "Item 'msg_1' of type 'message' was provided without its required 'reasoning' item: 'rs_1'.", true],
    [500, "Item with id 'rs_1' not found", false],
    [400, "Invalid value for temperature", false],
  ])("isReplayRejection(%s)", (status, message, expected) => {
    expect(RESPONSES_REPLAY_RULES.isReplayRejection(status, message)).toBe(expected);
    expect(RESPONSES_REPLAY.REJECTION_STATUSES).toContain(404);
  });
});

describe("C7 upstream response capture", () => {
  it("binds native reasoning, message and function items on their parts", () => {
    const res = OpenAIResponsesResponse.parse(body([reasoningItem, messageItem, callItem]));
    const [r, t, c] = res.content;
    expect(r).toMatchObject({ type: "reasoning", text: "think" });
    expect(replayOf(r!)).toEqual({ kind: "responses_item", itemKind: "reasoning", group: 0, itemId: "rs_up", encryptedContent: RAW, summary: reasoningItem.summary });
    expect(replayOf(t!)).toEqual({ kind: "responses_item", itemKind: "message", group: 1, itemId: "msg_up" });
    expect(c).toMatchObject({ type: "tool_use", id: "call_1", input: { q: 1 } });
    expect(replayOf(c!)).toEqual({ kind: "responses_item", itemKind: "function_call", group: 2, itemId: "fc_up" });
    expect(res.stopReason).toBe("tool_use");
    expect(res.created).toBe(5);
  });

  it("keeps all output text of one message id in one part and separates two ids", () => {
    const two = { ...messageItem, content: [{ type: "output_text", text: "a" }, { type: "refusal", refusal: "b" }] };
    const res = OpenAIResponsesResponse.parse(body([two, { ...messageItem, id: "msg_2", content: [{ type: "output_text", text: "c" }] }]));
    expect(res.content.map(p => (p as { text: string }).text)).toEqual(["ab", "c"]);
    expect(res.content.map(p => (replayOf(p) as { itemId?: string }).itemId)).toEqual(["msg_up", "msg_2"]);
  });

  it("drops an id-only empty reasoning item and gives no replay to id-less messages", () => {
    const res = OpenAIResponsesResponse.parse(body([{ type: "reasoning", id: "rs_e", summary: [] }, { type: "message", role: "assistant", content: [{ type: "output_text", text: "x" }] }]));
    expect(res.content).toEqual([{ type: "text", text: "x" }]);
  });

  it("keeps encrypted-only reasoning with its native content list", () => {
    const res = OpenAIResponsesResponse.parse(body([{ type: "reasoning", id: "rs_o", summary: [], content: [{ type: "reasoning_text", text: "raw" }], encrypted_content: RAW }]));
    expect(replayOf(res.content[0]!)).toMatchObject({ summary: [], content: [{ type: "reasoning_text", text: "raw" }], encryptedContent: RAW });
  });

  it("streams the same parts as the buffered body and never repeats terminal items", async () => {
    const stream = [
      { type: "response.created", response: { id: "r", model: "gpt-x" } },
      { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_up", summary: [] } },
      { type: "response.reasoning_summary_text.delta", item_id: "rs_up", output_index: 0, delta: "think" },
      { type: "response.output_item.done", output_index: 0, item: reasoningItem },
      { type: "response.output_item.added", output_index: 1, item: { type: "message", id: "msg_up", role: "assistant", content: [] } },
      { type: "response.output_text.delta", item_id: "msg_up", output_index: 1, content_index: 0, delta: "ans" },
      { type: "response.output_text.done", item_id: "msg_up", output_index: 1, content_index: 0, text: "answer" },
      { type: "response.output_item.done", output_index: 1, item: messageItem },
      { type: "response.output_item.added", output_index: 2, item: { ...callItem, arguments: "" } },
      { type: "response.function_call_arguments.delta", item_id: "fc_up", output_index: 2, delta: '{"q":' },
      { type: "response.output_item.done", output_index: 2, item: callItem },
      { type: "response.completed", response: { id: "r", status: "completed", output: [reasoningItem, messageItem, callItem] } },
    ];
    const streamed = await collectStream(OpenAIResponsesResponse.parseStream(source(stream.map(wire))));
    const buffered = OpenAIResponsesResponse.parse(body([reasoningItem, messageItem, callItem]));
    expect(streamed.data.content).toEqual(buffered.content);
  });
});

describe("C7 upstream request render", () => {
  const target = { upstreamModel: "gpt-x", replayPolicy: DEFAULT_REPLAY_POLICY };
  const owned = () => stampGeneration(OpenAIResponsesResponse.parse(body([reasoningItem, messageItem, callItem])).content, SOURCE, newGenerationTurn());
  const request = (assistant: ContentPart[], extra: Record<string, unknown> = {}) => new OpenAIResponsesRequest({
    requestedService: "svc", messages: [{ role: "user", content: [{ type: "text", text: "q" }] }, { role: "assistant", content: assistant },
      { role: "user", content: [{ type: "tool_result", toolUseId: "call_1", content: [{ type: "text", text: "r" }] }] }],
    params: {}, stream: false, ...extra,
  });

  it("restores owned items natively: ids once per item, native subparts and bytes", () => {
    const input = request(owned()).render(target).input as Record<string, unknown>[];
    expect(input.slice(1, 4)).toEqual([
      { type: "reasoning", id: "rs_up", summary: reasoningItem.summary, encrypted_content: RAW },
      { type: "message", id: "msg_up", role: "assistant", status: "completed", content: [{ type: "output_text", text: "answer" }] },
      { type: "function_call", id: "fc_up", call_id: "call_1", name: "lookup", arguments: '{"q":1}' },
    ]);
  });

  it("carries foreign thinking id-less and without private bytes (never a fabricated id)", () => {
    const input = request([{ type: "reasoning", text: "foreign" }, { type: "text", text: "a" }]).render(target).input as Record<string, unknown>[];
    expect(input[1]).toEqual({ type: "reasoning", summary: [], content: [{ type: "reasoning_text", text: "foreign" }] });
    expect(input[2]).toEqual({ role: "assistant", content: [{ type: "output_text", text: "a" }] });
  });

  it("drops redacted and empty unowned reasoning", () => {
    const input = request([{ type: "reasoning", text: "" }, { type: "reasoning", text: "", redacted: true, signature: "x" }, { type: "text", text: "a" }]).render(target).input as unknown[];
    expect(input).toHaveLength(3);
  });

  it("asks for encrypted reasoning unless thinking is disabled, merged with the client include", () => {
    expect(request([]).render(target).include).toEqual(["reasoning.encrypted_content"]);
    const merged = request([], { params: { passthrough: { family: "openai_responses", params: { include: ["file_search_call.results", "reasoning.encrypted_content"] } } } }).render(target);
    expect(merged.include).toEqual(["file_search_call.results", "reasoning.encrypted_content"]);
    expect(request([], { params: { thinking: "disabled" } }).render(target).include).toBeUndefined();
    expect(request([]).render({ upstreamModel: "gpt-x" }).include).toBeUndefined();
    expect(request([]).render(target).store).toBe(false);
  });
});

describe("C7 client carriers", () => {
  const E = (): string => {
    const turn = newGenerationTurn();
    const [part] = stampGeneration([{ type: "text", text: "a" }], SOURCE, turn);
    return envelope.createSealer(clientBinding, SOURCE, turn).closeBlock(part!, (part as { binding: any }).binding)[0]!;
  };

  it("extracts direct and companion carriers before normalization and never keeps them", () => {
    const value = E();
    const carriers: CarrierRef[] = [];
    const req = OpenAIResponsesRequest.parse({ model: "svc", input: [
      { role: "user", content: "hi" },
      { type: "reasoning", id: "rs-1", summary: [{ type: "summary_text", text: "seen" }], encrypted_content: value },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "a" }] },
      { type: "reasoning", id: "rs-2", summary: [], encrypted_content: value },
      { type: "function_call", call_id: "c", name: "n", arguments: "{}" },
      { type: "function_call_output", call_id: "c", output: "r" },
      { type: "reasoning", summary: [], encrypted_content: value },
    ] }, undefined, { carriers });
    expect(carriers).toEqual([{ run: 0, value, directPart: 0 }, { run: 2, value }, { run: 4, value }]);
    expect(JSON.stringify(req.messages)).not.toContain(value);
    expect(req.messages[1]!.content).toEqual([{ type: "reasoning", text: "seen" }, { type: "text", text: "a" }, { type: "tool_use", id: "c", name: "n", input: {} }]);
  });

  it("keeps the pre-rewrite meaning of a raw (non-envelope) value until C13", () => {
    const carriers: CarrierRef[] = [];
    const req = OpenAIResponsesRequest.parse({ input: [{ type: "reasoning", id: "rs_x", summary: [{ type: "summary_text", text: "s" }], encrypted_content: RAW }] }, undefined, { carriers });
    expect(carriers).toEqual([]);
    expect(req.messages[0]!.content[0]).toMatchObject({ type: "reasoning", text: "s", signature: RAW });
  });
});

describe("C7 sealed client output", () => {
  const TURN = newGenerationTurn();
  const stamped = () => {
    const res = OpenAIResponsesResponse.parse(body([reasoningItem, messageItem, callItem]));
    return new OpenAIResponsesResponse({ ...res, content: stampGeneration(res.content, SOURCE, TURN) });
  };

  it("buffered: reasoning carries its record, other records and the end follow as companions", () => {
    const out = stamped().renderSelf("svc", { sealer: envelope.createSealer(clientBinding, SOURCE, TURN) });
    const items = out.output as Record<string, any>[];
    expect(items.map(i => i.type)).toEqual(["reasoning", "message", "reasoning", "function_call", "reasoning", "reasoning"]);
    expect(isEnvelopeValue(items[0]!.encrypted_content)).toBe(true);
    expect(items[0]!.id).not.toBe("rs_up");
    for (const companion of [items[2]!, items[4]!, items[5]!]) expect(companion).toMatchObject({ summary: [], encrypted_content: expect.any(String) });
    expect(items.every(i => !i.id || String(i.id).length <= 40)).toBe(true);
    const json = JSON.stringify(out);
    for (const secret of [RAW, "rs_up", "msg_up", "fc_up", "p1_test"]) expect(json).not.toContain(secret);
  });

  it("buffered: pending (unstamped) bindings are never sealed", () => {
    const res = OpenAIResponsesResponse.parse(body([reasoningItem, messageItem]));
    const out = res.renderSelf("svc", { sealer: envelope.createSealer(clientBinding, SOURCE, newGenerationTurn()) });
    expect(JSON.stringify(out)).not.toContain("encrypted_content");
  });

  const upstreamEvents = async (): Promise<StreamEvent[]> => {
    const list: StreamEvent[] = [];
    const stream = [
      { type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_up", summary: [] } },
      { type: "response.reasoning_summary_text.delta", item_id: "rs_up", output_index: 0, delta: "think" },
      { type: "response.output_item.done", output_index: 0, item: reasoningItem },
      { type: "response.output_item.added", output_index: 1, item: { ...callItem, arguments: "" } },
      { type: "response.output_item.added", output_index: 2, item: { type: "message", id: "msg_up", role: "assistant", content: [] } },
      { type: "response.output_text.delta", item_id: "msg_up", output_index: 2, content_index: 0, delta: "answer" },
      { type: "response.output_item.done", output_index: 2, item: messageItem },
      { type: "response.output_item.done", output_index: 1, item: callItem },
      { type: "response.completed", response: { id: "r", status: "completed", output: [reasoningItem, callItem, messageItem] } },
    ];
    for await (const ev of OpenAIResponsesResponse.parseStream(source(stream.map(wire)))) list.push(ev);
    return list;
  };
  const ctx = () => {
    const turn = newGenerationTurn();
    return { model: "svc", sealer: envelope.createSealer(clientBinding, SOURCE, turn), blocks: new BlockAccumulator(generationBinder(SOURCE, turn)) };
  };

  it("stream: stable short ids, companions at their own indexes, end before completed, terminal output deduplicated", async () => {
    const sse = frames(await drain(OpenAIResponsesResponse.serializeStream(events(await upstreamEvents()), ctx())));
    const done = sse.filter(f => f.type === "response.output_item.done");
    const added = sse.filter(f => f.type === "response.output_item.added");
    const completed = sse[sse.length - 1]!;
    expect(completed.type).toBe("response.completed");
    expect(new Set(done.map(f => f.output_index)).size).toBe(done.length);
    expect(added.map(f => f.item.id)).toEqual(done.map(f => f.item.id).sort((a, b) => added.findIndex(x => x.item.id === a) - added.findIndex(x => x.item.id === b)));
    const output = completed.response.output as Record<string, any>[];
    expect(output).toEqual([...done].sort((a, b) => a.output_index - b.output_index).map(f => f.item));
    const reasoning = output.find(i => i.type === "reasoning" && i.summary.length)!;
    expect(isEnvelopeValue(reasoning.encrypted_content)).toBe(true);
    const companions = output.filter(i => i.type === "reasoning" && !i.summary.length);
    expect(companions.length).toBe(3);
    expect(companions.every(i => isEnvelopeValue(i.encrypted_content))).toBe(true);
    for (const f of added) expect(f.item.encrypted_content).toBeUndefined();
    for (const secret of [RAW, "rs_up", "msg_up", "fc_up"]) expect(JSON.stringify(sse)).not.toContain(secret);
  });

  it("stream: an incomplete upstream ends without the end record or completed event", async () => {
    const list = (await upstreamEvents()).slice(0, -1);
    list.push({ type: "finish", stopReason: "stop", incomplete: true });
    const sse = frames(await drain(OpenAIResponsesResponse.serializeStream(events(list), ctx())));
    expect(sse.some(f => f.type === "response.completed")).toBe(false);
  });

  it("stream without a sealer renders as before (no private bytes added, upstream reasoning id kept)", async () => {
    const sse = frames(await drain(OpenAIResponsesResponse.serializeStream(events(await upstreamEvents()), { model: "svc" })));
    const output = sse[sse.length - 1]!.response.output as Record<string, any>[];
    expect(output.map(i => i.type)).toEqual(["reasoning", "function_call", "message"]);
    expect(output[0]).toMatchObject({ id: "rs_up", encrypted_content: RAW });
  });
});

describe("C7 client round trip (Responses -> Responses)", () => {
  it("restores the producer's native items from echoed output and replays them to the same upstream", () => {
    const turn = newGenerationTurn();
    const upstream = OpenAIResponsesResponse.parse(body([reasoningItem, messageItem, callItem]));
    const stamped = new OpenAIResponsesResponse({ ...upstream, content: stampGeneration(upstream.content, SOURCE, turn) });
    const output = stamped.renderSelf("svc", { sealer: envelope.createSealer(clientBinding, SOURCE, turn) }).output as Record<string, unknown>[];
    const input = [{ role: "user", content: "q" }, ...output, { type: "function_call_output", call_id: "call_1", output: "r" }];

    // The documented run contract: every assistant-side item is one raw
    // assistant message (a companion an empty one) before normalization.
    const refs: CarrierRef[] = [];
    const raw: Message[] = [{ role: "user", content: [{ type: "text", text: "q" }] }];
    output.forEach((item, run) => {
      const carriers: CarrierRef[] = [];
      const parsed = OpenAIResponsesRequest.parse({ input: [item] }, undefined, { carriers });
      raw.push(parsed.messages[0] ?? { role: "assistant", content: [] });
      refs.push(...carriers.map(ref => ({ ...ref, run })));
    });
    const whole: CarrierRef[] = [];
    const req = OpenAIResponsesRequest.parse({ model: "svc", input }, undefined, { carriers: whole });
    expect(whole).toEqual(refs);

    const restored = envelope.restoreWithReport(raw, refs, clientBinding);
    expect(restored.report).toMatchObject({ rejected: 0, generations: 1, restoredBlocks: 3 });
    const messages = normalizeMessages([...restored.messages, ...req.messages.slice(-1)]);
    const data = { ...req.data(), messages };
    const policy = DEFAULT_REPLAY_POLICY;
    const ownedRender = new OpenAIResponsesRequest(project(data, { producer: SOURCE, policy, rules: RESPONSES_REPLAY_RULES, manualThinking: false }).data)
      .render({ upstreamModel: SOURCE.model, replayPolicy: policy });
    expect((ownedRender.input as unknown[]).slice(1, 4)).toEqual([
      { type: "reasoning", id: "rs_up", summary: reasoningItem.summary, encrypted_content: RAW },
      { type: "message", id: "msg_up", role: "assistant", status: "completed", content: [{ type: "output_text", text: "answer" }] },
      { type: "function_call", id: "fc_up", call_id: "call_1", name: "lookup", arguments: '{"q":1}' },
    ]);

    const other = { ...SOURCE, model: "gpt-y" };
    const foreignRender = new OpenAIResponsesRequest(project(data, { producer: other, policy, rules: RESPONSES_REPLAY_RULES, manualThinking: false }).data)
      .render({ upstreamModel: other.model, replayPolicy: policy });
    const json = JSON.stringify(foreignRender);
    for (const secret of [RAW, "rs_up", "msg_up", "fc_up"]) expect(json).not.toContain(secret);
    expect((foreignRender.input as unknown[])[1]).toEqual({ type: "reasoning", summary: [], content: [{ type: "reasoning_text", text: "think" }] });
  });
});
