// Adapted from @earendil-works/pi-ai@1.5.2 dist/api/google-shared.js (request rules: convertMessages,
// mapToolChoice, resolveGoogleFunctionCallingMode, supportsGoogleStrictToolSampling) and
// @deepseek-ai/dsh-llm-pi-ai@0.2.2-rc.5 src/context.ts (mid-conversation system-reminder rule,
// tool-name recovery) (MIT, Copyright (c) 2025 Mario Zechner; Copyright (c) 2026 Earendil Inc.;
// Copyright (c) 2026 DeepSeek). Modified for Hydrogen. See THIRD_PARTY_NOTICES.md.
import { genId } from "../../../util/ids";
import {
  CarrierRuns, isRedactedReasoning, textOf,
  type ContentPart, type FileSource, type ImagePart, type Message, type Tool, type ToolChoice, type ToolResultPart, type ToolUsePart,
} from "../../ir/content";
import type { GenerationParams, ResponseFormat } from "../../ir/params";
import { parsedMessages, type ParseOptions, type RenderTarget } from "../../ir/request";
import type { AnthropicVersion } from "../anthropicVersion";
import { isAnthropicPrewarm } from "../anthropicVersion";
import { isEnvelopeValue } from "../../envelope/recognize";
import { isGeminiAtLeastIdMajor, normalizeGoogleToolId, requiresToolCallId } from "../../context/protocols/google";
import { WireRequest } from "../base";
import { FormatConversionError } from "../errors";
import {
  applyNonCanonical, assertContentFamily, assertOwnFileId, assertToolFamily, boolOrUndef, capMaxTokens, collectPassthrough,
  numOrUndef, parseStop, strOrUndef,
} from "../wire";
import {
  GOOGLE_PART, inlineData, isRecord, isTextPart, isThinkingPart, partsOf, supportsMultimodalFunctionResponse, withoutSignature,
  type GooglePart,
} from "./parts";
import { rewriteConstAsEnum } from "./schema";
import { defaultThinkingConfig, googleThinkingConfig, parseThinkingConfig } from "./thinking";

/** Fixed values of the Google request codec (ARCH §5.4 "Request"). */
export const GOOGLE_REQUEST = Object.freeze({
  /** Body keys the codec models; the rest is same-protocol passthrough. */
  RESERVED: new Set(["model", "contents", "systemInstruction", "tools", "toolConfig", "generationConfig"]),
  /** `generationConfig` keys the codec models; the rest rides in passthrough. */
  GENERATION_RESERVED: new Set(["temperature", "topP", "topK", "maxOutputTokens", "stopSequences", "seed", "presencePenalty",
    "frequencyPenalty", "candidateCount", "responseLogprobs", "logprobs", "responseMimeType", "responseJsonSchema",
    "responseSchema", "thinkingConfig"]),
  GENERATION_CONFIG: "generationConfig",
  MODEL_PREFIX: "models/",
  JSON_MIME: "application/json",
  IMAGE_MIME_PREFIX: "image/",
  /** Media URIs Gemini reads itself (Cloud Storage, its Files API). */
  FILE_URI_PREFIXES: Object.freeze(["gs://", "https://generativelanguage.googleapis.com/"]),
  MODE: Object.freeze({ AUTO: "AUTO", NONE: "NONE", ANY: "ANY", VALIDATED: "VALIDATED" }),
  FUNCTION_CALLING_CONFIG: "functionCallingConfig",
  FUNCTION_DECLARATIONS: "functionDeclarations",
  SYSTEM_SEPARATOR: "\n\n",
  /** DSH `<system-reminder>` wrapping of a later system message. */
  REMINDER_OPEN: "<system-reminder>\n",
  REMINDER_CLOSE: "\n</system-reminder>",
  REMINDER_END_TAG: "</system-reminder>",
  REMINDER_END_TAG_ESCAPED: "<\\/system-reminder>",
  /** DSH's name for a result whose call is not in the history. */
  UNKNOWN_TOOL_NAME: "unknown",
  RESULT_TEXT_SEPARATOR: "\n",
  /** pi-ai: response value of an image-only result, and the follow-up turn
   * that carries result images for models without multimodal responses. */
  IMAGE_ONLY_RESULT: "(see attached image)",
  RESULT_IMAGE_TURN_TEXT: "Tool result image:",
  CALL_ID_PREFIX: "call",
  MAX_CANDIDATES: 1,
  PROVIDER_LABEL: "Google Gemini",
});

const FAMILY = GOOGLE_PART.FAMILY;

// --- client -> canonical --------------------------------------------------

/** Receives one client carrier value and the canonical index of the part it
 * was attached to (absent for a carrier-only companion). */
type CarrierSink = (value: string, directPart?: number) => void;

/**
 * Call ids of the request in wire order. A call the client sent without an id
 * gets a fresh handle, and a result without an id takes the oldest unanswered
 * handle of its function name (Gemini < 3 pairs by name).
 */
class CallLedger {
  private readonly unanswered = new Map<string, string[]>();

  call(name: string, id: string | undefined): string {
    if (id !== undefined) return id;
    const handle = genId(GOOGLE_REQUEST.CALL_ID_PREFIX);
    this.unanswered.set(name, [...(this.unanswered.get(name) ?? []), handle]);
    return handle;
  }

  result(name: string, id: string | undefined): string {
    return id ?? this.unanswered.get(name)?.shift() ?? genId(GOOGLE_REQUEST.CALL_ID_PREFIX);
  }
}

/** A part the codec does not model, kept verbatim for same-protocol replay;
 * a file reference is required (an incapable target must reject it). */
function nativePart(part: GooglePart): ContentPart | undefined {
  const value = withoutSignature(part);
  if (Object.keys(value).length === 0) return undefined;
  return { type: "opaque", family: FAMILY, value, ...(GOOGLE_PART.FILE_DATA in value ? { required: true } : {}) };
}

/** Inline media: an image part for images, else a base64 file. */
function mediaPart(value: Record<string, unknown>): ContentPart {
  const mediaType = String(value.mimeType ?? "");
  const data = String(value.data ?? "");
  return mediaType.startsWith(GOOGLE_REQUEST.IMAGE_MIME_PREFIX)
    ? { type: "image", source: { kind: "base64", mediaType, data } }
    : { type: "file", source: { kind: "base64", mediaType, data } };
}

/** Readable text of a function response value. */
function responseText(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value ?? "");
}

function toolResult(response: Record<string, unknown>, calls: CallLedger): ToolResultPart {
  const body = isRecord(response.response) ? response.response : {};
  const isError = body.error !== undefined;
  const value = isError ? body.error : Object.hasOwn(body, "output") ? body.output : body;
  const media = Array.isArray(response.parts) ? response.parts.filter(isRecord).flatMap(p => isRecord(p[GOOGLE_PART.INLINE_DATA]) ? [mediaPart(p[GOOGLE_PART.INLINE_DATA] as Record<string, unknown>)] : []) : [];
  return {
    type: "tool_result", toolUseId: calls.result(String(response.name ?? ""), strOrUndef(response.id)),
    content: [{ type: "text", text: responseText(value) }, ...media], ...(isError ? { isError: true } : {}),
  };
}

/** One client part of a model turn; empty text (a companion or tail) has no
 * public content. */
function modelContent(part: GooglePart, calls: CallLedger): ContentPart | undefined {
  const call = part[GOOGLE_PART.FUNCTION_CALL];
  if (isRecord(call)) {
    const name = String(call.name ?? "");
    return { type: "tool_use", id: calls.call(name, strOrUndef(call.id)), name, input: call.args ?? {} };
  }
  if (isTextPart(part)) {
    const text = part[GOOGLE_PART.TEXT] as string;
    return !text ? undefined : isThinkingPart(part) ? { type: "reasoning", text } : { type: "text", text };
  }
  return nativePart(part);
}

/** One client part of a user turn. */
function userContent(part: GooglePart, calls: CallLedger): ContentPart | undefined {
  const response = part[GOOGLE_PART.FUNCTION_RESPONSE];
  if (isRecord(response)) return toolResult(response, calls);
  if (isTextPart(part)) return part[GOOGLE_PART.TEXT] ? { type: "text", text: part[GOOGLE_PART.TEXT] as string } : undefined;
  const media = part[GOOGLE_PART.INLINE_DATA];
  return isRecord(media) ? mediaPart(media) : nativePart(part);
}

/**
 * Canonical parts of one client Content. A Hydrogen carrier in
 * `thoughtSignature` goes to the sink before anything else and never reaches
 * the model input; any other client signature has unknown origin and is
 * dropped (ARCH §0.2, §6.4). Carrier-only parts disappear.
 */
function contentParts(parts: readonly GooglePart[], model: boolean, sink: CarrierSink | undefined, calls: CallLedger): ContentPart[] {
  const out: ContentPart[] = [];
  for (const part of parts) {
    const parsed = model ? modelContent(part, calls) : userContent(part, calls);
    if (parsed) out.push(parsed);
    const value = part[GOOGLE_PART.SIGNATURE];
    if (sink && isEnvelopeValue(value)) sink(value as string, parsed ? out.length - 1 : undefined);
  }
  return out;
}

function systemText(instruction: unknown): string | undefined {
  if (typeof instruction === "string") return instruction || undefined;
  const text = partsOf(instruction).filter(isTextPart).map(p => p[GOOGLE_PART.TEXT] as string).join(GOOGLE_REQUEST.SYSTEM_SEPARATOR);
  return text || undefined;
}

function parseTools(raw: unknown): Tool[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const tools: Tool[] = [];
  for (const entry of raw.filter(isRecord)) {
    const declarations = entry[GOOGLE_REQUEST.FUNCTION_DECLARATIONS];
    if (!Array.isArray(declarations)) {
      // Native tools (googleSearch, codeExecution, urlContext...): same protocol only.
      tools.push({ name: Object.keys(entry)[0] ?? "", parameters: {}, raw: { family: FAMILY, value: entry } });
      continue;
    }
    for (const d of declarations.filter(isRecord)) {
      const parameters = isRecord(d.parametersJsonSchema) ? d.parametersJsonSchema : isRecord(d.parameters) ? d.parameters : { type: "object", properties: {} };
      tools.push({ name: String(d.name ?? ""), ...(typeof d.description === "string" ? { description: d.description } : {}), parameters });
    }
  }
  return tools.length ? tools : undefined;
}

/** The canonical tool count a Gemini `tools` array declares (ARCH §5.4): one
 * `functionDeclarations` entry packs many functions, any other entry is one
 * native tool. Undefined when an entry or declaration is malformed. */
export function googleWireToolCount(raw: readonly unknown[]): number | undefined {
  let count = 0;
  for (const entry of raw) {
    if (!isRecord(entry) || !Object.keys(entry).length) return undefined;
    const declarations = entry[GOOGLE_REQUEST.FUNCTION_DECLARATIONS];
    if (declarations === undefined) { count++; continue; }
    if (!Array.isArray(declarations) || !declarations.every(validDeclaration)) return undefined;
    count += declarations.length;
  }
  return count;
}

function validDeclaration(d: unknown): boolean {
  const schema = isRecord(d) ? d.parametersJsonSchema ?? d.parameters : undefined;
  return isRecord(d) && typeof d.name === "string" && d.name.length > 0 && (schema == null || isRecord(schema));
}

/** `toolConfig` as a canonical choice; anything beyond one plain mode stays native. */
function parseToolConfig(raw: unknown): ToolChoice | undefined {
  if (!isRecord(raw)) return undefined;
  const R = GOOGLE_REQUEST;
  const config = raw[R.FUNCTION_CALLING_CONFIG];
  const plain = isRecord(config) && Object.keys(raw).length === 1;
  const names = plain && Array.isArray(config.allowedFunctionNames) ? config.allowedFunctionNames : [];
  const mode = plain ? config.mode : undefined;
  if (mode === R.MODE.AUTO && !names.length) return { type: "auto" };
  if (mode === R.MODE.NONE && !names.length) return { type: "none" };
  if (mode === R.MODE.ANY && names.length <= 1) return names.length ? { type: "tool", name: String(names[0]) } : { type: "required" };
  return { type: "raw", family: FAMILY, value: raw };
}

function parseResponseFormat(config: Record<string, unknown>): ResponseFormat | undefined {
  if (config.responseMimeType !== GOOGLE_REQUEST.JSON_MIME) return undefined;
  const schema = config.responseJsonSchema ?? config.responseSchema;
  return isRecord(schema) ? { type: "json_schema", schema } : { type: "json_object" };
}

function parseParams(body: Record<string, unknown>): GenerationParams {
  const config = isRecord(body.generationConfig) ? body.generationConfig : {};
  const params: GenerationParams = {};
  const set = <K extends keyof GenerationParams>(key: K, value: GenerationParams[K] | undefined): void => {
    if (value !== undefined) params[key] = value;
  };
  set("temperature", numOrUndef(config.temperature));
  set("topP", numOrUndef(config.topP));
  set("topK", numOrUndef(config.topK));
  set("maxTokens", numOrUndef(config.maxOutputTokens));
  set("stop", parseStop(config.stopSequences));
  set("seed", numOrUndef(config.seed));
  set("presencePenalty", numOrUndef(config.presencePenalty));
  set("frequencyPenalty", numOrUndef(config.frequencyPenalty));
  set("n", numOrUndef(config.candidateCount));
  set("logprobs", boolOrUndef(config.responseLogprobs));
  set("topLogprobs", numOrUndef(config.logprobs));
  set("responseFormat", parseResponseFormat(config));
  if (isRecord(config.thinkingConfig)) {
    set("thinking", parseThinkingConfig(config.thinkingConfig));
    set("includeThoughts", boolOrUndef(config.thinkingConfig.includeThoughts));
  }
  const passthrough = collectPassthrough(body, GOOGLE_REQUEST.RESERVED, FAMILY);
  const extraConfig = collectPassthrough(config, GOOGLE_REQUEST.GENERATION_RESERVED, FAMILY);
  if (passthrough || extraConfig) {
    params.passthrough = { family: FAMILY, params: { ...passthrough?.params, ...(extraConfig ? { [GOOGLE_REQUEST.GENERATION_CONFIG]: extraConfig.params } : {}) } };
  }
  return params;
}

// --- canonical -> upstream -------------------------------------------------

/** A media URI Gemini reads itself, else a render failure (a URL is fetched
 * and inlined before rendering; rendering cannot fetch). */
function fileDataPart(url: string): GooglePart {
  if (!GOOGLE_REQUEST.FILE_URI_PREFIXES.some(prefix => url.startsWith(prefix))) {
    throw new FormatConversionError(`cannot send a URL attachment (${url}) to a ${GOOGLE_REQUEST.PROVIDER_LABEL} provider: it reads only inline data, Cloud Storage and Files API URIs`);
  }
  return { [GOOGLE_PART.FILE_DATA]: { fileUri: url } };
}

function mediaWirePart(source: ImagePart["source"] | FileSource): GooglePart {
  switch (source.kind) {
    case "base64":
      return inlineData(source.mediaType, source.data);
    case "url":
      return fileDataPart(source.url);
    case "file_id":
      assertOwnFileId(source, FAMILY, GOOGLE_REQUEST.PROVIDER_LABEL);
      return fileDataPart(source.id);
  }
}

/** The Gemini kind of a rendered Content, for the merge rules. */
type TurnKind = "plain" | "results" | "isolated";

interface Turn { role: string; parts: GooglePart[]; kind: TurnKind }

/**
 * Builds `contents` from projected canonical messages for ONE upstream model.
 * Consecutive function responses share one user turn and plain user input
 * (including a system reminder) merges into the user turn before it (pi-ai,
 * DSH); a result-image turn for models without multimodal responses stays apart.
 */
class ContentsBuilder {
  readonly turns: Turn[] = [];
  /** Public call id -> function name, for results (DSH tool-name recovery). */
  private readonly names = new Map<string, string>();
  /** Calls rendered without an id (owned calls the producer issued none for). */
  private readonly idless = new Set<string>();
  private readonly ids: boolean;

  constructor(private readonly model: string) {
    this.ids = requiresToolCallId(model);
  }

  push(role: string, parts: GooglePart[], kind: TurnKind): void {
    if (!parts.length) return;
    const last = this.turns[this.turns.length - 1];
    if (last && role === GOOGLE_PART.ROLE_USER && last.role === role && last.kind === kind && kind !== "isolated") last.parts.push(...parts);
    else this.turns.push({ role, parts, kind });
  }

  system(text: string): void {
    const R = GOOGLE_REQUEST;
    const reminder = R.REMINDER_OPEN + text.replaceAll(R.REMINDER_END_TAG, R.REMINDER_END_TAG_ESCAPED) + R.REMINDER_CLOSE;
    this.push(GOOGLE_PART.ROLE_USER, [{ [GOOGLE_PART.TEXT]: reminder }], "plain");
  }

  assistant(message: Message): void {
    this.push(GOOGLE_PART.ROLE_MODEL, message.content.flatMap(part => this.modelParts(part)), "plain");
  }

  user(message: Message): void {
    const results = message.content.filter((p): p is ToolResultPart => p.type === "tool_result");
    const images = results.flatMap(r => r.content.filter((p): p is ImagePart => p.type === "image"));
    const multimodal = supportsMultimodalFunctionResponse(this.model);
    this.push(GOOGLE_PART.ROLE_USER, results.map(r => this.functionResponse(r, multimodal)), "results");
    if (images.length && !multimodal) {
      this.push(GOOGLE_PART.ROLE_USER, [{ [GOOGLE_PART.TEXT]: GOOGLE_REQUEST.RESULT_IMAGE_TURN_TEXT }, ...images.map(i => mediaWirePart(i.source))], "isolated");
    }
    this.push(GOOGLE_PART.ROLE_USER, message.content.flatMap(part => this.userParts(part)), "plain");
  }

  private userParts(part: ContentPart): GooglePart[] {
    switch (part.type) {
      case "text":
        return part.text ? [{ [GOOGLE_PART.TEXT]: part.text }] : [];
      case "image":
      case "file":
        return [mediaWirePart(part.source)];
      case "opaque":
        return part.family === FAMILY && isRecord(part.value) ? [part.value] : [];
      default:
        return [];
    }
  }

  /** A model part with its owned (or projection dummy) signature restored;
   * empty thought/text is kept only when it carries one. */
  private modelParts(part: ContentPart): GooglePart[] {
    const replay = "binding" in part ? part.binding?.replay : undefined;
    const signature = replay?.kind === "google_signature" ? { [GOOGLE_PART.SIGNATURE]: replay.thoughtSignature } : {};
    const signed = replay?.kind === "google_signature";
    switch (part.type) {
      case "reasoning":
        return isRedactedReasoning(part) || !part.text && !signed ? [] : [{ [GOOGLE_PART.THOUGHT]: true, [GOOGLE_PART.TEXT]: part.text, ...signature }];
      case "text":
        return !part.text && !signed ? [] : [{ [GOOGLE_PART.TEXT]: part.text, ...signature }];
      case "tool_use":
        return [{ [GOOGLE_PART.FUNCTION_CALL]: this.functionCall(part), ...signature }];
      case "opaque":
        return part.family === FAMILY && isRecord(part.value) ? [{ ...part.value, ...signature }] : [];
      case "image":
        return part.source.kind === "base64" ? [mediaWirePart(part.source)] : [];
      default:
        return [];
    }
  }

  /** An owned call whose producer issued no id is replayed without one. */
  private functionCall(part: ToolUsePart): Record<string, unknown> {
    const id = normalizeGoogleToolId(part.id);
    this.names.set(id, part.name);
    const call = part.binding?.call;
    const withId = this.ids && !(call && call.nativeId === undefined);
    if (!withId) this.idless.add(id);
    return { name: part.name, args: part.input ?? {}, ...(withId ? { id } : {}) };
  }

  private functionResponse(result: ToolResultPart, multimodal: boolean): GooglePart {
    const R = GOOGLE_REQUEST;
    const id = normalizeGoogleToolId(result.toolUseId);
    const text = result.content.filter(p => p.type === "text").map(p => (p as { text: string }).text).join(R.RESULT_TEXT_SEPARATOR);
    const images = result.content.filter((p): p is ImagePart => p.type === "image");
    const value = text.trim() ? text : images.length ? R.IMAGE_ONLY_RESULT : "";
    return {
      [GOOGLE_PART.FUNCTION_RESPONSE]: {
        name: this.names.get(id) ?? R.UNKNOWN_TOOL_NAME,
        response: result.isError ? { error: value } : { output: value },
        ...(images.length && multimodal ? { parts: images.map(i => mediaWirePart(i.source)) } : {}),
        ...(this.ids && !this.idless.has(id) ? { id } : {}),
      },
    };
  }
}

/** `toolConfig` of a canonical choice; strict tools on Gemini >= 3 make an
 * automatic choice VALIDATED (pi-ai). */
function toolConfig(choice: ToolChoice | undefined, tools: Tool[] | undefined, model: string): Record<string, unknown> | undefined {
  const M = GOOGLE_REQUEST.MODE;
  if (choice?.type === "raw") return choice.value;
  const strict = isGeminiAtLeastIdMajor(model) && (tools ?? []).some(t => t.strict === true && !t.raw);
  const mode = choice?.type === "none" ? M.NONE : choice?.type === "required" || choice?.type === "tool" ? M.ANY
    : strict ? M.VALIDATED : choice ? M.AUTO : undefined;
  if (mode === undefined) return undefined;
  return { [GOOGLE_REQUEST.FUNCTION_CALLING_CONFIG]: { mode, ...(choice?.type === "tool" ? { allowedFunctionNames: [choice.name] } : {}) } };
}

function renderTools(tools: Tool[] | undefined): unknown[] | undefined {
  if (!tools) return undefined;
  const declarations = tools.filter(t => !t.raw).map(t => ({
    name: t.name, ...(t.description ? { description: t.description } : {}), parametersJsonSchema: rewriteConstAsEnum(t.parameters),
  }));
  const native = tools.flatMap(t => t.raw?.family === FAMILY ? [t.raw.value] : []);
  const rendered = [...(declarations.length ? [{ [GOOGLE_REQUEST.FUNCTION_DECLARATIONS]: declarations }] : []), ...native];
  return rendered.length ? rendered : undefined;
}

function generationConfig(p: GenerationParams, target: RenderTarget): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  const set = (key: string, value: unknown): void => {
    if (value !== undefined) config[key] = value;
  };
  set("temperature", p.temperature);
  set("topP", p.topP);
  set("topK", p.topK);
  set("maxOutputTokens", capMaxTokens(p.maxTokens, target.providerMaxOutputTokens));
  set("stopSequences", p.stop?.length ? p.stop : undefined);
  set("seed", p.seed);
  set("presencePenalty", p.presencePenalty);
  set("frequencyPenalty", p.frequencyPenalty);
  set("responseLogprobs", p.logprobs);
  set("logprobs", p.topLogprobs);
  if (p.responseFormat && p.responseFormat.type !== "text") {
    config.responseMimeType = GOOGLE_REQUEST.JSON_MIME;
    if (p.responseFormat.type === "json_schema") config.responseJsonSchema = p.responseFormat.schema;
  }
  const thinking = p.thinking ?? p.anthropicEffort;
  set("thinkingConfig", thinking !== undefined ? googleThinkingConfig(thinking, target.upstreamModel) : defaultThinkingConfig(p.includeThoughts));
  // The client's own unmodelled generationConfig keys never override a rendered one.
  const native = p.passthrough?.family === FAMILY ? p.passthrough.params[GOOGLE_REQUEST.GENERATION_CONFIG] : undefined;
  return isRecord(native) ? { ...native, ...config } : config;
}

// --- request subclass ----------------------------------------------------

export class GoogleRequest extends WireRequest {
  readonly family = FAMILY;

  /** Parse a Gemini `GenerateContentRequest` (Google ingress, card C11 routes). */
  static parse(body: Record<string, unknown>, _version?: AnthropicVersion, opts?: ParseOptions): GoogleRequest {
    const runs = new CarrierRuns(opts?.carriers);
    const calls = new CallLedger();
    const messages: Message[] = [];
    for (const raw of Array.isArray(body.contents) ? body.contents.filter(isRecord) : []) {
      const model = raw.role === GOOGLE_PART.ROLE_MODEL;
      const run = model ? runs.open() : undefined;
      // Outside a model turn a carrier is still removed, never recorded.
      const sink: CarrierSink | undefined = run === undefined ? undefined : (value, directPart) => runs.add(run, value, directPart);
      messages.push({ role: model ? "assistant" : "user", content: contentParts(partsOf(raw), model, sink, calls) });
    }
    const service = String(body.model ?? "");
    return new GoogleRequest({
      requestedService: service.startsWith(GOOGLE_REQUEST.MODEL_PREFIX) ? service.slice(GOOGLE_REQUEST.MODEL_PREFIX.length) : service,
      system: systemText(body.systemInstruction),
      messages: parsedMessages(messages, opts),
      tools: parseTools(body.tools),
      toolChoice: parseToolConfig(body.toolConfig),
      params: parseParams(body),
      // The route (`:generateContent` / `:streamGenerateContent`) decides.
      stream: false,
    });
  }

  render(target: RenderTarget): Record<string, unknown> {
    assertToolFamily(this.tools, this.toolChoice, this.family);
    assertContentFamily(this.messages.flatMap(message => message.content), this.family);
    if (isAnthropicPrewarm(this)) throw new FormatConversionError("Anthropic cache prewarming cannot be represented by Gemini");
    if ((this.params.n ?? GOOGLE_REQUEST.MAX_CANDIDATES) > GOOGLE_REQUEST.MAX_CANDIDATES) throw new FormatConversionError("Gemini requests are limited to one candidate");
    const builder = new ContentsBuilder(target.upstreamModel);
    const system = this.system ? [this.system] : [];
    let leading = true;
    for (const m of this.messages) {
      if (m.role === "system") {
        // Leading system history joins the instruction; later ones become reminders.
        if (leading) system.push(textOf(m.content));
        else builder.system(textOf(m.content));
        continue;
      }
      leading = false;
      if (m.role === "assistant") builder.assistant(m);
      else builder.user(m);
    }
    const out: Record<string, unknown> = { contents: builder.turns.map(({ role, parts }) => ({ role, parts })) };
    const instruction = system.filter(Boolean).join(GOOGLE_REQUEST.SYSTEM_SEPARATOR);
    if (instruction) out.systemInstruction = { parts: [{ [GOOGLE_PART.TEXT]: instruction }] };
    const tools = renderTools(this.tools);
    if (tools) out.tools = tools;
    const config = toolConfig(this.toolChoice, this.tools, target.upstreamModel);
    if (config) out.toolConfig = config;
    const generation = generationConfig(this.params, target);
    if (Object.keys(generation).length) out[GOOGLE_REQUEST.GENERATION_CONFIG] = generation;
    applyNonCanonical(out, this.params, this.family);
    return out;
  }
}
