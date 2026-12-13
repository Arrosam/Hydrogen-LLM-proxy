/**
 * Canonical message content — the normalized shape every wire format parses into
 * and renders from. A request carries a list of {@link Message}s; a response
 * carries a list of {@link ContentPart}s. Translation is always
 * wire -> canonical -> wire, so each format is implemented once regardless of
 * whether it is the client's (ingress) or the upstream's (egress) side.
 */

import { randomBytes } from "node:crypto";
import type { Family } from "./params";
import {
  isRedacted, REPLAY_PROTOCOL, type AssistantSource, type BlockBinding, type CallBinding, type PartReplay,
} from "./producer";
import type { CarrierRef } from "../envelope/types";

/**
 * Ownership of an assistant part (ARCH §2.3). Every assistant content kind can
 * carry a binding; it is set only by execution (actual upstream producer) or by
 * an authenticated restore, never accepted from client wire fields.
 */
export interface BoundPart {
  binding?: BlockBinding;
}

export interface TextPart extends BoundPart {
  type: "text";
  text: string;
  /** Native citations retain their source indexes; never flatten across blocks. */
  citations?: unknown[];
  anthropic?: Record<string, unknown>;
  /** Anthropic prompt-caching breakpoint, preserved verbatim for same-family replay. */
  cacheControl?: unknown;
}

export interface ImagePart extends BoundPart {
  type: "image";
  detail?: "auto" | "low" | "high";
  source: { kind: "base64"; mediaType: string; data: string } | { kind: "url"; url: string };
  cacheControl?: unknown;
}

/**
 * How a file's bytes are reached.
 *
 * `file_id` is a handle into ONE provider's own file storage, so it is scoped to
 * the family that issued it: replayed verbatim to that family, and never
 * translated into another's (the id means nothing there, and a family that
 * cannot express it must say so rather than drop the attachment silently).
 */
export type FileSource =
  | { kind: "base64"; mediaType: string; data: string }
  | { kind: "url"; url: string }
  | { kind: "file_id"; id: string; family: Family };

/** A document/file attachment (PDF etc.): Anthropic `document`, Responses
 * `input_file`, Chat Completions `file` content part. */
export interface FilePart extends BoundPart {
  /** Exact native document source/context/citation settings for same-family replay. */
  anthropic?: Record<string, unknown>;
  type: "file";
  source: FileSource;
  name?: string;
  cacheControl?: unknown;
}

/** A content part one wire family understands and the others cannot express
 * (e.g. Chat Completions `input_audio`). Replayed verbatim to the SAME family;
 * dropped when crossing families. */
export interface OpaquePart extends BoundPart {
  type: "opaque";
  family: Family;
  value: unknown;
  /** Required native semantics must reject an incapable target, never disappear. */
  required?: boolean;
}

export interface ToolUsePart extends BoundPart {
  /** Protocol data only: caller/toolset metadata never conveys local authority. */
  anthropic?: Record<string, unknown>;
  type: "tool_use";
  id: string;
  name: string;
  input: unknown;
  cacheControl?: unknown;
  /**
   * This call is the client's copy of a provider-executed one: it renders as
   * `server_tool_use` rather than `tool_use`, and it is the shape a resumed
   * `pause_turn` hands back for the proxy to run.
   */
  serverTool?: boolean;
  /** Private execution provenance. Wire parsers never accept this from clients.
   * It preserves the exact executor and emitted name through saved history. */
  hydrogenTool?: { id?: number; emittedName: string; declaredName: string; declarationType: string; instanceId?: string;
    /** Private lifecycle: absence denotes an unexecuted pause. A started call
     * without its authoritative receipt has an unknown outcome and cannot run again. */
    execution?: "started" | "completed";
    /** Private saved-response claim owner; only its runner may publish a receipt. */
    claimedBy?: string };
  /** Verbatim JSON argument text from the wire that produced this call, when
   * that wire carried arguments as text. DSH keeps tool-call arguments as raw
   * JSON strings end to end; same-family replay emits this text unchanged
   * ({@link toolArgumentsText}), while every other family renders `input`.
   * Absent when the wire delivered an object (Anthropic JSON response bodies). */
  argumentsText?: string;
  /** Wire family that supplied {@link argumentsText}; the text is replayable
   * only to that family. */
  argumentsOrigin?: Family;
}

export interface ToolResultPart {
  anthropic?: Record<string, unknown>;
  type: "tool_result";
  toolUseId: string;
  content: ContentPart[];
  /** Preserve the native string-vs-block-array union without a raw relay. */
  contentString?: boolean;
  isError?: boolean;
  cacheControl?: unknown;
  /** Private ownership of an executed result, retained with the matching call
   * so provider-local IDs reused by another child cannot resolve it. */
  hydrogenTool?: ToolUsePart["hydrogenTool"];
}

/** A reasoning/thinking block produced by the model (extended thinking).
 * `origin`, `signature`, `itemId` and `redacted` are the pre-rewrite replay
 * fields; they coexist with {@link BoundPart.binding} until card C13 deletes
 * them (ARCH §2.4). */
export interface ReasoningPart extends BoundPart {
  /** Wire family that issued the opaque signature; never replay across families. */
  origin?: "anthropic" | "openai_responses" | "openai_completion";
  type: "reasoning";
  text: string;
  /** Provider signature for the block (Anthropic thinking/redacted_thinking),
   * or the OpenAI Responses reasoning item's encrypted_content. */
  signature?: string;
  /** OpenAI Responses reasoning item id (rs_...), kept so a same-family replay
   * restores the item verbatim (encrypted_content is tied to its item id). */
  itemId?: string;
  /** Anthropic redacted_thinking: the opaque bytes live in `signature`, `text`
   * is empty, and only a same-family replay can restore the block. */
  redacted?: boolean;
}

/**
 * One complete server-side tool round trip, as the client protocol needs to see
 * it: the provider-executed call AND the result it produced. The proxy runs the
 * call internally, so without this part the client would receive only the
 * model's final prose and could never tell a tool ran at all.
 *
 * `input` and `content` stay opaque to the canonical layer: the user's adapter
 * decides what goes inside the result entries, and the tool's own configured
 * block type decides which protocol block carries them. Same-family replay only;
 * the other families drop it rather than invent a shape they do not have.
 */
export interface ServerToolResultPart extends BoundPart {
  type: "server_tool_result";
  family: "anthropic" | "openai_responses";
  /** Provider-executed call id, referenced by the result half of the pair. */
  id: string;
  /** Name the CLIENT declared for the server tool. */
  name: string;
  input: unknown;
  /** Client-facing result block type, e.g. `web_search_result`. */
  blockType: string;
  /** The adapter's selected result entries, verbatim. */
  content: unknown[];
  /** Private identity of the local operation represented by this presentation.
   * Public renderers emit only protocol fields and never this provenance. */
  hydrogenTool?: ToolUsePart["hydrogenTool"];
  /**
   * Wire error code when the call failed, e.g. `unavailable`. The protocol
   * renders its own error object from this rather than an array of entries, so
   * "the search failed" can never be read as "the search found nothing".
   *
   * An ADAPTER may choose the code by returning one; only when it does not is
   * `unavailable` substituted. The vocabulary is the client protocol's, so the
   * adapter's choice is limited to it — see docs/server-tools.zh.md.
   */
  errorCode?: string;
  /**
   * A pause declined to run this call, so there is no outcome to report. The
   * renderer emits the call alone: "a pending server tool use with no result" is
   * exactly the shape a client continues from.
   */
  notExecuted?: boolean;
  /** A saved pending call was delivered on a previous turn. This turn carries
   * only its newly executed result; protocols with separate call/result blocks
   * must not emit the same call again. */
  resultOnly?: boolean;
}

export type ContentPart = TextPart | ImagePart | FilePart | OpaquePart | ToolUsePart | ToolResultPart | ReasoningPart | ServerToolResultPart;

export interface Message {
  role: "user" | "assistant" | "system";
  /** Native Anthropic histories are append-only; normalization must not rewrite them. */
  anthropic?: boolean;
  content: ContentPart[];
  /** OpenAI Chat Completions participant name, kept for same-family replay. */
  name?: string;
  /** Producer of a homogeneous assistant generation: a convenience, not proof
   * about any part. Stamped only by execution on its own output or restored
   * from an authenticated carrier / trusted snapshot (ARCH §2.2). */
  source?: AssistantSource;
}

export interface Tool {
  /** Internal provenance; parsers never accept this marker from clients. */
  hosted?: boolean;
  name: string;
  description?: string;
  /** JSON Schema object for the tool's parameters. */
  parameters: Record<string, unknown>;
  /** OpenAI structured-outputs strict flag. */
  strict?: boolean;
  cacheControl?: unknown;
  /** Native custom-tool options, separate from executable provider declarations. */
  anthropic?: Record<string, unknown>;
  /** A provider-executed (server-side) or otherwise family-specific tool
   * declaration, kept verbatim: replayed untouched to the SAME family. An
   * unsupported cross-family declaration rejects explicitly. */
  raw?: { family: Family; value: unknown };
}

export type ToolChoice =
  | { type: "auto" }
  | { type: "none" }
  | { type: "required" }
  | { type: "tool"; name: string }
  /** Provider-native selection (e.g. Responses web_search/allowed_tools).
   * A raw choice is replayable only on the family that supplied it. */
  | { type: "raw"; family: Family; value: Record<string, unknown> };

/**
 * `pause_turn` is the server-side loop asking to be continued: the provider
 * executed part of the work and stopped without an error. A client resumes by
 * sending the response back, which is why the partial turn must survive intact.
 */
export type StopReason = "stop" | "length" | "tool_use" | "content_filter" | "pause_turn" | null;

// --- content helpers -------------------------------------------------------

/** Concatenate the text parts of a content array. */
export function textOf(parts: ContentPart[]): string {
  return parts
    .filter((p): p is TextPart => p.type === "text")
    .map((p) => p.text)
    .join("");
}

/** Concatenate the reasoning/thinking text of a content array. */
export function reasoningOf(parts: ContentPart[]): string {
  return parts
    .filter((p): p is ReasoningPart => p.type === "reasoning")
    .map((p) => p.text)
    .join("");
}

/**
 * The JSON argument text a string-argument wire should emit for one tool call.
 *
 * DSH's assembler keeps tool-call arguments as raw JSON strings end to end. A
 * same-family replay here emits the text the wire delivered, so key order,
 * number spelling and values `JSON.parse` cannot round-trip (`1e400` becomes
 * `Infinity`, then `null`) survive; any other family renders the parsed `input`.
 */
export function toolArgumentsText(part: ToolUsePart, family: Family): string {
  return part.argumentsText !== undefined && part.argumentsOrigin === family
    ? part.argumentsText
    : JSON.stringify(part.input ?? {});
}

/** The tool calls in a content array, name + JSON argument text. */
export function toolCallsOf(parts: ContentPart[]): Array<{ id: string; name: string; args: string }> {
  return parts
    .filter((p): p is ToolUsePart => p.type === "tool_use")
    .map((p) => ({ id: p.id, name: p.name, args: p.argumentsText ?? JSON.stringify(p.input ?? {}) }));
}

/**
 * Merge consecutive same-role messages into one (Anthropic requires strictly
 * alternating user/assistant turns; OpenAI is lenient). Also drops empty messages.
 *
 * Generation-aware (ARCH §2.6): each part keeps its own binding, so ownership
 * and generation boundaries survive the merge at part level. The message-level
 * `source` convenience survives only while the merged message is still ONE
 * homogeneous generation; merging another generation, or unbound input, into a
 * sourced message removes it rather than extend a trusted generation.
 */
export function normalizeMessages(messages: Message[]): Message[] {
  const out: Message[] = [];
  for (const m of messages) {
    if (m.anthropic || m.role === "system") { out.push({ ...m, content: [...m.content] }); continue; }
    if (m.content.length === 0) continue;
    const last = out[out.length - 1];
    if (last && !last.anthropic && last.role === m.role) {
      const source = sameGeneration(last, m) ? last.source : undefined;
      last.content.push(...m.content);
      if (!last.name && m.name) last.name = m.name;
      if (source) last.source = source;
      else delete last.source;
    } else {
      out.push({ role: m.role, content: [...m.content], ...(m.name ? { name: m.name } : {}), ...(m.source ? { source: m.source } : {}) });
    }
  }
  return out;
}

/**
 * {@link normalizeMessages} for a history whose generation boundaries must
 * survive (ARCH §2.6): boundaries between different generations, even of
 * identical producers, and between a generation and unauthenticated input are
 * never merged across. Adjacent messages merge only within one generation or
 * when neither carries a bound part.
 */
export function normalizeHistory(messages: Message[]): Message[] {
  const segments: Message[][] = [];
  for (const m of messages) {
    const segment = segments[segments.length - 1];
    const previous = segment?.[segment.length - 1];
    if (segment && previous && (previous.role !== m.role || oneGeneration(previous, m))) segment.push(m);
    else segments.push([m]);
  }
  return segments.flatMap(normalizeMessages);
}

/** Both messages' bound parts name the same single generation, or neither has one. */
function oneGeneration(a: Message, b: Message): boolean {
  const turns = generationTurns(a);
  const other = generationTurns(b);
  return turns.size === other.size && turns.size <= 1 && [...turns].every(turn => other.has(turn));
}

/** Generation turns the bound parts of a message belong to. */
function generationTurns(message: Message): Set<string> {
  const turns = new Set<string>();
  for (const part of message.content) if ("binding" in part && part.binding) turns.add(part.binding.turn);
  return turns;
}

/** Two sourced messages of one generation: equal producers and, across both,
 * at most one generation turn on their bound parts. */
function sameGeneration(a: Message, b: Message): boolean {
  if (!a.source || !b.source || !sameSource(a.source, b.source)) return false;
  return new Set([...generationTurns(a), ...generationTurns(b)]).size <= 1;
}

function sameSource(a: AssistantSource, b: AssistantSource): boolean {
  return a.protocol === b.protocol && a.provider === b.provider && a.model === b.model &&
    a.prefixDigest === b.prefixDigest && a.outcome === b.outcome;
}

/**
 * Drop reasoning/thinking blocks carried in from earlier turns of the request
 * history when resending them can only hurt. Reasoning is always kept inside
 * the CURRENT turn's tool-use loop -- the messages after the last user message
 * that carries real input (text/image); a pure tool_result is a continuation,
 * not a new turn -- because both Anthropic and DeepSeek *require* it there when
 * a tool_result is sent back.
 *
 * APPLIED PER EGRESS FAMILY, AT RENDER TIME -- not when a request is parsed.
 * The families disagree about resent thinking, and stripping at parse time
 * decided for every provider before the egress was even known. The canonical
 * Request carries all the reasoning; each renderer applies its own rule:
 *  - Anthropic egress keeps everything (never calls this): the Anthropic wire
 *    format *requires* thinking back -- DeepSeek's Anthropic-compatible
 *    endpoint rejects a thinking-mode request whose history has none.
 *  - Chat egress never calls this (ARCH §4.2 step 7: projection decides).
 *  - Responses egress without a resolved replay policy calls this with the
 *    default `keepToolTurns` true: an
 *    assistant turn that called tools keeps its reasoning, because DeepSeek's
 *    thinking mode (on by default since v4) returns 400 ("reasoning_content
 *    ... must be passed back to the API") when a tool-calling assistant
 *    message anywhere in the history arrives without it. Reasoning on
 *    tool-less prior turns is still dropped -- no provider needs it, and a
 *    history that already "thought" stops some providers re-engaging thinking.
 *  - `keepToolTurns` false drops every prior-turn block, for egress targets
 *    that validate signatures on resent thinking.
 */
export function stripStaleReasoning(messages: Message[], opts: { keepToolTurns?: boolean } = {}): Message[] {
  const keepToolTurns = opts.keepToolTurns ?? true;
  let turnStart = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "user" && m.content.some((p) => p.type === "text" || p.type === "image")) {
      turnStart = i;
      break;
    }
  }
  if (turnStart <= 0) return messages; // no prior turn to strip
  return messages.map((m, i) => {
    if (i >= turnStart || m.role !== "assistant" || !m.content.some((p) => p.type === "reasoning")) return m;
    if (keepToolTurns && m.content.some((p) => p.type === "tool_use")) return m;
    return { ...m, content: m.content.filter((p) => p.type !== "reasoning") };
  });
}

/**
 * Move an assistant message's reasoning to the front of its content.
 *
 * Anthropic puts thinking FIRST in an assistant turn, but the OpenAI wire shape
 * carries reasoning as a sibling field of the content (`reasoning_content`), so
 * parsing one yields `[text, reasoning]` — rendered verbatim that is an invalid
 * Anthropic message. A stable partition, so content that is already in the right
 * order (anything parsed from Anthropic itself) comes back untouched. A message
 * with a bound part is never moved: after projection a binding means the part
 * is owned, and owned messages keep their native block order (ARCH §4.2 step 7).
 */
export function orderReasoningFirst(messages: Message[]): Message[] {
  return messages.map((m) => {
    if (m.anthropic || m.role !== "assistant" || m.content.some(hasBinding) || !m.content.some((p) => p.type === "reasoning")) return m;
    return {
      ...m,
      content: [
        ...m.content.filter((p) => p.type === "reasoning"),
        ...m.content.filter((p) => p.type !== "reasoning"),
      ],
    };
  });
}

// --- generation bindings (ARCH §2.3, §2.5, §4.1 step 4) -------------------

/** True when the part carries a block binding. */
export function hasBinding(part: ContentPart): boolean {
  return "binding" in part && part.binding !== undefined;
}

/**
 * Placeholders of a PENDING binding: replay the stream collector captured
 * before execution knows the generation. Internal to `core/ir`: codecs never
 * write a binding; execution stamps it exactly once ({@link stampGeneration}).
 * The empty provider key can never equal a real one (ARCH §3), so a pending
 * binding that escaped stamping is foreign under D2, never owned.
 */
export const PENDING_BINDING = Object.freeze({ provider: "", model: "", turn: "", ordinal: -1 });

/** Random bytes in a generation turn id (128 bits, ARCH §6.1). */
export const GENERATION_TURN_BYTES = 16;
const GENERATION_TURN_ENCODING = "hex";

/** A fresh random generation id for one upstream generation. */
export function newGenerationTurn(): string {
  return randomBytes(GENERATION_TURN_BYTES).toString(GENERATION_TURN_ENCODING);
}

/** True while execution has not stamped the binding with its generation. */
export function isPendingBinding(binding: BlockBinding): boolean {
  return binding.turn === PENDING_BINDING.turn;
}

/** The part's binding once execution stamped it, else undefined: only a stamped
 * generation has a producer to seal; a pending or absent binding does not. */
export function stampedBinding(part: ContentPart): BlockBinding | undefined {
  const binding = (part as BoundPart).binding;
  return binding && !isPendingBinding(binding) ? binding : undefined;
}

/**
 * Combine one replay fragment with what a block already holds (ARCH §2.5):
 * fields of the same kind combine, the last defined update of a field wins
 * (an early Responses item id plus late encrypted content), and a different
 * kind replaces the earlier one. Empty strings are data, never "absent".
 */
export function mergeReplay(previous: PartReplay | undefined, next: PartReplay): PartReplay {
  if (!previous || previous.kind !== next.kind) return next;
  const defined = Object.entries(next).filter(([, value]) => value !== undefined);
  return { ...previous, ...Object.fromEntries(defined) } as PartReplay;
}

/** The binding after a replay fragment arrives for its part. A stamped binding
 * keeps its generation; otherwise the binding stays pending. */
export function replayBinding(binding: BlockBinding | undefined, replay: PartReplay): BlockBinding {
  const merged = mergeReplay(binding?.replay, replay);
  if (binding && !isPendingBinding(binding)) return { ...binding, replay: merged };
  const { provider, model, turn, ordinal } = PENDING_BINDING;
  return { source: { protocol: REPLAY_PROTOCOL[merged.kind], provider, model }, turn, ordinal, replay: merged };
}

/** The part without ownership: for a transform that changes its meaning. */
export function withoutBinding<P extends ContentPart>(part: P): P {
  if (!("binding" in part)) return part;
  const { binding: _binding, ...rest } = part as P & BoundPart;
  return rest as P;
}

/** Redacted reasoning by either the binding or the pre-rewrite flag (which
 * coexists until card C13). */
export function isRedactedReasoning(part: ContentPart): boolean {
  return part.type === "reasoning" && (part.redacted === true || isRedacted(part));
}

/** Content kinds that can carry a binding. */
export type BindablePart = Exclude<ContentPart, ToolResultPart | ServerToolResultPart>;

/** Parts a generation stamp binds: assistant output the upstream produced. Tool
 * results are not assistant output, and Hydrogen-executed presentations
 * (server tool results, calls carrying private execution provenance) were not
 * produced by the upstream. */
export function isUpstreamOutput(part: ContentPart): part is BindablePart {
  return part.type !== "tool_result" && part.type !== "server_tool_result" &&
    !(part.type === "tool_use" && part.hydrogenTool);
}

/** Call identity at capture: the producer's id is both the native id and,
 * until a later stage assigns a short handle, the public one. */
function callBindingOf(part: ToolUsePart): CallBinding {
  return { publicId: part.id, nativeId: part.id, ...(part.argumentsText !== undefined ? { argumentsText: part.argumentsText } : {}) };
}

/** A Responses group key is the codec's provisional association; once bound it
 * is the canonical ordinal of the group's first member (ARCH §2.3). `groups`
 * maps keys to those ordinals for one generation. */
export function groupedReplay(replay: PartReplay, ordinal: number, groups: Map<number, number>): PartReplay {
  if (replay.kind !== "responses_item") return replay;
  if (!groups.has(replay.group)) groups.set(replay.group, ordinal);
  return { ...replay, group: groups.get(replay.group)! };
}

/** The binding of one captured block of the generation `source` / `turn`.
 * Replay survives only when its kind belongs to the producer's protocol: an
 * invalid binding never leaves an apparently owned part behind. */
export function generationBinding(
  part: BindablePart, replay: PartReplay | undefined, source: AssistantSource, turn: string, ordinal: number,
): BlockBinding {
  const owned = replay && REPLAY_PROTOCOL[replay.kind] === source.protocol ? replay : undefined;
  return { source, turn, ordinal, ...(owned ? { replay: owned } : {}),
    ...(part.type === "tool_use" ? { call: callBindingOf(part) } : {}) };
}

/**
 * Bind every upstream-produced part of ONE generation to its actual producer
 * (ARCH §4.1 step 4). The ordinal is the part's canonical position. An already
 * stamped binding is historical and never restamped. Returns a copy.
 */
export function stampGeneration(content: readonly ContentPart[], source: AssistantSource, turn: string): ContentPart[] {
  const groups = new Map<number, number>();
  return content.map((part, ordinal) => {
    if (!isUpstreamOutput(part) || (part.binding && !isPendingBinding(part.binding))) return part;
    const replay = part.binding?.replay && groupedReplay(part.binding.replay, ordinal, groups);
    return { ...part, binding: generationBinding(part, replay, source, turn, ordinal) };
  });
}

// --- client carrier runs (ARCH §6.4 step 1) --------------------------------

/**
 * Collects client carrier values with their provisional run association. A
 * run is the 0-based index of an assistant/model wire message among the
 * request's assistant messages, counted on the RAW wire before
 * {@link normalizeMessages} merges anything. Every codec counts through this
 * one helper so the association means the same on all four client protocols.
 */
export class CarrierRuns {
  private next = 0;

  constructor(private readonly sink?: CarrierRef[]) {}

  /** Call once per raw assistant/model wire message, in wire order. */
  open(): number {
    return this.next++;
  }

  /** Record one carrier value of `run`; `directPart` is absent for a companion. */
  add(run: number, value: string, directPart?: number): void {
    this.sink?.push({ run, value, ...(directPart !== undefined ? { directPart } : {}) });
  }
}
