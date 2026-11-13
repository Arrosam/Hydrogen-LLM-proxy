/** Small wire-format coercion helpers shared by the format subclasses. */

import type { ContentPart, ImagePart, Tool, ToolChoice } from "../ir/content";
import type { Family, GenerationParams } from "../ir/params";
import type { StreamEvent } from "../ir/stream";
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
