import { providerErrorEvent } from "../upstream/providerError";
import { decodeReasoning, encodeReasoning } from "./reasoningBridge";
import type { ParseOptions, RenderTarget } from "../ir/request";
import { isEnvelopeValue } from "./forwardEnvelope";
import { Response, type RenderOptions } from "../ir/response";
import {
  normalizeMessages,
  orderReasoningFirst,
  type ContentPart,
  type FileSource,
  type ImagePart,
  type BoundPart,
  type Message,
  type ReasoningPart,
  type StopReason,
  type Tool,
  type ToolChoice,
  type ToolUsePart,
} from "../ir/content";
import { asEffortLevel, type GenerationParams, type ThinkingLevel } from "../ir/params";
import { parseAnthropicVersion, validateAnthropicBody, type AnthropicVersion } from "./anthropicVersion";
import { ANTHROPIC_EFFORTS, ThinkingPolicy } from "../ir/thinking";
import { frameData, parseSSE, pruneTruncatedToolCalls, type StreamContext, type StreamEvent } from "../ir/stream";
import { genId, nowSeconds } from "../../util/ids";
import {
  applyNonCanonical,
  assertContentFamily,
  assertOwnFileId,
  assertStreamFamily,
  assertToolFamily,
  collectPassthrough,
  num,
  numOrUndef,
  renderToolList,
} from "./wire";
import { MAX_TOOL_ARGUMENT_BYTES, parseToolArguments, UpstreamStreamError } from "../ir/toolArguments";
import { FormatConversionError } from "./errors";
import { foldCacheIntoPrompt, uncachedPromptTokens, type Usage } from "../ir/usage";
import { registerFormat } from "./registry";
import { ANTHROPIC_REPLAY, extractNativeFields, mergeNativeFields } from "../context/protocols/anthropic";
import type { BlockBinding, PartReplay } from "../ir/producer";
import type { ClientReplaySealer } from "../envelope/types";
import { WireRequest } from "./base";

const GA_NATIVE_BLOCKS = new Set(["search_result", "tool_reference", "browser_state", "container_upload"]);
const TOOL_OPTIONS = ["type", "allowed_callers", "defer_loading", "eager_input_streaming", "input_examples"] as const;
const CALL_METADATA = ["caller", "toolset_name"] as const;
const RESPONSE_METADATA = ["container", "diagnostics", "stop_details", "stop_reason", "stop_sequence"] as const;

function pickFields(value: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(keys.filter(key => Object.hasOwn(value, key)).map(key => [key, structuredClone(value[key])]));
}

function nativeBlock(value: Record<string, unknown>): ContentPart {
  return { type: "opaque", family: "anthropic", value: structuredClone(value), required: true };
}

// --- stop reason mapping -------------------------------------------------

function stopReasonToStop(reason: string | null | undefined): StopReason {
  switch (reason) {
    case "end_turn":
    case "stop_sequence":
      return "stop";
    case "max_tokens":
    case "model_context_window_exceeded":
      return "length";
    case "tool_use":
      return "tool_use";
    case "refusal":
      return "content_filter";
    case "pause_turn":
      return "pause_turn";
    default:
      return reason ? "stop" : null;
  }
}

function stopToAnthropic(reason: StopReason): string {
  switch (reason) {
    case "length":
      return "max_tokens";
    case "tool_use":
      return "tool_use";
    case "content_filter":
      return "refusal";
    case "pause_turn":
      return "pause_turn";
    default:
      return "end_turn";
  }
}

/** Native spelling survives only while it still describes the canonical stop.
 * Orchestration can intentionally change a tool handoff into a local pause. */
function responseStop(reason: StopReason, metadata?: Record<string, unknown>): string {
  const raw = metadata?.stop_reason;
  return typeof raw === "string" && stopReasonToStop(raw) === reason ? raw : stopToAnthropic(reason);
}

// --- block <-> part coercion ---------------------------------------------

function systemToText(system: unknown): string | undefined {
  if (system == null) return undefined;
  if (typeof system === "string") return system || undefined;
  if (Array.isArray(system)) {
    const text = system
      .filter((b) => b && typeof b === "object" && (b as Record<string, unknown>).type === "text")
      .map((b) => String((b as Record<string, unknown>).text ?? ""))
      .join("\n\n");
    return text || undefined;
  }
  return undefined;
}

function parseImageSource(source: unknown): ImagePart["source"] {
  const s = (source ?? {}) as Record<string, unknown>;
  if (s.type === "url") return { kind: "url", url: String(s.url ?? "") };
  return { kind: "base64", mediaType: String(s.media_type ?? "image/png"), data: String(s.data ?? "") };
}

function imageSourceToBlock(source: ImagePart["source"]): unknown {
  if (source.kind === "url") return { type: "url", url: source.url };
  return { type: "base64", media_type: source.mediaType, data: source.data };
}

/** Receives one client carrier value and the index of the part it was attached
 * to (absent for a carrier-only companion block). */
type CarrierSink = (value: string, directPart?: number) => void;

/** Outside an assistant run a carrier is still removed, never recorded. */
const ignoreCarrier: CarrierSink = () => undefined;

/**
 * A client thinking/redacted block whose signature/data is a Hydrogen carrier
 * (ARCH §6.2, §6.4 step 1): the value goes to the sink and never into the
 * canonical history. Readable thinking stays as unsigned reasoning; a block
 * with nothing readable is a companion and disappears. False for any other
 * value, which keeps its pre-rewrite handling.
 */
function takeCarrier(b: Record<string, unknown>, parts: ContentPart[], carrier: CarrierSink | undefined): boolean {
  const value = b.type === "redacted_thinking" ? b.data : b.signature;
  if (!carrier || !isEnvelopeValue(value)) return false;
  const text = b.type === "thinking" ? String(b.thinking ?? "") : "";
  if (text) parts.push({ type: "reasoning", text });
  carrier(value as string, text ? parts.length - 1 : undefined);
  return true;
}

function blocksToParts(content: unknown, pendingUses: Map<string, ToolUsePart> = new Map(), response = false, carrier?: CarrierSink): ContentPart[] {
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
  if (!Array.isArray(content)) return [];
  const parts: ContentPart[] = [];
  for (const raw of content) {
    if (!raw || typeof raw !== "object") continue;
    const b = raw as Record<string, unknown>;
    const cc = b.cache_control != null ? { cacheControl: b.cache_control } : {};
    // Provider-native calls/results are protocol history, not local executor
    // declarations. Native provenance is never imported as Hydrogen authority.
    if (GA_NATIVE_BLOCKS.has(String(b.type)) || response && (b.type === "server_tool_use" || String(b.type).endsWith("_tool_result"))) {
      parts.push(nativeBlock(b)); continue;
    }
    const resultObject = String(b.type).endsWith("_tool_result") && b.content != null && !Array.isArray(b.content) && typeof b.content === "object";
    if (resultObject || (b.type === "server_tool_use" || String(b.type).endsWith("_tool_result")) && CALL_METADATA.some(key => Object.hasOwn(b, key))) {
      parts.push(nativeBlock(b)); continue;
    }
    switch (typeof b.type === "string" && b.type.endsWith("_tool_result") ? "server_tool_result" : b.type) {
      case "thinking":
        if (takeCarrier(b, parts, carrier)) break;
        parts.push((typeof b.signature === "string" ? decodeReasoning(b.signature) : null) ?? { type: "reasoning", origin: "anthropic", text: String(b.thinking ?? ""), signature: b.signature != null ? String(b.signature) : undefined });
        break;
      case "redacted_thinking":
        if (takeCarrier(b, parts, carrier)) break;
        // Opaque bytes; only a same-family replay can restore them. Never
        // rewrite the text -- a signature over altered text can never verify.
        parts.push({ type: "reasoning", origin: "anthropic", text: "", redacted: true, signature: b.data != null ? String(b.data) : undefined });
        break;
      case "text":
        parts.push({ type: "text", text: String(b.text ?? ""), ...(Array.isArray(b.citations) ? { citations: structuredClone(b.citations) } : {}), ...cc });
        break;
      case "image":
        parts.push({ type: "image", source: parseImageSource(b.source), ...cc });
        break;
      case "document": {
        const src = (b.source ?? {}) as Record<string, unknown>;
        if (src.type === "text" || src.type === "content") { parts.push(nativeBlock(b)); break; }
        const native = { anthropic: structuredClone(b) };
        const title = b.title != null ? String(b.title) : undefined;
        if (src.type === "url") parts.push({ type: "file", source: { kind: "url", url: String(src.url ?? "") }, name: title, ...native, ...cc });
        else if (src.type === "text") parts.push({ type: "text", text: String(src.data ?? ""), ...cc });
        // A handle into Anthropic's own Files API. Kept like the other families'
        // ids: replayed verbatim here, and refused loudly elsewhere rather than
        // dropped, which would send the prompt on without its attachment.
        else if (src.type === "file" && typeof src.file_id === "string" && src.file_id) {
          parts.push({ type: "file", source: { kind: "file_id", id: src.file_id, family: "anthropic" }, name: title, ...native, ...cc });
        }
        else if (src.type !== "base64") throw new FormatConversionError(`unsupported Anthropic document source: ${String(src.type)}`);
        else if (src.data != null) parts.push({ type: "file", source: { kind: "base64", mediaType: String(src.media_type ?? "application/pdf"), data: String(src.data) }, name: title, ...native, ...cc });
        else throw new FormatConversionError("Anthropic base64 document source is missing data");
        break;
      }
      case "tool_use":
        parts.push({ type: "tool_use", id: String(b.id ?? genId("toolu")), name: String(b.name ?? ""), input: b.input ?? {}, ...(CALL_METADATA.some(key => Object.hasOwn(b, key)) ? { anthropic: pickFields(b, CALL_METADATA) } : {}), ...cc });
        break;
      case "tool_result":
        parts.push({
          type: "tool_result",
          toolUseId: String(b.tool_use_id ?? ""),
          content: blocksToParts(b.content, pendingUses),
          ...(typeof b.content === "string" ? { contentString: true } : {}),
          ...(b.toolset_name != null ? { anthropic: { toolset_name: b.toolset_name } } : {}),
          isError: typeof b.is_error === "boolean" ? b.is_error : undefined,
          ...cc,
        });
        break;
      // A provider-executed pair replayed by a client that received it from us.
      // Kept so a continuation (previous_response_id / full-history resend) does
      // not lose, or silently reduce to text, what the client is showing.
      case "server_tool_use": {
        // Back from a client as a pending call: the proxy executes it. It pairs
        // with the result block below when one is present, and is a plain
        // provider-executed call when the turn paused before any result existed.
        const call: ToolUsePart = { type: "tool_use", id: String(b.id ?? genId("srv")), name: String(b.name ?? ""), input: b.input ?? {}, serverTool: true };
        pendingUses.set(call.id, call);
        parts.push(call);
        break;
      }
      // Any provider-executed result block. Its own `type` is the contract, so a
      // tool configured for another result shape replays without this wire
      // needing to know that shape in advance.
      case "web_search_result":
      case "web_search_tool_result":
      case "server_tool_result": {
        const id = String(b.tool_use_id ?? "");
        // This wire reports failure as its own object rather than an entry
        // array, so the code survives a replay as a code, not as empty results.
        const error = b.content !== null && typeof b.content === "object" && !Array.isArray(b.content)
          ? (b.content as { error_code?: unknown }).error_code : undefined;
        const content = Array.isArray(b.content) ? b.content : [];
        const call = pendingUses.get(id);
        const callIndex = parts.findIndex(p => p.type === "tool_use" && p.serverTool && p.id === id);
        if (callIndex >= 0) parts.splice(callIndex, 1);
        // A result with no call still carries the round trip: the call it refers
        // to was already parsed, and this is the other half of the pair.
        parts.push({
          type: "server_tool_result",
          family: "anthropic",
          id: id || genId("srvtoolu"),
          name: call?.name ?? "server_tool",
          input: call?.input ?? {},
          blockType: String(b.type),
          content,
          ...(typeof error === "string" ? { errorCode: error } : {}),
          ...(callIndex < 0 ? { resultOnly: true } : {}),
        });
        break;
      }
    }
  }
  return parts;
}

/**
 * A canonical file source as an Anthropic `document.source`. This wire takes
 * inline base64, remote URLs, and its own Files API ids. A file id from ANOTHER
 * family is the one shape it cannot carry: id spaces do not overlap, so
 * forwarding a foreign id either 404s upstream or, worse, resolves to an
 * unrelated document.
 */
function documentSource(source: FileSource): unknown {
  switch (source.kind) {
    case "url":
      return { type: "url", url: source.url };
    case "base64":
      return { type: "base64", media_type: source.mediaType, data: source.data };
    case "file_id":
      assertOwnFileId(source, "anthropic", "Anthropic");
      return { type: "file", file_id: source.id };
  }
}

/** A native block with the part's owned private fields put back (ARCH §2.4).
 * A part without native replay renders exactly as its public structure. */
function withNativeReplay(part: BoundPart, block: Record<string, unknown>): Record<string, unknown> {
  const replay = part.binding?.replay;
  return replay?.kind === "anthropic_native" ? mergeNativeFields(block, replay.fields) : block;
}

/**
 * One reasoning part as upstream thinking (ARCH §5.1). Owned replay restores
 * the native signature or redacted bytes; a part without replay (foreign after
 * projection) is carried as unsigned thinking (O4). The pre-rewrite fields keep
 * their old meaning until card C13 deletes them, including the PLAN F2 branch
 * (foreign signed reasoning as visible text), which then disappears with them.
 */
function reasoningBlocks(p: ReasoningPart): unknown[] {
  const replay = p.binding?.replay;
  if (replay?.kind === "anthropic_redacted") return [{ type: "redacted_thinking", data: replay.data }];
  if (replay?.kind === "anthropic_signature") return [{ type: "thinking", thinking: p.text, signature: replay.signature }];
  if (p.signature && p.origin && p.origin !== "anthropic") return p.text ? [{ type: "text", text: p.text }] : [];
  if (p.redacted) return [{ type: "redacted_thinking", data: p.signature ?? "" }];
  return [{ type: "thinking", thinking: p.text, ...(p.signature ? { signature: p.signature } : {}) }];
}

function partsToBlocks(parts: ContentPart[]): unknown[] {
  const blocks: unknown[] = [];
  const cc = (part: { cacheControl?: unknown }): Record<string, unknown> =>
    part.cacheControl != null ? { cache_control: part.cacheControl } : {};
  for (const p of parts) {
    switch (p.type) {
      case "text":
        blocks.push(withNativeReplay(p, { type: "text", text: p.text, ...(p.citations ? { citations: p.citations } : {}), ...cc(p) }));
        break;
      case "reasoning":
        blocks.push(...reasoningBlocks(p));
        break;
      case "image":
        blocks.push({ type: "image", source: imageSourceToBlock(p.source), ...cc(p) });
        break;
      case "file":
        blocks.push({
          ...p.anthropic,
          type: "document",
          source: documentSource(p.source),
          ...(p.name ? { title: p.name } : {}),
          ...cc(p),
        });
        break;
      case "server_tool_result":
        if (p.family === "anthropic") {
          if (!p.resultOnly) blocks.push({ type: "server_tool_use", id: p.id, name: p.name, input: p.input });
          if (!p.notExecuted) blocks.push({ type: p.blockType, tool_use_id: p.id, content: p.errorCode !== undefined ? { type: `${p.blockType.includes("_tool_") ? p.blockType : p.blockType.replace(/_result$/, "_tool_result")}_error`, error_code: p.errorCode } : p.content });
        }
        break;
      case "opaque":
        if (p.family === "anthropic") blocks.push(withNativeReplay(p, structuredClone(p.value) as Record<string, unknown>));
        break; // another family's private part; nothing Anthropic can carry
      case "tool_use":
        blocks.push({ type: p.serverTool ? "server_tool_use" : "tool_use", id: p.id, name: p.name, input: p.input ?? {}, ...p.anthropic, ...cc(p) });
        break;
      case "tool_result":
        blocks.push({ type: "tool_result", tool_use_id: p.toolUseId, content: p.contentString ? p.content.map(part => part.type === "text" ? part.text : "").join("") : partsToBlocks(p.content), ...(p.isError != null ? { is_error: p.isError } : {}), ...p.anthropic, ...cc(p) });
        break;
    }
  }
  return blocks;
}

// --- tools ---------------------------------------------------------------

function parseTools(raw: unknown): Tool[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const tools: Tool[] = [];
  for (const t of raw) {
    if (!t || typeof t !== "object") continue;
    const tool = t as Record<string, unknown>;
    // A server-side tool (web_search_20250305, bash, computer use, ...) has a
    // `type` and no input_schema: keep it verbatim for same-family replay
    // instead of mangling it into an empty-schema client tool.
    if (tool.type && tool.input_schema == null) {
      tools.push({ name: String(tool.name ?? tool.type), parameters: {}, raw: { family: "anthropic", value: t } });
      continue;
    }
    if (!tool.name) continue;
    tools.push({
      name: String(tool.name),
      description: tool.description ? String(tool.description) : undefined,
      parameters: (tool.input_schema as Record<string, unknown>) ?? { type: "object", properties: {} },
      ...(typeof tool.strict === "boolean" ? { strict: tool.strict } : {}),
      ...(TOOL_OPTIONS.some(key => Object.hasOwn(tool, key)) ? { anthropic: pickFields(tool, TOOL_OPTIONS) } : {}),
      ...(tool.cache_control != null ? { cacheControl: tool.cache_control } : {}),
    });
  }
  return tools.length ? tools : undefined;
}

/** Anthropic's parallel-tools switch lives inside tool_choice. */
function parseDisableParallel(raw: unknown): boolean | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const v = (raw as Record<string, unknown>).disable_parallel_tool_use;
  return typeof v === "boolean" ? v : undefined;
}

function parseToolChoice(raw: unknown): ToolChoice | undefined {
  if (raw == null || typeof raw !== "object") return undefined;
  const c = raw as Record<string, unknown>;
  switch (c.type) {
    case "auto":
      return { type: "auto" };
    case "any":
      return { type: "required" };
    case "none":
      return { type: "none" };
    case "tool":
      return c.name ? { type: "tool", name: String(c.name) } : { type: "required" };
    default:
      return { type: "raw", family: "anthropic", value: c };
  }
}

function toolChoiceToAnthropic(choice: ToolChoice): unknown {
  switch (choice.type) {
    case "auto":
      return { type: "auto" };
    case "none":
      return { type: "none" };
    case "required":
      return { type: "any" };
    case "tool":
      return { type: "tool", name: choice.name };
    case "raw":
      return choice.value;
  }
}

// --- thinking / params ---------------------------------------------------

function parseThinking(body: Record<string, unknown>): ThinkingLevel | undefined {
  const cfg = body.thinking as Record<string, unknown> | undefined;
  if (!cfg || typeof cfg !== "object") return undefined;
  if (cfg.type === "disabled") return "disabled";
  if (cfg.type === "between_tools") return "between_tools";
  if (cfg.type === "enabled") {
    const budget = numOrUndef(cfg.budget_tokens);
    return budget != null ? { budget } : "enabled";
  }
  if (cfg.type === "adaptive") {
    const effort = (body.output_config as Record<string, unknown> | undefined)?.effort;
    return asEffortLevel(effort) ?? "enabled";
  }
  return undefined;
}

/** Every key this format models itself — parsed below, or emitted by `render`. */
const RESERVED = new Set([
  "model",
  "messages",
  "system",
  "stream",
  "tools",
  "tool_choice",
  // Sampling keys also ride passthrough so explicit nonnumeric/null presence
  // survives canonical parsing and cannot evade the target version validator.
  "max_tokens",
  "stop_sequences",
  "thinking",
]);

function parseParams(body: Record<string, unknown>): GenerationParams {
  const params: GenerationParams = {};
  if (numOrUndef(body.temperature) != null) params.temperature = numOrUndef(body.temperature);
  if (numOrUndef(body.top_p) != null) params.topP = numOrUndef(body.top_p);
  if (numOrUndef(body.top_k) != null) params.topK = numOrUndef(body.top_k);
  if (numOrUndef(body.max_tokens) != null) params.maxTokens = numOrUndef(body.max_tokens);
  if (Array.isArray(body.stop_sequences)) params.stop = body.stop_sequences.map(String);
  const disableParallel = parseDisableParallel(body.tool_choice);
  if (disableParallel != null) params.parallelToolCalls = !disableParallel;
  // metadata.user_id is this wire's spelling of OpenAI's `user`; translate it so
  // it survives a cross-family hop (same-family metadata still rides passthrough).
  const meta = body.metadata as Record<string, unknown> | undefined;
  if (meta && typeof meta.user_id === "string" && meta.user_id) params.user = meta.user_id;
  const thinking = parseThinking(body);
  if (thinking) params.thinking = thinking;
  const output = body.output_config as Record<string, unknown> | undefined;
  if (output && (ANTHROPIC_EFFORTS as readonly unknown[]).includes(output.effort)) params.anthropicEffort = output.effort as GenerationParams["anthropicEffort"];
  const format = output?.format as Record<string, unknown> | undefined;
  if (format?.type === "json_schema" && format.schema && typeof format.schema === "object") {
    params.responseFormat = { type: "json_schema", schema: structuredClone(format.schema) as Record<string, unknown> };
  }
  if (body.thinking && typeof body.thinking === "object" && !Array.isArray(body.thinking)) {
    params.anthropicThinking = { ...body.thinking as Record<string, unknown> };
  }
  // `metadata` (and any other unmodeled key) rides the family-scoped passthrough,
  // not `extra`: it is an Anthropic-shaped field, so it must reach only Anthropic
  // providers -- `extra` applies to every family and would leak it to OpenAI.
  const passthrough = collectPassthrough(body, RESERVED, "anthropic");
  if (passthrough) params.passthrough = passthrough;
  return params;
}

export class AnthropicRequest extends WireRequest {
  readonly family = "anthropic" as const;

  static parse(body: Record<string, unknown>, version?: AnthropicVersion, opts?: ParseOptions): AnthropicRequest {
    const contract = parseAnthropicVersion(version);
    validateAnthropicBody(body, contract);
    const rawMessages = Array.isArray(body.messages) ? body.messages : [];
    const messages: Message[] = [];
    // Server-tool uses and their results are separate messages, so pairing them
    // needs the whole request, not one message's block list.
    const pendingServerTools = new Map<string, ToolUsePart>();
    // Carrier values are taken from assistant messages before normalization;
    // `run` counts assistant wire messages (manager ruling 3).
    let run = 0;
    for (const raw of rawMessages) {
      if (!raw || typeof raw !== "object") continue;
      const m = raw as Record<string, unknown>;
      if (m.role !== "assistant" && m.role !== "user" && m.role !== "system") throw new FormatConversionError("Unsupported Anthropic message role");
      const carrier: CarrierSink = m.role === "assistant"
        ? ((assistantRun: number) => (value: string, directPart?: number) => {
          opts?.carriers?.push({ run: assistantRun, value, ...(directPart !== undefined ? { directPart } : {}) });
        })(run++) : ignoreCarrier;
      messages.push({ role: m.role, content: blocksToParts(m.content, pendingServerTools, false, carrier), anthropic: true });
    }
    return new AnthropicRequest({
      anthropicVersion: contract,
      requestedService: String(body.model ?? ""),
      system: systemToText(body.system),
      // A block array carries per-block cache_control that the flattened text
      // cannot; keep it for a same-family replay. A plain string system has
      // nothing extra to preserve, so it stays text-only.
      systemBlocks: Array.isArray(body.system) ? body.system : undefined,
      // Reasoning is NOT stripped here: what a target may be sent back is the
      // egress family's rule, applied in render().
      messages: normalizeMessages(messages),
      tools: parseTools(body.tools),
      toolChoice: parseToolChoice(body.tool_choice),
      params: parseParams(body),
      stream: Boolean(body.stream),
    });
  }

  render(target: RenderTarget): Record<string, unknown> {
    assertToolFamily(this.tools, this.toolChoice, this.family);
    assertContentFamily(this.messages.flatMap(message => message.content), this.family);
    // Thinking blocks are kept, not stripped: this family REQUIRES the history's
    // thinking back when thinking mode is on — DeepSeek's Anthropic-compatible
    // endpoint answers a request whose assistant turns have none with
    // "content[].thinking in the thinking mode must be passed back" (4028).
    // Signed native thinking must remain at its original prefix position.
    // Only foreign histories need the legacy leading-reasoning normalization.
    const messages = this.messages.map(m => ({ role: m.role,
      content: partsToBlocks(m.anthropic ? m.content : orderReasoningFirst([m])[0]!.content) }));
    const p = this.params;
    // An OpenAI-family client that signalled caching intent gets the breakpoint
    // planted for it: on the last cacheable block of the last message, so each
    // turn's request caches the whole conversation prefix. A client's own
    // cache_control anywhere in that message wins. Wire accepts 5m/1h only.
    if (p.cacheHint) {
      const last = messages[messages.length - 1];
      const blocks = (last?.content ?? []) as Array<Record<string, unknown>>;
      const hasOwn = blocks.some((b) => b.cache_control != null);
      for (let i = blocks.length - 1; i >= 0 && !hasOwn; i--) {
        const b = blocks[i];
        if (b.type === "thinking" || b.type === "redacted_thinking") continue;
        b.cache_control = { type: "ephemeral", ...((p.cacheTtlMinutes ?? 30) > 5 ? { ttl: "1h" } : {}) };
        break;
      }
    }
    const cap = target.providerMaxOutputTokens;

    const out: Record<string, unknown> = { model: target.upstreamModel, messages };
    // Replay the client's own system blocks when they are still the prompt being
    // sent -- that is what keeps a `cache_control` breakpoint on the system
    // prompt alive across an Anthropic -> Anthropic hop.
    //
    // "Still the prompt" is decided by flattening them and comparing with the
    // effective `system`, rather than by tracking every place that can change
    // it. A step or stage override, a Micro Agent stage rebuild, an appended
    // tool reference: each rewrites `system`, and each therefore drops the stale
    // blocks here automatically. Nothing downstream has to remember to.
    const replayable = this.systemBlocks && systemToText(this.systemBlocks) === this.system;
    if (replayable) out.system = this.systemBlocks;
    else if (this.system) out.system = this.system;
    // Same-family native tools replay verbatim. Foreign raw declarations were
    // explicitly rejected before reaching this renderer.
    renderToolList(out, this.tools, this.family, (t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
      ...t.anthropic,
      ...(t.strict != null ? { strict: t.strict } : {}),
      ...(t.cacheControl != null ? { cache_control: t.cacheControl } : {}),
    }));
    if (this.toolChoice) out.tool_choice = toolChoiceToAnthropic(this.toolChoice);
    // OpenAI's parallel_tool_calls=false translates to this wire's
    // tool_choice.disable_parallel_tool_use (tool_choice defaults to auto).
    if (p.parallelToolCalls === false) {
      const tc = (out.tool_choice ?? { type: "auto" }) as Record<string, unknown>;
      if (tc.type === "auto" || tc.type === "any" || tc.type === "tool") out.tool_choice = { ...tc, disable_parallel_tool_use: true };
    }
    // Anthropic's sampling ranges are narrower than OpenAI's (temperature 0..1
    // vs 0..2); clamp instead of letting the upstream 400 the whole request.
    if (p.temperature != null) out.temperature = Math.min(Math.max(p.temperature, 0), 1);
    if (p.topP != null) out.top_p = Math.min(Math.max(p.topP, 0), 1);
    if (p.topK != null) out.top_k = p.topK;
    if (p.stop && p.stop.length) out.stop_sequences = p.stop;
    if (this.stream) out.stream = true;
    const ownOutput = p.passthrough?.family === "anthropic" ? p.passthrough.params.output_config : undefined;
    const output = ownOutput && typeof ownOutput === "object" && !Array.isArray(ownOutput) ? { ...ownOutput as Record<string, unknown> } : {};
    if (p.responseFormat?.type === "json_schema") output.format = { type: "json_schema", schema: p.responseFormat.schema };
    if (p.responseFormat?.type === "json_object") throw new FormatConversionError("json_object has no equivalent Anthropic structured output schema");
    if (p.anthropicEffort) output.effort = p.anthropicEffort;
    if (Object.keys(output).length) out.output_config = output;

    // `thinking` is emitted ONLY when a level was actually set -- by the client
    // or by a step/stage override. A request that said nothing carries no field,
    // so the provider's own default stands, including a provider that defaults
    // to thinking ON.
    //
    // This reverses an earlier fix, deliberately. DeepSeek's Anthropic-compatible
    // endpoint defaults V4 to thinking ON when the field is missing, then rejects
    // the request with "content[].thinking in the thinking mode must be passed
    // back" (4028) because the assistant turns replayed to it carry no thinking
    // blocks. Pinning {"type":"disabled"} onto every request silenced that -- by
    // disabling thinking for every caller who never asked to have it off. That
    // traded a visible error for an invisible loss of capability, and it breaks
    // outright against an upstream that rejects the field itself rather than
    // honouring it (AMD's /v1/messages answers `"thinking" is not supported for
    // this model. Remove the "thinking" parameter`, so a pinned disable makes
    // EVERY request through that egress fail, thinking or not).
    //
    // The 4028 is the real defect and belongs where it happens: the replayed
    // assistant turns must carry their thinking blocks. Until that is fixed,
    // surfacing 4028 is the correct behaviour. Do NOT re-pin the field to make
    // it go away.
    //
    // The policy still owns max_tokens: it bounds the client's own ceiling by
    // the provider's hard cap. It does NOT substitute one when the client named
    // none -- there is no built-in fallback any more, and this wire's own 400 is
    // what says so (see ir/thinkingFormat.ts's sibling note in ir/thinking.ts).
    const tf = ThinkingPolicy.anthropic(p.thinking ?? "disabled", p.maxTokens, cap, target.upstreamModel);
    if (p.thinking != null) {
      out.thinking = p.anthropicThinking ?? tf.thinking;
      if (tf.effort && !p.anthropicThinking) {
        // `output_config` is shared -- structured outputs live there too -- so an
        // effort merges INTO the client's object (`output`, built above) rather
        // than replacing it. An explicitly supplied effort (ingress or override)
        // outranks the level-derived default.
        out.output_config = { ...output, effort: p.anthropicEffort ?? tf.effort };
      }
    }
    if (tf.max_tokens != null) out.max_tokens = tf.max_tokens;
    applyNonCanonical(out, p, this.family);
    // OpenAI's `user` abuse-tracking id maps to metadata.user_id; a client's own
    // passthrough metadata (same family) wins.
    if (p.user) {
      const meta = (out.metadata ?? {}) as Record<string, unknown>;
      if (meta.user_id == null) out.metadata = { ...meta, user_id: p.user };
    }
    validateAnthropicBody(out, parseAnthropicVersion(target.anthropicVersion));
    return out;
  }
}

/** One canonical part as this wire's client blocks, private bytes as stored
 * (pre-rewrite presentation, used when no sealer is configured). */
function clientBlocks(p: ContentPart): unknown[] {
  switch (p.type) {
    case "reasoning":
      if (p.redacted) return [{ type: "redacted_thinking", data: p.signature ?? "" }];
      return [{ type: "thinking", thinking: p.text, ...(p.signature ? { signature: p.origin && p.origin !== "anthropic" ? encodeReasoning(p) : p.signature } : {}) }];
    case "opaque":
      return p.family === "anthropic" ? [structuredClone(p.value)] : [];
    case "text":
      return [{ type: "text", text: p.text, ...(p.citations ? { citations: p.citations } : {}) }];
    case "tool_use":
      return [p.serverTool
        ? { type: "server_tool_use", id: p.id, name: p.name, input: p.input ?? {}, caller: { type: "direct" } }
        : { type: "tool_use", id: p.id, name: p.name, input: p.input ?? {}, ...p.anthropic }];
    case "server_tool_result":
      // Two blocks, in the order this wire defines: the call the provider made,
      // then its result in the SAME assistant turn, paired by tool_use_id.
      // `blockType` comes from the tool's own contract, so this renderer
      // carries any result shape an adapter and operator agree on.
      return [
        ...(!p.resultOnly ? [{ type: "server_tool_use", id: p.id, name: p.name, input: p.input ?? {}, caller: { type: "direct" } }] : []),
        // A call a pause declined to run stays pending: the call block with no
        // result after it is the shape a client continues from, and inventing an
        // outcome would name a failure that never happened.
        // This wire models failure as its own content object, not as an array:
        // an error can therefore never be mistaken for an empty result set. The
        // code comes from the adapter when it named one.
        ...(!p.notExecuted ? [{
          type: p.blockType,
          tool_use_id: p.id,
          caller: { type: "direct" },
          content: p.errorCode !== undefined
            ? { type: `${p.blockType.includes("_tool_") ? p.blockType : p.blockType.replace(/_result$/, "_tool_result")}_error`, error_code: p.errorCode }
            : p.content,
        }] : []),
      ];
    default:
      return [];
  }
}

/** One citation without its allowlisted private fields. */
function publicCitation(citation: unknown): unknown {
  return (extractNativeFields({ type: ANTHROPIC_REPLAY.TEXT_BLOCK_TYPE, citations: [citation] }).value.citations as unknown[])[0];
}

// The shared block accumulator is C2's (manager ruling 3: `BlockAccumulator`
// on `StreamContext.blocks`); these two shapes are what this serializer uses
// of it until that type lands on the integration branch.
interface BoundBlock { part: ContentPart; binding: BlockBinding }
interface BlockSource { accept(ev: StreamEvent): BoundBlock | undefined }

/** The generation's writer plus block source, or undefined: render unsealed. */
function sealingOf(ctx: StreamContext): { sealer: ClientReplaySealer; blocks: BlockSource } | undefined {
  const blocks = (ctx as StreamContext & { blocks?: BlockSource }).blocks;
  return ctx.sealer && blocks ? { sealer: ctx.sealer, blocks } : undefined;
}

/** Ordinals the end record commits: a length stop retains no tool call (the
 * same keep/drop rule as the collected response). */
function retainedOrdinals(sealed: readonly BoundBlock[], stopReason: StopReason): number[] {
  const kept = new Set(pruneTruncatedToolCalls(sealed.map(block => block.part), stopReason));
  return sealed.filter(block => kept.has(block.part)).map(block => block.binding.ordinal);
}

/** A carrier-only thinking block (ARCH §6.2 Messages companion). */
function companionBlock(value: string): Record<string, unknown> {
  return { type: "thinking", thinking: "", signature: value };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The part as the client may see it: allowlisted private fields removed. */
function publicPart(p: ContentPart): ContentPart {
  if (p.type === "text" && p.citations) {
    const { value } = extractNativeFields({ type: ANTHROPIC_REPLAY.TEXT_BLOCK_TYPE, citations: p.citations });
    return value.citations === p.citations ? p : { ...p, citations: value.citations as unknown[] };
  }
  if (p.type === "opaque" && p.family === "anthropic" && isRecord(p.value)) {
    const { value } = extractNativeFields(p.value);
    return value === p.value ? p : { ...p, value };
  }
  return p;
}

/**
 * Client blocks of one PUBLIC part with its sealed values placed (ARCH §6.2):
 * thinking carries the first value in `signature`, redacted thinking in
 * `data` (and disappears without one: it has nothing public), every other
 * block is followed by companions; extra fragments always become companions.
 * Never emits a pre-rewrite private field.
 */
function sealedBlocks(p: ContentPart, values: readonly string[]): unknown[] {
  const [first, ...rest] = values;
  if (p.type === "reasoning") {
    const redacted = p.binding?.replay?.kind === "anthropic_redacted" || p.redacted === true;
    if (first === undefined) return redacted ? [] : [{ type: "thinking", thinking: p.text }];
    return [redacted ? { type: "redacted_thinking", data: first } : { type: "thinking", thinking: p.text, signature: first }, ...rest.map(companionBlock)];
  }
  return [...clientBlocks(p), ...values.map(companionBlock)];
}

/** Buffered client content with every bound block sealed and the end record
 * appended within the turn (ARCH §6.1–§6.2). Bindings are stamped upstream;
 * parts without one are presented with no private bytes. */
function sealedContent(parts: readonly ContentPart[], sealer: ClientReplaySealer): unknown[] {
  const retained: number[] = [];
  const content = parts.flatMap(p => {
    const shown = publicPart(p);
    const binding = (p as BoundPart).binding;
    if (!binding) return sealedBlocks(shown, []);
    retained.push(binding.ordinal);
    return sealedBlocks(shown, sealer.closeBlock(shown, binding));
  });
  return retained.length ? [...content, ...sealer.finish(retained).map(companionBlock)] : content;
}

/** SSE event names of this wire's stream. */
const WIRE_EVENT = Object.freeze({
  messageStart: "message_start", blockStart: "content_block_start", blockDelta: "content_block_delta",
  blockStop: "content_block_stop", messageDelta: "message_delta", messageStop: "message_stop", error: "error",
});

type BlockState = { block: Record<string, unknown>; args: string[]; hasDelta: boolean; highSurrogate: boolean };

/** The native replay of a closed thinking/redacted block, unless its value is a
 * legacy Hydrogen v1 envelope (that one restores old fields only). */
function reasoningReplay(block: Record<string, unknown>): PartReplay | undefined {
  const redacted = block.type === "redacted_thinking";
  const value = redacted ? block.data : block.signature;
  if (typeof value !== "string" || decodeReasoning(value)) return undefined;
  if (redacted) return value ? { kind: "anthropic_redacted", data: value } : undefined;
  return { kind: "anthropic_signature", signature: value };
}

/** The allowlisted private fields of a native block as replay (ARCH §2.4). */
function nativeReplay(block: Record<string, unknown>): PartReplay | undefined {
  const { native } = extractNativeFields(block);
  return native ? { kind: "anthropic_native", fields: native } : undefined;
}

/**
 * The upstream stream state machine, fed one wire event at a time. Shared by
 * live streams and buffered bodies so both yield identical canonical events.
 */
class AnthropicEventParser {
  done = false;
  private stopReason: StopReason = null;
  private rawUsage: Record<string, unknown> = {};
  private anthropic: Record<string, unknown> = {};
  /** First message_start wins; see the duplicate guard below. */
  private started = false;
  private readonly blocks = new Map<number, BlockState>();
  private argumentBytes = 0;

  private checkArguments(): void {
    if (this.argumentBytes > MAX_TOOL_ARGUMENT_BYTES) throw new UpstreamStreamError("Upstream tool arguments exceed the 25 MiB limit");
  }

  private appendArguments(state: BlockState, text: string): void {
    let added = Buffer.byteLength(text);
    if (text) {
      const first = text.charCodeAt(0), last = text.charCodeAt(text.length - 1);
      if (state.highSurrogate) added += first >= 0xdc00 && first <= 0xdfff ? 1 : 3;
      state.highSurrogate = last >= 0xd800 && last <= 0xdbff;
      if (state.highSurrogate) added -= 3;
    }
    this.argumentBytes += added;
    this.checkArguments();
    state.args.push(text); state.hasDelta = true;
  }

  private accounting(data: Record<string, unknown>): void {
    this.rawUsage = mergeUsageSnapshot(this.rawUsage, data.usage);
    this.anthropic = { ...this.anthropic, ...pickFields(data, RESPONSE_METADATA) };
    if (Object.hasOwn(data, "stop_reason")) this.stopReason = stopReasonToStop(data.stop_reason as string | null);
  }

  *frame(type: string, data: Record<string, unknown>): Generator<StreamEvent> {
    if (type === WIRE_EVENT.error || data.error != null) {
      yield { ...providerErrorEvent(data.error ?? data, usageOf(this.rawUsage)), anthropic: this.anthropic };
      this.done = true;
      return;
    }
    switch (type) {
      case WIRE_EVENT.messageStart: {
        // A second message_start is malformed upstream data. The stream has
        // already announced its identity and usage, so resetting them would
        // rewrite accounting the client already saw (and emit a second
        // `start`). DSH rejects the duplicate; the proxy keeps the first.
        if (this.started) break;
        this.started = true;
        const message = (data.message ?? {}) as Record<string, unknown>;
        this.accounting(message);
        const usage = usageOf(this.rawUsage);
        yield { type: "start", id: String(message.id ?? genId("msg")), model: String(message.model ?? ""), created: nowSeconds(),
          inputTokens: usage.promptTokens, cachedInputTokens: usage.cachedInputTokens,
          cacheCreationInputTokens: usage.cacheCreationInputTokens, usage, anthropic: this.anthropic };
        break;
      }
      case WIRE_EVENT.blockStart: {
        const index = num(data.index);
        const block = structuredClone((data.content_block ?? {}) as Record<string, unknown>);
        this.blocks.set(index, { block, args: [], hasDelta: false, highSurrogate: false });
        if (block.type === "tool_use") {
          yield { type: "tool_start", index, id: String(block.id ?? genId("toolu")), name: String(block.name ?? ""), family: "anthropic",
            ...(CALL_METADATA.some(key => Object.hasOwn(block, key)) ? { anthropic: pickFields(block, CALL_METADATA) } : {}) };
        } else if (block.type === "text") {
          yield { type: "text_start", index, part: { type: "text", text: "",
            ...(Array.isArray(block.citations) ? { citations: [] } : {}),
            ...(block.cache_control != null ? { cacheControl: block.cache_control } : {}) } };
          if (typeof block.text === "string" && block.text) yield { type: "text_delta", index, text: block.text };
          for (const citation of Array.isArray(block.citations) ? block.citations : []) yield { type: "citations_delta", index, citation };
        } else if (block.type === "thinking" || block.type === "redacted_thinking") {
          const redacted = block.type === "redacted_thinking";
          const signature = redacted ? block.data : block.signature;
          // A redacted block's whole payload arrives here (ARCH §2.5).
          const replay = redacted ? reasoningReplay(block) : undefined;
          yield { type: "reasoning_start", index, origin: "anthropic",
            ...(typeof signature === "string" ? { signature } : {}), ...(redacted ? { redacted: true } : {}), ...(replay ? { replay } : {}) };
          if (!redacted && typeof block.thinking === "string" && block.thinking) yield { type: "reasoning_delta", index, text: block.thinking };
        }
        break;
      }
      case WIRE_EVENT.blockDelta: {
        const index = num(data.index);
        const state = this.blocks.get(index);
        if (!state) break;
        const delta = (data.delta ?? {}) as Record<string, unknown>;
        if (state.block.type === "text" && delta.type === "text_delta" && typeof delta.text === "string") {
          yield { type: "text_delta", index, text: delta.text };
        } else if (state.block.type === "text" && delta.type === "citations_delta" && Object.hasOwn(delta, "citation")) {
          // Kept on the block so its close can capture the private citation fields.
          state.block.citations = [...(Array.isArray(state.block.citations) ? state.block.citations : []), delta.citation];
          yield { type: "citations_delta", index, citation: delta.citation };
        } else if (state.block.type === "thinking" && delta.type === "thinking_delta" && typeof delta.thinking === "string") {
          yield { type: "reasoning_delta", index, text: delta.thinking };
        } else if (state.block.type === "thinking" && delta.type === "signature_delta" && typeof delta.signature === "string") {
          state.block.signature = String(state.block.signature ?? "") + delta.signature;
        } else if ((state.block.type === "tool_use" || state.block.type === "server_tool_use") && delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
          this.appendArguments(state, delta.partial_json);
          if (state.block.type === "tool_use") yield { type: "tool_args_delta", index, delta: delta.partial_json };
        }
        // Unknown event/delta extensions are ignored, never interpreted as text.
        break;
      }
      case WIRE_EVENT.blockStop: {
        const index = num(data.index);
        const state = this.blocks.get(index);
        if (!state) break;
        this.blocks.delete(index);
        yield* this.closeBlock(index, state);
        break;
      }
      case WIRE_EVENT.messageDelta: {
        this.accounting(data);
        this.accounting((data.delta ?? {}) as Record<string, unknown>);
        yield { type: "usage", usage: usageOf(this.rawUsage) };
        break;
      }
      case WIRE_EVENT.messageStop:
        this.accounting(data);
        yield { type: "finish", stopReason: this.stopReason, usage: usageOf(this.rawUsage), anthropic: this.anthropic,
          ...(this.blocks.size ? { incomplete: true } : {}) };
        this.done = true;
        break;
    }
  }

  private *closeBlock(index: number, state: BlockState): Generator<StreamEvent> {
    const block = state.block;
    if (block.type === "tool_use" || block.type === "server_tool_use") {
      if (state.highSurrogate) { this.argumentBytes += 3; this.checkArguments(); }
      const args = state.hasDelta ? state.args.join("") : JSON.stringify(block.input ?? {});
      if (!state.hasDelta) { this.argumentBytes += Buffer.byteLength(args); this.checkArguments(); }
      // A client tool call is validated at the terminal finish
      // (guardToolArguments): only the stop reason tells a max-tokens cut,
      // whose call is dropped, from malformed JSON. A server tool block is
      // complete content now, so it is parsed here.
      if (block.type === "server_tool_use") block.input = parseToolArguments(args);
      if (block.type === "tool_use") {
        if (!state.hasDelta) yield { type: "tool_args_delta", index, delta: args };
        yield { type: "tool_stop", index };
      } else yield { type: "content_part", index, part: nativeBlock(block) };
    } else if (block.type === "text") {
      const replay = nativeReplay(block);
      yield { type: "text_stop", index, ...(replay ? { replay } : {}) };
    } else if (block.type === "thinking" || block.type === "redacted_thinking") {
      const signature = block.type === "redacted_thinking" ? block.data : block.signature;
      const legacy = typeof signature === "string" ? decodeReasoning(signature) : null;
      const replay = reasoningReplay(block);
      yield { type: "reasoning_stop", index, origin: legacy?.origin ?? "anthropic", id: legacy?.itemId,
        ...(typeof signature === "string" ? { signature: legacy?.signature ?? signature } : {}),
        ...(block.type === "redacted_thinking" ? { redacted: true } : {}), ...(replay ? { replay } : {}) };
    } else yield { type: "content_part", index, part: nativeBlock(block) };
  }

  /** EOF, including a stream with only metadata, never proves completion. */
  *end(): Generator<StreamEvent> {
    if (this.done) return;
    this.done = true;
    yield { type: "finish", stopReason: this.stopReason, usage: usageOf(this.rawUsage), anthropic: this.anthropic, incomplete: true };
  }
}

export class AnthropicResponse extends Response {
  readonly family = "anthropic" as const;

  static parse(body: Record<string, unknown>): AnthropicResponse {
    const content = blocksToParts(body.content, new Map(), true);
    const usage = (body.usage ?? {}) as Record<string, unknown>;
    return new AnthropicResponse({
      id: String(body.id ?? genId("msg")),
      model: String(body.model ?? ""),
      created: nowSeconds(),
      content,
      stopReason: stopReasonToStop(body.stop_reason as string | null),
      anthropic: pickFields(body, RESPONSE_METADATA),
      // This wire reports `input_tokens` EXCLUSIVE of both cache counters; the
      // converter folds it back into the canonical inclusive prompt count
      // (ir/usage.ts) exactly as the streamed path does.
      usage: usageOf(usage),
    });
  }

  /** `opts.thinkingFormat` names a Chat Completions field; this wire has one
   * native thinking block and no field to choose between. The content-level
   * formats (`think_tags`, `none`) were already applied before rendering. */
  renderSelf(model: string, opts?: RenderOptions): Record<string, unknown> {
    assertContentFamily(this.content, this.family);
    const content = opts?.sealer ? sealedContent(this.content, opts.sealer) : this.content.flatMap(clientBlocks);
    // Native zero-output cache prewarm is genuinely empty, not invented text.
    if (content.length === 0 && !this.anthropic) content.push({ type: "text", text: "" });
    return {
      ...this.anthropic,
      id: this.id,
      type: "message",
      role: "assistant",
      model,
      content,
      stop_reason: responseStop(this.stopReason, this.anthropic),
      stop_sequence: this.anthropic?.stop_sequence ?? null,
      // Back to this wire's exclusive convention: its clients add the three
      // together, so leaving the cache share inside input_tokens would make
      // every cached turn count twice. One emitter for both the buffered and
      // streamed replies keeps those two answers equal, raw GA details included.
      usage: streamUsage(this.usage),
    };
  }

  static async *parseStream(readable: AsyncIterable<Buffer | string>): AsyncGenerator<StreamEvent> {
    const parser = new AnthropicEventParser();
    for await (const frame of parseSSE(readable)) {
      // Some compatible gateways end the body with OpenAI's sentinel even on
      // this wire; it terminates the stream either way, and without a
      // message_stop the finish below is correctly reported as incomplete.
      if (frame.data.trim() === "[DONE]") break;
      const data = frameData(frame);
      if (!data) continue;
      yield* parser.frame(frame.event ?? String(data.type ?? ""), data);
      if (parser.done) return;
    }
    yield* parser.end();
  }

  /**
   * A buffered upstream body as the SAME canonical events its stream would
   * produce (ARCH §2.5, manager ruling 1): the body is replayed through the
   * stream parser as one message_start, a start/stop pair per block and a
   * message_stop, so per-part replay rides the block-closing events.
   */
  static *events(body: Record<string, unknown>): Generator<StreamEvent> {
    const parser = new AnthropicEventParser();
    const { content, ...message } = body;
    const blocks = Array.isArray(content) ? content : [];
    const frames: Array<[string, Record<string, unknown>]> = [
      [WIRE_EVENT.messageStart, { message }],
      ...blocks.flatMap((block, index): Array<[string, Record<string, unknown>]> => [
        [WIRE_EVENT.blockStart, { index, content_block: block }], [WIRE_EVENT.blockStop, { index }]]),
      [WIRE_EVENT.messageStop, {}],
    ];
    for (const [type, data] of frames) {
      yield* parser.frame(type, data);
      if (parser.done) return;
    }
    yield* parser.end();
  }

  static async *serializeStream(events: AsyncGenerator<StreamEvent>, ctx: StreamContext): AsyncGenerator<string> {
    let id = genId("msg");
    let usage: Usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    let anthropic: Record<string, unknown> = {};
    let started = false;
    let nextIndex = 0;
    const usedIndexes = new Set<number>();
    const textIndexes = new Map<number, number>();
    let implicitText: number | undefined;
    type ReasoningState = { index: number; text: string; signature?: string; id?: string; origin?: "anthropic" | "openai_responses" | "openai_completion"; redacted?: boolean;
      /** Sealed redacted block: its start waits for the sealed value at close. */
      held?: boolean };
    // Sealing needs both the generation's writer and the shared block
    // accumulator; without them this wire renders exactly as before.
    const seal = sealingOf(ctx);
    const sealed: BoundBlock[] = [];
    const reasoning = new Map<number, ReasoningState>();
    let implicitReasoning: ReasoningState | undefined;
    const toolMap = new Map<number, number>();
    const serverToolIndexes = new Map<string, number>();
    const frame = (event: string, data: Record<string, unknown>): string =>
      `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`;
    const allocate = (preferred?: number): number => {
      const index = preferred != null && !usedIndexes.has(preferred) ? preferred : nextIndex;
      usedIndexes.add(index); nextIndex = Math.max(nextIndex, index + 1);
      return index;
    };
    const startMessage = (): string => {
      started = true;
      return frame("message_start", { message: { ...anthropic, id, type: "message", role: "assistant", model: ctx.model,
        content: [], stop_reason: null, stop_sequence: null, usage: streamUsage(usage) } });
    };
    function* closeImplicit(): Generator<string> {
      if (implicitText != null) {
        yield frame("content_block_stop", { index: implicitText }); implicitText = undefined;
      }
      if (implicitReasoning) {
        yield* closeReasoning(implicitReasoning); implicitReasoning = undefined;
      }
    }
    /** A carrier-only thinking block per value, each at a fresh index. */
    function* companions(values: readonly string[]): Generator<string> {
      for (const value of values) {
        const index = allocate();
        yield frame("content_block_start", { index, content_block: { type: "thinking", thinking: "" } });
        yield frame("content_block_delta", { index, delta: { type: "signature_delta", signature: value } });
        yield frame("content_block_stop", { index });
      }
    }
    /** Seal one closed block; its values in transport order (none without sealing). */
    const sealBlock = (bound: BoundBlock | undefined): readonly string[] => {
      if (!seal || !bound) return [];
      sealed.push(bound);
      return seal.sealer.closeBlock(publicPart(bound.part), bound.binding);
    };
    function* closeSealedReasoning(state: ReasoningState, values: readonly string[]): Generator<string> {
      const [first, ...rest] = values;
      if (state.held) {
        if (first === undefined) return;
        yield frame("content_block_start", { index: state.index, content_block: { type: "redacted_thinking", data: first } });
      } else if (first !== undefined) {
        yield frame("content_block_delta", { index: state.index, delta: { type: "signature_delta", signature: first } });
      }
      yield frame("content_block_stop", { index: state.index });
      yield* companions(rest);
    }
    function* closeReasoning(state: ReasoningState): Generator<string> {
      // An unsealed close under sealing never publishes a raw provider value.
      if (seal) { yield* closeSealedReasoning(state, []); return; }
      if (state.signature !== undefined && !state.redacted) {
        const signature = state.origin && state.origin !== "anthropic"
          ? encodeReasoning({ type: "reasoning", text: state.text, signature: state.signature, itemId: state.id, origin: state.origin }) : state.signature;
        yield frame("content_block_delta", { index: state.index, delta: { type: "signature_delta", signature } });
      }
      yield frame("content_block_stop", { index: state.index });
    }
    const reasoningStart = (state: ReasoningState): string | undefined => state.held ? undefined : frame("content_block_start", {
      index: state.index, content_block: state.redacted
        ? { type: "redacted_thinking", data: state.signature ?? "" } : { type: "thinking", thinking: "" },
    });

    for await (const ev of events) {
      assertStreamFamily(ev, "anthropic");
      const bound = seal?.blocks.accept(ev);
      if (ev.type === "start") {
        id = ev.id || id;
        anthropic = pickFields(ev.anthropic ?? {}, RESPONSE_METADATA);
        usage = ev.usage ?? { promptTokens: ev.inputTokens ?? 0, completionTokens: 0, totalTokens: ev.inputTokens ?? 0,
          ...(ev.cachedInputTokens != null ? { cachedInputTokens: ev.cachedInputTokens } : {}),
          ...(ev.cacheCreationInputTokens != null ? { cacheCreationInputTokens: ev.cacheCreationInputTokens } : {}) };
        yield startMessage();
        continue;
      }
      if (ev.type === "usage") { usage = ev.usage; continue; }
      if (ev.type === "logprobs") continue;
      // Legacy producers may omit start; still provide a valid wire envelope.
      if (!started) yield startMessage();
      switch (ev.type) {
        case "text_start": {
          yield* closeImplicit();
          const index = allocate(ev.index);
          textIndexes.set(ev.index, index);
          const part: ContentPart = ev.part ?? { type: "text", text: "" };
          yield frame("content_block_start", { index, content_block: partsToBlocks([seal ? publicPart(part) : part])[0] });
          break;
        }
        case "text_delta": {
          let index = ev.index == null ? implicitText : textIndexes.get(ev.index);
          if (index == null) {
            yield* closeImplicit();
            index = allocate(ev.index);
            if (ev.index == null) implicitText = index;
            else textIndexes.set(ev.index, index);
            yield frame("content_block_start", { index, content_block: { type: "text", text: "" } });
          }
          yield frame("content_block_delta", { index, delta: { type: "text_delta", text: ev.text } });
          break;
        }
        case "citations_delta": {
          let index = textIndexes.get(ev.index);
          if (index == null) {
            yield* closeImplicit(); index = allocate(ev.index); textIndexes.set(ev.index, index);
            yield frame("content_block_start", { index, content_block: { type: "text", text: "" } });
          }
          yield frame("content_block_delta", { index, delta: { type: "citations_delta", citation: seal ? publicCitation(ev.citation) : ev.citation } });
          break;
        }
        case "text_stop": {
          const index = textIndexes.get(ev.index);
          if (index != null) { yield frame("content_block_stop", { index }); textIndexes.delete(ev.index); }
          yield* companions(sealBlock(bound));
          break;
        }
        case "reasoning_start": {
          yield* closeImplicit();
          const state: ReasoningState = { index: allocate(ev.index), text: "", signature: ev.signature, id: ev.id, origin: ev.origin, redacted: ev.redacted,
            ...(seal && (ev.redacted || ev.replay?.kind === "anthropic_redacted") ? { held: true, redacted: true } : {}) };
          if (ev.index == null) implicitReasoning = state;
          else reasoning.set(ev.index, state);
          const start = reasoningStart(state);
          if (start) yield start;
          break;
        }
        case "reasoning_delta": {
          let state = ev.index == null ? implicitReasoning : reasoning.get(ev.index);
          if (!state) {
            yield* closeImplicit();
            state = { index: allocate(ev.index), text: "" };
            if (ev.index == null) implicitReasoning = state;
            else reasoning.set(ev.index, state);
            yield reasoningStart(state)!;
          }
          if (!state.redacted) {
            state.text += ev.text;
            yield frame("content_block_delta", { index: state.index, delta: { type: "thinking_delta", thinking: ev.text } });
          }
          break;
        }
        case "reasoning_stop": {
          let state = ev.index == null ? implicitReasoning : reasoning.get(ev.index);
          if (!state && (ev.signature !== undefined || ev.redacted || ev.replay !== undefined)) {
            yield* closeImplicit();
            const redacted = ev.redacted || ev.replay?.kind === "anthropic_redacted";
            state = { index: allocate(ev.index), text: "", signature: ev.signature, redacted: ev.redacted, id: ev.id, origin: ev.origin,
              ...(seal && redacted ? { held: true, redacted: true } : {}) };
            const start = reasoningStart(state);
            if (start) yield start;
          }
          if (state) {
            state.signature = ev.signature ?? state.signature; state.id = ev.id ?? state.id; state.origin = ev.origin ?? state.origin;
            if (seal) yield* closeSealedReasoning(state, sealBlock(bound));
            else yield* closeReasoning(state);
            if (ev.index == null) implicitReasoning = undefined;
            else reasoning.delete(ev.index);
          }
          break;
        }
        case "tool_start": {
          yield* closeImplicit();
          const index = allocate(ev.index); toolMap.set(ev.index, index);
          yield frame("content_block_start", { index, content_block: { type: "tool_use", id: ev.id, name: ev.name, input: {}, ...ev.anthropic } });
          break;
        }
        case "tool_args_delta": {
          const index = toolMap.get(ev.index);
          if (index != null) yield frame("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: ev.delta } });
          break;
        }
        case "tool_stop": {
          const index = toolMap.get(ev.index);
          if (index != null) { yield frame("content_block_stop", { index }); toolMap.delete(ev.index); }
          yield* companions(sealBlock(bound));
          break;
        }
        case "content_part": {
          yield* closeImplicit();
          for (const [offset, block] of partsToBlocks([seal ? publicPart(ev.part) : ev.part]).entries()) {
            const index = allocate(offset === 0 ? ev.index : undefined);
            yield frame("content_block_start", { index, content_block: block });
            yield frame("content_block_stop", { index });
          }
          yield* companions(sealBlock(bound));
          break;
        }
        case "server_tool_start": {
          yield* closeImplicit();
          if (ev.resultOnly) break;
          const index = allocate(); serverToolIndexes.set(ev.id, index);
          yield frame("content_block_start", { index, content_block: { type: "server_tool_use", id: ev.id, name: ev.name, input: ev.input ?? {}, caller: { type: "direct" } } });
          break;
        }
        case "server_tool_result": {
          yield* closeImplicit();
          const callIndex = serverToolIndexes.get(ev.id);
          if (callIndex != null) yield frame("content_block_stop", { index: callIndex });
          serverToolIndexes.delete(ev.id);
          if (ev.notExecuted) break;
          const index = allocate();
          yield frame("content_block_start", { index, content_block: { type: ev.blockType, tool_use_id: ev.id, caller: { type: "direct" },
            content: ev.errorCode !== undefined ? { type: `${ev.blockType.includes("_tool_") ? ev.blockType : ev.blockType.replace(/_result$/, "_tool_result")}_error`, error_code: ev.errorCode } : ev.content } });
          yield frame("content_block_stop", { index });
          break;
        }
        case "finish": {
          // Truncation/failure must never be made to look like a clean terminal.
          if (ev.incomplete || ev.error) return;
          yield* closeImplicit();
          for (const state of reasoning.values()) yield* closeReasoning(state);
          for (const index of [...textIndexes.values(), ...toolMap.values(), ...serverToolIndexes.values()]) yield frame("content_block_stop", { index });
          reasoning.clear(); textIndexes.clear(); toolMap.clear(); serverToolIndexes.clear();
          // The end record commits only the retained, finalized blocks (§6.3).
          if (seal && sealed.length) yield* companions(seal.sealer.finish(retainedOrdinals(sealed, ev.stopReason)));
          if (ev.usage) usage = ev.usage;
          anthropic = { ...anthropic, ...pickFields(ev.anthropic ?? {}, RESPONSE_METADATA) };
          yield frame("message_delta", { delta: { ...anthropic,
            stop_reason: responseStop(ev.stopReason, anthropic), stop_sequence: anthropic.stop_sequence ?? null }, usage: streamUsage(usage) });
          yield frame("message_stop", {});
          break;
        }
      }
    }
  }
}

/** Cumulative stream snapshots replace supplied counters, never add them. A
 * partial nested cache/server-tool object retains earlier unspecified fields. */
function mergeUsageSnapshot(previous: Record<string, unknown>, incoming: unknown): Record<string, unknown> {
  if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) return previous;
  return { ...previous, ...Object.fromEntries(Object.entries(incoming).map(([key, value]) => {
    const prior = Object.hasOwn(previous, key) ? previous[key] : undefined;
    return [key, value && typeof value === "object" && !Array.isArray(value)
      ? mergeUsageSnapshot(prior && typeof prior === "object" && !Array.isArray(prior) ? prior as Record<string, unknown> : {}, value) : value];
  })) };
}

/** Canonical usage from this wire's exclusive split, plus GA raw details. */
function usageOf(raw: Record<string, unknown>): Usage {
  const cachedInputTokens = numOrUndef(raw.cache_read_input_tokens);
  const cacheCreationInputTokens = numOrUndef(raw.cache_creation_input_tokens);
  const promptTokens = foldCacheIntoPrompt(num(raw.input_tokens), cachedInputTokens, cacheCreationInputTokens);
  const completionTokens = num(raw.output_tokens);
  const reasoningTokens = thinkingTokens(raw);
  // Canonical counters need no duplicate metadata. Preserve unknown nested
  // details; the renderers reconstruct thinking_tokens from reasoningTokens.
  const { input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens, ...details } = raw;
  if (reasoningTokens != null) {
    const { thinking_tokens, ...outputDetails } = raw.output_tokens_details as Record<string, unknown>;
    if (Object.keys(outputDetails).length) details.output_tokens_details = outputDetails;
    else delete details.output_tokens_details;
  }
  return { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens,
    ...(Object.keys(details).length ? { anthropic: structuredClone(details) } : {}),
    ...(cachedInputTokens != null ? { cachedInputTokens } : {}),
    ...(cacheCreationInputTokens != null ? { cacheCreationInputTokens } : {}),
    ...(reasoningTokens != null ? { reasoningTokens } : {}) };
}

/** Restore the exclusive split without dropping raw nested usage details. */
function streamUsage(usage: Usage): Record<string, unknown> {
  return { ...usage.anthropic, input_tokens: uncachedPromptTokens(usage), output_tokens: usage.completionTokens,
    ...(usage.reasoningTokens != null ? { output_tokens_details: {
      ...((usage.anthropic?.output_tokens_details ?? {}) as Record<string, unknown>), thinking_tokens: usage.reasoningTokens } } : {}),
    ...(usage.cachedInputTokens != null ? { cache_read_input_tokens: usage.cachedInputTokens } : {}),
    ...(usage.cacheCreationInputTokens != null ? { cache_creation_input_tokens: usage.cacheCreationInputTokens } : {}) };
}

registerFormat("anthropic", { request: AnthropicRequest, response: AnthropicResponse });

export { stopReasonToStop, stopToAnthropic };

function thinkingTokens(usage: Record<string, unknown>): number | undefined {
  return numOrUndef((usage.output_tokens_details as Record<string, unknown> | undefined)?.thinking_tokens);
}
