import { FormatConversionError } from "./errors";

/** API versions are independent wire contracts, not forwarded feature headers. */
export const ANTHROPIC_VERSIONS = ["2023-06-01", "2026-10-21"] as const;
export type AnthropicVersion = typeof ANTHROPIC_VERSIONS[number];
export const DEFAULT_ANTHROPIC_VERSION: AnthropicVersion = ANTHROPIC_VERSIONS[0];
export const CURRENT_ANTHROPIC_VERSION: AnthropicVersion = ANTHROPIC_VERSIONS[1];
const REMOVED_SAMPLING = ["temperature", "top_p", "top_k"] as const;

export function parseAnthropicVersion(value: unknown): AnthropicVersion {
  if (value == null) return DEFAULT_ANTHROPIC_VERSION;
  if ((ANTHROPIC_VERSIONS as readonly unknown[]).includes(value)) return value as AnthropicVersion;
  throw new FormatConversionError("Unsupported anthropic-version");
}

/** The ingress contract for a client request: only Messages clients have one,
 * selected by their own `anthropic-version` header (missing = legacy). */
export function ingressAnthropicVersion(family: string, header: unknown): AnthropicVersion | undefined {
  return family === "anthropic" ? parseAnthropicVersion(header) : undefined;
}

/** Anthropic cache prewarm (prompt-caching "Pre-warming the cache"): a Messages
 * client's `max_tokens: 0`. Only parsing a Messages request sets the ingress
 * version, so an OpenAI-family client's zero ceiling never qualifies. */
export function isAnthropicPrewarm(request: { anthropicVersion?: AnthropicVersion; params: { maxTokens?: number } }): boolean {
  return request.anthropicVersion !== undefined && request.params.maxTokens === 0;
}

/** Validate the version at each boundary. A legacy input can be valid yet not
 * representable upstream; throwing here leaves ordinary fallback available. */
export function validateAnthropicBody(body: Record<string, unknown>, version: AnthropicVersion): void {
  if (body.thread != null) throw new FormatConversionError("Anthropic message threads are not supported");
  if (body.max_tokens !== undefined && (!Number.isSafeInteger(body.max_tokens) || Number(body.max_tokens) < 0)) {
    throw new FormatConversionError("max_tokens must be a non-negative integer");
  }
  if (version === CURRENT_ANTHROPIC_VERSION) {
    for (const key of REMOVED_SAMPLING) if (Object.hasOwn(body, key)) {
      throw new FormatConversionError(`${key} cannot be represented in Anthropic ${version}`);
    }
    for (const value of Array.isArray(body.messages) ? body.messages : []) {
      if (!value || typeof value !== "object") continue;
      const message = value as Record<string, unknown>;
      const blocks = Array.isArray(message.content) ? message.content : [];
      for (const block of blocks) {
        if (!block || typeof block !== "object") continue;
        if (message.role === "assistant" && block.type === "document") {
          throw new FormatConversionError(`Assistant document blocks cannot be represented in Anthropic ${version}`);
        }
        if (message.role === "user") validateUserCitations(block);
      }
    }
  }
  if (body.max_tokens === 0) {
    const thinking = body.thinking as Record<string, unknown> | undefined;
    const output = body.output_config as Record<string, unknown> | undefined;
    const choice = body.tool_choice as Record<string, unknown> | undefined;
    // Only manual thinking is incompatible (prompt-caching "Limitations"). A
    // prewarm must reuse the follow-up's adaptive/between_tools config, because
    // the thinking config is part of the cache key.
    if (body.stream === true || thinking?.type === "enabled" || output?.format != null || choice?.type === "any" || choice?.type === "tool") {
      throw new FormatConversionError("max_tokens: 0 prewarming cannot stream, use manual thinking, constrain output, or force tools");
    }
  }
}

function validateUserCitations(block: Record<string, unknown>): void {
  if (block.type === "text" && Array.isArray(block.citations) && block.citations.length) {
    throw new FormatConversionError("User text citations cannot be represented in Anthropic 2026-10-21");
  }
  if (Array.isArray(block.content)) for (const child of block.content) {
    if (child && typeof child === "object") validateUserCitations(child);
  }
}
