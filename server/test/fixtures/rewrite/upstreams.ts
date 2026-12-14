/**
 * Fake upstreams of the four protocols, hand-written from the public API
 * references: scripted buffered responses with provider-private values, the
 * equivalent SSE streams, and the "native view" of the assistant generations an
 * upstream receives back in a later request body (what T2/T3/T8 compare).
 */
import type { Family } from "../../../src/core/ir/params";
import { MODELS, RAW, TEXT, TOOL } from "./constants";

type Json = Record<string, any>;

/** Turn numbers of the scripted three-turn conversation. */
export const TURNS = Object.freeze({ FIRST: 1, SECOND: 2, THIRD: 3 } as const);
export type TurnNo = typeof TURNS[keyof typeof TURNS];

const SSE_CHUNK_BYTES = 7;
const TEXT_PIECE_CHARS = 5;
const USAGE = Object.freeze({ input: 20, output: 30 });

function sseFrame(data: unknown, event?: string): string {
  return `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`;
}

/** Text split in small pieces so deltas cross code points and bytes. */
export function pieces(text: string, size = TEXT_PIECE_CHARS): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out.length ? out : [""];
}

/** An SSE body as raw byte chunks that split multi-byte UTF-8 sequences. */
export async function* byteChunks(text: string, size = SSE_CHUNK_BYTES): AsyncGenerator<Buffer> {
  const bytes = Buffer.from(text, "utf8");
  for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size);
}

/** One upstream protocol as a fake server plus a reader of its request bodies. */
export abstract class UpstreamWire {
  abstract readonly family: Family;
  abstract readonly model: string;
  /** Buffered upstream response of a scripted turn. */
  abstract response(turn: TurnNo): Json;
  /** The same response as this protocol's SSE stream. */
  abstract sse(body: Json): string;
  /** Native view of every assistant/model generation in an upstream request body. */
  abstract generations(body: Json): unknown[];
  /** Native view of a scripted response as the owner must receive it back. */
  abstract expected(turn: TurnNo): unknown;
  /** Readable reasoning of a scripted turn, as one string (D1 carry). */
  abstract reasoning(turn: TurnNo): string;
}

class AnthropicUpstream extends UpstreamWire {
  readonly family = "anthropic" as const;
  readonly model = MODELS.ANTHROPIC;

  private content(turn: TurnNo): Json[] {
    if (turn === TURNS.FIRST) return [
      { type: "thinking", thinking: TEXT.THINKING_1, signature: RAW.ANTHROPIC_SIG_1 },
      { type: "redacted_thinking", data: RAW.ANTHROPIC_REDACTED },
      { type: "thinking", thinking: TEXT.THINKING_REPEAT, signature: RAW.ANTHROPIC_SIG_1B },
      { type: "thinking", thinking: TEXT.THINKING_REPEAT, signature: RAW.ANTHROPIC_SIG_1C },
      { type: "text", text: TEXT.ANSWER_1 },
      { type: "tool_use", id: RAW.ANTHROPIC_TOOL_1, name: TOOL.NAME, input: TOOL.ARGS_1 },
      { type: "tool_use", id: RAW.ANTHROPIC_TOOL_2, name: TOOL.NAME, input: TOOL.ARGS_2 },
    ];
    if (turn === TURNS.SECOND) return [
      { type: "thinking", thinking: TEXT.THINKING_2, signature: "" },
      { type: "text", text: TEXT.ANSWER_2 },
    ];
    return [{ type: "text", text: TEXT.ANSWER_3 }];
  }

  response(turn: TurnNo): Json {
    const content = this.content(turn);
    return { id: RAW.RESPONSE_ID, type: "message", role: "assistant", model: this.model, content,
      stop_reason: content.some(b => b.type === "tool_use") ? "tool_use" : "end_turn", stop_sequence: null,
      usage: { input_tokens: USAGE.input, output_tokens: USAGE.output } };
  }

  sse(body: Json): string {
    const out = [sseFrame({ type: "message_start", message: { ...body, content: [], stop_reason: null,
      usage: { input_tokens: USAGE.input, output_tokens: 1 } } }, "message_start")];
    body.content.forEach((block: Json, index: number) => {
      const start = block.type === "thinking" ? { type: "thinking", thinking: "" }
        : block.type === "text" ? { type: "text", text: "" }
        : block.type === "tool_use" ? { ...block, input: {} } : block;
      out.push(sseFrame({ type: "content_block_start", index, content_block: start }, "content_block_start"));
      const delta = (d: Json) => out.push(sseFrame({ type: "content_block_delta", index, delta: d }, "content_block_delta"));
      if (block.type === "thinking") {
        for (const t of pieces(block.thinking)) delta({ type: "thinking_delta", thinking: t });
        delta({ type: "signature_delta", signature: block.signature });
      } else if (block.type === "text") for (const t of pieces(block.text)) delta({ type: "text_delta", text: t });
      else if (block.type === "tool_use") for (const t of pieces(JSON.stringify(block.input))) delta({ type: "input_json_delta", partial_json: t });
      out.push(sseFrame({ type: "content_block_stop", index }, "content_block_stop"));
    });
    out.push(sseFrame({ type: "message_delta", delta: { stop_reason: body.stop_reason, stop_sequence: null },
      usage: { output_tokens: USAGE.output } }, "message_delta"));
    out.push(sseFrame({ type: "message_stop" }, "message_stop"));
    return out.join("");
  }

  generations(body: Json): unknown[] {
    return (body.messages ?? []).filter((m: Json) => m.role === "assistant").map((m: Json) => m.content);
  }

  expected(turn: TurnNo): unknown {
    return this.content(turn);
  }

  reasoning(turn: TurnNo): string {
    return this.content(turn).flatMap(b => b.type === "thinking" ? [b.thinking] : []).join("");
  }
}

class ChatUpstream extends UpstreamWire {
  readonly family = "openai_completion" as const;
  readonly model = MODELS.CHAT;

  private message(turn: TurnNo): Json {
    if (turn === TURNS.FIRST) return { role: "assistant", content: TEXT.ANSWER_1, reasoning_content: TEXT.THINKING_1,
      reasoning_details: [
        { type: "reasoning.text", text: TEXT.THINKING_1, signature: RAW.CHAT_DETAIL_SIG, format: "anthropic-claude-v1", index: 0 },
        { type: "reasoning.encrypted", data: RAW.CHAT_ENCRYPTED, format: "openai-responses-v1", index: 1 },
      ],
      tool_calls: [
        { id: RAW.CHAT_TOOL_1, type: "function", function: { name: TOOL.NAME, arguments: TOOL.ARGS_TEXT_1 } },
        { id: RAW.CHAT_TOOL_2, type: "function", function: { name: TOOL.NAME, arguments: TOOL.ARGS_TEXT_2 } },
      ] };
    if (turn === TURNS.SECOND) return { role: "assistant", content: TEXT.ANSWER_2, reasoning_content: TEXT.THINKING_2 };
    return { role: "assistant", content: TEXT.ANSWER_3 };
  }

  response(turn: TurnNo): Json {
    const message = this.message(turn);
    return { id: RAW.RESPONSE_ID, object: "chat.completion", created: 1, model: this.model,
      choices: [{ index: 0, message, finish_reason: message.tool_calls ? "tool_calls" : "stop" }],
      usage: { prompt_tokens: USAGE.input, completion_tokens: USAGE.output, total_tokens: USAGE.input + USAGE.output } };
  }

  sse(body: Json): string {
    const m = body.choices[0].message;
    const chunk = (delta: Json, finish: string | null = null) =>
      sseFrame({ id: body.id, object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] });
    const out = [chunk({ role: "assistant", content: "" })];
    if (m.reasoning_content) for (const t of pieces(m.reasoning_content)) out.push(chunk({ reasoning_content: t }));
    for (const d of m.reasoning_details ?? []) out.push(chunk({ reasoning_details: [d] }));
    if (m.content) for (const t of pieces(m.content)) out.push(chunk({ content: t }));
    (m.tool_calls ?? []).forEach((tc: Json, index: number) => {
      out.push(chunk({ tool_calls: [{ index, id: tc.id, type: "function", function: { name: tc.function.name, arguments: "" } }] }));
      for (const t of pieces(tc.function.arguments)) out.push(chunk({ tool_calls: [{ index, function: { arguments: t } }] }));
    });
    out.push(chunk({}, body.choices[0].finish_reason));
    out.push(sseFrame({ id: body.id, object: "chat.completion.chunk", created: 1, model: body.model, choices: [], usage: body.usage }));
    out.push("data: [DONE]\n\n");
    return out.join("");
  }

  private view(m: Json): Json {
    const text = Array.isArray(m.content) ? m.content.map((c: Json) => c.text ?? "").join("") : m.content ?? null;
    return { reasoning: m.reasoning_content ?? m.reasoning ?? m.reasoning_text ?? null, text: text || null,
      details: m.reasoning_details ?? null,
      calls: (m.tool_calls ?? []).map((tc: Json) => ({ id: tc.id, name: tc.function.name, arguments: tc.function.arguments })) };
  }

  generations(body: Json): unknown[] {
    return (body.messages ?? []).filter((m: Json) => m.role === "assistant").map((m: Json) => this.view(m));
  }

  expected(turn: TurnNo): unknown {
    return this.view(this.message(turn));
  }

  reasoning(turn: TurnNo): string {
    return this.message(turn).reasoning_content ?? "";
  }
}

class ResponsesUpstream extends UpstreamWire {
  readonly family = "openai_responses" as const;
  readonly model = MODELS.RESPONSES;

  private output(turn: TurnNo): Json[] {
    const call = (id: string, callId: string, args: string) => ({ type: "function_call", id, call_id: callId, name: TOOL.NAME, arguments: args, status: "completed" });
    const message = (id: string, text: string) => ({ type: "message", id, role: "assistant", status: "completed",
      content: [{ type: "output_text", text, annotations: [] }] });
    if (turn === TURNS.FIRST) return [
      { type: "reasoning", id: RAW.RESPONSES_RS, summary: [{ type: "summary_text", text: TEXT.THINKING_1 }], encrypted_content: RAW.RESPONSES_ENCRYPTED },
      message(RAW.RESPONSES_MSG, TEXT.ANSWER_1),
      call(RAW.RESPONSES_FC_1, RAW.RESPONSES_CALL_1, TOOL.ARGS_TEXT_1),
      call(RAW.RESPONSES_FC_2, RAW.RESPONSES_CALL_2, TOOL.ARGS_TEXT_2),
    ];
    if (turn === TURNS.SECOND) return [
      { type: "reasoning", id: RAW.RESPONSES_RS_2, summary: [], encrypted_content: RAW.RESPONSES_ENCRYPTED_2 },
      message(RAW.RESPONSES_MSG_2, TEXT.ANSWER_2),
    ];
    return [message("msg_RAWNATIVE03", TEXT.ANSWER_3)];
  }

  response(turn: TurnNo): Json {
    return { id: RAW.RESPONSE_ID, object: "response", created_at: 1, status: "completed", model: this.model, output: this.output(turn),
      usage: { input_tokens: USAGE.input, output_tokens: USAGE.output, total_tokens: USAGE.input + USAGE.output } };
  }

  sse(body: Json): string {
    const out = [sseFrame({ type: "response.created", response: { ...body, status: "in_progress", output: [] } }, "response.created")];
    body.output.forEach((item: Json, output_index: number) => {
      const skeleton = item.type === "message" ? { ...item, content: [] } : item.type === "function_call" ? { ...item, arguments: "" }
        : { ...item, summary: [], encrypted_content: undefined };
      out.push(sseFrame({ type: "response.output_item.added", output_index, item: skeleton }, "response.output_item.added"));
      if (item.type === "message") for (const t of pieces(item.content[0].text)) out.push(sseFrame({ type: "response.output_text.delta", output_index, content_index: 0, item_id: item.id, delta: t }, "response.output_text.delta"));
      if (item.type === "function_call") for (const t of pieces(item.arguments)) out.push(sseFrame({ type: "response.function_call_arguments.delta", output_index, item_id: item.id, delta: t }, "response.function_call_arguments.delta"));
      if (item.type === "reasoning") for (const s of item.summary) for (const t of pieces(s.text)) out.push(sseFrame({ type: "response.reasoning_summary_text.delta", output_index, summary_index: 0, item_id: item.id, delta: t }, "response.reasoning_summary_text.delta"));
      out.push(sseFrame({ type: "response.output_item.done", output_index, item }, "response.output_item.done"));
    });
    out.push(sseFrame({ type: "response.completed", response: body }, "response.completed"));
    return out.join("");
  }

  private view(item: Json): Json {
    return { type: item.type, id: item.id ?? null, encrypted_content: item.encrypted_content ?? null,
      summary: item.summary ?? null, text: item.type === "message" ? item.content.map((c: Json) => c.text).join("") : null,
      call_id: item.call_id ?? null, arguments: item.arguments ?? null };
  }

  /** Responses spreads one generation over several adjacent output items: a
   * generation is a run of assistant-side items, ended by any other item. */
  generations(body: Json): unknown[] {
    const assistantSide = (i: Json) => i.type === "reasoning" || i.type === "function_call" || (i.type === "message" && i.role === "assistant");
    const runs: Json[][] = [];
    let open = false;
    for (const item of body.input ?? []) {
      if (!assistantSide(item)) { open = false; continue; }
      if (!open) runs.push([]);
      open = true;
      runs.at(-1)!.push(this.view(item));
    }
    return runs;
  }

  expected(turn: TurnNo): unknown {
    return this.output(turn).map(i => this.view(i));
  }

  reasoning(turn: TurnNo): string {
    return this.output(turn).flatMap(i => i.type === "reasoning" ? i.summary.map((s: Json) => s.text) : []).join("");
  }
}

class GoogleUpstream extends UpstreamWire {
  readonly family = "google_generative_ai" as const;
  readonly model = MODELS.GOOGLE;

  private parts(turn: TurnNo): Json[] {
    if (turn === TURNS.FIRST) return [
      { thought: true, text: TEXT.THINKING_1, thoughtSignature: RAW.GOOGLE_SIG_THOUGHT },
      { text: TEXT.ANSWER_1, thoughtSignature: RAW.GOOGLE_SIG_TEXT },
      { functionCall: { id: RAW.GOOGLE_CALL_1, name: TOOL.NAME, args: TOOL.ARGS_1 }, thoughtSignature: RAW.GOOGLE_SIG_CALL },
      { functionCall: { id: RAW.GOOGLE_CALL_2, name: TOOL.NAME, args: TOOL.ARGS_2 } },
    ];
    if (turn === TURNS.SECOND) return [
      { thought: true, text: TEXT.THINKING_2 },
      { text: TEXT.ANSWER_2, thoughtSignature: RAW.GOOGLE_SIG_TEXT },
      { text: TEXT.ANSWER_2, thoughtSignature: RAW.GOOGLE_SIG_TEXT_B },
    ];
    return [{ text: TEXT.ANSWER_3 }];
  }

  response(turn: TurnNo): Json {
    return { candidates: [{ content: { role: "model", parts: this.parts(turn) }, finishReason: "STOP", index: 0 }],
      usageMetadata: { promptTokenCount: USAGE.input, candidatesTokenCount: USAGE.output, totalTokenCount: USAGE.input + USAGE.output },
      modelVersion: this.model, responseId: RAW.RESPONSE_ID };
  }

  sse(body: Json): string {
    // A blocked prompt has no candidate at all: one frame carries the feedback.
    if (!body.candidates) return sseFrame(body);
    const parts = body.candidates[0].content.parts as Json[];
    const frames = parts.map((part, i) => sseFrame({ candidates: [{ content: { role: "model", parts: [part] }, index: 0,
      ...(i === parts.length - 1 ? { finishReason: "STOP" } : {}) }],
      ...(i === parts.length - 1 ? { usageMetadata: body.usageMetadata } : {}), modelVersion: body.modelVersion, responseId: body.responseId }));
    return frames.join("");
  }

  generations(body: Json): unknown[] {
    return (body.contents ?? []).filter((c: Json) => c.role === "model").map((c: Json) => c.parts);
  }

  expected(turn: TurnNo): unknown {
    return this.parts(turn);
  }

  reasoning(turn: TurnNo): string {
    return this.parts(turn).flatMap(p => p.thought ? [p.text] : []).join("");
  }
}

export const UPSTREAMS: Readonly<Record<Family, UpstreamWire>> = Object.freeze({
  anthropic: new AnthropicUpstream(),
  openai_completion: new ChatUpstream(),
  openai_responses: new ResponsesUpstream(),
  google_generative_ai: new GoogleUpstream(),
});
