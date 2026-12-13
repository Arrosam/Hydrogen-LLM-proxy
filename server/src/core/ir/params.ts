import type { AnthropicEffort } from "./thinking";

/**
 * Canonical request parameters — the normalized superset of the knobs the three
 * wire formats expose. The proxy carries only this canonical shape internally;
 * a step or stage may override any of it, and each format adapter maps what its
 * provider supports (carrying anything unmapped through `extra`).
 */

/**
 * The wire family (protocol) a client speaks or an upstream provider expects. A
 * provider's type is one of them 1:1 (no separate "openai_compatible": a
 * compatible endpoint is just openai_completion). `google_generative_ai` is the
 * Gemini API (ARCH §2.1).
 */
export const FAMILIES = ["openai_completion", "anthropic", "openai_responses", "google_generative_ai"] as const;
export type Family = typeof FAMILIES[number];

/** Named reasoning-effort levels (OpenAI `reasoning_effort`; mapped to a token
 * budget on Anthropic upstreams). */
export const EFFORT_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type EffortLevel = typeof EFFORT_LEVELS[number];

/**
 * The effort level a wire value names, or undefined when it names none.
 *
 * All three families accept the same six level words, so the vocabulary lives
 * here once: a family parser only decides what a NON-level value means for its
 * own wire (disabled, a native thinking object, or nothing at all).
 */
export function asEffortLevel(value: unknown): EffortLevel | undefined {
  return (EFFORT_LEVELS as readonly unknown[]).includes(value) ? value as EffortLevel : undefined;
}

/**
 * Extended-thinking configuration, normalized across providers.
 *  - "disabled": force thinking off (and strip any that leaks through)
 *  - "auto" / "enabled": on, let the model decide
 *  - an effort level: on at that effort
 *  - { budget }: on with an explicit thinking-token budget
 */
export type ThinkingLevel = "disabled" | "auto" | "enabled" | "between_tools" | EffortLevel | { budget: number };

/** Structured-output request (OpenAI `response_format` / Anthropic tool-forced json). */
export type ResponseFormat =
  | { type: "text" }
  | { type: "json_object" }
  | { type: "json_schema"; name?: string; schema: Record<string, unknown>; strict?: boolean };

/**
 * The full set of generation knobs, all optional. Overriding a step/stage may
 * patch any subset of these. Adapters translate the fields their provider
 * supports and pass the rest through `extra`.
 */
export interface GenerationParams {
  temperature?: number;
  topP?: number;
  topK?: number;
  minP?: number;
  /** Max output tokens (max_tokens / max_completion_tokens / max_output_tokens). */
  maxTokens?: number;
  /** Preserve the Chat client's choice of output-ceiling parameter. */
  completionTokenKey?: "max_tokens" | "max_completion_tokens";
  /** Native nested options, replayed only by their own adapter. */
  anthropicThinking?: Record<string, unknown>;
  /** Effort is independent from the thinking switch in current Messages. */
  anthropicEffort?: AnthropicEffort;
  responsesReasoning?: Record<string, unknown>;
  responsesText?: Record<string, unknown>;
  stop?: string[];
  frequencyPenalty?: number;
  presencePenalty?: number;
  repetitionPenalty?: number;
  seed?: number;
  /** Number of choices to generate (OpenAI `n`). */
  n?: number;
  logprobs?: boolean;
  topLogprobs?: number;
  logitBias?: Record<string, number>;
  responseFormat?: ResponseFormat;
  parallelToolCalls?: boolean;
  serviceTier?: string;
  /** End-user identifier passed through for provider-side abuse tracking. */
  user?: string;
  /** Output verbosity hint (newer OpenAI models). */
  verbosity?: "low" | "medium" | "high";
  /** Extended thinking / reasoning level. */
  thinking?: ThinkingLevel;
  /** Google ingress only (`thinkingConfig.includeThoughts`): false hides readable
   * thought parts from that client while their protected records still travel
   * as opaque companions (ARCH §5.4, §6.4). */
  includeThoughts?: boolean;
  /** Provider-specific params with no canonical field, passed through verbatim. */
  extra?: Record<string, unknown>;
  /**
   * True when an OpenAI-family client signalled caching intent
   * (prompt_cache_key / prompt_cache_options): an Anthropic egress then plants
   * a cache_control breakpoint automatically (OpenAI upstreams cache without
   * markers; Anthropic never caches without one).
   */
  cacheHint?: boolean;
  /** Operator-configured cache lifetime (Settings, default 30). Anthropic's
   * wire accepts only 5m/1h: <=5 renders as the 5m default, longer as 1h. */
  cacheTtlMinutes?: number;
  /**
   * Client HTTP headers worth forwarding (feature flags like `anthropic-beta`),
   * captured from an allowlist at ingress and sent only to upstreams of the
   * SAME wire family. Auth headers are never captured.
   */
  forwardHeaders?: { family: Family; headers: Record<string, string> };
  /**
   * Params the client sent that no canonical field models, kept verbatim so a
   * request nobody overrode reaches the provider as the client wrote it.
   *
   * Distinct from `extra`, which a step/stage sets deliberately and which
   * therefore applies to any provider: these are the client's own words, so they
   * are replayed only onto `family` — the wire format they were written for.
   */
  passthrough?: { family: Family; params: Record<string, unknown> };
}

/** Every generation param a step/stage is allowed to override. */
export type OverridableParam = keyof GenerationParams;

/** Exhaustive canonical keys: definition folding must never serialize these
 * internal controls as provider-specific wire parameters. */
export const GENERATION_PARAM_KEYS = {
  temperature: true, topP: true, topK: true, minP: true, maxTokens: true,
  completionTokenKey: true, anthropicThinking: true, anthropicEffort: true, responsesReasoning: true,
  responsesText: true, stop: true, frequencyPenalty: true, presencePenalty: true,
  repetitionPenalty: true, seed: true, n: true, logprobs: true, topLogprobs: true,
  logitBias: true, responseFormat: true, parallelToolCalls: true, serviceTier: true,
  user: true, verbosity: true, thinking: true, includeThoughts: true, extra: true, cacheHint: true,
  cacheTtlMinutes: true, forwardHeaders: true, passthrough: true,
} satisfies Record<OverridableParam, true>;

/**
 * A partial patch a ModelService step or MicroAgent stage applies to the
 * outgoing request. Beyond the generation params it may force the transport
 * mode (a MicroAgent sets `stream: false` for its internal calls) and replace
 * the system prompt. Precedence when resolving a value: override -> the
 * service's own config -> the original client request.
 */
export interface RequestOverrides extends Partial<GenerationParams> {
  stream?: boolean;
  system?: string;
}

/** Merge a patch onto base params, with the patch winning on any present key.
 * The `extra` record (provider-specific nested params) is deep-merged so a
 * nested JSON object override never silently drops the base's keys. */
export function mergeParams(base: GenerationParams, patch?: Partial<GenerationParams>): GenerationParams {
  if (!patch) return structuredClone(base);
  const out: GenerationParams = structuredClone(base);
  if (patch.thinking !== undefined) {
    // An explicit service thinking override owns derived ingress mode/effort.
    // A separately supplied effort in this same patch is applied below.
    out.anthropicThinking = undefined;
    out.anthropicEffort = undefined;
    if (out.passthrough?.family === "anthropic") {
      const output = out.passthrough.params.output_config;
      if (output && typeof output === "object" && !Array.isArray(output)) {
        const { effort: _effort, ...rest } = output as Record<string, unknown>;
        out.passthrough.params.output_config = rest;
      }
    }
  }
  for (const key of Object.keys(patch) as OverridableParam[]) {
    const v = patch[key];
    if (v === undefined || (key === "extra" && v === null)) continue;
    if (key === "extra" && typeof v === "object" && !Array.isArray(v) && v !== null) {
      const baseExtra = (out.extra ?? {}) as Record<string, unknown>;
      (out as Record<string, unknown>).extra = mergeExtra(baseExtra, v as Record<string, unknown>);
    } else {
      (out as Record<string, unknown>)[key] = structuredClone(v);
    }
  }
  return out;
}

/**
 * Layer two override patches, with `patch` winning on any present key (undefined
 * values do not clobber). Used to fold an outer agent's overrides over a stage's
 * own config before handing them to the stage's Model Service.
 */
export function mergeOverrides(base?: RequestOverrides, patch?: RequestOverrides): RequestOverrides | undefined {
  if (!base) return patch ? structuredClone(patch) : undefined;
  if (!patch) return structuredClone(base);
  const out: RequestOverrides = structuredClone(base);
  for (const key of Object.keys(patch) as (keyof RequestOverrides)[]) {
    const v = patch[key];
    if (v === undefined || (key === "extra" && v === null)) continue;
    if (key === "extra" && typeof v === "object" && !Array.isArray(v) && v !== null) {
      const baseExtra = (out.extra ?? {}) as Record<string, unknown>;
      (out as Record<string, unknown>).extra = mergeExtra(baseExtra, v as Record<string, unknown>);
    } else {
      (out as Record<string, unknown>)[key] = structuredClone(v);
    }
  }
  return out;
}

function mergeExtra(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out = structuredClone(base);
  for (const [key, value] of Object.entries(patch)) {
    const previous = out[key];
    out[key] = value && typeof value === "object" && !Array.isArray(value) && previous && typeof previous === "object" && !Array.isArray(previous)
      ? mergeExtra(previous as Record<string, unknown>, value as Record<string, unknown>) : structuredClone(value);
  }
  return out;
}
