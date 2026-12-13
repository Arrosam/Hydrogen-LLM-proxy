/** Small wire-format coercion helpers shared by the format subclasses. */

import type { ContentPart, FileSource, ImagePart, Tool, ToolChoice } from "../ir/content";
import type { Family, GenerationParams } from "../ir/params";
import type { StreamEvent } from "../ir/stream";
import type { Usage } from "../ir/usage";
import { FormatConversionError } from "./errors";

/** Raw provider tools/choices have no portable client-function equivalent. */
export function assertToolFamily(tools: Tool[] | undefined, choice: ToolChoice | undefined, family: Family): void {
  const foreign = tools?.find(tool => tool.raw && tool.raw.family !== family);
  if (foreign?.raw) throw new FormatConversionError(`Tool '${foreign.name}' from ${foreign.raw.family} cannot be sent to ${family}`);
  if (choice?.type === "raw" && choice.family !== family) throw new FormatConversionError(`Native tool_choice from ${choice.family} cannot be sent to ${family}`);
  if (family !== "anthropic" && tools?.some(tool => tool.anthropic && Object.keys(tool.anthropic).some(key => key !== "type"))) {
    throw new FormatConversionError(`Anthropic custom tool options cannot be represented in ${family}`);
  }
}

/** Native payloads never imply authorization. Reject loss of required protocol
 * semantics rather than passing a reduced prompt to a different provider. */
export function assertContentFamily(content: readonly ContentPart[], family: Family): void {
  for (const part of content) {
    if (part.type === "opaque" && part.required && part.family !== family) {
      throw new FormatConversionError(`Native ${part.family} content cannot be represented in ${family}`);
    }
    if (part.type === "tool_result") assertContentFamily(part.content, family);
    if (family === "anthropic") continue;
    if (part.type === "text" && part.citations?.length ||
        part.type === "file" && part.anthropic && (part.anthropic.citations != null || part.anthropic.context != null) ||
        (part.type === "tool_use" || part.type === "tool_result") && part.anthropic && Object.keys(part.anthropic).length) {
      throw new FormatConversionError(`Anthropic content metadata cannot be represented in ${family}`);
    }
  }
}

/** Live relays use the same semantic boundary as buffered responses. Already
 * emitted deltas may precede an error; never report terminal success after loss. */
export function assertStreamFamily(event: StreamEvent, family: Family): void {
  if (event.type === "content_part") assertContentFamily([event.part], family);
  if (event.type === "text_start" && event.part) assertContentFamily([event.part], family);
  if (family === "anthropic") return;
  if (event.type === "citations_delta" || event.type === "tool_start" && event.anthropic && Object.keys(event.anthropic).length) {
    throw new FormatConversionError(`Anthropic stream metadata cannot be represented in ${family}`);
  }
}

/**
 * Emit a request's tool list in the family's own schema.
 *
 * A native declaration is replayed verbatim to the family that issued it;
 * `assertToolFamily` has already rejected a foreign one, so the filter only
 * drops declarations a mixed override list carried alongside. `shape` is the
 * family's only wire-specific part.
 */
export function renderToolList(
  out: Record<string, unknown>,
  tools: Tool[] | undefined,
  family: Family,
  shape: (tool: Tool) => unknown,
): void {
  if (!tools) return;
  const rendered = tools.filter(t => !t.raw || t.raw.family === family).map(t => (t.raw ? t.raw.value : shape(t)));
  if (rendered.length) out.tools = rendered;
}

/**
 * `tool_choice` as both OpenAI-shaped wires spell the string cases. The object
 * case differs by one nesting level, so the caller supplies `nameOf`.
 */
export function parseOpenAiToolChoice(
  raw: unknown,
  family: Family,
  nameOf: (choice: Record<string, unknown>) => string | undefined,
): ToolChoice | undefined {
  if (raw == null) return undefined;
  if (raw === "auto") return { type: "auto" };
  if (raw === "none") return { type: "none" };
  if (raw === "required") return { type: "required" };
  if (typeof raw === "object") {
    const choice = raw as Record<string, unknown>;
    const name = nameOf(choice);
    return name ? { type: "tool", name } : { type: "raw", family, value: choice };
  }
  return undefined;
}

/** Canonical `tool_choice` back onto an OpenAI-shaped wire; `toolOf` is the family's tool-selection shape. */
export function writeOpenAiToolChoice(choice: ToolChoice, toolOf: (name: string) => unknown): unknown {
  switch (choice.type) {
    case "auto":
      return "auto";
    case "none":
      return "none";
    case "required":
      return "required";
    case "tool":
      return toolOf(choice.name);
    case "raw":
      return choice.value;
  }
}

/**
 * A file id is a handle into ONE provider's own storage: the id means nothing
 * to another API and forwarding it either 404s upstream or, worse, resolves to
 * an unrelated document. Every family that supports file ids shares this rule,
 * so the sentence (and the invariant) lives once.
 */
export function assertOwnFileId(
  source: Extract<FileSource, { kind: "file_id" }>,
  family: Family,
  providerLabel: string,
): void {
  if (source.family === family) return;
  throw new FormatConversionError(
    `cannot send a ${source.family} file_id ("${source.id}") to an ${providerLabel} provider: ` +
      `a file id only resolves in the API that issued it`,
  );
}

/**
 * The cache-hit count out of an OpenAI-shaped `usage` object, whatever the
 * provider decided to call it.
 *
 * `prompt_tokens_details.cached_tokens` is the spelling OpenAI itself uses and
 * the one the official-compatible gateways copy. It is not the only one on the
 * wire: DeepSeek reports `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`
 * alongside a `prompt_tokens` that already sums them, and several gateways put
 * a bare `cached_tokens` at the top level. Reading only the first spelling
 * means every one of those upstreams reports no cache at all -- which reaches
 * the client as a flat 0% hit rate on a cache that is in fact working.
 *
 * All spellings are the same quantity in the same convention (a SUBSET of the
 * prompt count), so the first one present wins and nothing is summed.
 */
export function openAiCachedTokens(usage: Record<string, unknown>): number | undefined {
  const details = (usage.prompt_tokens_details ?? usage.input_tokens_details ?? {}) as Record<string, unknown>;
  return numOrUndef(details.cached_tokens)
    ?? numOrUndef(usage.prompt_cache_hit_tokens)
    ?? numOrUndef(usage.cached_tokens);
}

export function numOrUndef(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

export function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

export function boolOrUndef(v: unknown): boolean | undefined {
  return typeof v === "boolean" ? v : undefined;
}

export function strOrUndef(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}

/** JSON-parse tool arguments, falling back to the raw value. */
export function safeJsonParse(v: unknown): unknown {
  if (typeof v !== "string") return v ?? {};
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

/** Parse a stop/stop_sequences field (string or array) into a string[]. */
export function parseStop(v: unknown): string[] | undefined {
  if (typeof v === "string") return [v];
  if (Array.isArray(v)) return v.map(String);
  return undefined;
}

/** Split an image URL into an image source (data: URLs become base64). */
export function parseDataUrl(url: string): ImagePart["source"] {
  const m = /^data:([^;]+);base64,(.*)$/s.exec(url);
  if (m) return { kind: "base64", mediaType: m[1], data: m[2] };
  return { kind: "url", url };
}

/** Build a displayable image URL from an image source. */
export function imageUrlOf(source: ImagePart["source"]): string {
  return source.kind === "base64" ? `data:${source.mediaType};base64,${source.data}` : source.url;
}

/**
 * Fit a requested output-token max under the provider's hard cap. Asking for
 * more than a provider allows gets the whole request rejected, so the cap wins.
 * A request that named no max keeps naming none — the provider's own default is
 * already within its limit.
 */
export function capMaxTokens(maxTokens: number | undefined, cap: number | undefined): number | undefined {
  if (maxTokens == null) return undefined;
  return cap != null && maxTokens > cap ? cap : maxTokens;
}

/**
 * Collect the body keys a format's parser and renderer don't own. Everything a
 * format models canonically is listed in its `reserved` set; whatever is left is
 * a param this proxy has no opinion about, and dropping it would silently change
 * the request the client actually made.
 */
export function collectPassthrough(
  body: Record<string, unknown>,
  reserved: ReadonlySet<string>,
  family: Family,
): GenerationParams["passthrough"] {
  const params: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(body)) {
    if (reserved.has(k) || v === undefined) continue;
    params[k] = v;
  }
  return Object.keys(params).length ? { family, params } : undefined;
}

/**
 * Merge the non-canonical params onto an outgoing body, weakest first: the
 * client's own unrecognized params, then the step/stage `extra` override.
 *
 * Client passthrough only replays onto its own family — an OpenAI-only knob is
 * meaningless on an Anthropic body, and sending it there gets the request
 * rejected. It also never overwrites a key the renderer already decided, so a
 * translated or overridden value always beats a leftover.
 */
export function applyNonCanonical(out: Record<string, unknown>, p: GenerationParams, family: Family): void {
  if (p.passthrough && p.passthrough.family === family) {
    for (const [k, v] of Object.entries(p.passthrough.params)) {
      if (!(k in out)) out[k] = v;
    }
  }
  if (p.extra) Object.assign(out, p.extra);
}

/**
 * The key pairs the two OpenAI-shaped wires use for the same canonical usage.
 *
 * Both report ONE inclusive prompt count plus optional cache/reasoning detail
 * objects; only the spelling differs. One table and one mapping keep the four
 * sites that read or emit this shape from drifting apart -- a drift that already
 * cost a cache count on one of them.
 */
export interface OpenAiUsageKeys {
  prompt: string;
  completion: string;
  total: string;
  promptDetails: string;
  completionDetails: string;
}

export const OPENAI_COMPLETION_USAGE_KEYS: OpenAiUsageKeys = {
  prompt: "prompt_tokens",
  completion: "completion_tokens",
  total: "total_tokens",
  promptDetails: "prompt_tokens_details",
  completionDetails: "completion_tokens_details",
};

export const OPENAI_RESPONSES_USAGE_KEYS: OpenAiUsageKeys = {
  prompt: "input_tokens",
  completion: "output_tokens",
  total: "total_tokens",
  promptDetails: "input_tokens_details",
  completionDetails: "output_tokens_details",
};

/** Canonical usage from an OpenAI-shaped usage object (buffered response body). */
export function parseOpenAiUsage(usage: Record<string, unknown>, keys: OpenAiUsageKeys): Usage {
  const promptTokens = numOrUndef(usage[keys.prompt]) ?? 0;
  const completionTokens = numOrUndef(usage[keys.completion]) ?? 0;
  const cachedInputTokens = openAiCachedTokens(usage);
  const reasoningTokens = numOrUndef((usage[keys.completionDetails] as Record<string, unknown> | undefined)?.reasoning_tokens);
  return {
    promptTokens,
    completionTokens,
    totalTokens: numOrUndef(usage[keys.total]) ?? promptTokens + completionTokens,
    ...(cachedInputTokens != null ? { cachedInputTokens } : {}),
    ...(reasoningTokens != null ? { reasoningTokens } : {}),
  };
}

/** An OpenAI-shaped usage object for this wire (buffered render and SSE finish). */
export function renderOpenAiUsage(u: Usage, keys: OpenAiUsageKeys): Record<string, unknown> {
  return {
    [keys.prompt]: u.promptTokens,
    [keys.completion]: u.completionTokens,
    [keys.total]: u.totalTokens,
    ...(u.cachedInputTokens != null ? { [keys.promptDetails]: { cached_tokens: u.cachedInputTokens } } : {}),
    ...(u.reasoningTokens != null ? { [keys.completionDetails]: { reasoning_tokens: u.reasoningTokens } } : {}),
  };
}
