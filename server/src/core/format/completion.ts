import { chatReasoningDetails, parseChatReasoningDetails } from "./reasoningBridge";
import type { ReasoningPart } from "../ir/content";
import type { BlockBinding } from "../ir/producer";
import { CHAT_REASONING_FIELDS, type ChatReasoningField } from "../context/policy";
import { ENVELOPE_MARKERS } from "../envelope/markers";
import { isEnvelopeValue } from "../envelope/recognize";
import type { ClientReplaySealer } from "../envelope/types";
import type { ParseOptions } from "../ir/request";
import { providerErrorEvent } from "../upstream/providerError";
import type { RenderTarget } from "../ir/request";
import { Response, type RenderOptions } from "../ir/response";
import {
  CarrierRuns,
  isRedactedReasoning,
  normalizeMessages,
  textOf,
  toolArgumentsText,
  type ContentPart,
  type Message,
  type StopReason,
  type TextPart,
  type Tool,
  type ToolUsePart,
} from "../ir/content";
import { asEffortLevel, type GenerationParams, type ResponseFormat, type ThinkingLevel } from "../ir/params";
import { ThinkingPolicy } from "../ir/thinking";
import { collectEvents, frameData, parseSSE, sealingOf, type ResponseData, type StreamContext, type StreamEvent } from "../ir/stream";
import { genId, nowSeconds } from "../../util/ids";
import {
  applyNonCanonical,
  assertOwnFileId,
  assertToolFamily,
  assertContentFamily,
  assertStreamFamily,
  boolOrUndef,
  capMaxTokens,
  collectPassthrough,
  num,
  numOrUndef,
  openAiCachedTokens,
  OPENAI_COMPLETION_USAGE_KEYS,
  parseDataUrl,
  parseOpenAiToolChoice,
  parseOpenAiUsage,
  parseStop,
  renderOpenAiUsage,
  renderToolList,
  safeJsonParse,
  strOrUndef,
  writeOpenAiToolChoice,
} from "./wire";
import { FormatConversionError } from "./errors";
import { isAnthropicPrewarm, type AnthropicVersion } from "./anthropicVersion";
import { registerFormat } from "./registry";
import { WireRequest } from "./base";

// --- stop reason mapping -------------------------------------------------

function finishReasonToStop(reason: string | null | undefined): StopReason {
  switch (reason) {
    case "stop":
      return "stop";
    case "length":
      return "length";
    case "tool_calls":
    case "function_call":
      return "tool_use";
    case "content_filter":
      return "content_filter";
    default:
      return reason ? "stop" : null;
  }
}

function stopToFinishReason(reason: StopReason): string {
  switch (reason) {
    case "length":
      return "length";
    case "tool_use":
      return "tool_calls";
    case "content_filter":
      return "content_filter";
    default:
      return "stop";
  }
}

/**
 * The first reasoning field on a body that actually carries text.
 *
 * Every server in this family spells the trace its own way -- `reasoning`
 * (OpenRouter, Ollama's OpenAI-compatible endpoint), `reasoning_content`
 * (DeepSeek, vLLM, llama.cpp), `reasoning_text`, or `thinking` (Ollama's own
 * field name) -- and some send more than one. Picking the first field that is
 * merely PRESENT lets an empty `reasoning: ""` mask a populated
 * `reasoning_content`, which is thinking silently thrown away; DSH reads these
 * fields the same way, first non-empty, and for the same reason.
 */
const REASONING_FIELDS = ["reasoning", "reasoning_content", "reasoning_text", "thinking"] as const;

function firstReasoningField(source: Record<string, unknown>): string {
  for (const field of REASONING_FIELDS) {
    const value = source[field];
    if (typeof value === "string" && value) return value;
  }
  return "";
}

// --- reasoning_details: native entries vs Hydrogen carriers (ARCH §5.2, §6.2) ---

/** Wire names and values of Chat's `reasoning_details` channel. */
const CHAT_DETAILS = Object.freeze({
  FIELD: "reasoning_details",
  /** Entry type of a Hydrogen carrier (one sealed frame per entry). */
  CARRIER_TYPE: "reasoning.encrypted",
  CARRIER_FORMAT: ENVELOPE_MARKERS.CHAT_DETAIL_FORMAT,
  /** String fields a streamed fragment appends to its entry at the same index. */
  APPENDABLE: Object.freeze(["text", "summary"] as const),
});

type Detail = Record<string, unknown>;

const isDetail = (value: unknown): value is Detail => typeof value === "object" && value !== null && !Array.isArray(value);

/** The entries of a `reasoning_details` value; anything else yields none. */
function detailsOf(value: unknown): Detail[] {
  return Array.isArray(value) ? value.filter(isDetail) : [];
}

/** A Hydrogen carrier entry: marked by format, or a value carrying the frame magic
 * (the magic, not `format`, identifies the value). */
function isCarrierDetail(detail: Detail): boolean {
  return detail.format === CHAT_DETAILS.CARRIER_FORMAT || isEnvelopeValue(detail.data);
}

/** Readable reasoning of a message or delta: the first non-empty reasoning field,
 * else the readable text of its plain (non-carrier) details. Aliases are never
 * added together; carriers and opaque entries contribute no text. */
function readableReasoning(source: Record<string, unknown>): string {
  return firstReasoningField(source) || detailsText(detailsOf(source[CHAT_DETAILS.FIELD]));
}

/** Readable text of plain (non-carrier) detail entries. */
function detailsText(details: Detail[]): string {
  return parseChatReasoningDetails(details.filter(d => !isCarrierDetail(d))).map(p => p.text).join("");
}

/** A pre-rewrite signed/redacted v1 part (coexists until card C13). */
const isLegacySigned = (part: ReasoningPart): boolean => part.signature !== undefined || part.redacted === true;

/** The v1 signed/redacted part one detail entry decodes to, if it is one. */
function legacySignedPart(detail: Detail): ReasoningPart | undefined {
  const [part] = parseChatReasoningDetails([detail]);
  return part && isLegacySigned(part) ? part : undefined;
}

/**
 * The reasoning field(s) an upstream render writes: exactly the target's
 * configured `chatReasoningField` (ARCH §5.2, no triple output, PLAN F4).
 * Coexistence: a render without a resolved policy (every caller until card C9
 * supplies `RenderTarget.replayPolicy`) keeps the pre-rewrite output of all
 * three spellings; card C13 makes an absent policy mean the defaults.
 */
function reasoningFieldsFor(target: RenderTarget): readonly ChatReasoningField[] {
  return target.replayPolicy ? [target.replayPolicy.chatReasoningField] : CHAT_REASONING_FIELDS;
}

/** One client carrier entry; `index` is transport order, never a block address. */
function carrierDetail(value: string, index: number): Detail {
  return { type: CHAT_DETAILS.CARRIER_TYPE, data: value, index, format: CHAT_DETAILS.CARRIER_FORMAT };
}

/** Carrier values for a buffered generation: one record per bound part in
 * content order, then the end record over their ordinals. Unbound content (or
 * none at all) yields nothing: an empty response needs no carrier. */
function sealContent(content: ContentPart[], sealer: ClientReplaySealer): string[] {
  const bound = content.flatMap(part => "binding" in part && part.binding ? [{ part, binding: part.binding as BlockBinding }] : []);
  if (!bound.length) return [];
  return [
    ...bound.flatMap(({ part, binding }) => sealer.closeBlock(part, binding)),
    ...sealer.finish(bound.map(({ binding }) => binding.ordinal)),
  ];
}

/** Merge one streamed native detail into the assembled list: a fragment at the
 * index (and type) of an earlier entry appends its text/summary and fills the
 * fields that entry lacks; anything else is a new entry, in arrival order. */
function mergeDetail(details: Detail[], fragment: Detail): void {
  const target = typeof fragment.index === "number"
    ? details.find(d => d.index === fragment.index && d.type === fragment.type)
    : undefined;
  if (!target) { details.push({ ...fragment }); return; }
  for (const [key, value] of Object.entries(fragment)) {
    const appendable = (CHAT_DETAILS.APPENDABLE as readonly string[]).includes(key);
    if (appendable && typeof value === "string" && typeof target[key] === "string") target[key] = (target[key] as string) + value;
    else if (target[key] === undefined) target[key] = value;
  }
}

/**
 * Chat `tool_calls[].index` must be the call's ordinal in the choice: 0 for the
 * first call, then 1, 2 ... without gaps (O7). A canonical tool index is a
 * content position (fabricated streams) or another protocol's block index
 * (relays), so each new canonical index maps to the next ordinal; the canonical
 * index itself is never changed.
 */
class ToolOrdinals {
  private readonly ordinals = new Map<number, number>();

  of(index: number): number {
    let ordinal = this.ordinals.get(index);
    if (ordinal === undefined) {
      ordinal = this.ordinals.size;
      this.ordinals.set(index, ordinal);
    }
    return ordinal;
  }
}

// --- content coercion ----------------------------------------------------

function coerceContentToParts(content: unknown): ContentPart[] {
  if (content == null) return [];
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
  if (!Array.isArray(content)) return [];
  const parts: ContentPart[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const t = (item as Record<string, unknown>).type;
    if (t === "text" || t === "input_text" || t === "output_text") {
      parts.push({ type: "text", text: String((item as Record<string, unknown>).text ?? "") });
    } else if (t === "image_url") {
      const img = (item as Record<string, unknown>).image_url as Record<string, unknown> | string;
      const url = typeof img === "string" ? img : String(img?.url ?? "");
      const detail = typeof img === "object" && img ? img.detail : undefined;
      parts.push({ type: "image", source: parseDataUrl(url), ...(detail === "auto" || detail === "low" || detail === "high" ? { detail } : {}) });
    } else if (t === "file") {
      const f = ((item as Record<string, unknown>).file ?? {}) as Record<string, unknown>;
      const name = f.filename != null ? String(f.filename) : undefined;
      const data = String(f.file_data ?? "");
      const fileId = strOrUndef(f.file_id);
      if (data) {
        const src = data.startsWith("data:") ? parseDataUrl(data) : { kind: "base64" as const, mediaType: "application/pdf", data };
        parts.push({ type: "file", source: src.kind === "url" ? src : { kind: "base64", mediaType: src.mediaType, data: src.data }, name });
      } else if (fileId) {
        // Kept rather than dropped: a same-family replay restores the reference
        // exactly, and any other family now rejects it loudly instead of
        // quietly sending a request with the attachment missing.
        parts.push({ type: "file", source: { kind: "file_id", id: fileId, family: "openai_completion" }, name });
      }
    } else if (t === "input_audio") {
      // No canonical audio type: keep verbatim for same-family replay.
      parts.push({ type: "opaque", family: "openai_completion", value: item });
    } else if (t === "thinking" || t === "reasoning" || t === "reasoning_text") {
      // Reasoning delivered as a content PART rather than a `reasoning` field:
      // gateways that pass an Anthropic-shaped block through an OpenAI-shaped
      // body do this, and so does a local server whose content is typed `any`.
      // Dropping the part is how a response arrives with thinking and no answer.
      const rec = item as Record<string, unknown>;
      const text = String(rec.text ?? rec.thinking ?? "");
      if (text) parts.push({ type: "reasoning", text });
    }
  }
  return parts;
}

/**
 * The events for content that arrived as PARTS rather than a plain string.
 *
 * Streaming deltas carry `content` as a string almost everywhere, but the field
 * is `any` in several servers' wire types and parts do show up mid-stream. A
 * reasoning part among them is still reasoning, so it is classified here rather
 * than thrown away with the rest of the array.
 */
function* contentPartEvents(parts: ContentPart[], blocks: ChatStreamBlocks): Generator<StreamEvent> {
  for (const p of parts) {
    if (p.type === "text" && p.text) yield { type: "text_delta", text: p.text, index: blocks.text() };
    else if (p.type === "reasoning" && p.text) yield* blocks.reasoning({ [REASONING_FIELDS[0]]: p.text });
    else if (p.type !== "text" && p.type !== "reasoning") yield { type: "content_part", index: blocks.native(), part: p };
  }
}

function imagePartToOpenAI(source: (ContentPart & { type: "image" })["source"], detail?: "auto" | "low" | "high"): unknown {
  const url = source.kind === "base64" ? `data:${source.mediaType};base64,${source.data}` : source.url;
  return { type: "image_url", image_url: { url, ...(detail ? { detail } : {}) } };
}

/**
 * This wire carries a file either inline (`file_data`, a base64 data URL) or as
 * a handle into the provider's own storage (`file_id`). It has no field for a
 * remote URL.
 *
 * A URL used to be written into `file_data` verbatim. That field means "the
 * file's bytes", so the upstream saw a document whose content was the literal
 * string "https://..." -- most OpenAI-compatible servers reject the request
 * outright, and one that doesn't silently answers about the wrong content.
 *
 * A URL normally never reaches this point: the file pre-pass downloads it and
 * hands the renderer real bytes before this family is rendered (see
 * execution/fileFetch.ts). Rendering is synchronous and cannot fetch, so if one
 * does arrive here -- a transport with no GET, a caller rendering directly --
 * the only honest answer is to fail loudly rather than invent a document.
 */
function filePartToOpenAI(p: Extract<ContentPart, { type: "file" }>): unknown {
  const named = p.name ? { filename: p.name } : {};
  switch (p.source.kind) {
    case "base64":
      return { type: "file", file: { ...named, file_data: `data:${p.source.mediaType};base64,${p.source.data}` } };
    case "file_id":
      assertOwnFileId(p.source, "openai_completion", "OpenAI Chat Completions");
      return { type: "file", file: { ...named, file_id: p.source.id } };
    case "url":
      throw new FormatConversionError(
        `cannot send a URL file attachment (${p.source.url}) to an OpenAI Chat Completions provider: ` +
          `this format carries files inline (file_data) or by file_id, and a URL is neither`,
      );
  }
}

function openAiUserContent(parts: ContentPart[]): unknown {
  const onlyText = parts.every((p) => p.type === "text");
  if (onlyText) return parts.map((p) => (p as TextPart).text).join("");
  const out: unknown[] = [];
  for (const p of parts) {
    if (p.type === "image") out.push(imagePartToOpenAI(p.source, p.detail));
    else if (p.type === "file") out.push(filePartToOpenAI(p));
    else if (p.type === "opaque") { if (p.family === "openai_completion") out.push(p.value); }
    else if (p.type === "text") out.push({ type: "text", text: p.text });
  }
  return out;
}

// --- tools ---------------------------------------------------------------

function parseTools(raw: unknown): Tool[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const tools: Tool[] = [];
  for (const t of raw) {
    if (!t || typeof t !== "object") continue;
    const entry = t as Record<string, unknown>;
    const fn = (entry.function ?? {}) as Record<string, unknown>;
    if (!fn.name) {
      // Built-in / custom tool types this format cannot model: keep verbatim
      // for same-family replay instead of silently dropping them.
      if (entry.type) tools.push({ name: String(entry.name ?? (entry.custom as Record<string, unknown> | undefined)?.name ?? entry.type), parameters: {}, raw: { family: "openai_completion", value: entry } });
      continue;
    }
    tools.push({
      name: String(fn.name),
      description: fn.description ? String(fn.description) : undefined,
      parameters: (fn.parameters as Record<string, unknown>) ?? { type: "object", properties: {} },
      ...(typeof fn.strict === "boolean" ? { strict: fn.strict } : {}),
    });
  }
  return tools.length ? tools : undefined;
}

function chatToolChoiceName(choice: Record<string, unknown>): string | undefined {
  const fn = (choice.function ?? {}) as Record<string, unknown>;
  return fn.name ? String(fn.name) : undefined;
}

// --- response_format -----------------------------------------------------

function parseResponseFormat(raw: unknown): ResponseFormat | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const rf = raw as Record<string, unknown>;
  if (rf.type === "text") return { type: "text" };
  if (rf.type === "json_object") return { type: "json_object" };
  if (rf.type === "json_schema") {
    const js = (rf.json_schema ?? {}) as Record<string, unknown>;
    const schema = (js.schema as Record<string, unknown>) ?? {};
    return {
      type: "json_schema",
      name: js.name ? String(js.name) : undefined,
      schema,
      strict: typeof js.strict === "boolean" ? js.strict : undefined,
    };
  }
  return undefined;
}

function responseFormatToOpenAI(rf: ResponseFormat): unknown {
  if (rf.type === "json_schema") {
    return {
      type: "json_schema",
      json_schema: {
        name: rf.name ?? "schema",
        schema: rf.schema,
        ...(rf.strict != null ? { strict: rf.strict } : {}),
      },
    };
  }
  return { type: rf.type };
}

// --- thinking ------------------------------------------------------------

function parseThinking(body: Record<string, unknown>): ThinkingLevel | undefined {
  // Existing reasoning_effort parsing (including its legacy budget fallback)
  // takes precedence; native DeepSeek thinking is only a fallback.
  const effort = body.reasoning_effort;
  if (effort === "none" || effort === "disabled") return "disabled";
  const level = asEffortLevel(effort);
  if (level) return level;
  if (typeof body.max_completion_tokens === "number" && body.reasoning_effort != null) {
    return { budget: body.max_completion_tokens as number };
  }
  const thinking = body.thinking;
  if (thinking && typeof thinking === "object" && !Array.isArray(thinking)) {
    const native = thinking as Record<string, unknown>;
    if (native.type === "disabled") return "disabled";
    if (native.type === "enabled") {
      const budget = numOrUndef(native.budget_tokens);
      if (budget !== undefined && budget > 0) return { budget };
      // Preserve the explicit toggle without inventing a manual token budget.
      return "enabled";
    }
  }
  return undefined;
}

// --- params --------------------------------------------------------------

/** Every key this format models itself — parsed below, or emitted by `render`.
 * Keep native `thinking` in same-family passthrough for DeepSeek compatibility.
 * DeepSeek documents reasoning_effort: "none" as disabling thinking, so it can
 * accompany thinking: { type: "disabled" }; cross-family hops use the IR only.
 * https://api-docs.deepseek.com/api/create-chat-completion
 */
const RESERVED = new Set([
  "model",
  "messages",
  "stream",
  "stream_options",
  "tools",
  "tool_choice",
  "temperature",
  "top_p",
  "top_k",
  "min_p",
  "max_tokens",
  "max_completion_tokens",
  "stop",
  "frequency_penalty",
  "presence_penalty",
  "repetition_penalty",
  "seed",
  "n",
  "logprobs",
  "top_logprobs",
  "logit_bias",
  "response_format",
  "parallel_tool_calls",
  "service_tier",
  "user",
  "verbosity",
  "reasoning_effort",
]);

function parseParams(body: Record<string, unknown>): GenerationParams {
  const params: GenerationParams = {};
  const set = <K extends keyof GenerationParams>(k: K, v: GenerationParams[K] | undefined): void => {
    if (v !== undefined) params[k] = v;
  };
  set("temperature", numOrUndef(body.temperature));
  set("topP", numOrUndef(body.top_p));
  set("topK", numOrUndef(body.top_k));
  set("minP", numOrUndef(body.min_p));
  set("maxTokens", numOrUndef(body.max_completion_tokens) ?? numOrUndef(body.max_tokens));
  if (body.max_completion_tokens != null) params.completionTokenKey = "max_completion_tokens";
  else if (body.max_tokens != null) params.completionTokenKey = "max_tokens";
  set("stop", parseStop(body.stop));
  set("frequencyPenalty", numOrUndef(body.frequency_penalty));
  set("presencePenalty", numOrUndef(body.presence_penalty));
  set("repetitionPenalty", numOrUndef(body.repetition_penalty));
  set("seed", numOrUndef(body.seed));
  if (body.n !== undefined && (typeof body.n !== "number" || !Number.isSafeInteger(body.n) || body.n < 1)) throw new FormatConversionError("n must be a positive integer");
  set("n", numOrUndef(body.n));
  set("logprobs", boolOrUndef(body.logprobs));
  set("topLogprobs", numOrUndef(body.top_logprobs));
  if (body.logit_bias && typeof body.logit_bias === "object") {
    params.logitBias = body.logit_bias as Record<string, number>;
  }
  set("responseFormat", parseResponseFormat(body.response_format));
  set("parallelToolCalls", boolOrUndef(body.parallel_tool_calls));
  set("serviceTier", strOrUndef(body.service_tier));
  set("user", strOrUndef(body.user));
  if (body.verbosity === "low" || body.verbosity === "medium" || body.verbosity === "high") {
    params.verbosity = body.verbosity;
  }
  set("thinking", parseThinking(body));
  // OpenAI's caching is automatic; the presence of its tuning params is the
  // client saying "this conversation repeats" — enough to auto-plant an
  // Anthropic breakpoint on a cross-family hop.
  if (body.prompt_cache_key != null || body.prompt_cache_options != null) params.cacheHint = true;
  set("passthrough", collectPassthrough(body, RESERVED, "openai_completion"));
  return params;
}

/** Map canonical params onto the OpenAI Chat Completions wire body. `max_tokens`
 * is set by the caller, not here, because when reasoning is on the thinking
 * policy owns it (reasoning is billed inside the same ceiling). */
function applyParams(out: Record<string, unknown>, p: GenerationParams): void {
  if (p.temperature != null) out.temperature = p.temperature;
  if (p.topP != null) out.top_p = p.topP;
  if (p.topK != null) out.top_k = p.topK;
  if (p.minP != null) out.min_p = p.minP;
  if (p.stop && p.stop.length) out.stop = p.stop.slice(0, 4); // OpenAI wire allows at most 4
  if (p.frequencyPenalty != null) out.frequency_penalty = p.frequencyPenalty;
  if (p.presencePenalty != null) out.presence_penalty = p.presencePenalty;
  if (p.repetitionPenalty != null) out.repetition_penalty = p.repetitionPenalty;
  if (p.seed != null) out.seed = p.seed;
  if (p.n != null) out.n = p.n;
  if (p.logprobs != null) out.logprobs = p.logprobs;
  if (p.topLogprobs != null) out.top_logprobs = p.topLogprobs;
  if (p.logitBias) out.logit_bias = p.logitBias;
  if (p.responseFormat) out.response_format = responseFormatToOpenAI(p.responseFormat);
  if (p.parallelToolCalls != null) out.parallel_tool_calls = p.parallelToolCalls;
  if (p.serviceTier != null) out.service_tier = p.serviceTier;
  if (p.user != null) out.user = p.user;
  if (p.verbosity != null) out.verbosity = p.verbosity;
}

// --- upstream stream blocks -----------------------------------------------

/**
 * Block addressing of ONE upstream Chat stream. Chat streams have no block
 * indexes: the reasoning channel, the answer text and each upstream tool call
 * become one canonical block each, indexed in first-seen order (the shared index
 * namespace the assembler relies on). Native `reasoning_details` fragments are
 * assembled by their own index through completion and ride, in order and
 * verbatim, on the reasoning block's stop event (ARCH §2.5, §5.2).
 */
class ChatStreamBlocks {
  private next = 0;
  private reasoningBlock?: number;
  private textBlock?: number;
  private reasoningText = false;
  /** A reasoning field was seen: detail text is an alias of it from now on. */
  private fieldSeen = false;
  private details: Detail[] = [];
  private readonly tools = new Map<number, { block: number; started: boolean }>();

  /** Events for the reasoning channel of one delta (readable text and native details). */
  *reasoning(delta: Record<string, unknown>): Generator<StreamEvent> {
    const field = firstReasoningField(delta);
    if (field) this.fieldSeen = true;
    for (const fragment of detailsOf(delta[CHAT_DETAILS.FIELD])) {
      const legacy = legacySignedPart(fragment);
      if (legacy) yield* this.legacy(legacy);
      else {
        yield* this.openReasoning();
        mergeDetail(this.details, fragment);
      }
    }
    const native = detailsOf(delta[CHAT_DETAILS.FIELD]).filter(d => !legacySignedPart(d));
    const text = field || (this.fieldSeen ? "" : detailsText(native));
    if (!text) return;
    yield* this.openReasoning();
    this.reasoningText = true;
    yield { type: "reasoning_delta", text, index: this.reasoningBlock };
  }

  private *openReasoning(): Generator<StreamEvent> {
    if (this.reasoningBlock !== undefined) return;
    this.reasoningBlock = this.next++;
    yield { type: "reasoning_start", index: this.reasoningBlock };
  }

  /** The open reasoning block's stop event (native details as replay); the next
   * reasoning opens a new block. */
  private closeReasoning(meta: Partial<Extract<StreamEvent, { type: "reasoning_stop" }>> = {}): StreamEvent[] {
    if (this.reasoningBlock === undefined) return [];
    const stop: StreamEvent = { type: "reasoning_stop", index: this.reasoningBlock, ...meta,
      ...(this.details.length ? { replay: { kind: "chat_details" as const, details: this.details } } : {}) };
    this.reasoningBlock = undefined;
    this.reasoningText = false;
    this.details = [];
    return [stop];
  }

  /**
   * A pre-rewrite v1 envelope (chained Hydrogen upstream) keeps its old meaning
   * until card C13: it signs the reasoning streamed before it, or is a whole
   * block of its own when no text preceded it.
   */
  private *legacy(part: ReasoningPart): Generator<StreamEvent> {
    const meta = { origin: part.origin, id: part.itemId, redacted: part.redacted, signature: part.signature };
    if (this.reasoningText) { yield* this.closeReasoning(meta); return; }
    yield* this.closeReasoning();
    const index = this.next++;
    yield { type: "reasoning_start", index, ...meta };
    if (part.text) yield { type: "reasoning_delta", text: part.text, index };
    yield { type: "reasoning_stop", index, ...meta };
  }

  /** A fresh index for a block that arrives complete. */
  native(): number {
    return this.next++;
  }

  /** The answer-text block's index. */
  text(): number {
    this.textBlock ??= this.next++;
    return this.textBlock;
  }

  /** The block of an upstream tool index; `started` is true exactly once, on
   * the first fragment that names the call. */
  tool(upstreamIndex: number, names: boolean): { block: number; started: boolean } {
    let state = this.tools.get(upstreamIndex);
    if (!state) {
      state = { block: this.next++, started: false };
      this.tools.set(upstreamIndex, state);
    }
    const started = names && !state.started;
    if (started) state.started = true;
    return { block: state.block, started };
  }

  /** Stop events of every opened block, in block order, after a clean finish. */
  *close(): Generator<StreamEvent> {
    const stops: StreamEvent[] = this.closeReasoning();
    if (this.textBlock !== undefined) stops.push({ type: "text_stop", index: this.textBlock });
    for (const { block, started } of this.tools.values()) if (started) stops.push({ type: "tool_stop", index: block });
    yield* stops.sort((a, b) => (a as { index: number }).index - (b as { index: number }).index);
  }
}

/**
 * Canonical events of one Chat delta -- or of a whole buffered message, which is
 * one complete delta. Native reasoning fields come first, matching buffered
 * parsing, so an inline decoder does not mistake a literal tag in the answer for
 * a second thinking channel. A call without `index` (buffered bodies) is
 * addressed by its array position.
 */
function* deltaEvents(delta: Record<string, unknown>, blocks: ChatStreamBlocks): Generator<StreamEvent> {
  yield* blocks.reasoning(delta);
  // `content` is a string on every mainstream server, but SOME deltas carry
  // parts; preserving both shapes avoids silently dropping the answer.
  if (typeof delta.content === "string") {
    if (delta.content) yield { type: "text_delta", text: delta.content, index: blocks.text() };
  } else if (Array.isArray(delta.content)) {
    yield* contentPartEvents(coerceContentToParts(delta.content), blocks);
  }
  if (typeof delta.refusal === "string" && delta.refusal) yield { type: "text_delta", text: delta.refusal, index: blocks.text() };
  const toolCalls = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
  for (const [position, tc] of toolCalls.entries()) {
    if (!tc || typeof tc !== "object") continue;
    const call = tc as Record<string, unknown>;
    const fn = (call.function ?? {}) as Record<string, unknown>;
    const index = blocks.tool(typeof call.index === "number" ? call.index : position, Boolean(call.id || fn.name));
    if (index.started) yield { type: "tool_start", index: index.block, id: String(call.id ?? genId("call")), name: String(fn.name ?? ""), family: "openai_completion" };
    const args = typeof fn.arguments === "string" || fn.arguments == null ? fn.arguments : JSON.stringify(fn.arguments);
    if (args) yield { type: "tool_args_delta", index: index.block, delta: args };
  }
}

// --- request subclass ----------------------------------------------------

export class OpenAICompletionRequest extends WireRequest {
  readonly family = "openai_completion" as const;

  static parse(body: Record<string, unknown>, _version?: AnthropicVersion, opts?: ParseOptions): OpenAICompletionRequest {
    const rawMessages = Array.isArray(body.messages) ? body.messages : [];
    const systemChunks: string[] = [];
    const messages: Message[] = [];
    const runs = new CarrierRuns(opts?.carriers);

    for (const raw of rawMessages) {
      if (!raw || typeof raw !== "object") continue;
      const msg = raw as Record<string, unknown>;
      const role = String(msg.role);

      if (role === "system" || role === "developer") {
        const text =
          typeof msg.content === "string" ? msg.content : textOf(coerceContentToParts(msg.content));
        if (text) systemChunks.push(text);
        continue;
      }

      if (role === "tool") {
        const resultText =
          typeof msg.content === "string" ? msg.content : textOf(coerceContentToParts(msg.content));
        messages.push({
          role: "user",
          content: [{ type: "tool_result", toolUseId: String(msg.tool_call_id ?? ""), content: [{ type: "text", text: resultText }] }],
        });
        continue;
      }

      const name = typeof msg.name === "string" && msg.name ? msg.name : undefined;
      if (role === "assistant") {
        const content = coerceContentToParts(msg.content);
        const run = runs.open();
        // Hydrogen carriers are extracted before anything else and never reach
        // the model input, whether or not they will verify.
        const details = detailsOf(msg.reasoning_details);
        for (const detail of details) {
          if (isCarrierDetail(detail) && typeof detail.data === "string") runs.add(run, detail.data);
        }
        const native = details.filter(detail => !isCarrierDetail(detail));
        // Pre-rewrite v1 envelopes keep their old decoding until card C13
        // replaces them with the text-only legacy reader (ARCH §9.3).
        const legacy = parseChatReasoningDetails(native);
        if (legacy.some(isLegacySigned)) content.unshift(...legacy);
        else {
          // Providers disagree on the field name: DeepSeek says reasoning_content,
          // OpenRouter-style gateways say reasoning, some v4 gateways say
          // reasoning_text. Accept them all; a client's own detail entries give
          // readable text only, never replay, and never mask a plain field.
          const reasoning = readableReasoning({ ...msg, [CHAT_DETAILS.FIELD]: native });
          // Placement as before the rewrite: detail-carried reasoning leads,
          // a bare field follows the content it was a sibling of.
          if (reasoning) content.splice(native.length ? 0 : content.length, 0, { type: "reasoning", text: reasoning });
        }
        const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
        for (const tc of toolCalls) {
          if (!tc || typeof tc !== "object") continue;
          const call = tc as Record<string, unknown>;
          const fn = (call.function ?? {}) as Record<string, unknown>;
          content.push({ type: "tool_use", id: String(call.id ?? genId("call")), name: String(fn.name ?? ""), input: safeJsonParse(fn.arguments) });
        }
        messages.push({ role: "assistant", content, ...(name ? { name } : {}) });
        continue;
      }

      messages.push({ role: "user", content: coerceContentToParts(msg.content), ...(name ? { name } : {}) });
    }

    return new OpenAICompletionRequest({
      requestedService: String(body.model ?? ""),
      system: systemChunks.length ? systemChunks.join("\n\n") : undefined,
      // Reasoning is NOT stripped here: what a target may be sent back is the
      // egress family's rule, applied in render().
      messages: normalizeMessages(messages),
      tools: parseTools(body.tools),
      toolChoice: parseOpenAiToolChoice(body.tool_choice, "openai_completion", chatToolChoiceName),
      params: parseParams(body),
      stream: Boolean(body.stream),
    });
  }

  render(target: RenderTarget): Record<string, unknown> {
    assertToolFamily(this.tools, this.toolChoice, this.family);
    assertContentFamily(this.messages.flatMap(message => message.content), this.family);
    if (isAnthropicPrewarm(this)) throw new FormatConversionError("Anthropic cache prewarming cannot be represented by Chat Completions");
    const messages: Record<string, unknown>[] = [];
    if (this.system) messages.push({ role: "system", content: this.system });

    // Every turn's reasoning is rendered: projection (ARCH §4.2 steps 5 and 7)
    // already decided which reasoning reaches this target. The old stale-turn
    // filter is deliberately not applied -- it would erase owned thinking and
    // carried foreign thinking of tool-less turns, overriding D1 (§5.2, §4.3).
    for (const m of this.messages) {
      if (m.role === "system") { messages.push({ role: "system", content: textOf(m.content) }); continue; }
      if (m.role === "assistant") {
        const textParts = m.content.filter((p): p is TextPart => p.type === "text");
        // An Anthropic redacted_thinking block carries encrypted bytes and no
        // readable text. This wire has no field for it, and its opaque payload
        // must not be handed to another provider, so it is dropped rather than
        // replayed as an empty reasoning string.
        const reasoningParts = m.content.filter((p): p is ReasoningPart => p.type === "reasoning" && !isRedactedReasoning(p));
        const toolUses = m.content.filter((p): p is ToolUsePart => p.type === "tool_use");
        const entry: Record<string, unknown> = { role: "assistant", ...(m.name ? { name: m.name } : {}) };
        entry.content = textParts.length ? textParts.map((p) => p.text).join("") : null;
        if (reasoningParts.length) {
          // ONE field, the target provider's configured spelling (DeepSeek and
          // vLLM read `reasoning_content` -- DeepSeek's thinking-mode tool loop
          // REQUIRES it back -- OpenRouter reads `reasoning`); never several
          // at once (PLAN F4). Owned or carried alike: projection already
          // decided which reasoning reaches this target.
          const reasoning = reasoningParts.map((p) => p.text).join("");
          for (const field of reasoningFieldsFor(target)) entry[field] = reasoning;
          // Owned native details go back verbatim and in order; projection
          // stripped every foreign binding before this render.
          const details = reasoningParts.flatMap(p => p.binding?.replay?.kind === "chat_details" ? p.binding.replay.details : []);
          if (details.length) entry[CHAT_DETAILS.FIELD] = details;
        }
        if (toolUses.length) {
          entry.tool_calls = toolUses.map((tu) => ({
            id: tu.id,
            type: "function",
            function: { name: tu.name, arguments: toolArgumentsText(tu, "openai_completion") },
          }));
        }
        messages.push(entry);
        continue;
      }
      const toolResults = m.content.filter((p) => p.type === "tool_result");
      const others = m.content.filter((p) => p.type !== "tool_result");
      const resultImages: ContentPart[] = [];
      for (const tr of toolResults) {
        const r = tr as Extract<ContentPart, { type: "tool_result" }>;
        messages.push({ role: "tool", tool_call_id: r.toolUseId, content: textOf(r.content) });
        // The tool role is text-only on this wire; carry the result's images in
        // a follow-up user message instead of dropping them (screenshot loops).
        for (const part of r.content) if (part.type === "image") resultImages.push(part);
      }
      if (resultImages.length) {
        messages.push({ role: "user", content: openAiUserContent([{ type: "text", text: "(images returned by the tool results above)" }, ...resultImages]) });
      }
      if (others.length) messages.push({ role: "user", content: openAiUserContent(others), ...(m.name ? { name: m.name } : {}) });
    }

    const out: Record<string, unknown> = { model: target.upstreamModel, messages };
    renderToolList(out, this.tools, this.family, (t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.parameters, ...(t.strict != null ? { strict: t.strict } : {}) },
    }));
    if (this.toolChoice) out.tool_choice = writeOpenAiToolChoice(this.toolChoice, (name) => ({ type: "function", function: { name } }));
    const cap = target.providerMaxOutputTokens;
    const p = this.params;
    applyParams(out, p);
    const ceilingKey = /^(o[1-9](?:-|$)|gpt-5(?:[.-]|$))/i.test(target.upstreamModel)
      ? "max_completion_tokens" : p.completionTokenKey ?? "max_tokens";
    if (this.stream) {
      out.stream = true;
      out.stream_options = { include_usage: true };
    }
    if (p.anthropicEffort && p.thinking == null) out.reasoning_effort = p.anthropicEffort;
    if (p.thinking) {
      // Reasoning shares the client ceiling; the policy only clamps it to the
      // provider cap, never grows it to make room for reasoning.
      const tf = ThinkingPolicy.openai(p.thinking, p.maxTokens, cap);
      out.reasoning_effort = p.anthropicEffort ?? tf.effort;
      if (tf.maxTokens != null) out[ceilingKey] = tf.maxTokens;
    } else {
      const maxTokens = capMaxTokens(p.maxTokens, cap);
      if (maxTokens != null) out[ceilingKey] = maxTokens;
    }
    applyNonCanonical(out, p, this.family);
    return out;
  }
}

// --- response subclass ---------------------------------------------------

export class OpenAICompletionResponse extends Response {
  readonly family = "openai_completion" as const;

  static parse(body: Record<string, unknown>): OpenAICompletionResponse {
    const choices = Array.isArray(body.choices) ? body.choices : [];
    const choice = (choices[0] ?? {}) as Record<string, unknown>;
    const message = (choice.message ?? {}) as Record<string, unknown>;

    // The buffered body is one complete delta: the same events as a stream,
    // assembled by the shared collector, so native replay rides on the same
    // block-closing events (manager ruling 1; the tool argument bytes are kept
    // by the collector exactly as for streams).
    const blocks = new ChatStreamBlocks();
    const { data } = collectEvents([
      { type: "start", id: String(body.id ?? genId("chatcmpl")), model: String(body.model ?? ""), created: numOrUndef(body.created) ?? nowSeconds() },
      ...(choice.logprobs && typeof choice.logprobs === "object" ? [{ type: "logprobs" as const, value: choice.logprobs as Record<string, unknown> }] : []),
      ...deltaEvents(message, blocks),
      ...blocks.close(),
      { type: "finish", stopReason: finishReasonToStop(choice.finish_reason as string | null),
        usage: parseOpenAiUsage((body.usage ?? {}) as Record<string, unknown>, OPENAI_COMPLETION_USAGE_KEYS) },
    ]);
    return new OpenAICompletionResponse(data);
  }

  renderSelf(model: string, opts?: RenderOptions): Record<string, unknown> {
    assertContentFamily(this.content, this.family);
    const text = this.text();
    // Visible reasoning is text; opaque blocks travel in client replay metadata.
    const reasoningParts = this.content.filter((p) => p.type === "reasoning" && !isRedactedReasoning(p));
    const toolUses = this.content.filter((p): p is ToolUsePart => p.type === "tool_use");
    const message: Record<string, unknown> = { role: "assistant", content: text || null };
    if (opts?.sealer) {
      // Sealed records for every kind, even tool-only or content:null messages;
      // the producer's own detail array is never echoed (ARCH §5.2, §6.2).
      const carriers = sealContent(this.content, opts.sealer);
      if (carriers.length) message[CHAT_DETAILS.FIELD] = carriers.map(carrierDetail);
    } else {
      // Pre-rewrite v1 client replay; card C13 removes this branch.
      const signed = this.content.filter((p): p is ReasoningPart => p.type === "reasoning");
      if (signed.some(p => p.signature || p.redacted)) message.reasoning_details = chatReasoningDetails(signed);
    }
    if (reasoningParts.length) {
      const reasoning = reasoningParts.map((p) => (p as { text: string }).text).join("");
      // BOTH dialect spellings by default, so a DeepSeek-convention client sees
      // the reasoning AND replays it — its absence is what broke the next turn
      // against an Anthropic-family upstream (4028: thinking must be passed
      // back), because the client had nothing to send.
      //
      // A service that names one spelling gets exactly that one and not the
      // other: a client strict about its own dialect can reject the extra key,
      // and one that reads both would count the thinking twice.
      const fmt = opts?.thinkingFormat;
      if (fmt !== "reasoning_content") message.reasoning = reasoning;
      if (fmt !== "reasoning") message.reasoning_content = reasoning;
    }
    if (toolUses.length) {
      message.tool_calls = toolUses.map((tu) => ({
        id: tu.id,
        type: "function",
        function: { name: tu.name, arguments: toolArgumentsText(tu, "openai_completion") },
      }));
    }
    return {
      id: this.id,
      object: "chat.completion",
      created: this.created,
      model,
      choices: [{ index: 0, message, logprobs: this.logprobs ?? null, finish_reason: stopToFinishReason(this.stopReason) }],
      usage: renderOpenAiUsage(this.usage, OPENAI_COMPLETION_USAGE_KEYS),
    };
  }

  static async *parseStream(readable: AsyncIterable<Buffer | string>): AsyncGenerator<StreamEvent> {
    let started = false;
    let terminated = false; // saw [DONE] or a finish_reason
    let stopReason: StopReason = null;
    let usage: ResponseData["usage"] | undefined;
    const blocks = new ChatStreamBlocks();

    for await (const frame of parseSSE(readable)) {
      if (frame.data.trim() === "[DONE]") {
        terminated = true;
        break;
      }
      const chunk = frameData(frame);
      if (!chunk) continue;
      if (chunk.error != null || frame.event === "error") {
        yield providerErrorEvent(chunk.error ?? chunk, usage);
        return;
      }

      if (!started) {
        started = true;
        yield {
          type: "start",
          id: String(chunk.id ?? genId("chatcmpl")),
          model: String(chunk.model ?? ""),
          created: typeof chunk.created === "number" ? chunk.created : nowSeconds(),
        };
      }

      const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
      const choice = (choices[0] ?? {}) as Record<string, unknown>;
      const delta = (choice.delta ?? {}) as Record<string, unknown>;
      if (choice.logprobs && typeof choice.logprobs === "object") yield { type: "logprobs", value: choice.logprobs as Record<string, unknown> };

      yield* deltaEvents(delta, blocks);

      if (choice.finish_reason === "error") {
        yield providerErrorEvent(choice.error ?? chunk.error ?? { message: "Upstream terminated generation with finish_reason:error" }, usage);
        return;
      }
      if (choice.finish_reason) {
        stopReason = finishReasonToStop(choice.finish_reason as string);
        terminated = true;
      }
      if (chunk.usage && typeof chunk.usage === "object") {
        const u = chunk.usage as Record<string, unknown>;
        const cd = (u.completion_tokens_details ?? {}) as Record<string, unknown>;
        const cached = openAiCachedTokens(u);
        const prompt = numOrUndef(u.prompt_tokens);
        const completion = numOrUndef(u.completion_tokens);
        const total = numOrUndef(u.total_tokens);
        const reasoning = numOrUndef(cd.reasoning_tokens);
        if (prompt == null && completion == null && total == null && cached == null && reasoning == null) continue;
        usage = {
          ...usage,
          promptTokens: prompt ?? usage?.promptTokens ?? 0,
          completionTokens: completion ?? usage?.completionTokens ?? 0,
          totalTokens: total ?? (prompt == null && completion == null && usage ? usage.totalTokens :
            (prompt ?? usage?.promptTokens ?? 0) + (completion ?? usage?.completionTokens ?? 0)),
          ...(cached != null ? { cachedInputTokens: cached } : {}),
          ...(numOrUndef(cd.reasoning_tokens) != null ? { reasoningTokens: num(cd.reasoning_tokens) } : {}),
        };
        yield { type: "usage", usage };
      }
    }

    if (terminated) yield* blocks.close();
    // No terminal event (no [DONE], no finish_reason) means the upstream stream
    // was cut short. That includes a stream that never produced a single usable
    // chunk: a 200 carrying an unparsable or empty body is a failed attempt to
    // retry, not a successful empty answer.
    yield { type: "finish", stopReason, usage, incomplete: !terminated };
  }

  static async *serializeStream(events: AsyncGenerator<StreamEvent>, ctx: StreamContext): AsyncGenerator<string> {
    let id = genId("chatcmpl");
    let created = nowSeconds();
    const model = ctx.model;
    let reasoningPart: ReasoningPart | undefined;
    let reasoningIndex = 0;
    const toolOrdinals = new ToolOrdinals();
    // Sealing needs both the generation's accumulator and its writer; without
    // them the stream renders exactly as before (no private bytes).
    const seal = sealingOf(ctx);
    const blocks = seal?.blocks;
    const sealer = seal?.sealer;

    const chunk = (payload: Record<string, unknown>): string =>
      `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, ...payload })}\n\n`;
    /** One appended `reasoning_details` delta of carrier entries, with detail
     * indexes increasing across the stream, independent of tool indexes. */
    const carriers = (values: readonly string[]): string[] => values.length
      ? [chunk({ choices: [{ index: 0, delta: { [CHAT_DETAILS.FIELD]: values.map(v => carrierDetail(v, reasoningIndex++)) }, finish_reason: null }] })]
      : [];

    for await (const ev of events) {
      assertStreamFamily(ev, "openai_completion");
      const sealed = blocks && sealer ? blocks.accept(ev).flatMap(block => sealer.closeBlock(block.part, block.binding)) : [];
      switch (ev.type) {
        case "start":
          id = ev.id || id;
          created = ev.created || created;
          yield chunk({ choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] });
          break;
        case "logprobs":
          yield chunk({ choices: [{ index: 0, delta: {}, logprobs: ev.value, finish_reason: null }] });
          break;
        case "text_delta":
          yield chunk({ choices: [{ index: 0, delta: { content: ev.text }, finish_reason: null }] });
          break;
        case "reasoning_start":
          reasoningPart = { type: "reasoning", text: "", origin: ev.origin, itemId: ev.id, signature: ev.signature, redacted: ev.redacted };
          break;
        case "reasoning_stop": {
          if (sealer) break;
          // Pre-rewrite v1 client replay; card C13 removes it.
          const p: ReasoningPart = { ...reasoningPart, type: "reasoning", text: reasoningPart?.text ?? "", origin: ev.origin ?? reasoningPart?.origin, signature: ev.signature ?? reasoningPart?.signature, itemId: ev.id ?? reasoningPart?.itemId, redacted: ev.redacted ?? reasoningPart?.redacted };
          if (p.text || p.signature || p.redacted) {
            const detail = chatReasoningDetails([p])[0] as Record<string, unknown>;
            yield chunk({ choices: [{ index: 0, delta: { reasoning_details: [{ ...detail, index: reasoningIndex++ }] }, finish_reason: null }] });
          }
          reasoningPart = undefined;
          break;
        }
        case "reasoning_delta": {
          if (reasoningPart) reasoningPart.text += ev.text;
          // Both dialect spellings unless the service named one (see renderSelf).
          const delta: Record<string, unknown> = {};
          if (ctx.thinkingFormat !== "reasoning_content") delta.reasoning = ev.text;
          if (ctx.thinkingFormat !== "reasoning") delta.reasoning_content = ev.text;
          yield chunk({ choices: [{ index: 0, delta, finish_reason: null }] });
          break;
        }
        case "tool_start":
          yield chunk({
            choices: [{ index: 0, delta: { tool_calls: [{ index: toolOrdinals.of(ev.index), id: ev.id, type: "function", function: { name: ev.name, arguments: "" } }] }, finish_reason: null }],
          });
          break;
        case "tool_args_delta":
          yield chunk({
            choices: [{ index: 0, delta: { tool_calls: [{ index: toolOrdinals.of(ev.index), function: { arguments: ev.delta } }] }, finish_reason: null }],
          });
          break;
        case "tool_stop":
          break;
        case "finish":
          // A truncated upstream must not be dressed up as a finished answer.
          // Emitting finish_reason + [DONE] here would leave the client unable
          // to tell a complete response from a cut-off one; relay() aborts the
          // connection instead, which every HTTP client surfaces as an error.
          if (ev.incomplete || ev.error) return;
          // Late records, then the end record, before finish_reason (ARCH §6.3).
          yield* carriers(sealed);
          if (blocks && sealer) yield* carriers(sealer.finish(blocks.retainedOrdinals()));
          yield chunk({ choices: [{ index: 0, delta: {}, finish_reason: stopToFinishReason(ev.stopReason) }] });
          if (ev.usage) {
            yield chunk({ choices: [], usage: renderOpenAiUsage(ev.usage, OPENAI_COMPLETION_USAGE_KEYS) });
          }
          yield "data: [DONE]\n\n";
          break;
      }
      if (ev.type !== "finish") yield* carriers(sealed);
    }
  }
}

registerFormat("openai_completion", { request: OpenAICompletionRequest, response: OpenAICompletionResponse });

export { finishReasonToStop, stopToFinishReason };
