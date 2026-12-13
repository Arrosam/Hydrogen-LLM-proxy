/**
 * Black-box clients of the four client protocols (ARCH §6.2, §6.4 "clients
 * that strip fields"). A client only sees public wire bodies: it assembles
 * streams like an SDK would, keeps the opaque carrier values it received, and
 * builds its next request in ANY protocol by copying public content plus those
 * values. It holds no key, no producer and no internal IR.
 */
import type { Family } from "../../../src/core/ir/params";
import { MARKERS, SERVICE, TEXT, TOOL } from "./constants";

type Json = Record<string, any>;

/** One public block of a received assistant turn. */
export type PublicPart =
  | { kind: "reasoning"; text: string }
  | { kind: "text"; text: string }
  | { kind: "tool"; id: string; name: string; args: string };

/** What a client keeps of one received turn: public parts and opaque values in wire order. */
export interface ClientTurn { parts: PublicPart[]; carriers: string[] }

/** One received assistant turn as the client stored it. */
export interface Received { family: Family; body: Json }

/** How a client re-sends a received turn. */
export type Repack =
  /** Same protocol: echo the native layout verbatim (direct slots). */
  | "native"
  /** Copy public content and put EVERY opaque value in companions (ARCH §6.2). */
  | "companions"
  /** Copy public content only and drop every opaque value (stripping SDK). */
  | "stripped";

export type HistoryItem =
  | { kind: "user"; text: string }
  | { kind: "assistant"; received: Received; repack?: Repack }
  | { kind: "results"; results: Array<{ id: string; name: string; output: string }> };

/** Request-level knobs shared by every protocol. */
export interface RequestOptions { system?: string; withTools?: boolean; maxTokens?: number; stream?: boolean }

const DEFAULT_MAX_TOKENS = 1024;
const SSE_SEPARATOR = /\r?\n\r?\n/;

/** Parse an SSE text into its frames (event name + JSON data; [DONE] skipped). */
export function sseFrames(text: string): Array<{ event?: string; data: Json }> {
  const frames: Array<{ event?: string; data: Json }> = [];
  for (const chunk of text.split(SSE_SEPARATOR)) {
    let event: string | undefined;
    const data: string[] = [];
    for (const line of chunk.split(/\r?\n/)) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    }
    const payload = data.join("\n");
    if (!payload || payload === "[DONE]") continue;
    frames.push({ ...(event ? { event } : {}), data: JSON.parse(payload) });
  }
  return frames;
}

function argsText(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value ?? {});
}

/** One client protocol as a black-box SDK plus raw-list adapter. */
export abstract class ClientWire {
  abstract readonly family: Family;
  /** Assemble a client SSE stream into the buffered response body shape. */
  abstract assemble(sse: string): Json;
  /** Public parts and opaque values of a received body, in wire order. */
  abstract view(body: Json): ClientTurn;
  /** The received turn echoed in this protocol's own request layout. */
  protected abstract echo(body: Json): Json[];
  /** A turn rebuilt from public parts plus companion values. */
  protected abstract rebuild(turn: ClientTurn): Json[];
  protected abstract user(text: string): Json[];
  protected abstract results(results: Array<{ id: string; name: string; output: string }>): Json[];
  protected abstract envelope(messages: Json[], opts: RequestOptions): Json;

  /** The full request body for a history in this protocol. */
  request(history: readonly HistoryItem[], opts: RequestOptions = {}): Json {
    const messages = history.flatMap(item => {
      if (item.kind === "user") return this.user(item.text);
      if (item.kind === "results") return this.results(item.results);
      return this.assistant(item.received, item.repack);
    });
    return this.envelope(messages, { system: TEXT.SYSTEM, withTools: true, maxTokens: DEFAULT_MAX_TOKENS, ...opts });
  }

  /** A received turn in this protocol's request layout. */
  assistant(received: Received, repack: Repack = "native"): Json[] {
    if (repack === "native" && received.family === this.family) return this.echo(received.body);
    const turn = CLIENTS[received.family].view(received.body);
    return this.rebuild(repack === "stripped" ? { parts: turn.parts, carriers: [] } : turn);
  }

  /** The tool calls a received turn asks the client to run. */
  toolCalls(received: Received): Array<{ id: string; name: string; args: string }> {
    return CLIENTS[received.family].view(received.body).parts.flatMap(p => p.kind === "tool" ? [p] : []);
  }
}

class MessagesClient extends ClientWire {
  readonly family = "anthropic" as const;

  assemble(sse: string): Json {
    const content: Json[] = [];
    let message: Json = {};
    for (const { data } of sseFrames(sse)) {
      if (data.type === "message_start") message = { ...data.message };
      else if (data.type === "content_block_start") content[data.index] = { ...data.content_block };
      else if (data.type === "content_block_delta") {
        const block = content[data.index]!;
        const d = data.delta;
        if (d.type === "text_delta") block.text = (block.text ?? "") + d.text;
        else if (d.type === "thinking_delta") block.thinking = (block.thinking ?? "") + d.thinking;
        else if (d.type === "signature_delta") block.signature = (block.signature ?? "") + d.signature;
        else if (d.type === "input_json_delta") block.__json = (block.__json ?? "") + d.partial_json;
      } else if (data.type === "content_block_stop") {
        const block = content[data.index]!;
        if (block.type === "tool_use" && block.__json !== undefined) {
          block.input = block.__json ? JSON.parse(block.__json) : {};
          delete block.__json;
        }
      } else if (data.type === "message_delta") message.stop_reason = data.delta?.stop_reason;
    }
    return { ...message, content: content.filter(Boolean) };
  }

  view(body: Json): ClientTurn {
    const turn: ClientTurn = { parts: [], carriers: [] };
    for (const block of body.content ?? []) {
      if (block.type === "thinking") {
        if (block.thinking) turn.parts.push({ kind: "reasoning", text: block.thinking });
        if (typeof block.signature === "string") turn.carriers.push(block.signature);
      } else if (block.type === "redacted_thinking") turn.carriers.push(block.data);
      else if (block.type === "text") turn.parts.push({ kind: "text", text: block.text });
      else if (block.type === "tool_use") turn.parts.push({ kind: "tool", id: block.id, name: block.name, args: argsText(block.input) });
    }
    return turn;
  }

  protected echo(body: Json): Json[] {
    return [{ role: "assistant", content: body.content }];
  }

  protected rebuild(turn: ClientTurn): Json[] {
    const content: Json[] = turn.parts.map(p => p.kind === "reasoning" ? { type: "thinking", thinking: p.text }
      : p.kind === "text" ? { type: "text", text: p.text }
      : { type: "tool_use", id: p.id, name: p.name, input: JSON.parse(p.args) });
    for (const value of turn.carriers) content.push({ type: "thinking", thinking: "", signature: value });
    return content.length ? [{ role: "assistant", content }] : [];
  }

  protected user(text: string): Json[] {
    return [{ role: "user", content: text }];
  }

  protected results(results: Array<{ id: string; output: string }>): Json[] {
    return [{ role: "user", content: results.map(r => ({ type: "tool_result", tool_use_id: r.id, content: r.output })) }];
  }

  protected envelope(messages: Json[], o: RequestOptions): Json {
    return { model: SERVICE.NAME, max_tokens: o.maxTokens, ...(o.system ? { system: o.system } : {}), messages,
      ...(o.withTools ? { tools: [{ name: TOOL.NAME, description: TOOL.DESCRIPTION, input_schema: TOOL.PARAMETERS }] } : {}),
      ...(o.stream ? { stream: true } : {}) };
  }
}

class ChatClient extends ClientWire {
  readonly family = "openai_completion" as const;

  assemble(sse: string): Json {
    const message: Json = { role: "assistant" };
    const calls: Json[] = [];
    const details: Json[] = [];
    let finish: unknown = null;
    let id: unknown;
    for (const { data } of sseFrames(sse)) {
      id ??= data.id;
      const choice = data.choices?.[0];
      if (!choice) continue;
      const d = choice.delta ?? {};
      for (const key of ["content", "reasoning_content", "reasoning"] as const) {
        if (typeof d[key] === "string") message[key] = (message[key] ?? "") + d[key];
      }
      if (Array.isArray(d.reasoning_details)) details.push(...d.reasoning_details);
      for (const tc of d.tool_calls ?? []) {
        const call = calls[tc.index] ??= { id: "", type: "function", function: { name: "", arguments: "" } };
        if (tc.id) call.id = tc.id;
        if (tc.function?.name) call.function.name += tc.function.name;
        if (tc.function?.arguments) call.function.arguments += tc.function.arguments;
      }
      if (choice.finish_reason) finish = choice.finish_reason;
    }
    if (details.length) message.reasoning_details = details;
    if (calls.length) message.tool_calls = calls;
    message.content ??= null;
    return { id, object: "chat.completion", choices: [{ index: 0, message, finish_reason: finish }] };
  }

  view(body: Json): ClientTurn {
    const m = body.choices[0].message;
    const turn: ClientTurn = { parts: [], carriers: [] };
    const reasoning = m.reasoning_content ?? m.reasoning;
    if (reasoning) turn.parts.push({ kind: "reasoning", text: reasoning });
    if (m.content) turn.parts.push({ kind: "text", text: m.content });
    for (const tc of m.tool_calls ?? []) turn.parts.push({ kind: "tool", id: tc.id, name: tc.function.name, args: tc.function.arguments });
    for (const d of m.reasoning_details ?? []) if (typeof d.data === "string") turn.carriers.push(d.data);
    return turn;
  }

  protected echo(body: Json): Json[] {
    const { role: _r, refusal: _f, annotations: _a, ...m } = body.choices[0].message;
    return [{ role: "assistant", ...m }];
  }

  protected rebuild(turn: ClientTurn): Json[] {
    const reasoning = turn.parts.flatMap(p => p.kind === "reasoning" ? [p.text] : []).join("");
    const text = turn.parts.flatMap(p => p.kind === "text" ? [p.text] : []).join("");
    const calls = turn.parts.flatMap(p => p.kind === "tool" ? [{ id: p.id, type: "function", function: { name: p.name, arguments: p.args } }] : []);
    if (!reasoning && !text && !calls.length && !turn.carriers.length) return [];
    return [{ role: "assistant", content: text || null, ...(reasoning ? { reasoning_content: reasoning } : {}),
      ...(calls.length ? { tool_calls: calls } : {}),
      ...(turn.carriers.length ? { reasoning_details: turn.carriers.map((data, index) =>
        ({ type: MARKERS.CHAT_DETAIL_TYPE, data, index, format: MARKERS.CHAT_DETAIL_FORMAT })) } : {}) }];
  }

  protected user(text: string): Json[] {
    return [{ role: "user", content: text }];
  }

  protected results(results: Array<{ id: string; output: string }>): Json[] {
    return results.map(r => ({ role: "tool", tool_call_id: r.id, content: r.output }));
  }

  protected envelope(messages: Json[], o: RequestOptions): Json {
    return { model: SERVICE.NAME, messages: [...(o.system ? [{ role: "system", content: o.system }] : []), ...messages],
      ...(o.withTools ? { tools: [{ type: "function", function: { name: TOOL.NAME, description: TOOL.DESCRIPTION, parameters: TOOL.PARAMETERS } }] } : {}),
      ...(o.stream ? { stream: true } : {}) };
  }
}

class ResponsesClient extends ClientWire {
  readonly family = "openai_responses" as const;

  assemble(sse: string): Json {
    const items: Json[] = [];
    let completed: Json | undefined;
    for (const { data } of sseFrames(sse)) {
      if (data.type === "response.output_item.done") items[data.output_index] = data.item;
      if (data.type === "response.completed") completed = data.response;
    }
    return completed ?? { output: items.filter(Boolean) };
  }

  view(body: Json): ClientTurn {
    const turn: ClientTurn = { parts: [], carriers: [] };
    for (const item of body.output ?? []) {
      if (item.type === "reasoning") {
        // One readable copy: Hydrogen presents the same reasoning as raw
        // content AND as summary; joining both would double the text.
        const readable = item.content?.length ? item.content : item.summary ?? [];
        const text = readable.map((s: Json) => s.text ?? "").join("");
        if (text) turn.parts.push({ kind: "reasoning", text });
        if (typeof item.encrypted_content === "string") turn.carriers.push(item.encrypted_content);
      } else if (item.type === "message") {
        const text = (item.content ?? []).map((c: Json) => c.text ?? "").join("");
        if (text) turn.parts.push({ kind: "text", text });
      } else if (item.type === "function_call") turn.parts.push({ kind: "tool", id: item.call_id, name: item.name, args: item.arguments });
    }
    return turn;
  }

  protected echo(body: Json): Json[] {
    return body.output;
  }

  protected rebuild(turn: ClientTurn): Json[] {
    const items: Json[] = turn.parts.map(p => p.kind === "reasoning" ? { type: "reasoning", summary: [{ type: "summary_text", text: p.text }] }
      : p.kind === "text" ? { type: "message", role: "assistant", content: [{ type: "output_text", text: p.text }] }
      : { type: "function_call", call_id: p.id, name: p.name, arguments: p.args });
    for (const value of turn.carriers) items.push({ type: "reasoning", summary: [], encrypted_content: value });
    return items;
  }

  protected user(text: string): Json[] {
    return [{ role: "user", content: text }];
  }

  protected results(results: Array<{ id: string; output: string }>): Json[] {
    return results.map(r => ({ type: "function_call_output", call_id: r.id, output: r.output }));
  }

  protected envelope(input: Json[], o: RequestOptions): Json {
    return { model: SERVICE.NAME, ...(o.system ? { instructions: o.system } : {}), input, store: false,
      ...(o.withTools ? { tools: [{ type: "function", name: TOOL.NAME, description: TOOL.DESCRIPTION, parameters: TOOL.PARAMETERS }] } : {}),
      ...(o.stream ? { stream: true } : {}) };
  }
}

class GoogleClient extends ClientWire {
  readonly family = "google_generative_ai" as const;

  assemble(sse: string): Json {
    const parts: Json[] = [];
    let finishReason: unknown;
    for (const { data } of sseFrames(sse)) {
      const candidate = data.candidates?.[0];
      parts.push(...(candidate?.content?.parts ?? []));
      if (candidate?.finishReason) finishReason = candidate.finishReason;
    }
    return { candidates: [{ content: { role: "model", parts }, finishReason, index: 0 }] };
  }

  view(body: Json): ClientTurn {
    const turn: ClientTurn = { parts: [], carriers: [] };
    for (const part of body.candidates?.[0]?.content?.parts ?? []) {
      if (part.functionCall) turn.parts.push({ kind: "tool", id: part.functionCall.id, name: part.functionCall.name, args: argsText(part.functionCall.args) });
      else if (part.text) turn.parts.push({ kind: part.thought ? "reasoning" : "text", text: part.text });
      if (typeof part.thoughtSignature === "string") turn.carriers.push(part.thoughtSignature);
    }
    return turn;
  }

  protected echo(body: Json): Json[] {
    return [{ role: "model", parts: body.candidates[0].content.parts }];
  }

  protected rebuild(turn: ClientTurn): Json[] {
    const parts: Json[] = turn.parts.map(p => p.kind === "reasoning" ? { thought: true, text: p.text }
      : p.kind === "text" ? { text: p.text }
      : { functionCall: { id: p.id, name: p.name, args: JSON.parse(p.args) } });
    for (const value of turn.carriers) parts.push({ text: "", thoughtSignature: value });
    return parts.length ? [{ role: "model", parts }] : [];
  }

  protected user(text: string): Json[] {
    return [{ role: "user", parts: [{ text }] }];
  }

  protected results(results: Array<{ id: string; name: string; output: string }>): Json[] {
    return [{ role: "user", parts: results.map(r => ({ functionResponse: { id: r.id, name: r.name, response: { output: r.output } } })) }];
  }

  protected envelope(contents: Json[], o: RequestOptions): Json {
    return { ...(o.system ? { systemInstruction: { parts: [{ text: o.system }] } } : {}), contents,
      ...(o.withTools ? { tools: [{ functionDeclarations: [{ name: TOOL.NAME, description: TOOL.DESCRIPTION, parametersJsonSchema: TOOL.PARAMETERS }] }] } : {}),
      generationConfig: { maxOutputTokens: o.maxTokens } };
  }
}

/** Chat `tool_calls[].index` values of a client SSE stream, in first-seen order (O7). */
export function chatToolIndexes(sse: string): number[] {
  const seen: number[] = [];
  for (const { data } of sseFrames(sse)) {
    for (const tc of data.choices?.[0]?.delta?.tool_calls ?? []) if (!seen.includes(tc.index)) seen.push(tc.index);
  }
  return seen;
}

export const CLIENTS: Readonly<Record<Family, ClientWire>> = Object.freeze({
  anthropic: new MessagesClient(),
  openai_completion: new ChatClient(),
  openai_responses: new ResponsesClient(),
  google_generative_ai: new GoogleClient(),
});