// Adapted from @deepseek-ai/dsh-llm@0.2.2-rc.5 src/assembler.ts (first-seen block
// order, keep/drop), MIT, Copyright (c) 2026 DeepSeek. Modified for Hydrogen.
// See THIRD_PARTY_NOTICES.md.
import type { ProviderFailure } from "../upstream/providerError";
import { StringDecoder } from "node:string_decoder";
import {
  generationBinding, groupedReplay, isUpstreamOutput, replayBinding, withoutBinding,
  type BindablePart, type ContentPart, type ReasoningPart, type StopReason, type TextPart, type ToolUsePart,
} from "./content";
import type { Usage } from "./usage";
import type { ThinkingFormat } from "./thinkingFormat";
import { genId, nowSeconds } from "../../util/ids";
import { num, safeJsonParse } from "../format/wire";
import type { Family } from "./params";
import type { AssistantSource, BlockBinding, PartReplay } from "./producer";
import type { ClientReplaySealer } from "../envelope/types";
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
  /** `replay`: a signature that arrives with the block's close (ARCH §2.5). */
  | { type: "text_stop"; index: number; replay?: PartReplay }
  | { type: "citations_delta"; index: number; citation: unknown }
  /** A completed provider-native block; a repeated index replaces that block.
   * `replay`: the block's typed private fields (e.g. `anthropic_native`). */
  | { type: "content_part"; index?: number; part: ContentPart; replay?: PartReplay }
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
   * other family must discard it rather than invent text for it.
   *
   * `replay` is the rewrite's replacement for `id`, `signature`, `redacted`
   * and `origin` (which coexist until card C13): a redacted Anthropic block
   * announces `anthropic_redacted` on start, signatures arrive on stop, and
   * fragments of one block combine at its own index (ARCH §2.5). */
  | { type: "reasoning_start"; index?: number; id?: string; signature?: string; redacted?: boolean; origin?: ReasoningPart["origin"]; replay?: PartReplay }
  | { type: "reasoning_delta"; text: string; index?: number }
  | { type: "reasoning_stop"; index?: number; id?: string; signature?: string; redacted?: boolean; origin?: ReasoningPart["origin"]; replay?: PartReplay }
  | { type: "tool_start"; index: number; id: string; name: string; /** Wire family that produced this call; a same-family replay may emit its argument text verbatim. */ family?: Family; anthropic?: Record<string, unknown>; replay?: PartReplay }
  | { type: "tool_args_delta"; index: number; delta: string }
  | { type: "tool_stop"; index: number; replay?: PartReplay }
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
  /** Generation-scoped writer of sealed client carriers (ARCH §6.3, §6.7).
   * Absent (bench/internal, no client token) = no private bytes on output. */
  sealer?: ClientReplaySealer;
  /** Generation-scoped block accumulator that binds finalized blocks for
   * `sealer` (ARCH §2.5, §6.3). Absent with `sealer` absent: no sealing. */
  blocks?: BlockAccumulator;
}

/** A stream's sealing pair: the generation's writer plus its block accumulator. */
export interface StreamSealing { sealer: ClientReplaySealer; blocks: BlockAccumulator }

/** The sealing pair of `ctx` when execution set both, or undefined: the client
 * stream renders unsealed (no private bytes). The one rule every codec uses. */
export function sealingOf(ctx: StreamContext): StreamSealing | undefined {
  return ctx.sealer && ctx.blocks ? { sealer: ctx.sealer, blocks: ctx.blocks } : undefined;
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
 * DSH's shared assembler makes ONE keep/drop decision over a truncated turn:
 * a max-tokens finish drops every tool call, because a call from a turn the
 * model did not finish is not safe to execute (`packages/llm/llm/src/assembler.ts`
 * `assembled()`; `llm-deepseek/src/translate.ts` exempts max-tokens from tool
 * JSON validation for the same reason). Applying it to the buffered response
 * means an execution layer can never run a call the model was still writing.
 */
export function pruneTruncatedToolCalls(content: ContentPart[], stopReason: StopReason): ContentPart[] {
  const kept = content.filter((p) => !isTruncatedToolCall(p, stopReason));
  return kept.length === content.length ? content : kept;
}

/** True for a tool call a length stop leaves unfinished (see above). */
function isTruncatedToolCall(part: ContentPart, stopReason: StopReason): boolean {
  return stopReason === "length" && part.type === "tool_use";
}

/** A reasoning block with no text, signature, redaction or replay carries
 * nothing the client could replay. A present (even empty) signature is data. */
function isEmptyReasoning(part: ContentPart): boolean {
  return part.type === "reasoning" && !part.text && part.signature === undefined && !part.redacted &&
    part.binding?.replay === undefined;
}

/** Whether an event's boundary marks Anthropic redacted thinking, by replay or
 * by the pre-rewrite flag (coexisting until card C13). */
export function isRedactedEvent(ev: Extract<StreamEvent, { type: "reasoning_start" | "reasoning_stop" }>): boolean {
  return ev.redacted === true || ev.replay?.kind === "anthropic_redacted";
}

/** What a drained stream amounts to. */
export interface CollectedStream {
  data: ResponseData;
  incomplete: boolean;
  failure?: ProviderFailure;
  error?: string;
}

/** One finalized block: a snapshot of the part without any binding, its
 * combined replay and its stable first-seen ordinal. */
interface ClosedBlock {
  ordinal: number;
  part: BindablePart;
  replay?: PartReplay;
}

type ContentSlot = { part: ContentPart; index?: number; ordinal: number; closed?: boolean };
type ToolState = { part: ToolUsePart; args: string[]; family?: Family; slot: ContentSlot };

/**
 * The block assembly shared by the buffered collector and live relay
 * ({@link BlockAccumulator}, ARCH §2.5). {@link push} applies one event and
 * returns the blocks it finalized. {@link finish} closes what is still open and
 * {@link result} yields the complete response plus the ordinals retained after
 * finish-time pruning (the end record's membership, ARCH §6.3).
 *
 * Assembly keeps every block in first-seen order, the rule DSH's shared
 * `BlockAssembler` enforces: a buffered response must contain the same block
 * sequence the streaming wire showed the client. Explicit provider block indexes
 * share one namespace, so a block that arrives complete (native opaque content)
 * is placed back at its provider position instead of being appended. Replay
 * fragments combine at their own block (early item id plus late encrypted
 * content) and never overwrite a sibling.
 */
class BlockAssembler {
  private id = genId("msg");
  private model = "";
  private created = nowSeconds();
  private stopReason: StopReason = null;
  private usage: Usage | undefined;
  private logprobs: Record<string, unknown> | undefined;
  private anthropic: Record<string, unknown> | undefined;
  private incomplete = true;
  private failure: ProviderFailure | undefined;
  private error: string | undefined;
  private finished = false;
  private nextOrdinal = 0;
  private readonly slots: ContentSlot[] = [];
  private readonly indexed = new Map<number, ContentSlot>();
  private readonly slotOf = new Map<ContentPart, ContentSlot>();
  private currentText: TextPart | undefined;
  private currentReasoning: ReasoningPart | undefined;
  private reasoningOpen = false;
  private readonly reasoningByIndex = new Map<number, ReasoningPart>();
  private readonly toolByIndex = new Map<number, ToolState>();
  /** Codec group key -> ordinal of the group's first closed member. */
  private readonly groups = new Map<number, number>();
  // Server-tool calls stay addressable by id: the result half replaces the call
  // block IN PLACE, so the pair keeps the position the provider streamed it at.
  // A result-only call never had a visible call block, so it has no slot.
  private readonly serverCalls = new Map<string, { event: Extract<StreamEvent, { type: "server_tool_start" }>; slot?: ContentSlot }>();

  // Reserve positions at block start, then mutate the part as deltas arrive.
  // Native opaque blocks may arrive only when complete: their shared provider
  // index restores their place without hoisting all tools/reasoning before text.
  private put(part: ContentPart, index?: number, completed = false): ContentSlot {
    const existing = index == null ? undefined : this.indexed.get(index);
    if (existing) { this.replace(existing, part); return existing; }
    const slot: ContentSlot = { part, ordinal: this.nextOrdinal++, ...(index != null ? { index } : {}) };
    const next = completed && index != null ? this.slots.findIndex(s => s.index != null && s.index > index) : -1;
    if (next < 0) this.slots.push(slot);
    else this.slots.splice(next, 0, slot);
    if (index != null) this.indexed.set(index, slot);
    this.slotOf.set(part, slot);
    return slot;
  }

  private replace(slot: ContentSlot, part: ContentPart): void {
    this.slotOf.delete(slot.part);
    slot.part = part;
    this.slotOf.set(part, slot);
  }

  private textAt(index: number): TextPart {
    const part = this.indexed.get(index)?.part;
    if (part?.type === "text") return part;
    const text: TextPart = { type: "text", text: "" };
    this.put(text, index);
    return text;
  }

  private reasoningAt(index?: number): ReasoningPart {
    let part = index == null ? this.currentReasoning : this.reasoningByIndex.get(index);
    if (!part) {
      part = { type: "reasoning", text: "" };
      this.put(part, index);
      if (index != null) this.reasoningByIndex.set(index, part);
    }
    return part;
  }

  /** Signatures, redacted payloads, encrypted item ids and origins are the
   * provider-private replay data; either boundary event may carry them. */
  private reasoningMetadata(part: ReasoningPart, ev: Extract<StreamEvent, { type: "reasoning_start" | "reasoning_stop" }>): void {
    if (ev.id !== undefined) part.itemId = ev.id;
    if (ev.origin !== undefined) part.origin = ev.origin;
    if (ev.signature !== undefined) part.signature = ev.signature;
    if (ev.redacted !== undefined) part.redacted = ev.redacted;
    this.attach(part, ev.replay);
  }

  private attach(part: ContentPart | undefined, replay: PartReplay | undefined): void {
    if (part && replay && isUpstreamOutput(part)) part.binding = replayBinding(part.binding, replay);
  }

  private closeTextAndReasoning(): void {
    this.currentText = undefined;
    if (!this.reasoningOpen) this.currentReasoning = undefined;
  }

  /** Arguments of a call: strict once a clean finish proves them complete,
   * otherwise kept as far as they parse. The raw text is kept only when
   * re-serializing the parsed value would change it (DSH keeps raw JSON
   * argument strings end to end); the producing family rides on `tool_start`. */
  private resolveArguments(state: ToolState, strict: boolean): void {
    const args = state.args.join("");
    state.part.input = strict ? parseToolArguments(args === "" ? undefined : args) : safeJsonParse(args || "{}");
    if (state.family !== undefined && args !== "" && args !== JSON.stringify(state.part.input)) {
      state.part.argumentsText = args;
      state.part.argumentsOrigin = state.family;
    }
  }

  /** Snapshot the slot's block as finalized; a repeated close re-snapshots. */
  private close(slot: ContentSlot | undefined): ClosedBlock[] {
    if (!slot || !isUpstreamOutput(slot.part)) return [];
    slot.closed = true;
    const replay = slot.part.binding?.replay;
    const grouped = replay && groupedReplay(replay, slot.ordinal, this.groups);
    return [{ ordinal: slot.ordinal, part: withoutBinding(structuredClone(slot.part)), ...(grouped ? { replay: grouped } : {}) }];
  }

  /** Apply one canonical event; returns the blocks it finalized. */
  push(ev: StreamEvent): ClosedBlock[] {
    switch (ev.type) {
      case "start":
        this.id = ev.id || this.id;
        this.model = ev.model || this.model;
        this.created = ev.created || this.created;
        if (ev.anthropic) this.anthropic = { ...this.anthropic, ...ev.anthropic };
        if (ev.usage) this.usage = { ...ev.usage, incomplete: true };
        else if (ev.inputTokens != null || ev.cachedInputTokens != null || ev.cacheCreationInputTokens != null) {
          this.usage = { promptTokens: ev.inputTokens ?? 0, completionTokens: 0, totalTokens: ev.inputTokens ?? 0,
            ...(ev.cachedInputTokens != null ? { cachedInputTokens: ev.cachedInputTokens } : {}),
            ...(ev.cacheCreationInputTokens != null ? { cacheCreationInputTokens: ev.cacheCreationInputTokens } : {}), incomplete: true };
        }
        return [];
      case "server_tool_start": {
        this.closeTextAndReasoning();
        const slot = ev.resultOnly ? undefined : this.put({ type: "tool_use", id: ev.id, name: ev.name, input: ev.input, serverTool: true });
        this.serverCalls.set(ev.id, { event: ev, ...(slot ? { slot } : {}) });
        return [];
      }
      case "server_tool_result": {
        this.closeTextAndReasoning();
        const call = this.serverCalls.get(ev.id);
        this.serverCalls.delete(ev.id);
        const part: ContentPart = { type: "server_tool_result", family: ev.family ?? call?.event.family ?? "anthropic",
          id: ev.id, name: ev.name || call?.event.name || "server_tool", input: call?.event.input ?? {}, blockType: ev.blockType, content: ev.content,
          ...(ev.errorCode !== undefined ? { errorCode: ev.errorCode } : {}), ...(ev.notExecuted ? { notExecuted: true } : {}),
          ...(ev.resultOnly || call?.event.resultOnly ? { resultOnly: true } : {}) };
        if (call?.slot) this.replace(call.slot, part);
        else this.put(part);
        return [];
      }
      case "content_part": {
        this.closeTextAndReasoning();
        const part = withoutBinding(ev.part);
        this.attach(part, ev.replay);
        return this.close(this.put(part, ev.index, true));
      }
      case "logprobs":
        this.logprobs ??= {};
        for (const [key, value] of Object.entries(ev.value)) {
          this.logprobs[key] = Array.isArray(value) ? [...(Array.isArray(this.logprobs[key]) ? this.logprobs[key] as unknown[] : []), ...value] : value;
        }
        return [];
      case "text_start": {
        this.closeTextAndReasoning();
        const part: TextPart = { ...(ev.part ? withoutBinding(ev.part) : {}), type: "text", text: ev.part?.text ?? "",
          ...(ev.part?.citations ? { citations: [...ev.part.citations] } : {}) };
        this.put(part, ev.index);
        return [];
      }
      case "text_delta":
        if (!this.reasoningOpen) this.currentReasoning = undefined;
        if (ev.index != null) {
          this.currentText = undefined;
          this.textAt(ev.index).text += ev.text;
        } else if (ev.text) {
          if (!this.currentText) {
            this.currentText = { type: "text", text: "" };
            this.put(this.currentText);
          }
          this.currentText.text += ev.text;
        }
        return [];
      case "text_stop": {
        this.currentText = undefined;
        const slot = this.indexed.get(ev.index);
        if (slot?.part.type !== "text") return [];
        this.attach(slot.part, ev.replay);
        return this.close(slot);
      }
      case "citations_delta": {
        this.closeTextAndReasoning();
        const part = this.textAt(ev.index);
        (part.citations ??= []).push(ev.citation);
        return [];
      }
      case "reasoning_start": {
        this.currentText = undefined;
        this.currentReasoning = { type: "reasoning", text: "" };
        this.reasoningOpen = true;
        // A redacted block carries its whole opaque payload here and streams no
        // deltas; recording it at `start` is the only chance to keep it, and the
        // block keeps its start position.
        this.reasoningMetadata(this.currentReasoning, ev);
        this.put(this.currentReasoning, ev.index);
        if (ev.index != null) this.reasoningByIndex.set(ev.index, this.currentReasoning);
        return [];
      }
      case "reasoning_delta": {
        this.currentText = undefined;
        const part = this.reasoningAt(ev.index);
        part.text += ev.text;
        if (ev.index == null) this.currentReasoning = part;
        return [];
      }
      case "reasoning_stop": {
        this.currentText = undefined;
        const part = this.reasoningAt(ev.index);
        this.reasoningMetadata(part, ev);
        if (part === this.currentReasoning) { this.currentReasoning = undefined; this.reasoningOpen = false; }
        return isEmptyReasoning(part) ? [] : this.close(this.slotOf.get(part));
      }
      case "tool_start": {
        this.closeTextAndReasoning();
        const part: ToolUsePart = { type: "tool_use", id: ev.id, name: ev.name, input: {},
          ...(ev.anthropic ? { anthropic: ev.anthropic } : {}) };
        this.attach(part, ev.replay);
        const slot = this.put(part, ev.index);
        this.toolByIndex.set(ev.index, { part, args: [], slot, ...(ev.family ? { family: ev.family } : {}) });
        return [];
      }
      case "tool_args_delta": {
        const tool = this.toolByIndex.get(ev.index);
        if (tool) tool.args.push(ev.delta);
        return [];
      }
      case "tool_stop": {
        // Final arguments are resolved once the finish reason is known; the
        // closed snapshot carries them as far as they parse.
        const tool = this.toolByIndex.get(ev.index);
        if (!tool) return [];
        this.attach(tool.part, ev.replay);
        this.resolveArguments(tool, false);
        return this.close(tool.slot);
      }
      case "finish":
        this.stopReason = ev.stopReason;
        // Usage is cumulative (DSH keeps a running snapshot across the stream):
        // the terminal object wins per field, but a counter it omits -- cache
        // reads on some gateways -- keeps the value the stream already reported.
        // The `incomplete` marker is re-derived from the stream outcome below.
        if (ev.usage) {
          const { incomplete: _partial, ...settled } = this.usage ?? {};
          this.usage = { ...settled, ...ev.usage };
        }
        if (ev.anthropic) this.anthropic = { ...this.anthropic, ...ev.anthropic };
        this.incomplete = ev.incomplete === true || ev.error != null;
        this.failure = ev.failure;
        this.error = ev.error;
        return [];
      case "usage":
        this.usage = ev.usage;
        return [];
    }
  }

  /** Slots that survive the one keep/drop decision over the finished turn. */
  private retainedSlots(): ContentSlot[] {
    return this.slots.filter(slot => !isTruncatedToolCall(slot.part, this.stopReason) && !isEmptyReasoning(slot.part));
  }

  /**
   * Close every block still open after the stream ended and resolve final tool
   * arguments. The one keep/drop decision: a truncated turn contributes no
   * executable call, so its (possibly cut-off) argument text is never parsed.
   * A clean finish validates strictly; a stream that ended without one is
   * already reported incomplete, so its arguments are kept as far as they parse
   * instead of masking that outcome with a JSON error. Idempotent.
   */
  finish(): ClosedBlock[] {
    if (this.finished) return [];
    this.finished = true;
    if (this.stopReason !== "length") for (const state of this.toolByIndex.values()) this.resolveArguments(state, !this.incomplete);
    return this.retainedSlots().filter(slot => !slot.closed).flatMap(slot => this.close(slot));
  }

  /** The complete response and the ordinals of the retained closed blocks. */
  result(): CollectedStream & { retainedOrdinals: number[] } {
    this.finish();
    const retained = this.retainedSlots();
    return {
      data: {
        id: this.id,
        model: this.model,
        created: this.created,
        content: retained.map(slot => slot.part),
        stopReason: this.stopReason,
        ...(this.logprobs ? { logprobs: this.logprobs } : {}),
        ...(this.anthropic ? { anthropic: this.anthropic } : {}),
        usage: { ...(this.usage ?? { promptTokens: 0, completionTokens: 0, totalTokens: 0 }), ...(this.incomplete ? { incomplete: true } : {}) },
      },
      incomplete: this.incomplete, failure: this.failure, error: this.error,
      retainedOrdinals: retained.filter(slot => slot.closed).map(slot => slot.ordinal),
    };
  }
}

/** A finalized block with the binding execution gave it (ARCH §6.3, §6.7). */
export interface BoundBlock {
  part: BindablePart;
  binding: BlockBinding;
}

/** Execution's binding for one finalized block: `ordinal` is the block's
 * stable first-seen ordinal in this generation, `replay` its combined native
 * replay. Undefined = the block is not sealed. */
export type BindBlock = (ordinal: number, part: BindablePart, replay?: PartReplay) => BlockBinding | undefined;

/** The binder of ONE generation: the actual producer and turn, the
 * accumulator's ordinal, and replay only when it belongs to the producer. */
export function generationBinder(source: AssistantSource, turn: string): BindBlock {
  return (ordinal, part, replay) => generationBinding(part, replay, source, turn, ordinal);
}

/**
 * The ONE block accumulator a live client serializer uses (ARCH §2.5, §6.3).
 * Execution creates one per generation with its binder and hands it over in
 * {@link StreamContext.blocks}; a serializer feeds it every canonical event and
 * passes each returned block to `sealer.closeBlock(part, binding)`. Serializers
 * never compute ordinals or turns. Assembly is the same as the buffered
 * collector's, so live and buffered delivery seal the same blocks.
 */
export class BlockAccumulator {
  private readonly assembler = new BlockAssembler();

  constructor(private readonly bind: BindBlock) {}

  /** Apply one event; returns the blocks it finalized (text_stop,
   * reasoning_stop, tool_stop, content_part; `finish` also closes every block
   * still open), in order. Usually zero or one. */
  accept(ev: StreamEvent): BoundBlock[] {
    const closed = this.assembler.push(ev);
    if (ev.type === "finish") closed.push(...this.assembler.finish());
    return closed.flatMap(block => {
      const binding = this.bind(block.ordinal, block.part, block.replay);
      return binding ? [{ part: block.part, binding }] : [];
    });
  }

  /** Ordinals of the blocks retained after finish-time pruning, for
   * `sealer.finish`. Call only after a successful `finish` event. */
  retainedOrdinals(): number[] {
    return this.assembler.result().retainedOrdinals;
  }
}

/** The response part of an assembler's result. */
function collected(assembler: BlockAssembler): CollectedStream {
  const { retainedOrdinals: _ordinals, ...rest } = assembler.result();
  return rest;
}

/**
 * Drain a canonical event stream into complete response data. Used to run an
 * upstream call as a stream but consume it inside the proxy: Micro Agent stages
 * buffer their outputs for routing; streaming the upstream still captures
 * reasoning from providers that only emit it on streams, and avoids idle
 * non-streaming timeouts during long thinking. Replay stays pending on its
 * parts until execution stamps the generation (`Response.withSource`).
 */
export async function collectStream(events: AsyncIterable<StreamEvent>): Promise<CollectedStream> {
  const assembler = new BlockAssembler();
  for await (const ev of events) assembler.push(ev);
  return collected(assembler);
}

/** Synchronous {@link collectStream} for a buffered upstream body a codec has
 * mapped to the same canonical events it uses for streaming. */
export function collectEvents(events: Iterable<StreamEvent>): CollectedStream {
  const assembler = new BlockAssembler();
  for (const ev of events) assembler.push(ev);
  return collected(assembler);
}

// --- fabrication (complete response -> paced stream) --------------------

/** A completed block as its event: replay on the event, no binding on the part. */
function nativeBlock(index: number, part: ContentPart, replay: PartReplay | undefined): StreamEvent {
  return { type: "content_part", index, part: withoutBinding(part), ...(replay ? { replay } : {}) };
}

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
    // Events carry replay only, on the block boundaries a live upstream uses;
    // the generation's binding is execution's to stamp, never an event's.
    const replay = "binding" in p ? p.binding?.replay : undefined;
    if (p.type === "text") {
      // Metadata belongs to the boundary; text/citations arrive once as deltas.
      const { citations, binding: _binding, ...part } = p;
      yield { type: "text_start", index, part: { ...part, text: "", ...(citations ? { citations: [] } : {}) } };
      for (let i = 0; i < p.text.length; i += FAKE_STREAM_CHUNK_CHARS) {
        const piece = p.text.slice(i, i + FAKE_STREAM_CHUNK_CHARS);
        yield { type: "text_delta", index, text: piece };
        await pace(piece.length);
      }
      for (const citation of citations ?? []) yield { type: "citations_delta", index, citation };
      yield { type: "text_stop", index, ...(replay ? { replay } : {}) };
    } else if (p.type === "reasoning") {
      // The redacted flag and the opaque payload ride on both boundary events:
      // a same-family serializer needs them at `start` (the block's own wire
      // form carries the data up front) and the buffered collector reads them
      // back at either end.
      // A redacted block's replay is announced on start (its bytes come up
      // front); every other replay closes the block (ARCH §2.5).
      const redacted = p.redacted === true;
      const early = replay?.kind === "anthropic_redacted" ? { replay } : {};
      yield { type: "reasoning_start", index, id: p.itemId, origin: p.origin, signature: p.signature, ...(redacted ? { redacted: true } : {}), ...early };
      for (let i = 0; i < p.text.length; i += FAKE_STREAM_CHUNK_CHARS) {
        const piece = p.text.slice(i, i + FAKE_STREAM_CHUNK_CHARS);
        yield { type: "reasoning_delta", index, text: piece };
        await pace(piece.length);
      }
      yield { type: "reasoning_stop", index, id: p.itemId, origin: p.origin, signature: p.signature, ...(redacted ? { redacted: true } : {}), ...(replay ? { replay } : {}) };
    } else if (p.type === "tool_use" && p.serverTool) {
      if (p.anthropic) yield nativeBlock(index, p, replay);
      else yield { type: "server_tool_start", id: p.id, name: p.name, input: p.input };
    } else if (p.type === "tool_use") {
      yield { type: "tool_start", index, id: p.id, name: p.name, ...(p.argumentsOrigin ? { family: p.argumentsOrigin } : {}), ...(p.anthropic ? { anthropic: p.anthropic } : {}) };
      // Every wire spells tool arguments as a JSON text stream, so the verbatim
      // text is valid for the family that supplied it without re-serializing.
      yield { type: "tool_args_delta", index, delta: p.argumentsText ?? JSON.stringify(p.input ?? {}) };
      yield { type: "tool_stop", index, ...(replay ? { replay } : {}) };
    } else if (p.type === "server_tool_result") {
      // The call and its result arrive together: the proxy already ran the
      // tool, so there is nothing to stream in between and no client-side
      // bookkeeping to open. Pace them so the two blocks never race.
      yield { type: "server_tool_start", family: p.family, id: p.id, name: p.name, input: p.input ?? {}, ...(p.resultOnly ? { resultOnly: true } : {}) };
      await pace(2);
      yield { type: "server_tool_result", family: p.family, id: p.id, name: p.name, blockType: p.blockType, content: p.content, ...(p.errorCode !== undefined ? { errorCode: p.errorCode } : {}), ...(p.notExecuted ? { notExecuted: true } : {}), ...(p.resultOnly ? { resultOnly: true } : {}) };
      await pace(2);
    } else {
      yield nativeBlock(index, p, replay);
    }
  }
  if (data.logprobs) yield { type: "logprobs", value: data.logprobs };
  // Partial accounting can come from an earlier failed retry. It does not
  // truncate this already-complete response or suppress the client's terminal.
  yield { type: "finish", stopReason: data.stopReason, usage: data.usage,
    ...(data.anthropic ? { anthropic: data.anthropic } : {}) };
}

export { num };