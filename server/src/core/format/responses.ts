import { providerErrorEvent } from "../upstream/providerError";
import { parsedMessages, type ParseOptions, type RenderTarget } from "../ir/request";
import type { PartReplay, ResponsesReplayItemKind } from "../ir/producer";
import { Response, type RenderOptions } from "../ir/response";
import {
  CarrierRuns,
  isRedactedReasoning,
  stampedBinding,
  stripStaleReasoning,
  textOf,
  toolArgumentsText,
  type ContentPart,
  type ToolUsePart,
  type ServerToolResultPart,
  type FileSource,
  type ImagePart,
  type Message,
  type TextPart,
  type Tool,
} from "../ir/content";
import { asEffortLevel, type GenerationParams, type ResponseFormat, type ThinkingLevel } from "../ir/params";
import { ThinkingPolicy } from "../ir/thinking";
import { collectEvents, frameData, parseSSE, sealingOf, type StreamContext, type StreamEvent } from "../ir/stream";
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
  imageUrlOf,
  num,
  numOrUndef,
  OPENAI_RESPONSES_USAGE_KEYS,
  openAiCachedTokens,
  parseDataUrl,
  parseOpenAiToolChoice,
  parseOpenAiUsage,
  renderOpenAiUsage,
  renderToolList,
  safeJsonParse,
  strOrUndef,
  writeOpenAiToolChoice,
} from "./wire";
import { isAnthropicPrewarm, type AnthropicVersion } from "./anthropicVersion";
import { isEnvelopeValue } from "../envelope/recognize";
import type { ClientReplaySealer } from "../envelope/types";
import type { Usage } from "../ir/usage";
import { decodeReasoning, encodeReasoning, encodeRedacted } from "./reasoningBridge";
import { FormatConversionError } from "./errors";
import { registerFormat } from "./registry";
import { WireRequest } from "./base";

/**
 * OpenAI Responses API (/v1/responses), both directions: clients (Codex CLI,
 * newer OpenAI SDK apps) speak it to the proxy, and "openai_responses" providers
 * are called with it upstream.
 */

// --- content -------------------------------------------------------------

function parseSearchCall(item: Record<string, unknown>): ServerToolResultPart {
  const action = (item.action ?? {}) as Record<string, unknown>;
  return { type: "server_tool_result", family: "openai_responses", id: String(item.id ?? genId("ws")), name: "web_search",
    input: action, blockType: "web_search_call", content: Array.isArray(action.sources) ? action.sources : [],
    ...(item.status === "failed" ? { errorCode: "unavailable" } : {}),
    ...(item.status === "in_progress" || item.status === "searching" ? { notExecuted: true } : {}) };
}
function renderSearchCall(p: ServerToolResultPart): Record<string, unknown> {
  const action = (p.input ?? {}) as Record<string, unknown>;
  return { id: p.id, type: "web_search_call", status: p.notExecuted ? "in_progress" : p.errorCode !== undefined ? "failed" : "completed",
    action: { type: "search", ...action, ...(p.content.length ? { sources: p.content.filter((entry): entry is { url: string } => entry !== null && typeof entry === "object" && typeof (entry as { url?: unknown }).url === "string").map(entry => ({ ...entry, type: "url" })) } : {}) } };
}

function contentToParts(content: unknown): ContentPart[] {
  if (content == null) return [];
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
  if (!Array.isArray(content)) return [];
  const parts: ContentPart[] = [];
  for (const raw of content) {
    if (!raw || typeof raw !== "object") continue;
    const part = raw as Record<string, unknown>;
    switch (part.type) {
      case "input_text":
      case "output_text":
      case "text":
        parts.push({ type: "text", text: String(part.text ?? "") });
        break;
      case "input_image": {
        const img = part.image_url;
        const url = typeof img === "string" ? img : String((img as Record<string, unknown>)?.url ?? "");
        if (url) parts.push({ type: "image", source: parseDataUrl(url), ...(part.detail === "auto" || part.detail === "low" || part.detail === "high" ? { detail: part.detail } : {}) });
        break;
      }
      case "input_file": {
        const name = part.filename != null ? String(part.filename) : undefined;
        if (typeof part.file_url === "string" && part.file_url) {
          parts.push({ type: "file", source: { kind: "url", url: part.file_url }, name });
        } else if (typeof part.file_data === "string" && part.file_data) {
          const d = part.file_data;
          const src = d.startsWith("data:") ? parseDataUrl(d) : { kind: "base64" as const, mediaType: "application/pdf", data: d };
          parts.push({ type: "file", source: src.kind === "url" ? src : { kind: "base64", mediaType: src.mediaType, data: src.data }, name });
        } else if (typeof part.file_id === "string" && part.file_id) {
          // A handle into this API's own file storage. Kept so a Responses ->
          // Responses hop restores it verbatim; another family cannot resolve
          // it and now says so instead of dropping the attachment.
          parts.push({ type: "file", source: { kind: "file_id", id: part.file_id, family: "openai_responses" }, name });
        }
        break;
      }
      case "refusal":
        if (part.refusal) parts.push({ type: "text", text: String(part.refusal) });
        break;
    }
  }
  return parts;
}

/**
 * A canonical file source as this wire's `input_file` fields. Responses is the
 * one family that expresses all three shapes -- inline bytes, a remote URL, and
 * its own `file_id` -- so only a foreign file id is unrepresentable here.
 */
function inputFileRef(source: FileSource): Record<string, unknown> {
  switch (source.kind) {
    case "base64":
      return { file_data: `data:${source.mediaType};base64,${source.data}` };
    case "url":
      return { file_url: source.url };
    case "file_id":
      assertOwnFileId(source, "openai_responses", "OpenAI Responses");
      return { file_id: source.id };
  }
}

/** function_call_output "output": a string, or an array of text parts. */
function outputText(output: unknown): string {
  if (typeof output === "string") return output;
  return textOf(contentToParts(output));
}

/**
 * Canonical content of a `function_call_output`.
 *
 * This wire allows images inside a tool result (`input_image`), so dropping all
 * but the text lost screenshots a client sent back with a tool call. Files stay
 * out of the canonical tool-result shape (it carries text and images only); the
 * renderer re-attaches result images separately for text-only wires.
 */
function outputParts(output: unknown): Array<TextPart | ImagePart> {
  const kept = contentToParts(output).filter((p): p is TextPart | ImagePart => p.type === "text" || p.type === "image");
  return kept.length ? kept : [{ type: "text", text: outputText(output) }];
}

// --- tools ---------------------------------------------------------------

function parseTools(raw: unknown): Tool[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const tools: Tool[] = [];
  for (const t of raw) {
    if (!t || typeof t !== "object") continue;
    const tool = t as Record<string, unknown>;
    // Responses tools are flattened (no nested "function" object).
    if (tool.type !== "function" || !tool.name) {
      // Built-in tools (web_search, file_search, code_interpreter, mcp, ...):
      // keep verbatim for same-family replay instead of dropping them.
      if (tool.type) tools.push({ name: String(tool.name ?? tool.type), parameters: {}, raw: { family: "openai_responses", value: tool } });
      continue;
    }
    tools.push({
      name: String(tool.name),
      description: tool.description ? String(tool.description) : undefined,
      parameters: (tool.parameters as Record<string, unknown>) ?? { type: "object", properties: {} },
      ...(typeof tool.strict === "boolean" ? { strict: tool.strict } : {}),
    });
  }
  return tools.length ? tools : undefined;
}

function responsesToolChoiceName(choice: Record<string, unknown>): string | undefined {
  return choice.type === "function" && choice.name ? String(choice.name) : undefined;
}

// --- response_format (text.format) ---------------------------------------

function parseResponseFormat(text: unknown): ResponseFormat | undefined {
  if (!text || typeof text !== "object") return undefined;
  const fmt = (text as Record<string, unknown>).format;
  if (!fmt || typeof fmt !== "object") return undefined;
  const f = fmt as Record<string, unknown>;
  if (f.type === "text") return { type: "text" };
  if (f.type === "json_object") return { type: "json_object" };
  if (f.type === "json_schema") {
    return {
      type: "json_schema",
      name: f.name ? String(f.name) : undefined,
      schema: (f.schema as Record<string, unknown>) ?? {},
      strict: typeof f.strict === "boolean" ? f.strict : undefined,
    };
  }
  return undefined;
}

function responseFormatToResponses(rf: ResponseFormat): unknown {
  if (rf.type === "json_schema") {
    return { format: { type: "json_schema", name: rf.name ?? "schema", schema: rf.schema, ...(rf.strict != null ? { strict: rf.strict } : {}) } };
  }
  return { format: { type: rf.type } };
}

// --- thinking / params ---------------------------------------------------

function parseThinking(raw: unknown): ThinkingLevel | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const effort = (raw as Record<string, unknown>).effort;
  if (effort === "none" || effort === "disabled") return "disabled";
  return asEffortLevel(effort);
}

/** Every key this format models itself — parsed above, or emitted by `render`. */
const OWNED = new Set([
  "model",
  "input",
  "instructions",
  "stream",
  "store",
  "tools",
  "tool_choice",
  "temperature",
  "top_p",
  "max_output_tokens",
  "reasoning",
  "text",
  "parallel_tool_calls",
  "service_tier",
  "user",
]);

/**
 * Fields that name state living on the provider's side, which this proxy does
 * not have and must never pretend to.
 *
 * Provider egress is stateless (`store: false`). Hydrogen owns response IDs, so an
 * id a client holds is Hydrogen's invention -- the upstream has never seen it.
 * Relaying one asks the provider to continue a conversation that does not exist
 * there; at best it errors, at worst it answers against the wrong context.
 * `background` is here for the same reason in a different shape: it makes the
 * provider return a queued placeholder instead of an answer.
 *
 * The Responses controller resolves state locally before entering the format
 * layer. Strip these fields here as well so internal calls and passthrough can
 * never delegate Hydrogen-owned history or background jobs to the provider.
 */
const PROVIDER_STATE = new Set(["previous_response_id", "conversation", "background", "prompt"]);

const RESERVED = new Set([...OWNED, ...PROVIDER_STATE]);

function parseParams(body: Record<string, unknown>): GenerationParams {
  const params: GenerationParams = {};
  if (numOrUndef(body.temperature) != null) params.temperature = numOrUndef(body.temperature);
  if (numOrUndef(body.top_p) != null) params.topP = numOrUndef(body.top_p);
  if (numOrUndef(body.max_output_tokens) != null) params.maxTokens = numOrUndef(body.max_output_tokens);
  if (body.reasoning && typeof body.reasoning === "object" && !Array.isArray(body.reasoning)) params.responsesReasoning = { ...body.reasoning as Record<string, unknown> };
  if (body.text && typeof body.text === "object" && !Array.isArray(body.text)) {
    params.responsesText = { ...body.text as Record<string, unknown> };
    const verbosity = params.responsesText.verbosity;
    if (verbosity === "low" || verbosity === "medium" || verbosity === "high") params.verbosity = verbosity;
  }
  const thinking = parseThinking(body.reasoning);
  if (thinking) params.thinking = thinking;
  const rf = parseResponseFormat(body.text);
  if (rf) params.responseFormat = rf;
  if (boolOrUndef(body.parallel_tool_calls) != null) params.parallelToolCalls = boolOrUndef(body.parallel_tool_calls);
  if (strOrUndef(body.service_tier) != null) params.serviceTier = strOrUndef(body.service_tier);
  if (strOrUndef(body.user) != null) params.user = strOrUndef(body.user);
  if (body.prompt_cache_key != null || body.prompt_cache_options != null) params.cacheHint = true;
  const passthrough = collectPassthrough(body, RESERVED, "openai_responses");
  if (passthrough) params.passthrough = passthrough;
  return params;
}

/** The reasoning text a "reasoning" item carries. The raw chain of thought
 * rides in `content` as `reasoning_text` parts (open-weight and compatible
 * servers), a summary in `summary` as `summary_text`; prefer the raw text. */
function reasoningItemText(item: Record<string, unknown>): string {
  const joinTexts = (list: unknown, type: string): string =>
    (Array.isArray(list) ? list : [])
      .map((s) => {
        if (!s || typeof s !== "object") return "";
        const part = s as Record<string, unknown>;
        return part.type === type ? String(part.text ?? "") : "";
      })
      .filter(Boolean)
      .join("\n");
  return joinTexts(item.content, "reasoning_text") || joinTexts(item.summary, "summary_text");
}

// --- upstream output items -> canonical events -----------------------------

/** Wire names of this protocol's replay-relevant fields (ARCH §5.3, §6.2). */
const RESPONSES_WIRE = Object.freeze({
  /** Request field and value asking a store:false upstream for reasoning bytes. */
  INCLUDE: "include",
  ENCRYPTED_REASONING: "reasoning.encrypted_content",
  ITEM: Object.freeze({ REASONING: "reasoning", MESSAGE: "message", FUNCTION_CALL: "function_call", WEB_SEARCH: "web_search_call" }),
  /** Readable content parts of an assistant message item; a refusal keeps its text in `refusal`. */
  MESSAGE_TEXT_TYPES: Object.freeze(["output_text", "text", "refusal"]),
  REFUSAL: "refusal",
  /** Public item id prefixes Hydrogen issues to clients (short handles, ARCH §6.5). */
  PUBLIC_ID: Object.freeze({ REASONING: "rs", MESSAGE: "msg", CALL: "call" }),
  /** Item lookup keys: kind plus upstream item id, or kind plus output index. */
  KEY_BY_ID: "#",
  KEY_BY_INDEX: "@",
});

type Json = Record<string, unknown>;

const isJson = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

/** A native list of objects kept verbatim (reasoning `summary` / `content`), or none. */
function objectList(value: unknown): Json[] | undefined {
  return Array.isArray(value) ? value.filter(isJson) : undefined;
}

/** The readable text of one message content part, or "" for another part type. */
function messagePartText(part: Json): string {
  if (!RESPONSES_WIRE.MESSAGE_TEXT_TYPES.includes(String(part.type))) return "";
  const text = part.type === RESPONSES_WIRE.REFUSAL ? part.refusal : part.text;
  return typeof text === "string" ? text : "";
}

/** One upstream output item while it streams: its kind, its provisional group
 * key (one per item, first-seen order) and the canonical blocks it opened. */
interface OutputItem {
  readonly kind: string;
  readonly group: number;
  itemId?: string;
  /** The item's canonical block (all text of a message is one block). */
  block?: number;
  /** Readable reasoning already streamed as deltas. */
  streamedText: boolean;
  /** Function-call argument text already streamed. */
  args: string;
  /** Message content index -> the text streamed for that content part. */
  readonly texts: Map<number, string>;
  done: boolean;
}

/**
 * Block addressing of ONE upstream Responses output (buffered body or stream).
 * Every output item is one canonical block (all output text of one message id
 * together), indexed in first-seen order (the shared index namespace of the
 * assembler). Native replay rides on the block-closing event (ARCH §2.5): one
 * `responses_item` per item, whose provisional group key is the item's
 * first-seen number (bound, it becomes the canonical ordinal of the group's
 * first member). An item is finished once: the terminal snapshot never
 * repeats an item already done.
 */
class OutputItemBlocks {
  private next = 0;
  private groups = 0;
  private readonly items = new Map<string, OutputItem>();
  private currentReasoning?: OutputItem;
  sawToolCall = false;

  /** Lookup keys of an item addressed by id and/or output index. A missing
   * index means output 0 only when no id is given either. */
  private keys(kind: string, id: unknown, outputIndex: unknown): string[] {
    const W = RESPONSES_WIRE;
    const itemId = typeof id === "string" && id ? id : undefined;
    const index = typeof outputIndex === "number" ? outputIndex : itemId ? undefined : 0;
    return [...(itemId !== undefined ? [kind + W.KEY_BY_ID + itemId] : []), ...(index !== undefined ? [kind + W.KEY_BY_INDEX + index] : [])];
  }

  private find(kind: string, id: unknown, outputIndex: unknown): OutputItem | undefined {
    return this.keys(kind, id, outputIndex).map(key => this.items.get(key)).find(item => item !== undefined);
  }

  /** The item an event addresses; created on first sight. */
  private item(kind: string, id: unknown, outputIndex: unknown): OutputItem {
    const item: OutputItem = this.find(kind, id, outputIndex) ??
      { kind, group: this.groups++, streamedText: false, args: "", texts: new Map(), done: false };
    for (const key of this.keys(kind, id, outputIndex)) this.items.set(key, item);
    if (typeof id === "string" && id) item.itemId ??= id;
    return item;
  }

  private replay(item: OutputItem, fields: Partial<Extract<PartReplay, { kind: "responses_item" }>> = {}): PartReplay {
    return { kind: "responses_item", itemKind: item.kind as ResponsesReplayItemKind, group: item.group,
      ...(item.itemId ? { itemId: item.itemId } : {}), ...fields };
  }

  /** An item announced by `response.output_item.added`. */
  *added(raw: Json, outputIndex: unknown): Generator<StreamEvent> {
    const W = RESPONSES_WIRE.ITEM;
    if (raw.type === W.REASONING) yield* this.reasoningStart(this.item(W.REASONING, raw.id, outputIndex));
    else if (raw.type === W.FUNCTION_CALL) yield* this.toolStart(this.item(W.FUNCTION_CALL, raw.id, outputIndex), raw);
    else if (raw.type === W.MESSAGE) this.item(W.MESSAGE, raw.id, outputIndex);
  }

  private *reasoningStart(item: OutputItem): Generator<StreamEvent> {
    this.currentReasoning = item;
    if (item.block !== undefined) return;
    item.block = this.next++;
    yield { type: "reasoning_start", index: item.block, origin: "openai_responses", ...(item.itemId ? { id: item.itemId } : {}) };
  }

  /** A summary or raw reasoning text delta; an event without an address
   * continues the current reasoning item. */
  *reasoningDelta(data: Json): Generator<StreamEvent> {
    const W = RESPONSES_WIRE.ITEM;
    const item = data.item_id == null && data.output_index == null && this.currentReasoning
      ? this.currentReasoning : this.item(W.REASONING, data.item_id, data.output_index);
    yield* this.reasoningStart(item);
    if (typeof data.delta !== "string" || !data.delta) return;
    item.streamedText = true;
    yield { type: "reasoning_delta", text: data.delta, index: item.block };
  }

  /**
   * Text of one message content part. A snapshot cannot revise bytes already
   * streamed: only its unseen suffix is appended, when it agrees with the
   * emitted prefix (some compatible gateways put the answer only in snapshots).
   */
  *text(data: Json, text: unknown, snapshot: boolean): Generator<StreamEvent> {
    if (typeof text !== "string" || !text) return;
    const item = this.item(RESPONSES_WIRE.ITEM.MESSAGE, data.item_id, data.output_index);
    const contentIndex = num(data.content_index);
    const previous = item.texts.get(contentIndex) ?? "";
    const delta = snapshot ? (text.startsWith(previous) ? text.slice(previous.length) : "") : text;
    if (!delta) return;
    item.texts.set(contentIndex, previous + delta);
    item.block ??= this.next++;
    yield { type: "text_delta", text: delta, index: item.block };
  }

  private *toolStart(item: OutputItem, raw: Json): Generator<StreamEvent> {
    this.sawToolCall = true;
    if (item.block !== undefined) return;
    item.block = this.next++;
    yield { type: "tool_start", index: item.block, id: String(raw.call_id ?? raw.id ?? genId(RESPONSES_WIRE.PUBLIC_ID.CALL)), name: String(raw.name ?? ""), family: "openai_responses" };
  }

  *toolArgs(data: Json): Generator<StreamEvent> {
    const item = this.find(RESPONSES_WIRE.ITEM.FUNCTION_CALL, data.item_id, data.output_index);
    if (item?.block === undefined || typeof data.delta !== "string" || !data.delta) return;
    item.args += data.delta;
    yield { type: "tool_args_delta", index: item.block, delta: data.delta };
  }

  /** A complete item (`output_item.done`, a buffered body or the terminal
   * snapshot): fill what the deltas missed, then close its blocks with replay. */
  *finish(raw: Json, outputIndex: unknown): Generator<StreamEvent> {
    const W = RESPONSES_WIRE.ITEM;
    if (!(Object.values(W) as string[]).includes(String(raw.type))) return;
    const item = this.item(String(raw.type), raw.id, outputIndex);
    if (item.done) return;
    if (raw.type === W.MESSAGE) yield* this.finishMessage(item, raw, outputIndex);
    else if (raw.type === W.REASONING) yield* this.finishReasoning(item, raw);
    else if (raw.type === W.FUNCTION_CALL) yield* this.finishTool(item, raw);
    else {
      const p = parseSearchCall(raw);
      yield { type: "server_tool_start", family: p.family, id: p.id, name: p.name, input: p.input };
      yield { type: "server_tool_result", family: p.family, id: p.id, name: p.name, blockType: p.blockType, content: p.content, errorCode: p.errorCode, notExecuted: p.notExecuted };
    }
    item.done = true;
  }

  /** A message's text block closes with its item; a message without an
   * upstream id has nothing to restore and carries no replay. */
  private *finishMessage(item: OutputItem, raw: Json, outputIndex: unknown): Generator<StreamEvent> {
    for (const [contentIndex, part] of (Array.isArray(raw.content) ? raw.content : []).entries()) {
      if (isJson(part)) yield* this.text({ item_id: raw.id, output_index: outputIndex, content_index: contentIndex }, messagePartText(part), true);
    }
    if (item.block !== undefined) yield { type: "text_stop", index: item.block, ...(item.itemId ? { replay: this.replay(item) } : {}) };
  }

  /**
   * Native reasoning as supplied: item id, ordered `summary` / `content` and
   * encrypted bytes, kept only when the item has something to replay (an
   * id-only empty item would make a store:false upstream look the id up). A
   * pre-rewrite v1 Hydrogen envelope keeps its old meaning until card C13.
   */
  private *finishReasoning(item: OutputItem, raw: Json): Generator<StreamEvent> {
    yield* this.reasoningStart(item);
    const text = item.streamedText ? "" : reasoningItemText(raw);
    if (text) yield { type: "reasoning_delta", text, index: item.block };
    const encrypted = typeof raw.encrypted_content === "string" && raw.encrypted_content ? raw.encrypted_content : undefined;
    const legacy = encrypted ? decodeReasoning(encrypted) : null;
    const summary = objectList(raw.summary);
    const content = objectList(raw.content);
    const replay = !legacy && (item.streamedText || text || encrypted) ? this.replay(item, {
      ...(encrypted !== undefined ? { encryptedContent: encrypted } : {}),
      ...(summary ? { summary } : {}), ...(content ? { content } : {}),
    }) : undefined;
    yield { type: "reasoning_stop", index: item.block, origin: legacy?.origin ?? "openai_responses", id: legacy?.itemId ?? item.itemId,
      signature: legacy?.signature ?? encrypted, redacted: legacy?.redacted, ...(replay ? { replay } : {}) };
    if (this.currentReasoning === item) this.currentReasoning = undefined;
  }

  /** The function item id is bound separately from the public `call_id`. */
  private *finishTool(item: OutputItem, raw: Json): Generator<StreamEvent> {
    yield* this.toolStart(item, raw);
    const args = typeof raw.arguments === "string" ? raw.arguments : "";
    if (args.startsWith(item.args) && args.length > item.args.length) {
      yield { type: "tool_args_delta", index: item.block!, delta: args.slice(item.args.length) };
      item.args = args;
    }
    yield { type: "tool_stop", index: item.block!, ...(item.itemId ? { replay: this.replay(item) } : {}) };
  }
}

// --- upstream request items from replay ------------------------------------

type ItemReplay = Extract<PartReplay, { kind: "responses_item" }>;

/** The part's owned Responses replay of item kind `kind`, if any. Projection
 * removed every foreign binding before render, so a bound replay is owned. */
function itemReplay(part: ContentPart, kind: string): ItemReplay | undefined {
  const replay = "binding" in part ? part.binding?.replay : undefined;
  return replay?.kind === "responses_item" && replay.itemKind === kind ? replay : undefined;
}

/** The native item id of an owned part's item, as an item field. */
function ownedItemId(part: ContentPart, kind: string): { id?: string } {
  const itemId = itemReplay(part, kind)?.itemId;
  return itemId ? { id: itemId } : {};
}

/** An owned reasoning item: id, native subparts and encrypted bytes as supplied. */
function ownedReasoningItem(replay: ItemReplay): Json {
  return { type: RESPONSES_WIRE.ITEM.REASONING, ...(replay.itemId ? { id: replay.itemId } : {}), summary: replay.summary ?? [],
    ...(replay.content ? { content: replay.content } : {}),
    ...(replay.encryptedContent !== undefined ? { encrypted_content: replay.encryptedContent } : {}) };
}

/** Foreign thinking carried as readable text only (ARCH §4.3). */
function carriedReasoningItem(text: string): Json {
  return { type: RESPONSES_WIRE.ITEM.REASONING, summary: [], content: [{ type: "reasoning_text", text }] };
}

/** An owned assistant message item restored with its native id. */
function ownedMessageItem(itemId: string, content: Json[]): Json {
  return { type: RESPONSES_WIRE.ITEM.MESSAGE, id: itemId, role: "assistant", status: "completed", content };
}

// --- request subclass ----------------------------------------------------

export class OpenAIResponsesRequest extends WireRequest {
  readonly family = "openai_responses" as const;

  static parse(body: Record<string, unknown>, _version?: AnthropicVersion, opts?: ParseOptions): OpenAIResponsesRequest {
    const systemChunks: string[] = [];
    if (typeof body.instructions === "string" && body.instructions) systemChunks.push(body.instructions);

    const messages: Message[] = [];
    // Carrier values are taken from assistant-side items before normalization.
    // Each assistant-side input item is one raw assistant message (a companion
    // item an empty one), so a value's run is the index of its own item among
    // them; adjacent items form the turn the envelope reader groups.
    const runs = new CarrierRuns(opts?.carriers);
    const pushAssistant = (content: ContentPart[]): number => {
      messages.push({ role: "assistant", content });
      return runs.open();
    };
    const input = body.input;
    if (typeof input === "string") {
      if (input) messages.push({ role: "user", content: [{ type: "text", text: input }] });
    } else if (Array.isArray(input)) {
      for (const raw of input) {
        if (!raw || typeof raw !== "object") continue;
        const item = raw as Record<string, unknown>;
        const type = item.type ?? "message";
        if (type === "message") {
          const role = String(item.role ?? "user");
          const parts = contentToParts(item.content);
          if (role === "system" || role === "developer") {
            const text = textOf(parts);
            if (text) systemChunks.push(text);
          } else if (role === "assistant") {
            // Even an empty assistant item is a raw assistant message: it holds
            // its run position like every other assistant-side item.
            pushAssistant(parts);
          } else if (parts.length) messages.push({ role: "user", content: parts });
        } else if (type === "function_call") {
          const parsed = safeJsonParse(item.arguments);
          pushAssistant([{
              type: "tool_use",
              id: String(item.call_id ?? genId("call")),
              name: String(item.name ?? ""),
              input: parsed,
              // Keep the exact bytes only when re-serialization would differ.
              ...(typeof item.arguments === "string" && item.arguments !== JSON.stringify(parsed) ? { argumentsText: item.arguments, argumentsOrigin: "openai_responses" as const } : {}),
          }]);
        } else if (type === "web_search_call") {
          const p = parseSearchCall(item);
          pushAssistant([p.notExecuted ? { type: "tool_use", serverTool: true, id: p.id, name: p.name, input: p.input } : p]);
        } else if (type === "function_call_output") {
          messages.push({
            role: "user",
            content: [{ type: "tool_result", toolUseId: String(item.call_id ?? ""), content: outputParts(item.output) }],
          });
        } else if (type === "reasoning") {
          // Replayed thinking is parsed, NOT dropped: what may be resent is the
          // EGRESS family's rule. An Anthropic-family target requires the
          // history's thinking back (DeepSeek's 4028), and this family's own
          // render replays it too — DeepSeek-family Responses upstreams 400 a
          // thinking-mode tool loop whose reasoning_text is not passed back.
          // encrypted_content and the item id ride along so a same-family
          // replay restores the item. A reasoning item precedes its turn's
          // message/function_call items, so normalizeMessages folds it in
          // front of them — the order every family wants.
          const text = reasoningItemText(item);
          // A Hydrogen carrier (ARCH §6.2) never reaches the model input, valid
          // or not: readable text stays unsigned reasoning, an item with nothing
          // readable is a companion. Public item ids confer nothing.
          if (isEnvelopeValue(item.encrypted_content)) {
            const run = pushAssistant(text ? [{ type: "reasoning", text }] : []);
            runs.add(run, item.encrypted_content as string, text ? 0 : undefined);
            continue;
          }
          // Any other value keeps its pre-rewrite handling until card C13.
          const encrypted = typeof item.encrypted_content === "string" && item.encrypted_content ? item.encrypted_content : undefined;
          // An Anthropic redacted block this proxy wrapped on the way out (see
          // reasoningBridge): unwrap it so the canonical part is the redacted
          // block again, and an Anthropic upstream gets the real thing back.
          const unwrapped = encrypted ? decodeReasoning(encrypted) : null;
          if (unwrapped) {
            pushAssistant([unwrapped]);
          } else if (text || encrypted) {
            pushAssistant([{
              type: "reasoning",
              text,
              signature: encrypted,
              origin: "openai_responses",
              itemId: typeof item.id === "string" && item.id ? item.id : undefined,
            }]);
          }
        }
      }
    }

    return new OpenAIResponsesRequest({
      requestedService: String(body.model ?? ""),
      system: systemChunks.length ? systemChunks.join("\n\n") : undefined,
      // Reasoning is NOT stripped here: what a target may be sent back is the
      // egress family's rule, applied at render time (this family and the
      // Anthropic renderer both replay it; stale tool-less turns are shed by
      // stripStaleReasoning in the renderers that call it).
      messages: parsedMessages(messages, opts),
      tools: parseTools(body.tools),
      toolChoice: parseOpenAiToolChoice(body.tool_choice, "openai_responses", responsesToolChoiceName),
      params: parseParams(body),
      stream: Boolean(body.stream),
    });
  }

  render(target: RenderTarget): Record<string, unknown> {
    assertToolFamily(this.tools, this.toolChoice, this.family);
    assertContentFamily(this.messages.flatMap(message => message.content), this.family);
    if (isAnthropicPrewarm(this)) throw new FormatConversionError("Anthropic cache prewarming cannot be represented by Responses");
    const input: Record<string, unknown>[] = [];
    // Pre-rewrite (no resolved policy): stale (tool-less prior-turn) reasoning
    // is shed; tool-call turns keep theirs -- DeepSeek-family Responses
    // upstreams 400 a thinking-mode tool loop whose reasoning_text is not passed
    // back. With a policy, projection already decided what reaches this target,
    // and an owned message replayed without its reasoning item is rejected.
    for (const m of target.replayPolicy ? this.messages : stripStaleReasoning(this.messages)) {
      let parts: Record<string, unknown>[] = [];
      // The owned message item the pending text parts restore (once per group).
      let group: { key: string; itemId?: string } | undefined;
      const flushParts = (): void => {
        if (parts.length) {
          input.push(group?.itemId ? ownedMessageItem(group.itemId, parts) : { role: m.role, content: parts });
          parts = [];
        }
        group = undefined;
      };
      for (const p of m.content) {
        if (p.type === "text") {
          const owned = itemReplay(p, RESPONSES_WIRE.ITEM.MESSAGE);
          const key = owned && JSON.stringify([p.binding!.turn, owned.group]);
          if (key !== group?.key) flushParts();
          if (key) group = { key, itemId: group?.itemId ?? owned!.itemId };
          parts.push({ type: m.role === "assistant" ? "output_text" : "input_text", text: p.text });
        } else if (p.type === "image") {
          parts.push({ type: "input_image", image_url: imageUrlOf(p.source), ...(p.detail ? { detail: p.detail } : {}) });
        } else if (p.type === "file") {
          parts.push({ type: "input_file", ...(p.name ? { filename: p.name } : {}), ...inputFileRef(p.source) });
        } else if (p.type === "opaque") {
          if (p.family === "openai_responses") parts.push(p.value as Record<string, unknown>);
        } else if (p.type === "server_tool_result") {
          if (p.family === "openai_responses") { flushParts(); input.push(renderSearchCall(p)); }
        } else if (p.type === "tool_use") {
          flushParts();
          input.push(p.serverTool ? renderSearchCall({ type: "server_tool_result", family: "openai_responses", id: p.id, name: p.name, input: p.input, blockType: "web_search_call", content: [], notExecuted: true })
            : { type: "function_call", ...ownedItemId(p, RESPONSES_WIRE.ITEM.FUNCTION_CALL), call_id: p.id, name: p.name, arguments: toolArgumentsText(p, "openai_responses") });
        } else if (p.type === "tool_result") {
          flushParts();
          input.push({ type: "function_call_output", call_id: p.toolUseId, output: textOf(p.content) });
          // function_call_output is text-only: carry the result's images in a
          // follow-up user message instead of dropping them (screenshot loops).
          const images = p.content.filter((c) => c.type === "image");
          if (images.length) {
            input.push({
              role: "user",
              content: [
                { type: "input_text", text: "(images returned by the tool result above)" },
                ...images.map((img) => ({ type: "input_image", image_url: imageUrlOf((img as Extract<ContentPart, { type: "image" }>).source), ...(img.type === "image" && img.detail ? { detail: img.detail } : {}) })),
              ],
            });
          }
        } else if (p.type === "reasoning") {
          // Replay reasoning ahead of the action it informed. DeepSeek-family
          // upstreams require the reasoning_text back in thinking-mode tool
          // loops; OpenAI pairs a replayed item with its original id and
          // encrypted_content, both preserved when the client sent them.
          // An Anthropic redacted block is not replayable here at all: only the
          // family that encrypted it can read it back.
          if (isRedactedReasoning(p)) continue;
          // Owned: the native item exactly as the producer supplied it. With a
          // resolved policy, anything else is carried foreign thinking: an
          // id-less item without private bytes, never a fabricated id (PLAN F3).
          const owned = itemReplay(p, RESPONSES_WIRE.ITEM.REASONING);
          if (owned || target.replayPolicy) {
            if (!owned && !p.text) continue;
            flushParts();
            input.push(owned ? ownedReasoningItem(owned) : carriedReasoningItem(p.text));
            continue;
          }
          flushParts();
          input.push({
            type: "reasoning",
            id: (!p.origin || p.origin === "openai_responses" ? p.itemId : undefined) ?? genId("rs"),
            summary: p.text ? [{ type: "summary_text", text: p.text }] : [],
            ...(p.text ? { content: [{ type: "reasoning_text", text: p.text }] } : {}),
            ...(p.signature && (!p.origin || p.origin === "openai_responses") ? { encrypted_content: p.signature } : {}),
          });
        }
      }
      flushParts();
    }

    const p = this.params;
    // Provider-side storage is disabled; Hydrogen manages ingress state locally.
    const out: Record<string, unknown> = { model: target.upstreamModel, input, store: false };
    if (this.system) out.instructions = this.system;
    renderToolList(out, this.tools, this.family, (t) => ({
      type: "function", name: t.name, description: t.description, parameters: t.parameters,
      ...(t.strict != null ? { strict: t.strict } : {}),
    }));
    if (this.toolChoice) out.tool_choice = writeOpenAiToolChoice(this.toolChoice, (name) => ({ type: "function", name }));
    if (p.responsesReasoning || p.anthropicEffort) out.reasoning = { ...p.responsesReasoning, ...(p.anthropicEffort ? { effort: p.anthropicEffort } : {}) };
    if (p.responsesText) out.text = { ...p.responsesText };
    if (p.thinking) {
      // The thinking policy owns max_output_tokens when reasoning is on: the
      // reasoning is spent out of that same ceiling, so it has to size it.
      const tf = ThinkingPolicy.responses(p.thinking, p.maxTokens, target.providerMaxOutputTokens);
      out.reasoning = { ...p.responsesReasoning, effort: p.anthropicEffort ?? tf.effort };
      if (tf.maxTokens != null) out.max_output_tokens = tf.maxTokens;
    } else {
      const maxTokens = capMaxTokens(p.maxTokens, target.providerMaxOutputTokens);
      if (maxTokens != null) out.max_output_tokens = maxTokens;
    }
    if (p.temperature != null) out.temperature = p.temperature;
    if (p.topP != null) out.top_p = p.topP;
    if (p.responseFormat) out.text = { ...p.responsesText, ...responseFormatToResponses(p.responseFormat) as Record<string, unknown> };
    if (p.verbosity) out.text = { ...out.text as Record<string, unknown>, verbosity: p.verbosity };
    if (p.parallelToolCalls != null) out.parallel_tool_calls = p.parallelToolCalls;
    if (p.serviceTier != null) out.service_tier = p.serviceTier;
    if (p.user != null) out.user = p.user;
    if (this.stream) out.stream = true;
    applyNonCanonical(out, p, this.family);
    // Egress is store:false: reasoning bytes come back only when asked for,
    // merged with any include the client requested (pre-rewrite renders without
    // a resolved policy are unchanged until card C9 supplies one).
    if (target.replayPolicy && p.thinking !== "disabled") {
      const requested = Array.isArray(out[RESPONSES_WIRE.INCLUDE]) ? out[RESPONSES_WIRE.INCLUDE] as unknown[] : [];
      out[RESPONSES_WIRE.INCLUDE] = [...new Set([...requested, RESPONSES_WIRE.ENCRYPTED_REASONING])];
    }
    return out;
  }
}

// --- client output items ----------------------------------------------------

/** A reasoning output item with a short public id; `encrypted` is the client's
 * opaque value (a sealed carrier, or pre-rewrite presentation). */
function reasoningOutputItem(id: string, text: string, encrypted?: string): Json {
  return { type: RESPONSES_WIRE.ITEM.REASONING, id, summary: text ? [{ type: "summary_text", text }] : [],
    ...(text ? { content: [{ type: "reasoning_text", text }] } : {}),
    ...(encrypted !== undefined ? { encrypted_content: encrypted } : {}) };
}

/** A client companion (ARCH §6.2): a summary-less reasoning item that carries
 * one sealed value and no public content. */
function companionItem(value: string): Json {
  return { type: RESPONSES_WIRE.ITEM.REASONING, id: genId(RESPONSES_WIRE.PUBLIC_ID.REASONING), summary: [], encrypted_content: value };
}

function messageOutputItem(text: string): Json {
  return { type: RESPONSES_WIRE.ITEM.MESSAGE, id: genId(RESPONSES_WIRE.PUBLIC_ID.MESSAGE), status: "completed", role: "assistant", content: [{ type: "output_text", text, annotations: [] }] };
}

/** A call as its client item: a function call, or a provider-executed search
 * the turn did not run yet. */
function toolOutputItem(p: ToolUsePart): Json {
  return p.serverTool ? renderSearchCall({ type: "server_tool_result", family: "openai_responses", id: p.id, name: p.name, input: p.input, blockType: "web_search_call", content: [], notExecuted: true })
    : { type: "function_call", id: genId("fc"), call_id: p.id, name: p.name, arguments: toolArgumentsText(p, "openai_responses"), status: "completed" };
}

/** Pre-rewrite presentation (no sealer): reasoning, provider-executed rounds,
 * one message and the calls, private bytes as stored. Card C13 removes the
 * v1 wrapping. */
function unsealedOutput(content: ContentPart[]): Json[] {
  const output: Json[] = [];
  for (const p of content) {
    if (p.type !== "reasoning" || (!p.text && !p.signature)) continue;
    // A redacted block goes to the CLIENT wrapped, so the next turn can hand
    // it back and reach an Anthropic upstream intact. This is the one place
    // the envelope is created; requests bound for an upstream never carry it.
    if (p.redacted) { output.push(reasoningOutputItem(p.itemId ?? genId("rs"), "", encodeRedacted(p))); continue; }
    output.push(reasoningOutputItem(p.itemId ?? genId("rs"), p.text,
      p.signature ? (p.origin && p.origin !== "openai_responses" ? encodeReasoning(p) : p.signature) : undefined));
  }
  // A provider-executed round trip is ONE item on this wire, not a call block
  // plus a result block: `web_search_call` carries the action and the sources
  // it used, and the API runs it — there is nothing for the client to answer.
  // Only the entry URLs fit: this wire's source shape is `{ type: "url", url }`.
  for (const p of content) if (p.type === "server_tool_result") output.push(renderSearchCall(p));
  const text = textOf(content);
  if (text) output.push(messageOutputItem(text));
  for (const p of content) if (p.type === "tool_use") output.push(toolOutputItem(p));
  return output;
}

/**
 * Sealed presentation (ARCH §6.2): items in content order with short public
 * ids. A reasoning item carries its block's first sealed value in
 * `encrypted_content`; every other record (text, call, further fragments) and
 * the end record follow as companions after the item they belong to. Only a
 * stamped generation is sealed; unbound or pending parts carry no private bytes.
 */
function sealedOutput(content: ContentPart[], sealer: ClientReplaySealer): Json[] {
  const output: Json[] = [];
  const companions: string[] = [];
  const retained: number[] = [];
  let text: string | undefined;
  const flush = (): void => {
    if (text !== undefined) output.push(messageOutputItem(text));
    text = undefined;
    output.push(...companions.splice(0).map(companionItem));
  };
  for (const p of content) {
    const binding = stampedBinding(p);
    const values = binding ? sealer.closeBlock(p, binding) : [];
    if (binding) retained.push(binding.ordinal);
    if (p.type === "text") { text = (text ?? "") + p.text; companions.push(...values); continue; }
    flush();
    const [first, ...rest] = values;
    if (p.type === "reasoning" && (first !== undefined || p.text)) {
      output.push(reasoningOutputItem(genId(RESPONSES_WIRE.PUBLIC_ID.REASONING), p.text, first));
      companions.push(...rest);
    } else {
      if (p.type === "tool_use") output.push(toolOutputItem(p));
      else if (p.type === "server_tool_result") output.push(renderSearchCall(p));
      companions.push(...values);
    }
  }
  flush();
  if (retained.length) output.push(...sealer.finish(retained).map(companionItem));
  return output;
}

// --- response subclass ---------------------------------------------------

export class OpenAIResponsesResponse extends Response {
  readonly family = "openai_responses" as const;

  static parse(body: Record<string, unknown>): OpenAIResponsesResponse {
    // The buffered body maps to the same events as a stream, assembled by the
    // shared collector, so native replay rides on the same block-closing events.
    const blocks = new OutputItemBlocks();
    const items = (Array.isArray(body.output) ? body.output : [])
      .flatMap((item, index) => isJson(item) ? [...blocks.finish(item, index)] : []);
    const usage = (body.usage ?? {}) as Record<string, unknown>;
    // This wire has no "paused" status: a turn that asks to be continued is
    // `incomplete` with its own reason, and only that reason distinguishes it
    // from a token-limit stop.
    const incompleteReason = ((body.incomplete_details ?? {}) as Record<string, unknown>).reason;
    const paused = body.status === "incomplete" && incompleteReason === "pause_turn";
    const incomplete = body.status === "incomplete";
    const created = numOrUndef(body.created_at) ?? 0;
    const { data } = collectEvents([
      { type: "start", id: String(body.id ?? genId("resp")), model: String(body.model ?? ""), created },
      ...items,
      { type: "finish", usage: parseOpenAiUsage(usage, OPENAI_RESPONSES_USAGE_KEYS),
        stopReason: paused ? "pause_turn" : incomplete && incompleteReason === "content_filter" ? "content_filter" : incomplete ? "length" : blocks.sawToolCall ? "tool_use" : "stop" },
    ]);
    return new OpenAIResponsesResponse({ ...data, created });
  }

  /** See the note on AnthropicResponse.renderSelf: this wire has one native
   * reasoning item and no field name to choose. */
  renderSelf(model: string, opts?: RenderOptions): Record<string, unknown> {
    assertContentFamily(this.content, this.family);
    const output = opts?.sealer ? sealedOutput(this.content, opts.sealer) : unsealedOutput(this.content);

    if (output.length === 0) output.push(messageOutputItem(""));

    const paused = this.stopReason === "pause_turn";
    const incomplete = this.stopReason === "length" || this.stopReason === "content_filter";
    return {
      id: genId("resp"),
      object: "response",
      created_at: this.created,
      status: paused || incomplete ? "incomplete" : "completed",
      error: null,
      // The client resumes a paused turn by sending the response back, so the
      // reason has to say which kind of "not finished" this is.
      incomplete_details: paused ? { reason: "pause_turn" } : incomplete ? { reason: this.stopReason === "content_filter" ? "content_filter" : "max_output_tokens" } : null,
      model,
      output,
      usage: renderOpenAiUsage(this.usage, OPENAI_RESPONSES_USAGE_KEYS),
    };
  }

  static async *parseStream(readable: AsyncIterable<Buffer | string>): AsyncGenerator<StreamEvent> {
    let started = false;
    let usage: Usage | undefined;
    const blocks = new OutputItemBlocks();

    for await (const frame of parseSSE(readable)) {
      if (frame.data.trim() === "[DONE]") break;
      const data = frameData(frame);
      if (!data) continue;
      const type = frame.event ?? String(data.type ?? "");
      if (type === "error" || data.error != null) {
        yield providerErrorEvent(data.error ?? data, usage);
        return;
      }

      if (!started && type.startsWith("response.")) {
        const r = (data.response ?? {}) as Record<string, unknown>;
        started = true;
        yield { type: "start", id: String(r.id ?? genId("resp")), model: String(r.model ?? ""), created: num(r.created_at) || nowSeconds() };
      }

      switch (type) {
        case "response.created": {
          break;
        }
        case "response.output_text.delta":
        case "response.refusal.delta":
          yield* blocks.text(data, data.delta, false);
          break;
        case "response.output_text.done":
          yield* blocks.text(data, data.text, true);
          break;
        case "response.refusal.done":
          yield* blocks.text(data, data.refusal, true);
          break;
        case "response.reasoning_summary_text.delta":
        case "response.reasoning_text.delta":
          yield* blocks.reasoningDelta(data);
          break;
        case "response.output_item.added":
          if (isJson(data.item)) yield* blocks.added(data.item, data.output_index);
          break;
        case "response.function_call_arguments.delta":
          yield* blocks.toolArgs(data);
          break;
        case "response.output_item.done":
          if (isJson(data.item)) yield* blocks.finish(data.item, data.output_index);
          break;
        case "response.completed":
        case "response.incomplete":
        case "response.failed": {
          const r = (data.response ?? {}) as Record<string, unknown>;
          const u = (r.usage ?? {}) as Record<string, unknown>;
          if (u.input_tokens != null || u.output_tokens != null) {
            const otd = (u.output_tokens_details ?? {}) as Record<string, unknown>;
            const cached = openAiCachedTokens(u);
            usage = {
              promptTokens: num(u.input_tokens), completionTokens: num(u.output_tokens), totalTokens: num(u.total_tokens) || num(u.input_tokens) + num(u.output_tokens),
              ...(cached != null ? { cachedInputTokens: cached } : {}),
              ...(numOrUndef(otd.reasoning_tokens) != null ? { reasoningTokens: num(otd.reasoning_tokens) } : {}),
            };
          }
          // A failed generation is not an answer: flag it incomplete so the
          // buffered path reports a retryable failure and the streamed path
          // aborts the connection, instead of relaying a failure as a completed
          // response. `incomplete` (max_output_tokens) is a legitimate length
          // stop and stays a normal finish.
          if (type === "response.failed") {
            yield providerErrorEvent(r.error ?? { message: "Upstream response failed" }, usage);
            return;
          }
          // A terminal lifecycle event can still carry a status that is not an
          // answer. The non-streaming path already rejects failed/cancelled/
          // queued/in_progress bodies (roundtrip.ts), so the streamed path must
          // not deliver one as a normal completed turn.
          const lifecycle = String(r.status ?? "");
          if (lifecycle === "failed" || lifecycle === "cancelled" || lifecycle === "queued" || lifecycle === "in_progress") {
            yield providerErrorEvent(r.error ?? { message: `Upstream response did not complete (status "${lifecycle}")` }, usage);
            return;
          }
          if (!started) {
            started = true;
            yield { type: "start", id: String(r.id ?? genId("resp")), model: String(r.model ?? ""), created: num(r.created_at) || nowSeconds() };
          }
          if (Array.isArray(r.output)) {
            for (const [index, item] of r.output.entries()) {
              if (isJson(item)) yield* blocks.finish(item, index);
            }
          }
          // An incomplete turn says WHY it stopped; only the reason tells a
          // paused loop apart from a token limit.
          const why = ((r.incomplete_details ?? {}) as Record<string, unknown>).reason;
          yield { type: "finish", stopReason: type === "response.incomplete" ? (why === "pause_turn" ? "pause_turn" : why === "content_filter" ? "content_filter" : "length") : blocks.sawToolCall ? "tool_use" : "stop", usage };
          return;
        }
        default:
          break;
      }
    }
    // With no upstream frames, do not fabricate a start that would commit 200.
    // Reached only when the stream ended without a terminal event -- truncated.
    yield { type: "finish", stopReason: blocks.sawToolCall ? "tool_use" : "stop", usage, incomplete: true };
  }

  static async *serializeStream(events: AsyncGenerator<StreamEvent>, ctx: StreamContext): AsyncGenerator<string> {
    const id = genId("resp");
    let created = nowSeconds();
    const model = ctx.model;
    let seq = 0;
    const frame = (event: string, data: Record<string, unknown>): string =>
      `event: ${event}\ndata: ${JSON.stringify({ type: event, sequence_number: seq++, ...data })}\n\n`;

    const response = (status: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
      id, object: "response", created_at: created, status, error: null, incomplete_details: null, model, output: [], ...extra,
    });

    const serverInputs = new Map<string, unknown>();
    // Items by output index: the terminal output reuses exactly the streamed
    // items, each once, in output-index order (not in completion order).
    const output = new Map<number, Record<string, unknown>>();
    let outputIndex = 0;
    // Sealing needs the generation's accumulator and its writer; without them
    // the stream renders as before (no private bytes, pre-rewrite ids).
    const seal = sealingOf(ctx);
    // Sealed values waiting for a free output index (no item open).
    const pending: string[] = [];

    let msgId = "";
    let msgText: string | null = null; // null = no message item open
    let reasoningId = "";
    let reasoningText: string | null = null;
    let reasoningSignature: string | undefined;
    const tools = new Map<number, { itemId: string; callId: string; name: string; args: string; index: number }>();

    function* openReasoning(itemId?: string): Generator<string> {
      reasoningId = itemId || genId("rs");
      reasoningText = "";
      reasoningSignature = undefined;
      yield frame("response.output_item.added", { output_index: outputIndex, item: { id: reasoningId, type: "reasoning", summary: [] } });
      yield frame("response.reasoning_summary_part.added", { item_id: reasoningId, output_index: outputIndex, summary_index: 0, part: { type: "summary_text", text: "" } });
    }

    function* closeReasoning(): Generator<string> {
      if (reasoningText == null) return;
      const item = reasoningOutputItem(reasoningId, reasoningText, reasoningSignature || undefined);
      if (reasoningText) {
        yield frame("response.reasoning_summary_text.done", { item_id: reasoningId, output_index: outputIndex, summary_index: 0, text: reasoningText });
        yield frame("response.reasoning_summary_part.done", { item_id: reasoningId, output_index: outputIndex, summary_index: 0, part: { type: "summary_text", text: reasoningText } });
      }
      yield frame("response.output_item.done", { output_index: outputIndex, item });
      output.set(outputIndex++, item);
      reasoningText = null;
      reasoningSignature = undefined;
    }

    function* closeMessage(): Generator<string> {
      if (msgText == null) return;
      const part = { type: "output_text", text: msgText, annotations: [] };
      const item = { id: msgId, type: "message", status: "completed", role: "assistant", content: [part] };
      yield frame("response.output_text.done", { item_id: msgId, output_index: outputIndex, content_index: 0, text: msgText });
      yield frame("response.content_part.done", { item_id: msgId, output_index: outputIndex, content_index: 0, part });
      yield frame("response.output_item.done", { output_index: outputIndex, item });
      output.set(outputIndex++, item);
      msgText = null;
    }

    /** Companion items (ARCH §6.3): each its own added/done pair at its own
     * output index, the complete value only on done. */
    function* companions(values: readonly string[]): Generator<string> {
      for (const value of values) {
        const item = companionItem(value);
        const index = outputIndex++;
        yield frame("response.output_item.added", { output_index: index, item: { id: item.id, type: item.type, summary: [] } });
        yield frame("response.output_item.done", { output_index: index, item });
        output.set(index, item);
      }
    }

    // An Anthropic redacted_thinking block has no native form here, so it is
    // emitted as a summary-less reasoning item whose encrypted_content is this
    // proxy's envelope (see reasoningBridge). The client replays the item next
    // turn, `parse` unwraps it, and an Anthropic upstream sees its own block
    // again -- which that upstream REQUIRES when the turn called tools.
    //
    // `redactedItemId` is set while such a block is open, so the deltas that
    // never come for it cannot accidentally open a normal reasoning item.
    let redactedItemId: string | null = null;

    for await (const ev of events) {
      assertStreamFamily(ev, "openai_responses");
      // Records of the blocks this event finalized; a reasoning item takes its
      // own first value, everything else becomes a companion.
      let sealed = seal ? seal.blocks.accept(ev).flatMap(block => seal.sealer.closeBlock(block.part, block.binding)) : [];
      switch (ev.type) {
        case "start":
          created = ev.created || created;
          yield frame("response.created", { response: response("in_progress") });
          yield frame("response.in_progress", { response: response("in_progress") });
          break;
        case "reasoning_start":
          if (ev.redacted) {
            yield* closeMessage();
            yield* closeReasoning();
            redactedItemId = (seal ? undefined : ev.id) || genId("rs");
            yield frame("response.output_item.added", {
              output_index: outputIndex,
              item: { id: redactedItemId, type: "reasoning", summary: [] },
            });
            break;
          }
          yield* closeMessage();
          yield* closeReasoning();
          yield* openReasoning(seal ? undefined : ev.id);
          break;
        case "reasoning_delta":
          if (redactedItemId) break; // a redacted block streams no text
          if (reasoningText == null) {
            yield* closeMessage();
            yield* openReasoning();
          }
          reasoningText = (reasoningText ?? "") + ev.text;
          yield frame("response.reasoning_summary_text.delta", { item_id: reasoningId, output_index: outputIndex, summary_index: 0, delta: ev.text });
          break;
        case "reasoning_stop": {
          const [own, ...rest] = sealed;
          if (seal) sealed = rest;
          if (redactedItemId || ev.redacted) {
            const id = redactedItemId ?? (seal ? undefined : ev.id) ?? genId("rs");
            const item = reasoningOutputItem(id, "", seal ? own : encodeRedacted({ type: "reasoning", text: "", redacted: true, signature: ev.signature }));
            yield frame("response.output_item.done", { output_index: outputIndex, item });
            output.set(outputIndex++, item);
            redactedItemId = null;
            break;
          }
          if (reasoningText == null) {
            yield* closeMessage();
            yield* openReasoning(seal ? undefined : ev.id);
          }
          reasoningSignature = seal ? own : ev.signature && ev.origin && ev.origin !== "openai_responses"
            ? encodeReasoning({ type: "reasoning", text: reasoningText ?? "", signature: ev.signature, origin: ev.origin, itemId: ev.id }) : ev.signature;
          yield* closeReasoning();
          break;
        }
        case "text_delta":
          if (msgText == null) {
            yield* closeReasoning();
            msgId = genId("msg");
            msgText = "";
            yield frame("response.output_item.added", { output_index: outputIndex, item: { id: msgId, type: "message", status: "in_progress", role: "assistant", content: [] } });
            yield frame("response.content_part.added", { item_id: msgId, output_index: outputIndex, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
          }
          msgText += ev.text;
          yield frame("response.output_text.delta", { item_id: msgId, output_index: outputIndex, content_index: 0, delta: ev.text });
          break;
        case "tool_start": {
          yield* closeReasoning();
          yield* closeMessage();
          const tc = { itemId: genId("fc"), callId: ev.id, name: ev.name, args: "", index: outputIndex };
          tools.set(ev.index, tc);
          outputIndex++;
          yield frame("response.output_item.added", { output_index: tc.index, item: { id: tc.itemId, type: "function_call", status: "in_progress", call_id: tc.callId, name: tc.name, arguments: "" } });
          break;
        }
        case "tool_args_delta": {
          const tc = tools.get(ev.index);
          if (tc) {
            tc.args += ev.delta;
            yield frame("response.function_call_arguments.delta", { item_id: tc.itemId, output_index: tc.index, delta: ev.delta });
          }
          break;
        }
        // A provider-executed round trip is ONE item on this wire. The call and
        // its result arrive together, so the item is emitted whole once the
        // result is known — there is no client-side execution to open first.
        case "server_tool_start":
          serverInputs.set(ev.id, ev.input);
          break;
        case "server_tool_result": {
          yield* closeReasoning();
          yield* closeMessage();
          const item = renderSearchCall({ type: "server_tool_result", family: ev.family ?? "openai_responses", id: ev.id, name: ev.name,
            input: serverInputs.get(ev.id), blockType: ev.blockType, content: ev.content, errorCode: ev.errorCode, notExecuted: ev.notExecuted });
          serverInputs.delete(ev.id);
          const index = outputIndex++;
          yield frame("response.output_item.added", { output_index: index, item: { ...item, status: "in_progress" } });
          yield frame("response.output_item.done", { output_index: index, item });
          output.set(index, item);
          break;
        }
        case "tool_stop": {
          const tc = tools.get(ev.index);
          if (tc) {
            tools.delete(ev.index);
            const item = { id: tc.itemId, type: "function_call", status: "completed", call_id: tc.callId, name: tc.name, arguments: tc.args };
            yield frame("response.function_call_arguments.done", { item_id: tc.itemId, output_index: tc.index, arguments: tc.args });
            yield frame("response.output_item.done", { output_index: tc.index, item });
            output.set(tc.index, item);
          }
          break;
        }
        case "finish": {
          // A truncated upstream must not be dressed up as a finished answer:
          // no response.completed. relay() aborts the connection instead.
          if (ev.incomplete || ev.error) return;
          pending.push(...sealed.splice(0));
          yield* closeReasoning();
          yield* closeMessage();
          for (const tc of tools.values()) {
            const item = { id: tc.itemId, type: "function_call", status: "completed", call_id: tc.callId, name: tc.name, arguments: tc.args };
            yield frame("response.function_call_arguments.done", { item_id: tc.itemId, output_index: tc.index, arguments: tc.args });
            yield frame("response.output_item.done", { output_index: tc.index, item });
            output.set(tc.index, item);
          }
          tools.clear();
          for (const [id, input] of serverInputs) {
            const item = renderSearchCall({ type: "server_tool_result", family: "openai_responses", id, name: "web_search", input, blockType: "web_search_call", content: [], notExecuted: true });
            const index = outputIndex++;
            yield frame("response.output_item.added", { output_index: index, item });
            yield frame("response.output_item.done", { output_index: index, item });
            output.set(index, item);
          }
          serverInputs.clear();
          // Late records, then the end record, before the terminal event.
          yield* companions(pending.splice(0));
          if (seal) yield* companions(seal.sealer.finish(seal.blocks.retainedOrdinals()));
          const paused = ev.stopReason === "pause_turn";
          const incomplete = ev.stopReason === "length" || ev.stopReason === "content_filter";
          const usage = ev.usage ? renderOpenAiUsage(ev.usage, OPENAI_RESPONSES_USAGE_KEYS) : undefined;
          yield frame(paused || incomplete ? "response.incomplete" : "response.completed", {
            response: response(paused || incomplete ? "incomplete" : "completed", {
              output: [...output.entries()].sort(([x], [y]) => x - y).map(([, item]) => item),
              ...(paused ? { incomplete_details: { reason: "pause_turn" } } : incomplete ? { incomplete_details: { reason: ev.stopReason === "content_filter" ? "content_filter" : "max_output_tokens" } } : {}),
              ...(usage ? { usage } : {}),
            }),
          });
          break;
        }
      }
      pending.push(...sealed);
      if (msgText == null && reasoningText == null && redactedItemId == null) yield* companions(pending.splice(0));
    }
  }
}

registerFormat("openai_responses", { request: OpenAIResponsesRequest, response: OpenAIResponsesResponse });
