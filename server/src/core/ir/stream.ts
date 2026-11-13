import type { ProviderFailure } from "../upstream/providerError";
import { StringDecoder } from "node:string_decoder";
import type { ContentPart, ReasoningPart, StopReason, TextPart, ToolUsePart } from "./content";
import type { Usage } from "./usage";
import type { ThinkingFormat } from "./thinkingFormat";
import { genId, nowSeconds } from "../../util/ids";
import { num, safeJsonParse } from "../format/wire";
import { MAX_SSE_FRAME_BYTES, UpstreamStreamError } from "./toolArguments";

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
      /** Initial accounting snapshot; carries provider details without an extra
       * event before a replay/privacy guard can reject the first content block. */
      usage?: Usage;
      /** Same-family response metadata only; content and usage stay canonical. */
      anthropic?: Record<string, unknown>;
    }
  /** Explicit block indexes share one content namespace. Legacy producers can
   * continue emitting unindexed deltas, which merge only while adjacent. */
  | { type: "text_start"; index: number; part?: TextPart }
  | { type: "text_delta"; text: string; index?: number }
  | { type: "text_stop"; index: number }
  | { type: "citations_delta"; index: number; citation: unknown }
  /** A completed provider-native block; a repeated index replaces that block. */
  | { type: "content_part"; index?: number; part: ContentPart }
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
  | { type: "reasoning_start"; index?: number; id?: string; signature?: string; redacted?: boolean; origin?: ReasoningPart["origin"] }
  | { type: "reasoning_delta"; text: string; index?: number }
  | { type: "reasoning_stop"; index?: number; id?: string; signature?: string; redacted?: boolean; origin?: ReasoningPart["origin"] }
  | { type: "tool_start"; index: number; id: string; name: string; anthropic?: Record<string, unknown> }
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
  | { type: "finish"; stopReason: StopReason; usage?: Usage; incomplete?: boolean; error?: string; failure?: ProviderFailure; anthropic?: Record<string, unknown> };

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
        if (ev.usage) acc.usage = { ...ev.usage, incomplete: true };
        else if (ev.inputTokens != null || ev.cachedInputTokens != null || ev.cacheCreationInputTokens != null) {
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
  /** Same-family response metadata, excluding the canonical content and usage. */
  anthropic?: Record<string, unknown>;
}

/**
 * Drain a canonical event stream into complete response data. Used to run an
 * upstream call as a stream but consume it inside the proxy: Micro Agent stages
 * buffer their outputs for routing; streaming the upstream still captures
 * reasoning from providers that only emit it on streams, and avoids idle
 * non-streaming timeouts during long thinking.
 */
export async function collectStream(
  events: AsyncGenerator<StreamEvent>,
): Promise<{ data: ResponseData; incomplete: boolean; failure?: ProviderFailure; error?: string }> {
  let id = genId("msg");
  let model = "";
  let created = nowSeconds();
  let stopReason: StopReason = null;
  let usage: Usage | undefined;
  let logprobs: Record<string, unknown> | undefined;
  let anthropic: Record<string, unknown> | undefined;
  let incomplete = true;
  let failure: ProviderFailure | undefined;
  let error: string | undefined;
  type ContentSlot = { part: ContentPart; index?: number };
  const slots: ContentSlot[] = [];
  const indexed = new Map<number, ContentSlot>();
  let currentText: TextPart | undefined;
  let currentReasoning: ReasoningPart | undefined;
  let reasoningOpen = false;
  const reasoningByIndex = new Map<number, ReasoningPart>();
  const toolByIndex = new Map<number, { part: ToolUsePart; args: string[] }>();
  const serverCalls = new Map<string, { event: Extract<StreamEvent, { type: "server_tool_start" }>; slot: ContentSlot }>();

  // Reserve positions at block start, then mutate the part as deltas arrive.
  // Native opaque blocks may arrive only when complete: their shared provider
  // index restores their place without hoisting all tools/reasoning before text.
  const put = (part: ContentPart, index?: number, completed = false): ContentSlot => {
    const existing = index == null ? undefined : indexed.get(index);
    if (existing) { existing.part = part; return existing; }
    const slot: ContentSlot = { part, ...(index != null ? { index } : {}) };
    const next = completed && index != null ? slots.findIndex(s => s.index != null && s.index > index) : -1;
    if (next < 0) slots.push(slot);
    else slots.splice(next, 0, slot);
    if (index != null) indexed.set(index, slot);
    return slot;
  };
  const textAt = (index: number): TextPart => {
    const part = indexed.get(index)?.part;
    if (part?.type === "text") return part;
    const text: TextPart = { type: "text", text: "" };
    put(text, index);
    return text;
  };
  const reasoningAt = (index?: number): ReasoningPart => {
    let part = index == null ? currentReasoning : reasoningByIndex.get(index);
    if (!part) {
      part = { type: "reasoning", text: "" };
      put(part, index);
      if (index != null) reasoningByIndex.set(index, part);
    }
    return part;
  };
  const finishTool = (index: number): void => {
    const tool = toolByIndex.get(index);
    if (tool) {
      tool.part.input = safeJsonParse(tool.args.join("") || "{}");
      toolByIndex.delete(index);
    }
  };
  const reasoningMetadata = (part: ReasoningPart, ev: Extract<StreamEvent, { type: "reasoning_start" | "reasoning_stop" }>): void => {
    if (ev.id !== undefined) part.itemId = ev.id;
    if (ev.origin !== undefined) part.origin = ev.origin;
    if (ev.signature !== undefined) part.signature = ev.signature;
    if (ev.redacted !== undefined) part.redacted = ev.redacted;
  };

  for await (const ev of events) {
    switch (ev.type) {
      case "start":
        id = ev.id || id;
        model = ev.model || model;
        created = ev.created || created;
        if (ev.anthropic) anthropic = { ...anthropic, ...ev.anthropic };
        if (ev.usage) usage = { ...ev.usage, incomplete: true };
        else if (ev.inputTokens != null || ev.cachedInputTokens != null || ev.cacheCreationInputTokens != null) {
          usage = { promptTokens: ev.inputTokens ?? 0, completionTokens: 0, totalTokens: ev.inputTokens ?? 0,
            ...(ev.cachedInputTokens != null ? { cachedInputTokens: ev.cachedInputTokens } : {}),
            ...(ev.cacheCreationInputTokens != null ? { cacheCreationInputTokens: ev.cacheCreationInputTokens } : {}), incomplete: true };
        }
        break;
      case "server_tool_start": {
        currentText = undefined;
        if (!reasoningOpen) currentReasoning = undefined;
        const slot = put({ type: "tool_use", id: ev.id, name: ev.name, input: ev.input, serverTool: true });
        serverCalls.set(ev.id, { event: ev, slot });
        break;
      }
      case "server_tool_result": {
        currentText = undefined;
        if (!reasoningOpen) currentReasoning = undefined;
        const call = serverCalls.get(ev.id);
        const part: ContentPart = { type: "server_tool_result", family: ev.family ?? call?.event.family ?? "anthropic",
          id: ev.id, name: ev.name, input: call?.event.input ?? {}, blockType: ev.blockType, content: ev.content,
          ...(ev.errorCode !== undefined ? { errorCode: ev.errorCode } : {}), ...(ev.notExecuted ? { notExecuted: true } : {}),
          ...(ev.resultOnly || call?.event.resultOnly ? { resultOnly: true } : {}) };
        if (call) call.slot.part = part;
        else put(part);
        serverCalls.delete(ev.id);
        break;
      }
      case "content_part":
        currentText = undefined;
        if (!reasoningOpen) currentReasoning = undefined;
        put(ev.part, ev.index, true);
        break;
      case "logprobs":
        logprobs ??= {};
        for (const [key, value] of Object.entries(ev.value)) {
          logprobs[key] = Array.isArray(value) ? [...(Array.isArray(logprobs[key]) ? logprobs[key] as unknown[] : []), ...value] : value;
        }
        break;
      case "text_start": {
        currentText = undefined;
        if (!reasoningOpen) currentReasoning = undefined;
        const part: TextPart = { ...ev.part, type: "text", text: ev.part?.text ?? "",
          ...(ev.part?.citations ? { citations: [...ev.part.citations] } : {}) };
        put(part, ev.index);
        break;
      }
      case "text_delta": {
        if (!reasoningOpen) currentReasoning = undefined;
        if (ev.index != null) {
          currentText = undefined;
          textAt(ev.index).text += ev.text;
        } else if (ev.text) {
          if (!currentText) {
            currentText = { type: "text", text: "" };
            put(currentText);
          }
          currentText.text += ev.text;
        }
        break;
      }
      case "text_stop":
        currentText = undefined;
        break;
      case "citations_delta": {
        currentText = undefined;
        if (!reasoningOpen) currentReasoning = undefined;
        const part = textAt(ev.index);
        (part.citations ??= []).push(ev.citation);
        break;
      }
      case "reasoning_start": {
        currentText = undefined;
        currentReasoning = { type: "reasoning", text: "" };
        reasoningOpen = true;
        reasoningMetadata(currentReasoning, ev);
        // Metadata-only signed/redacted blocks must retain their start position.
        put(currentReasoning, ev.index);
        if (ev.index != null) reasoningByIndex.set(ev.index, currentReasoning);
        break;
      }
      case "reasoning_delta": {
        currentText = undefined;
        const part = reasoningAt(ev.index);
        part.text += ev.text;
        if (ev.index == null) currentReasoning = part;
        break;
      }
      case "reasoning_stop": {
        currentText = undefined;
        const part = reasoningAt(ev.index);
        reasoningMetadata(part, ev);
        if (part === currentReasoning) { currentReasoning = undefined; reasoningOpen = false; }
        break;
      }
      case "tool_start": {
        currentText = undefined;
        if (!reasoningOpen) currentReasoning = undefined;
        const part: ToolUsePart = { type: "tool_use", id: ev.id, name: ev.name, input: {},
          ...(ev.anthropic ? { anthropic: ev.anthropic } : {}) };
        toolByIndex.set(ev.index, { part, args: [] });
        put(part, ev.index);
        break;
      }
      case "tool_args_delta": {
        const tool = toolByIndex.get(ev.index);
        if (tool) tool.args.push(ev.delta);
        break;
      }
      case "tool_stop":
        finishTool(ev.index);
        break;
      case "finish":
        stopReason = ev.stopReason;
        usage = ev.usage ?? usage;
        if (ev.anthropic) anthropic = { ...anthropic, ...ev.anthropic };
        incomplete = ev.incomplete === true || ev.error != null;
        failure = ev.failure;
        error = ev.error;
        break;
      case "usage":
        usage = ev.usage;
        break;
    }
  }

  // Older producers omit tool_stop; retain their final arguments at EOF too.
  for (const index of toolByIndex.keys()) finishTool(index);
  const content = slots.map(slot => slot.part).filter(part =>
    part.type !== "reasoning" || part.text || part.signature !== undefined || part.redacted,
  );

  return {
    data: {
      id,
      model,
      created,
      content,
      stopReason,
      ...(logprobs ? { logprobs } : {}),
      ...(anthropic ? { anthropic } : {}),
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
    ...(data.anthropic ? { anthropic: data.anthropic } : {}),
    ...(data.usage.anthropic ? { usage: data.usage } : {}),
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

  for (const [index, p] of data.content.entries()) {
    if (p.type === "text") {
      // Metadata belongs to the boundary; text/citations arrive once as deltas.
      const { citations, ...part } = p;
      yield { type: "text_start", index, part: { ...part, text: "", ...(citations ? { citations: [] } : {}) } };
      for (let i = 0; i < p.text.length; i += FAKE_STREAM_CHUNK_CHARS) {
        const piece = p.text.slice(i, i + FAKE_STREAM_CHUNK_CHARS);
        yield { type: "text_delta", index, text: piece };
        await pace(piece.length);
      }
      for (const citation of citations ?? []) yield { type: "citations_delta", index, citation };
      yield { type: "text_stop", index };
    } else if (p.type === "reasoning") {
      // The redacted flag and the opaque payload ride on both boundary events:
      // a same-family serializer needs them at `start` (the block's own wire
      // form carries the data up front) and the buffered collector reads them
      // back at either end.
      const redacted = p.redacted === true;
      yield { type: "reasoning_start", index, id: p.itemId, origin: p.origin, signature: p.signature, ...(redacted ? { redacted: true } : {}) };
      for (let i = 0; i < p.text.length; i += FAKE_STREAM_CHUNK_CHARS) {
        const piece = p.text.slice(i, i + FAKE_STREAM_CHUNK_CHARS);
        yield { type: "reasoning_delta", index, text: piece };
        await pace(piece.length);
      }
      yield { type: "reasoning_stop", index, id: p.itemId, origin: p.origin, signature: p.signature, ...(redacted ? { redacted: true } : {}) };
    } else if (p.type === "tool_use" && p.serverTool) {
      if (p.anthropic) yield { type: "content_part", index, part: p };
      else yield { type: "server_tool_start", id: p.id, name: p.name, input: p.input };
    } else if (p.type === "tool_use") {
      yield { type: "tool_start", index, id: p.id, name: p.name, ...(p.anthropic ? { anthropic: p.anthropic } : {}) };
      yield { type: "tool_args_delta", index, delta: JSON.stringify(p.input ?? {}) };
      yield { type: "tool_stop", index };
    } else if (p.type === "server_tool_result") {
      // The call and its result arrive together: the proxy already ran the
      // tool, so there is nothing to stream in between and no client-side
      // bookkeeping to open. Pace them so the two blocks never race.
      yield { type: "server_tool_start", family: p.family, id: p.id, name: p.name, input: p.input ?? {}, ...(p.resultOnly ? { resultOnly: true } : {}) };
      await pace(2);
      yield { type: "server_tool_result", family: p.family, id: p.id, name: p.name, blockType: p.blockType, content: p.content, ...(p.errorCode !== undefined ? { errorCode: p.errorCode } : {}), ...(p.notExecuted ? { notExecuted: true } : {}), ...(p.resultOnly ? { resultOnly: true } : {}) };
      await pace(2);
    } else {
      yield { type: "content_part", index, part: p };
    }
  }
  if (data.logprobs) yield { type: "logprobs", value: data.logprobs };
  // Partial accounting can come from an earlier failed retry. It does not
  // truncate this already-complete response or suppress the client's terminal.
  yield { type: "finish", stopReason: data.stopReason, usage: data.usage,
    ...(data.anthropic ? { anthropic: data.anthropic } : {}) };
}

export { num };
