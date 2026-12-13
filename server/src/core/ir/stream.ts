import type { ProviderFailure } from "../upstream/providerError";
import { StringDecoder } from "node:string_decoder";
import type { ContentPart, ReasoningPart, StopReason, TextPart, ToolUsePart } from "./content";
import type { Usage } from "./usage";
import type { ThinkingFormat } from "./thinkingFormat";
import { genId, nowSeconds } from "../../util/ids";
import { num } from "../format/wire";
import type { Family } from "./params";
import { MAX_SSE_FRAME_BYTES, MalformedStreamError, parseToolArguments, UpstreamStreamError } from "./toolArguments";

/**
 * Canonical streaming events. Every upstream SSE stream is parsed into this
 * sequence (by the egress format subclass), then re-serialized into the client's
 * SSE format (by the ingress format subclass). One `start` at the beginning, one
 * `finish` at the end. This module owns the format-agnostic middle: the SSE
 * frame parser, the reasoning filter, the logging tap, the buffered collector,
 * and the fabricator that turns a complete response back into a paced stream.
 */
export type StreamEvent =
  /** `inputTokens` is the canonical INCLUSIVE prompt count (see ir/usage.ts).
   * The two cache counters ride alongside it so a serializer that has to state
   * the split up front -- Anthropic's `message_start` carries the whole usage
   * breakdown -- can restore it without waiting for the terminal event. */
  | {
      type: "start";
      id: string;
      model: string;
      created: number;
      inputTokens?: number;
      cachedInputTokens?: number;
      cacheCreationInputTokens?: number;
    }
  | { type: "text_delta"; text: string }
  | { type: "logprobs"; value: Record<string, unknown> }
  /** Optional boundaries around reasoning deltas. Responses providers use these
   * to preserve the opaque item id/encrypted payload needed for stateless replay;
   * the other wire families can ignore them and relay the text deltas normally.
   *
   * `redacted` marks an Anthropic `redacted_thinking` block: encrypted bytes the
   * model produced in place of readable thinking. It has NO deltas at all — the
   * payload arrives whole on the block's start event and rides in `signature` —
   * so a consumer that only watches `reasoning_delta` would see the block as
   * empty and drop it. Only a same-family replay can restore such a block; every
   * other family must discard it rather than invent text for it. */
  | { type: "reasoning_start"; id?: string; signature?: string; redacted?: boolean; origin?: ReasoningPart["origin"] }
  | { type: "reasoning_delta"; text: string }
  | { type: "reasoning_stop"; id?: string; signature?: string; redacted?: boolean; origin?: ReasoningPart["origin"] }
  | { type: "tool_start"; index: number; id: string; name: string; /** Wire family that produced this call; a same-family replay may emit its argument text verbatim. */ family?: Family }
  | { type: "tool_args_delta"; index: number; delta: string }
  | { type: "tool_stop"; index: number }
  /** A provider-executed call the proxy ran itself. Distinct from `tool_start`:
   * the client is not being asked to run anything, so it must not appear in a
   * client's pending-tool bookkeeping. */
  | { type: "server_tool_start"; family?: "anthropic" | "openai_responses"; id: string; name: string; input: unknown; resultOnly?: boolean }
  /** The result half of a provider-executed round trip. `blockType` is the
   * client protocol's result block type (web_search_result, ...); `content` is
   * the adapter's entries, opaque here. */
  | { type: "server_tool_result"; family?: "anthropic" | "openai_responses"; id: string; name: string; blockType: string; content: unknown[]; errorCode?: string; notExecuted?: boolean; resultOnly?: boolean }
  /** A cumulative accounting snapshot, retained even if the next read throws. */
  | { type: "usage"; usage: Usage }
  /** `incomplete` = the upstream stream ended without a proper terminal event
   * (message_stop / [DONE] / response.completed), i.e. it was truncated. */
  | { type: "finish"; stopReason: StopReason; usage?: Usage; incomplete?: boolean; error?: string; failure?: ProviderFailure };

export interface StreamContext {
  /** Model name echoed to the client (the service name). */
  model: string;
  /** How this service presents thinking to its client. Only the Chat
   * Completions serializer has a choice to make (see ir/thinkingFormat.ts);
   * the other two have exactly one native shape each. */
  thinkingFormat?: ThinkingFormat;
}

// --- generic SSE frame parser -------------------------------------------

export interface SSEFrame {
  event?: string;
  data: string;
}

export async function* parseSSE(readable: AsyncIterable<Buffer | string>, maxFrameBytes = MAX_SSE_FRAME_BYTES): AsyncGenerator<SSEFrame> {
  // Chunk boundaries fall wherever TCP/undici put them, which is routinely in
  // the middle of a multi-byte character. `chunk.toString("utf8")` decodes each
  // chunk in isolation and replaces the split character with U+FFFD; the
  // StringDecoder carries the incomplete tail bytes into the next chunk instead.
  const decoder = new StringDecoder("utf8");
  // Scan only NEW text for LF. Retain fragments and join each line once. A
  // regexp over `buffer += chunk` rescanned and flattened the entire prefix on
  // every read: multi-MiB Responses snapshots took seconds of quadratic work.
  let fragments: string[] = [];
  let event: string | undefined;
  let data: string[] = [];
  let frameBytes = 0;
  let hasContent = false;
  function* consume(text: string): Generator<SSEFrame> {
    let start = 0;
    while (start < text.length) {
      const end = text.indexOf("\n", start);
      const piece = text.slice(start, end < 0 ? text.length : end);
      frameBytes += Buffer.byteLength(piece) + (end < 0 ? 0 : 1);
      if (frameBytes > maxFrameBytes) throw new UpstreamStreamError("Upstream SSE frame exceeds the 25 MiB limit");
      if (piece) fragments.push(piece);
      if (end < 0) break;
      let line = fragments.join(""); fragments = [];
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (!line) {
        if (hasContent) yield { event, data: data.join("\n") };
        event = undefined; data = []; frameBytes = 0; hasContent = false;
      } else {
        hasContent ||= !!line.trim();
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      }
      start = end + 1;
    }
  }
  for await (const chunk of readable) {
    yield* consume(typeof chunk === "string" ? chunk : decoder.write(chunk));
  }
  yield* consume(decoder.end());
  // Preserve support for compatible upstreams that omit the final blank line.
  const tail = fragments.join("");
  if (tail.startsWith("event:")) event = tail.slice(6).trim();
  else if (tail.startsWith("data:")) data.push(tail.slice(5).replace(/^ /, ""));
  if (hasContent || tail.trim()) yield { event, data: data.join("\n") };
}

export function safeParseJson(data: string): Record<string, unknown> | null {
  try {
    return JSON.parse(data) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Data-frame payloads compatible gateways use as keep-alives instead of model
 * output. They are the only frames a parser may skip. */
const KEEP_ALIVE_FRAMES = new Set(["", "ping", "keep-alive", "keepalive", "heartbeat"]);

/**
 * Decode one SSE data frame into its JSON payload.
 *
 * Skipping an unparsable frame silently (the previous behaviour) dropped model
 * output while the response still looked complete -- a corrupted `content` delta
 * simply vanished. DSH's SSE reader rejects the same case as
 * `MALFORMED_RESPONSE` (`llm-deepseek/src/sse.ts`), so a frame that is neither
 * JSON nor a known keep-alive now fails the request instead.
 *
 * @returns the payload, or null for an ignorable keep-alive frame.
 * @throws MalformedStreamError when a non-keep-alive frame is not JSON.
 */
export function frameData(frame: SSEFrame): Record<string, unknown> | null {
  const parsed = safeParseJson(frame.data);
  if (parsed !== null) return parsed;
  if (KEEP_ALIVE_FRAMES.has(frame.data.trim().toLowerCase())) return null;
  throw new MalformedStreamError("Upstream sent a malformed stream frame");
}

// --- reasoning filter ---------------------------------------------------

/** Drop all reasoning events from a canonical stream. Enforces a "disabled"
 * thinking level on a live relay even when the upstream emits reasoning anyway,
 * without leaving an empty metadata-only reasoning item in the client stream. */
export async function* withoutReasoning(events: AsyncGenerator<StreamEvent>): AsyncGenerator<StreamEvent> {
  for await (const ev of events) {
    if (ev.type !== "reasoning_start" && ev.type !== "reasoning_delta" && ev.type !== "reasoning_stop") yield ev;
  }
}

// --- usage/text tap (for logging) ---------------------------------------

export interface StreamAccumulator {
  /** Semantic failure reported after the upstream finished, e.g. an empty answer. */
  error?: string;
  usage?: Usage;
  stopReason: StopReason;
  /** Reconstructed assistant text (concatenated deltas), for logging. */
  text: string;
  /** Reconstructed reasoning/thinking text (concatenated deltas), for logging. */
  reasoning: string;
  /** Tool calls seen: name + accumulated JSON argument string. */
  toolCalls: Array<{ name: string; args: string }>;
  upstreamModel: string;
  /** True when the upstream stream ended without a proper terminal event. */
  incomplete: boolean;
  failure?: ProviderFailure;
}

export function newAccumulator(): StreamAccumulator {
  return { stopReason: null, text: "", reasoning: "", toolCalls: [], upstreamModel: "", incomplete: false };
}

export async function* tapStream(
  events: AsyncGenerator<StreamEvent>,
  acc: StreamAccumulator,
): AsyncGenerator<StreamEvent> {
  const toolByIndex = new Map<number, { name: string; args: string }>();
  for await (const ev of events) {
    switch (ev.type) {
      case "start":
        acc.upstreamModel = ev.model;
        if (ev.inputTokens != null || ev.cachedInputTokens != null || ev.cacheCreationInputTokens != null) {
          acc.usage = { promptTokens: ev.inputTokens ?? 0, completionTokens: 0, totalTokens: ev.inputTokens ?? 0,
            ...(ev.cachedInputTokens != null ? { cachedInputTokens: ev.cachedInputTokens } : {}),
            ...(ev.cacheCreationInputTokens != null ? { cacheCreationInputTokens: ev.cacheCreationInputTokens } : {}),
            incomplete: true,
          };
        }
        break;
      case "text_delta":
        acc.text += ev.text;
        break;
      case "reasoning_delta":
        acc.reasoning += ev.text;
        break;
      case "tool_start": {
        const tc = { name: ev.name, args: "" };
        toolByIndex.set(ev.index, tc);
        acc.toolCalls.push(tc);
        break;
      }
      case "tool_args_delta": {
        const tc = toolByIndex.get(ev.index);
        if (tc) tc.args += ev.delta;
        break;
      }
      case "finish":
        if (ev.usage) acc.usage = { ...acc.usage, ...ev.usage, incomplete: ev.incomplete === true || ev.usage.incomplete === true };
        acc.stopReason = ev.stopReason;
        acc.incomplete = ev.incomplete === true || ev.error != null;
        acc.error = ev.error;
        acc.failure = ev.failure;
        break;
      case "usage":
        acc.usage = { ...acc.usage, ...ev.usage, incomplete: true };
        break;
    }
    yield ev;
  }
}

// --- buffered collection ------------------------------------------------

/** The canonical fields a response carries; shared by Response and the stream collector. */
export interface ResponseData {
  id: string;
  model: string;
  created: number;
  content: ContentPart[];
  stopReason: StopReason;
  usage: Usage;
  logprobs?: Record<string, unknown>;
}

/**
 * DSH's shared assembler makes ONE keep/drop decision over a truncated turn:
 * a max-tokens finish drops every tool call, because a call from a turn the
 * model did not finish is not safe to execute (`packages/llm/llm/src/assembler.ts`
 * `assembled()`; `llm-deepseek/src/translate.ts` exempts max-tokens from tool
 * JSON validation for the same reason). Applying it to the buffered response
 * means an execution layer can never run a call the model was still writing.
 */
export function pruneTruncatedToolCalls(content: ContentPart[], stopReason: StopReason): ContentPart[] {
  if (stopReason !== "length") return content;
  const kept = content.filter((p) => p.type !== "tool_use");
  return kept.length === content.length ? content : kept;
}

/**
 * Drain a canonical event stream into complete response data. Used to run an
 * upstream call as a stream but consume it inside the proxy: Micro Agent stages
 * buffer their outputs for routing; streaming the upstream still captures
 * reasoning from providers that only emit it on streams, and avoids idle
 * non-streaming timeouts during long thinking.
 *
 * Assembly keeps every block in first-seen order, the rule DSH's shared
 * `BlockAssembler` enforces: a buffered response must contain the same block
 * sequence the streaming wire showed the client. Grouping reasoning first, then
 * text, then tool calls (the previous implementation) reordered interleaved
 * content and merged text blocks that a client replays as separate wire blocks.
 */
export async function collectStream(
  events: AsyncGenerator<StreamEvent>,
): Promise<{ data: ResponseData; incomplete: boolean; failure?: ProviderFailure; error?: string }> {
  let id = genId("msg");
  let model = "";
  let created = nowSeconds();
  const parts: ContentPart[] = [];
  let textPart: TextPart | null = null;
  let reasoningPart: ReasoningPart | null = null;
  let stopReason: StopReason = null;
  let usage: Usage | undefined;
  let logprobs: Record<string, unknown> | undefined;
  let incomplete = true;
  let failure: ProviderFailure | undefined;
  let error: string | undefined;
  // Server-tool calls stay addressable by id: the result half replaces the call
  // block IN PLACE, so the pair keeps the position the provider streamed it at.
  const serverCalls = new Map<string, { input: unknown; family?: "anthropic" | "openai_responses"; name?: string; part?: ToolUsePart; resultOnly?: boolean }>();
  const tools = new Map<number, { part: ToolUsePart; args: string; family?: Family }>();

  for await (const ev of events) {
    switch (ev.type) {
      case "start":
        id = ev.id || id;
        model = ev.model || model;
        created = ev.created || created;
        if (ev.inputTokens != null || ev.cachedInputTokens != null || ev.cacheCreationInputTokens != null) {
          usage = { promptTokens: ev.inputTokens ?? 0, completionTokens: 0, totalTokens: ev.inputTokens ?? 0,
            ...(ev.cachedInputTokens != null ? { cachedInputTokens: ev.cachedInputTokens } : {}),
            ...(ev.cacheCreationInputTokens != null ? { cacheCreationInputTokens: ev.cacheCreationInputTokens } : {}), incomplete: true };
        }
        break;
      case "server_tool_start": {
        textPart = null;
        reasoningPart = null;
        const call: { input: unknown; family?: "anthropic" | "openai_responses"; name?: string; part?: ToolUsePart; resultOnly?: boolean } = { input: ev.input, family: ev.family, name: ev.name, resultOnly: ev.resultOnly };
        if (!ev.resultOnly) {
          const part: ToolUsePart = { type: "tool_use", id: ev.id, name: ev.name, input: ev.input, serverTool: true };
          parts.push(part);
          call.part = part;
        }
        serverCalls.set(ev.id, call);
        break;
      }
      case "server_tool_result": {
        textPart = null;
        reasoningPart = null;
        const call = serverCalls.get(ev.id);
        serverCalls.delete(ev.id);
        const result: ContentPart = { type: "server_tool_result", family: ev.family ?? call?.family ?? "anthropic",
          id: ev.id, name: ev.name || call?.name || "server_tool", input: call?.input ?? {}, blockType: ev.blockType, content: ev.content,
          ...(ev.errorCode !== undefined ? { errorCode: ev.errorCode } : {}), ...(ev.notExecuted ? { notExecuted: true } : {}),
          ...(ev.resultOnly || call?.resultOnly ? { resultOnly: true } : {}) };
        const at = call?.part ? parts.indexOf(call.part) : -1;
        if (at >= 0) parts[at] = result;
        else parts.push(result);
        break;
      }
      case "logprobs":
        logprobs ??= {};
        for (const [key, value] of Object.entries(ev.value)) {
          logprobs[key] = Array.isArray(value) ? [...(Array.isArray(logprobs[key]) ? logprobs[key] as unknown[] : []), ...value] : value;
        }
        break;
      case "text_delta":
        if (!textPart) {
          textPart = { type: "text", text: "" };
          parts.push(textPart);
        }
        textPart.text += ev.text;
        break;
      case "reasoning_start":
        textPart = null;
        reasoningPart = { type: "reasoning", text: "", itemId: ev.id, ...(ev.origin ? { origin: ev.origin } : {}) };
        // A redacted block carries its whole opaque payload here and streams no
        // deltas; recording it at `start` is the only chance to keep it.
        if (ev.redacted) reasoningPart.redacted = true;
        if (ev.signature) reasoningPart.signature = ev.signature;
        parts.push(reasoningPart);
        break;
      case "reasoning_delta":
        textPart = null;
        if (!reasoningPart) {
          reasoningPart = { type: "reasoning", text: "" };
          parts.push(reasoningPart);
        }
        reasoningPart.text += ev.text;
        break;
      case "reasoning_stop":
        if (!reasoningPart) {
          reasoningPart = { type: "reasoning", text: "", itemId: ev.id, ...(ev.origin ? { origin: ev.origin } : {}) };
          parts.push(reasoningPart);
        }
        if (ev.id) reasoningPart.itemId = ev.id;
        if (ev.origin) reasoningPart.origin = ev.origin;
        if (ev.signature) reasoningPart.signature = ev.signature;
        if (ev.redacted) reasoningPart.redacted = true;
        reasoningPart = null;
        break;
      case "tool_start": {
        textPart = null;
        reasoningPart = null;
        const part: ToolUsePart = { type: "tool_use", id: ev.id, name: ev.name, input: {} };
        parts.push(part);
        tools.set(ev.index, { part, args: "", ...(ev.family ? { family: ev.family } : {}) });
        break;
      }
      case "tool_args_delta": {
        const state = tools.get(ev.index);
        if (state) state.args += ev.delta;
        break;
      }
      case "tool_stop":
        // Final arguments are resolved once the finish reason is known.
        break;
      case "finish":
        stopReason = ev.stopReason;
        // Usage is cumulative (DSH keeps a running snapshot across the stream):
        // the terminal object wins per field, but a counter it omits -- cache
        // reads on some gateways -- keeps the value the stream already reported.
        // The `incomplete` marker is re-derived from the stream outcome below.
        if (ev.usage) {
          const { incomplete: _partial, ...settled } = usage ?? {};
          usage = { ...settled, ...ev.usage };
        }
        incomplete = ev.incomplete === true || ev.error != null;
        failure = ev.failure;
        error = ev.error;
        break;
      case "usage":
        usage = ev.usage;
        break;
    }
  }

  // The one keep/drop decision: a truncated turn contributes no executable call.
  const content = pruneTruncatedToolCalls(parts, stopReason);
  if (stopReason !== "length") {
    for (const state of tools.values()) {
      state.part.input = parseToolArguments(state.args === "" ? undefined : state.args);
      // Keep the streamed text only when re-serializing the parsed value would
      // change it (DSH keeps raw JSON argument strings end to end). The
      // producing family travels on the `tool_start` event, so every caller gets
      // this without extra wiring.
      if (state.family !== undefined && state.args !== "" && state.args !== JSON.stringify(state.part.input)) {
        state.part.argumentsText = state.args;
        state.part.argumentsOrigin = state.family;
      }
    }
  }
  // A reasoning block with no text, signature or redaction carries nothing the
  // client could replay; drop it rather than emit an empty block.
  const kept = content.filter((p) => p.type !== "reasoning" || p.text || p.signature || p.redacted);

  return {
    data: {
      id,
      model,
      created,
      content: kept,
      stopReason,
      ...(logprobs ? { logprobs } : {}),
      usage: { ...(usage ?? { promptTokens: 0, completionTokens: 0, totalTokens: 0 }), ...(incomplete ? { incomplete: true } : {}) },
    },
    incomplete, failure, error,
  };
}

// --- fabrication (complete response -> paced stream) --------------------

/** Default token rate for fabricated streams when none is specified. */
const DEFAULT_FABRICATE_TOKENS_PER_SEC = 2000;
const FAKE_STREAM_CHUNK_CHARS = 24; // chars per delta (~6 tokens); smoothness, not rate

/**
 * Synthesize a canonical event stream from an already-complete response. Chains
 * buffer their stages (to evaluate routing conditions) then emit the final
 * result as a stream so streaming clients still get SSE. The text is split into
 * small deltas and paced so the client sees it stream in quickly rather than as
 * a single chunk. The caller serializes these events into the client's format.
 *
 * @param tokensPerSec The simulated streaming rate in tokens/second. The pacer
 *   is self-correcting: it tracks elapsed wall time vs. emitted tokens so the
 *   average rate holds even with setTimeout jitter. If a delay is already
 *   overdue (e.g. after a GC pause), the pacer skips the sleep and emits
 *   immediately — this prevents the "buffer exhaustion stall" where accumulated
 *   delays cause the client to hang even though all data is already in memory.
 * @param budgetStartedAt When the client's request began (epoch ms). The pacing
 *   budget is measured from here, NOT from the moment replay starts, so time
 *   already spent upstream — including retries — counts against it. Without
 *   this, a request that took 40s upstream and would notionally stream for 50s
 *   takes 90s in total, and any client with a request deadline aborts partway
 *   through a response the proxy already holds in full. Omitted = pace from now.
 */
export async function* fabricateStream(
  data: ResponseData,
  tokensPerSec: number = DEFAULT_FABRICATE_TOKENS_PER_SEC,
  budgetStartedAt?: number,
): AsyncGenerator<StreamEvent> {
  yield {
    type: "start",
    id: data.id,
    model: data.model,
    created: data.created,
    inputTokens: data.usage.promptTokens,
    ...(data.usage.cachedInputTokens != null ? { cachedInputTokens: data.usage.cachedInputTokens } : {}),
    ...(data.usage.cacheCreationInputTokens != null ? { cacheCreationInputTokens: data.usage.cacheCreationInputTokens } : {}),
  };

  const startedAt = budgetStartedAt ?? Date.now();
  let emittedTokens = 0;
  // ~4 chars/token. Self-correcting against setTimeout jitter so the average
  // rate holds at the configured value. If we've fallen behind (the wait would
  // be negative), we skip the sleep entirely — the data is already buffered, so
  // there is no reason to artificially stall the client.
  const pace = async (chars: number): Promise<void> => {
    emittedTokens += Math.max(1, Math.round(chars / 4));
    const expectedElapsedMs = (emittedTokens * 1000) / tokensPerSec;
    const actualElapsedMs = Date.now() - startedAt;
    const wait = expectedElapsedMs - actualElapsedMs;
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    // If wait <= 0, we're ahead of schedule or caught up after jitter — emit now.
  };

  let toolIndex = 0;
  for (const p of data.content) {
    if (p.type === "text") {
      for (let i = 0; i < p.text.length; i += FAKE_STREAM_CHUNK_CHARS) {
        const piece = p.text.slice(i, i + FAKE_STREAM_CHUNK_CHARS);
        yield { type: "text_delta", text: piece };
        await pace(piece.length);
      }
    } else if (p.type === "reasoning") {
      // The redacted flag and the opaque payload ride on both boundary events:
      // a same-family serializer needs them at `start` (the block's own wire
      // form carries the data up front) and the buffered collector reads them
      // back at either end.
      const redacted = p.redacted === true;
      yield { type: "reasoning_start", id: p.itemId, origin: p.origin, ...(redacted ? { redacted: true, signature: p.signature } : {}) };
      for (let i = 0; i < p.text.length; i += FAKE_STREAM_CHUNK_CHARS) {
        const piece = p.text.slice(i, i + FAKE_STREAM_CHUNK_CHARS);
        yield { type: "reasoning_delta", text: piece };
        await pace(piece.length);
      }
      yield { type: "reasoning_stop", id: p.itemId, origin: p.origin, signature: p.signature, ...(redacted ? { redacted: true } : {}) };
    } else if (p.type === "tool_use" && p.serverTool) {
      yield { type: "server_tool_start", id: p.id, name: p.name, input: p.input };
    } else if (p.type === "tool_use") {
      yield { type: "tool_start", index: toolIndex, id: p.id, name: p.name, ...(p.argumentsOrigin ? { family: p.argumentsOrigin } : {}) };
      // Every wire spells tool arguments as a JSON text stream, so the verbatim
      // text is valid for the family that supplied it without re-serializing.
      yield { type: "tool_args_delta", index: toolIndex, delta: p.argumentsText ?? JSON.stringify(p.input ?? {}) };
      yield { type: "tool_stop", index: toolIndex };
      toolIndex++;
    } else if (p.type === "server_tool_result") {
      // The call and its result arrive together: the proxy already ran the
      // tool, so there is nothing to stream in between and no client-side
      // bookkeeping to open. Pace them so the two blocks never race.
      yield { type: "server_tool_start", family: p.family, id: p.id, name: p.name, input: p.input ?? {}, ...(p.resultOnly ? { resultOnly: true } : {}) };
      await pace(2);
      yield { type: "server_tool_result", family: p.family, id: p.id, name: p.name, blockType: p.blockType, content: p.content, ...(p.errorCode !== undefined ? { errorCode: p.errorCode } : {}), ...(p.notExecuted ? { notExecuted: true } : {}), ...(p.resultOnly ? { resultOnly: true } : {}) };
      await pace(2);
    }
  }
  if (data.logprobs) yield { type: "logprobs", value: data.logprobs };
  yield { type: "finish", stopReason: data.stopReason, usage: data.usage };
}

export { num };
