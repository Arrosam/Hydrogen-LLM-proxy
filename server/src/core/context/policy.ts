/**
 * Provider-level replay policy (ARCH §4.3–§4.4) and its D1 presets. The single
 * data class of policy values; no other module hard-codes them.
 */

/** How a target provider receives another producer's readable thinking. */
export const FOREIGN_THINKING_MODES = ["carry", "drop"] as const;
export type ForeignThinkingMode = typeof FOREIGN_THINKING_MODES[number];

/** Chat egress field that carries readable reasoning (never several at once). */
export const CHAT_REASONING_FIELDS = ["reasoning_content", "reasoning", "reasoning_text"] as const;
export type ChatReasoningField = typeof CHAT_REASONING_FIELDS[number];

export interface ReplayPolicy {
  /** "carry" sends foreign thinking as unsigned thinking text (O4); "drop"
   * removes it for every request that targets this provider. */
  foreignThinking: ForeignThinkingMode;
  /** Chat egress only. */
  chatReasoningField: ChatReasoningField;
  /** Google egress only: Gemini >= 3 function calls in the active tool loop
   * without a valid owned signature get Google's documented skip value. */
  googleDummySignature: boolean;
}

export const DEFAULT_REPLAY_POLICY: Readonly<ReplayPolicy> = Object.freeze({
  foreignThinking: "carry",
  chatReasoningField: "reasoning_content",
  googleDummySignature: true,
});

/**
 * D1: official first-party API hosts that require provider signatures / item
 * ids on resent thinking, preset to `foreignThinking: "drop"`. First-party
 * Anthropic rejects a thinking block without a signature (observed again by
 * C0); first-party OpenAI Responses rejects reasoning items without their ids.
 * Matched exactly and case-insensitively on the host name: subdomains,
 * look-alikes and gateways that proxy these vendors do not match.
 */
export const FOREIGN_THINKING_DROP_HOSTS: readonly string[] = Object.freeze(["api.anthropic.com", "api.openai.com"]);

/** The policy value a D1 preset stores. */
const DROP_PRESET: Readonly<Partial<ReplayPolicy>> = Object.freeze({ foreignThinking: "drop" });

/** Host name of a URL, or undefined when the string is not an absolute URL. */
function hostOf(url: string): string | undefined {
  return URL.canParse(url) ? new URL(url).hostname.toLowerCase() : undefined;
}

/**
 * The D1 preset for a provider, given its base URL and every alternate endpoint
 * URL: `{ foreignThinking: "drop" }` when any of them is on a host in
 * {@link FOREIGN_THINKING_DROP_HOSTS}, otherwise `{}`. Unparsable URLs match
 * nothing. Pure; applied only at provider creation and by the one-time
 * migration, never on later edits. Returns a fresh object.
 */
export function presetReplayPolicy(urls: readonly string[]): Partial<ReplayPolicy> {
  const matches = urls.some(url => {
    const host = hostOf(url);
    return host !== undefined && FOREIGN_THINKING_DROP_HOSTS.includes(host);
  });
  return matches ? { ...DROP_PRESET } : {};
}

/**
 * The effective policy: every field present (not undefined) in the stored
 * partial policy over {@link DEFAULT_REPLAY_POLICY}. `null` (no stored policy)
 * yields the defaults; keys outside {@link ReplayPolicy} are ignored. Values are
 * not re-validated here (the admin API validates them). Pure; returns a fresh
 * object.
 */
export function resolveReplayPolicy(stored: Partial<ReplayPolicy> | null): ReplayPolicy {
  const resolved: ReplayPolicy = { ...DEFAULT_REPLAY_POLICY };
  for (const key of Object.keys(DEFAULT_REPLAY_POLICY) as (keyof ReplayPolicy)[]) {
    const value = stored?.[key];
    if (value !== undefined) (resolved as unknown as Record<keyof ReplayPolicy, unknown>)[key] = value;
  }
  return resolved;
}
