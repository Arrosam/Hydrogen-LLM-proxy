import type { Usage } from "./usage";

/**
 * Token estimates for output the upstream never priced.
 *
 * A stream's exact counts arrive in its last frame. A client that hangs up just
 * before that frame used to be charged nothing, because there was no number to
 * charge; these estimates are that number. They are deliberately rough: UTF-8
 * bytes over four tracks English closely and keeps CJK text from counting as
 * nearly free, and nothing here is ever preferred over a count the upstream
 * actually reported.
 */
const BYTES_PER_TOKEN = 4;
/** Inline base64 (an image, audio) is not priced by its length; charge it flat. */
const BINARY_MIN_CHARS = 1024;
const BINARY_PROBE_CHARS = 256;
const BINARY_TOKENS = 1024;
const BASE64_PREFIX = /^(?:data:[^,]{0,128},)?[A-Za-z0-9+/_=-]+$/;

export function estimateTextTokens(text: string): number {
  if (text.length >= BINARY_MIN_CHARS && BASE64_PREFIX.test(text.slice(0, BINARY_PROBE_CHARS))) return BINARY_TOKENS;
  return Math.ceil(Buffer.byteLength(text) / BYTES_PER_TOKEN);
}

/** Every string in a request body, keys excluded. Iterative: bodies nest deeply. */
export function estimateRequestTokens(body: unknown): number {
  let tokens = 0;
  const pending: unknown[] = [body];
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === "string") tokens += estimateTextTokens(value);
    else if (value && typeof value === "object") for (const key in value) pending.push((value as Record<string, unknown>)[key]);
  }
  return tokens;
}

/**
 * The usage to charge and log for a stream. A complete upstream count is
 * returned untouched. Otherwise each counter the upstream did report is kept and
 * only the missing ones are estimated -- and only once output was observed, so a
 * request that failed before the model produced anything still costs nothing.
 */
export function settleUsage(reported: Usage | undefined, promptEstimate: number, output: string): Usage {
  if (reported && !reported.incomplete) return reported;
  const base: Usage = reported ?? { promptTokens: 0, completionTokens: 0, totalTokens: 0, incomplete: true };
  if (!output || (base.promptTokens > 0 && base.completionTokens > 0)) return base;
  const promptTokens = base.promptTokens || promptEstimate;
  const completionTokens = base.completionTokens || estimateTextTokens(output);
  return { ...base, promptTokens, completionTokens, totalTokens: promptTokens + completionTokens, estimated: true };
}
