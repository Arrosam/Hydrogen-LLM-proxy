/**
 * DSH-parity conversion/stream hardening — INDEPENDENT black-box tests.
 *
 * TEST BASIS: the A-E requirement text on task-3, not the implementation. Cases use
 * synthetic SSE/canonical events only (no network, no timers), so the file is fast
 * and deterministic. A failure is evidence that the requirement is not met yet,
 * not a broken test. Every expectation states the DSH rule it protects.
 *
 * Techniques used:
 *  - Decision table (A): finish reason {length, stop} x tool arguments {partial,
 *    complete} decides whether the buffered content keeps the call.
 *  - BVA (A): malformed arguments at a normal stop vs. a length stop boundary;
 *    usage/stop-reason values preserved while calls are pruned.
 *  - EP (B): contiguous text (merges) vs. text split by a non-text block (keeps
 *    first-seen block order); server-tool and reasoning/tool interleavings.
 *  - Decision table (C): envelope shape {status | context code | size code |
 *    rate code | overload code | unknown} x {status, retryable}.
 *  - Error guessing / boundary (D): corrupted frame vs. keep-alive vs. truncation.
 *  - State transition (E): response.completed status {failed, completed}.
 */
import { describe, expect, it } from "vitest";
import {
  OpenAICompletionResponse,
  OpenAIResponsesRequest,
  buildRequest,
  buildResponse,
  parseStream,
  type Family,
} from "../src/core/format";
import type { ContentPart } from "../src/core/ir/content";
import { collectStream, type StreamEvent } from "../src/core/ir/stream";
import { UpstreamStreamError } from "../src/core/ir/toolArguments";
import { providerFailure } from "../src/core/upstream/providerError";

const CHAT: Family = "openai_completion";
const ANTHROPIC: Family = "anthropic";
const RESPONSES: Family = "openai_responses";

async function* chunks(...parts: string[]): AsyncGenerator<string> {
  yield* parts;
}
/** One OpenAI Chat Completions SSE data frame. */
const chatFrame = (payload: Record<string, unknown>): string => `data: ${JSON.stringify(payload)}\n\n`;
/** One named SSE event frame (Anthropic / Responses style). */
const eventFrame = (event: string, data: Record<string, unknown>): string =>
  `event: ${event}\ndata: ${JSON.stringify({ ...data, type: event })}\n\n`;
/** Parse one wire stream and buffer it, exactly as the non-relay proxy path does. */
const parseAndCollect = (family: Family, wire: string[]) => collectStream(parseStream(family, chunks(...wire)));
/** Text content concatenated, for survival assertions. */
const textOf = (content: ContentPart[]): string =>
  content.filter((p) => p.type === "text").map((p) => p.text).join("");
/** Run a stream expected to reject and hand back the error for kind/message checks. */
const rejectionOf = async (run: Promise<unknown>): Promise<Error | undefined> =>
  run.then(() => undefined, (error: unknown) => error as Error);

/** A Chat Completions tool-call delta carrying `arguments` for call_1. */
const chatToolDelta = (args: string): string => chatFrame({
  choices: [{
    index: 0,
    delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "lookup", arguments: args } }] },
  }],
});
const CHAT_TEXT = "Answer: ";

// --- A. max-tokens finish drops every tool call (DSH BlockAssembler rule) ---

const chatLengthStream = (args: string): string[] => [
  chatFrame({ id: "c", model: "up", choices: [{ index: 0, delta: { role: "assistant", content: CHAT_TEXT } }] }),
  chatToolDelta(args),
  chatFrame({ choices: [{ index: 0, delta: {}, finish_reason: "length" }], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } }),
  "data: [DONE]\n\n",
];

describe("A. a max-tokens finish drops every tool call", () => {
  it("A1: partial arguments + finish_reason length -> no throw, length stop, call dropped, text kept", async () => {
    const { data, incomplete } = await parseAndCollect(CHAT, chatLengthStream('{"a":'));
    expect(incomplete, "a length-capped stream is a complete (terminated) stream, not a truncated one").toBe(false);
    expect(data.stopReason, "the client is told the answer hit the output ceiling").toBe("length");
    expect(data.content.filter((p) => p.type === "tool_use"), "a call cut by max_tokens must not be delivered as executable").toHaveLength(0);
    expect(textOf(data.content), "text produced before the cut survives the pruning").toBe(CHAT_TEXT);
    expect(data.usage.promptTokens, "dropping calls must not discard the usage accounting").toBe(7);
  });

  it("A2: COMPLETE arguments + finish_reason length are pruned too (all calls dropped)", async () => {
    const { data } = await parseAndCollect(CHAT, chatLengthStream('{"a":1}'));
    expect(data.stopReason, "length is the deciding finish reason").toBe("length");
    expect(data.content.some((p) => p.type === "tool_use"), "even valid-looking calls are untrustworthy once the ceiling cut the turn").toBe(false);
  });

  it("A3: Anthropic max_tokens drops a tool_use block as well", async () => {
    const wire = [
      eventFrame("message_start", { message: { id: "msg_1", model: "up", usage: { input_tokens: 1, output_tokens: 0 } } }),
      eventFrame("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
      eventFrame("content_block_delta", { index: 0, delta: { type: "text_delta", text: CHAT_TEXT } }),
      eventFrame("content_block_stop", { index: 0 }),
      eventFrame("content_block_start", { index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "lookup", input: {} } }),
      eventFrame("content_block_delta", { index: 1, delta: { type: "input_json_delta", partial_json: '{"a":' } }),
      eventFrame("content_block_stop", { index: 1 }),
      eventFrame("message_delta", { delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 3 } }),
      eventFrame("message_stop", {}),
    ];
    const { data, incomplete } = await parseAndCollect(ANTHROPIC, wire);
    expect(incomplete, "message_stop terminated the stream normally").toBe(false);
    expect(data.stopReason, "Anthropic's max_tokens maps to the canonical length stop").toBe("length");
    expect(data.content.some((p) => p.type === "tool_use"), "the truncated tool block must be dropped, not emitted").toBe(false);
    expect(textOf(data.content), "the text block before the cut survives").toBe(CHAT_TEXT);
    expect(data.usage.completionTokens, "the terminal usage still reports what was generated").toBe(3);
  });

  it("A4 control: COMPLETE call + normal stop still yields exactly one parsed tool_use (no over-pruning)", async () => {
    const wire = [
      chatFrame({ id: "c", model: "up", choices: [{ index: 0, delta: { role: "assistant", content: CHAT_TEXT } }] }),
      chatToolDelta('{"city":"NYC"}'),
      chatFrame({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
      "data: [DONE]\n\n",
    ];
    const { data, incomplete } = await parseAndCollect(CHAT, wire);
    expect(incomplete, "a normal stop is complete").toBe(false);
    expect(data.stopReason, "the finish reason is preserved").toBe("stop");
    const calls = data.content.filter((p) => p.type === "tool_use");
    expect(calls, "a cleanly finished call is delivered exactly once").toHaveLength(1);
    expect(calls[0], "the call keeps its id, name and parsed JSON input").toMatchObject({ id: "call_1", name: "lookup", input: { city: "NYC" } });
  });

  it("A5 control: malformed arguments with a normal stop still fail explicitly", async () => {
    const wire = [
      chatFrame({ id: "c", model: "up", choices: [{ index: 0, delta: { role: "assistant", content: CHAT_TEXT } }] }),
      chatToolDelta('{"a":'),
      chatFrame({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
      "data: [DONE]\n\n",
    ];
    const error = await rejectionOf(parseAndCollect(CHAT, wire));
    expect(error, "a cleanly finished stream with invalid JSON must not be accepted").toBeInstanceOf(UpstreamStreamError);
    expect(error?.message, "the failure names the tool arguments, not a generic parse error").toMatch(/tool arguments/i);
  });
});

// --- B. buffered collection keeps first-seen block order -------------------

async function* canonicalEvents(...events: StreamEvent[]): AsyncGenerator<StreamEvent> {
  yield* events;
}

const START: StreamEvent = { type: "start", id: "s1", model: "up", created: 1 };
const kinds = (content: ContentPart[]): string[] => content.map((p) => p.type);

describe("B. buffered content keeps first-seen block order", () => {
  it("B1: text, server tool result, text stay separate and in arrival order", async () => {
    const { data } = await collectStream(canonicalEvents(
      START,
      { type: "text_delta", text: "before " },
      { type: "server_tool_start", family: "anthropic", id: "srv_1", name: "web_search", input: { query: "q" } },
      { type: "server_tool_result", family: "anthropic", id: "srv_1", name: "web_search", blockType: "web_search_result", content: [{ url: "https://example.test" }] },
      { type: "text_delta", text: "after" },
      { type: "finish", stopReason: "stop" },
    ));
    expect(kinds(data.content), "arrival order is text, server_tool_result, text -- server content is not hoisted to the front").toEqual([
      "text", "server_tool_result", "text",
    ]);
    expect(textOf(data.content), "the text on both sides of the tool result survives unmerged").toBe("before after");
  });

  it("B2: reasoning, text, tool_use, text keep their interleaved order", async () => {
    const { data } = await collectStream(canonicalEvents(
      START,
      { type: "reasoning_start", origin: "anthropic", id: "rs_1" },
      { type: "reasoning_delta", text: "think" },
      { type: "reasoning_stop", id: "rs_1", signature: "sig-1" },
      { type: "text_delta", text: "answer " },
      { type: "tool_start", index: 0, id: "call_1", name: "lookup" },
      { type: "tool_args_delta", index: 0, delta: '{"x":1}' },
      { type: "tool_stop", index: 0 },
      { type: "text_delta", text: "done" },
      { type: "finish", stopReason: "tool_use" },
    ));
    expect(kinds(data.content), "reasoning -> text -> tool_use -> text in first-seen order").toEqual([
      "reasoning", "text", "tool_use", "text",
    ]);
    expect(data.content.find((p) => p.type === "reasoning"), "the reasoning block keeps its text and signature").toMatchObject({ text: "think", signature: "sig-1" });
    expect(data.content.find((p) => p.type === "tool_use"), "the tool call keeps its parsed input").toMatchObject({ id: "call_1", name: "lookup", input: { x: 1 } });
  });

  it("B3 control: contiguous text deltas still merge into one text part", async () => {
    const { data } = await collectStream(canonicalEvents(
      START,
      { type: "text_delta", text: "a" },
      { type: "text_delta", text: "b" },
      { type: "text_delta", text: "c" },
      { type: "finish", stopReason: "stop" },
    ));
    expect(kinds(data.content), "no artificial splitting of one contiguous text block").toEqual(["text"]);
    expect(textOf(data.content), "the contiguous deltas are joined in order").toBe("abc");
  });
});

// --- C. provider failure classification (DSH canonical classification) ------

describe("C. provider failure classification", () => {
  /**
   * Decision table: one canonical classification per provider failure. `inner` is
   * the shape the requirement text classifies; `raw` wraps it exactly as an
   * upstream SSE error body arrives. AMBIGUITY (reported): requirement C writes
   * `providerFailure({error:{...}})`, but existing call sites pass the inner object
   * (`data.error ?? data`); both shapes are pinned below so whichever contract is
   * intended is explicit.
   */
  const CASES: Array<{ label: string; inner: Record<string, unknown>; status: number; retryable: boolean }> = [
    {
      label: "context_length_exceeded code",
      inner: { type: "error", code: "context_length_exceeded", message: "context too long" },
      status: 400,
      retryable: false,
    },
    {
      label: "invalid_request_error + maximum-context message",
      inner: { type: "invalid_request_error", message: "This model's maximum context length is 8192 tokens." },
      status: 400,
      retryable: false,
    },
    {
      label: "request_too_large code",
      inner: { type: "error", code: "request_too_large", message: "payload too large" },
      status: 413,
      retryable: false,
    },
    { label: "explicit status 401", inner: { status: 401, message: "unauthorized" }, status: 401, retryable: false },
    { label: "explicit status 429", inner: { status: 429, message: "slow down" }, status: 429, retryable: true },
    { label: "overloaded code", inner: { type: "overloaded_error", message: "overloaded" }, status: 503, retryable: true },
    { label: "explicit status 503", inner: { status: 503, message: "maintenance" }, status: 503, retryable: true },
    { label: "unknown failure", inner: { type: "mystery_error", message: "?" }, status: 502, retryable: false },
  ];

  const check = (label: string, value: unknown, status: number, retryable: boolean): void => {
    const failure = providerFailure(value);
    expect(failure.status, `${label}: canonical HTTP status`).toBe(status);
    expect(failure.retryable, `${label}: the retry decision follows the canonical status`).toBe(retryable);
  };

  it.each(CASES)("$label (inner error object): $status, retryable=$retryable", ({ label, inner, status, retryable }) => {
    check(label, inner, status, retryable);
  });

  it.each(CASES)("$label (raw upstream body envelope): $status, retryable=$retryable", ({ label, inner, status, retryable }) => {
    check(`${label} via {error:...} envelope`, { error: inner }, status, retryable);
  });
});

// --- D. malformed SSE frames must not be silently dropped ------------------

describe("D. malformed SSE frames fail explicitly (DSH MALFORMED_RESPONSE)", () => {
  it("D1: a corrupted OpenAI completion data frame between valid frames rejects", async () => {
    const wire = [
      chatFrame({ id: "c", model: "up", choices: [{ index: 0, delta: { content: "ok" } }] }),
      'data: {"broken":\n\n',
      chatFrame({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
      "data: [DONE]\n\n",
    ];
    const error = await rejectionOf(parseAndCollect(CHAT, wire));
    expect(error, "a corrupted frame must not be skipped as if no content had arrived").toBeInstanceOf(UpstreamStreamError);
    expect(error?.message, "the failure identifies a malformed stream frame").toMatch(/malformed/i);
  });

  it("D2: a corrupted Anthropic data frame rejects the same way", async () => {
    const wire = [
      eventFrame("message_start", { message: { id: "msg_1", model: "up", usage: { input_tokens: 1, output_tokens: 0 } } }),
      eventFrame("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
      'data: {"type":"content_block_delta","index":0,"delta":\n\n',
    ];
    const error = await rejectionOf(parseAndCollect(ANTHROPIC, wire));
    expect(error, "the Anthropic parser shares the same corruption rule").toBeInstanceOf(UpstreamStreamError);
    expect(error?.message, "the failure identifies a malformed stream frame").toMatch(/malformed/i);
  });

  it("D3: empty data: and data: ping keep-alives are still tolerated", async () => {
    const wire = [
      chatFrame({ id: "c", model: "up", choices: [{ index: 0, delta: { content: "hi" } }] }),
      "data:\n\n",
      "data: ping\n\n",
      chatFrame({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
      "data: [DONE]\n\n",
    ];
    const { data, incomplete } = await parseAndCollect(CHAT, wire);
    expect(incomplete, "keep-alive frames do not break a normal completion").toBe(false);
    expect(textOf(data.content), "the real content around the keep-alives survives").toBe("hi");
  });

  it("D4: a truncated stream (no terminal event) reports incomplete instead of throwing", async () => {
    const wire = [
      eventFrame("message_start", { message: { id: "msg_1", model: "up", usage: { input_tokens: 1, output_tokens: 0 } } }),
      eventFrame("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
      eventFrame("content_block_delta", { index: 0, delta: { type: "text_delta", text: "partial" } }),
    ];
    const { data, incomplete } = await parseAndCollect(ANTHROPIC, wire);
    expect(incomplete, "a stream ending before message_stop is a truncation, not a parse error").toBe(true);
    expect(textOf(data.content), "the partial answer is still reported").toBe("partial");
  });
});

// --- E. Responses lifecycle status gating ----------------------------------

const responsesCreated = (): string => eventFrame("response.created", { response: { id: "resp_1", model: "gpt-5", created_at: 1 } });
const responsesText = (text: string): string => eventFrame("response.output_text.delta", { delta: text });
const responsesCompleted = (response: Record<string, unknown>): string => eventFrame("response.completed", { response });

describe("E. a terminal lifecycle event with a non-answer status is a failure", () => {
  it("E1: response.completed with status failed is a failure, not a normal stop", async () => {
    const wire = [
      responsesCreated(),
      responsesText("partial"),
      responsesCompleted({ id: "resp_1", status: "failed", error: { message: "upstream crashed" }, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }),
    ];
    const collected = await parseAndCollect(RESPONSES, wire);
    expect(
      collected.incomplete || collected.error != null || collected.failure != null,
      "a failed lifecycle status must surface as a failed outcome (incomplete or error set)",
    ).toBe(true);
    expect(collected.data.stopReason, "the failed lifecycle must not be reported as a normal stop answer").not.toBe("stop");
  });

  it("E2 control: response.completed with status completed still succeeds", async () => {
    const wire = [
      responsesCreated(),
      responsesText("done"),
      responsesCompleted({ id: "resp_1", status: "completed", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }),
    ];
    const collected = await parseAndCollect(RESPONSES, wire);
    expect(collected.incomplete, "a completed lifecycle is a complete answer").toBe(false);
    expect(collected.data.stopReason, "a completed lifecycle maps to the canonical stop").toBe("stop");
    expect(collected.error, "a successful answer carries no failure").toBeUndefined();
    expect(textOf(collected.data.content), "the answer text is delivered").toBe("done");
  });
});

// --- F. duplicate Anthropic message_start (malformed upstream) -------------

const anthropicStartMessage = (id: string, inputTokens: number): string =>
  eventFrame("message_start", { message: { id, model: "up", usage: { input_tokens: inputTokens, output_tokens: 0 } } });

/** Drain the canonical events (to inspect boundaries) without buffering them. */
async function drainCanonicalStream(family: Family, wire: string[]): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of parseStream(family, chunks(...wire))) events.push(event);
  return events;
}

const ANTHROPIC_TURN_TAIL = [
  eventFrame("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
  eventFrame("content_block_delta", { index: 0, delta: { type: "text_delta", text: "hi" } }),
  eventFrame("content_block_stop", { index: 0 }),
  eventFrame("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }),
  eventFrame("message_stop", {}),
];

describe("F. duplicate Anthropic message_start is ignored, not replayed", () => {
  it("F1: a second message_start emits no second start and resets no accounting", async () => {
    const wire = [anthropicStartMessage("msg_1", 5), anthropicStartMessage("msg_2", 999), ...ANTHROPIC_TURN_TAIL];
    const events = await drainCanonicalStream(ANTHROPIC, wire);
    expect(events.filter((event) => event.type === "start"), "the canonical stream exposes exactly one start boundary").toHaveLength(1);
    const { data, incomplete } = await collectStream(canonicalEvents(...events));
    expect(incomplete, "message_stop terminates the stream normally").toBe(false);
    expect(data.id, "the FIRST message_start owns the response id").toBe("msg_1");
    expect(data.usage.promptTokens, "the duplicate's input_tokens must not replace the real prompt count").toBe(5);
    expect(data.usage.completionTokens, "terminal accounting is still collected").toBe(2);
    expect(data.stopReason, "end_turn maps to the canonical stop").toBe("stop");
    expect(textOf(data.content), "the answer after the duplicate start survives").toBe("hi");
  });

  it("F2 control: a single message_start still produces exactly one start", async () => {
    const events = await drainCanonicalStream(ANTHROPIC, [anthropicStartMessage("msg_1", 5), ...ANTHROPIC_TURN_TAIL]);
    expect(events.filter((event) => event.type === "start"), "one message_start is one canonical start").toHaveLength(1);
  });
});

// --- G. verbatim tool-argument bytes on same-family replay ----------------

/** Argument text that JSON.parse/re-serialize would corrupt: 1e400 becomes Infinity,
 * then JSON.stringify turns it into null. Also unsorted keys must not be reordered. */
const RAW_ARGS = '{"2":"b","1":"a","x":1e400}';
const ORDERED_ARGS = '{"2":"b","1":"a"}';

const chatToolStream = (args: string): string[] => [
  chatFrame({
    id: "c", model: "up",
    choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "lookup", arguments: args } }] } }],
  }),
  chatFrame({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }),
  "data: [DONE]\n\n",
];

/** The raw argument string a rendered Chat Completions body carries for call 1. */
const chatRenderedArguments = (body: Record<string, unknown>): unknown => {
  const choices = body.choices as Array<{ message: { tool_calls: Array<{ function: { arguments: string } }> } }>;
  return choices[0]?.message.tool_calls[0]?.function.arguments;
};
/** The raw argument string a rendered Responses body carries for its function call. */
const responsesRenderedArguments = (body: Record<string, unknown>): unknown => {
  const output = body.output as Array<{ type: string; arguments?: string }>;
  return output.find((item) => item.type === "function_call")?.arguments;
};

describe("G. same-family replay preserves raw tool-argument bytes", () => {
  it("G1: streamed completion arguments replay byte-identically (1e400 must not become null)", async () => {
    const { data } = await parseAndCollect(CHAT, chatToolStream(RAW_ARGS));
    const rendered = buildResponse(CHAT, data).renderSelf("m");
    expect(chatRenderedArguments(rendered), "the client gets the upstream's exact argument text: key order and 1e400 intact").toBe(RAW_ARGS);
  });

  it("G2: buffered completion parse -> renderSelf is byte-identical too", () => {
    const response = OpenAICompletionResponse.parse({
      id: "c", object: "chat.completion", model: "up",
      choices: [{
        index: 0,
        message: { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup", arguments: RAW_ARGS } }] },
        finish_reason: "tool_calls",
      }],
    });
    expect(chatRenderedArguments(response.renderSelf("m")), "buffered parse must not re-serialize the original argument text").toBe(RAW_ARGS);
  });

  it("G3: streamed Responses arguments keep their bytes and key order on replay", async () => {
    const wire = [
      responsesCreated(),
      eventFrame("response.output_item.added", { output_index: 0, item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "lookup", arguments: "", status: "in_progress" } }),
      eventFrame("response.function_call_arguments.delta", { item_id: "fc_1", output_index: 0, delta: ORDERED_ARGS }),
      eventFrame("response.output_item.done", { output_index: 0, item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "lookup", arguments: ORDERED_ARGS, status: "completed" } }),
      responsesCompleted({ id: "resp_1", status: "completed", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }),
    ];
    const { data } = await parseAndCollect(RESPONSES, wire);
    const rendered = buildResponse(RESPONSES, data).renderSelf("m");
    expect(responsesRenderedArguments(rendered), "the Responses replay carries the exact argument text, not a re-serialized object").toBe(ORDERED_ARGS);
  });

  it("G4 control: simple arguments still render valid JSON with the same value", async () => {
    const { data } = await parseAndCollect(CHAT, chatToolStream('{"city":"NYC"}'));
    const args = chatRenderedArguments(buildResponse(CHAT, data).renderSelf("m"));
    expect(typeof args, "the argument field is still a JSON string").toBe("string");
    expect(JSON.parse(args as string), "the control call keeps its semantic value through the replay").toEqual({ city: "NYC" });
  });
});

// --- H. Responses function_call_output keeps its image content -------------

describe("H. Responses function_call_output preserves text and image output", () => {
  const requestWithImage = (): OpenAIResponsesRequest => OpenAIResponsesRequest.parse({
    model: "svc",
    input: [{
      type: "function_call_output",
      call_id: "c1",
      output: [
        { type: "input_text", text: "shot" },
        { type: "input_image", image_url: "data:image/png;base64,AAAA" },
      ],
    }],
  });
  const toolResultOf = (request: OpenAIResponsesRequest): Extract<ContentPart, { type: "tool_result" }> => {
    const part = request.messages.flatMap((message) => message.content).find((p) => p.type === "tool_result");
    expect(part, "the parsed request carries the function call result as a canonical tool_result").toBeDefined();
    return part as Extract<ContentPart, { type: "tool_result" }>;
  };

  it("H1: text AND image output both reach the canonical tool_result", () => {
    const result = toolResultOf(requestWithImage());
    expect(result.toolUseId, "the result is linked to the call it answers").toBe("c1");
    expect(result.content.filter((p) => p.type === "text").map((p) => p.text), "the text entry is preserved verbatim").toEqual(["shot"]);
    const image = result.content.find((p) => p.type === "image") as Extract<ContentPart, { type: "image" }> | undefined;
    expect(image, "the image entry is not dropped from the function_call_output").toBeDefined();
    const source = image!.source;
    const imageData = source.kind === "base64" ? source.data : source.url;
    expect(imageData, "the image payload survives as base64 bytes or as a data URL").toContain("AAAA");
  });

  it("H2 control: a plain string output still yields a text-only tool_result", () => {
    const request = OpenAIResponsesRequest.parse({
      model: "svc",
      input: [{ type: "function_call_output", call_id: "c2", output: "shot plain" }],
    });
    const result = toolResultOf(request);
    expect(result.content.map((p) => p.type), "a string output has no image part to invent").toEqual(["text"]);
    expect(textOf(result.content), "the plain output text is preserved").toBe("shot plain");
  });

  it("H3 cross-family control: rendering to Chat Completions still carries the image", () => {
    const body = buildRequest(CHAT, requestWithImage().data()).render({ upstreamModel: "m" });
    const wire = JSON.stringify(body);
    expect(wire, "a Chat Completions provider still receives the image as its own image part").toContain("image_url");
    expect(wire, "the image payload is forwarded across the family hop, not silently dropped").toContain("AAAA");
  });
});
