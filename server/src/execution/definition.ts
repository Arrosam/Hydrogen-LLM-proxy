import { z } from "zod";
import { GENERATION_PARAM_KEYS, mergeOverrides, type GenerationParams, type RequestOverrides } from "../core/ir/params";
import type { ThinkingFormat } from "../core/ir/thinkingFormat";
import { ANTHROPIC_EFFORTS } from "../core/ir/thinking";

/**
 * Persisted shape of a Model Service / Micro Agent. This is the config a
 * ModelService step or MicroAgent stage carries. The key change from the old
 * design: every step/stage may override a RICH set of request parameters
 * (`overrides`), not just thinking/temperature -- anything a GenerationParams
 * carries, plus the system prompt.
 */

// --- triggers / retry ------------------------------------------------------

/**
 * A trigger is an HTTP status code, or a symbolic class:
 *   "timeout" - the upstream call timed out
 *   "network" - the connection failed or died before a complete response
 *               arrived, so there is no HTTP status to match on. Distinct from
 *               "error": a bad model/provider mapping or a rejected upstream URL
 *               is a configuration fault that retrying can only repeat.
 *   "error"   - any failure (network error or any non-2xx status)
 *   "exhausted" (advanceOn only) - advance once this step's retries are used up
 */
export const TriggerSchema = z.union([
  z.number().int().min(100).max(599),
  z.literal("timeout"),
  z.literal("network"),
  z.literal("error"),
]);

export const AdvanceTriggerSchema = z.union([TriggerSchema, z.literal("exhausted")]);

/**
 * Retry defaults, in one place. A step may omit `retry` entirely, in which case
 * zod never runs RetrySchema's defaults and `runSteps` falls back to these — so
 * they must be the same values or the two disagree.
 */
export const DEFAULT_RETRY_ON: z.infer<typeof TriggerSchema>[] = [429, 499, 502, 503, "timeout", "network"];
export const DEFAULT_MAX_ATTEMPTS = 3;
export const DEFAULT_IDEMPOTENCY = "safe_write" as const;

/**
 * Exponential backoff with full jitter. When `backoff` is enabled the effective
 * delay before attempt N (1-based, N>=2) is:
 *   base = min(initialMs * 2^(N-2), maxMs)
 *   delay = random(0, base)          // full jitter
 * When omitted, a fixed `intervalMs` is used (legacy behavior).
 *
 * Defaults satisfy the 499-retry policy: initial 100ms, cap 1s, max 3 attempts.
 */
export const BackoffSchema = z.object({
  /** Initial delay (attempt 2's upper bound before jitter). Default 100ms. */
  initialMs: z.number().int().min(1).max(600_000).default(100),
  /** Absolute ceiling on the un-jittered delay. Default 1000ms. */
  maxMs: z.number().int().min(1).max(600_000).default(1_000),
});

export const RetrySchema = z.object({
  /**
   * Failure triggers that retry within this step. The defaults cover every way
   * an upstream can fail to deliver a whole answer without it being the
   * caller's fault: 429 (rate limit), 499 (client closed), 502 (the proxy's own
   * code for an upstream stream that ended early or returned an unusable body),
   * 503 (unavailable), a timeout, and a connection that died mid-response.
   */
  on: z.array(TriggerSchema).default(DEFAULT_RETRY_ON),
  maxAttempts: z.number().int().min(1).max(100).default(DEFAULT_MAX_ATTEMPTS),
  /** Fixed delay between retries (legacy; ignored when `backoff` is set). */
  intervalMs: z.number().int().min(0).max(600_000).default(0),
  /**
   * Exponential backoff with full jitter. When present, overrides `intervalMs`
   * and the engine computes a jittered delay per attempt.
   */
  backoff: BackoffSchema.optional(),
  /**
   * Idempotency guard. "read" (default for GET-style) always retries 499.
   * "safe_write" retries 499 (the upstream never received/processed the body).
   * "unsafe" NEVER retries 499 — a pre-check must confirm safety first.
   */
  idempotency: z.enum(["read", "safe_write", "unsafe"]).default(DEFAULT_IDEMPOTENCY),
});

// --- rich overridable params ----------------------------------------------

export const ThinkingLevelSchema = z.union([
  z.literal("disabled"),
  z.literal("auto"),
  z.literal("enabled"),
  z.literal("minimal"),
  z.literal("low"),
  z.literal("medium"),
  z.literal("high"),
  z.literal("xhigh"),
  z.literal("max"),
  z.object({ budget: z.number().int().min(1024).max(200_000) }),
]);

/**
 * How the service presents the model's thinking to ITS client -- see
 * core/ir/thinkingFormat.ts for what each value means and why `original` (the
 * default) is a strict no-op.
 *
 * This is a service-level setting rather than a per-step override on purpose:
 * it describes the answer the caller receives, and a fallback chain that
 * answered differently depending on which step happened to win would be a
 * worse contract than any of the individual formats.
 */
export const ThinkingFormatSchema = z.enum(["original", "reasoning_content", "reasoning", "think_tags", "none"]);

/**
 * Operator-declared literal boundaries for one upstream's inline trace.
 * These belong inside a step's explicit custom thinkingParser, never to the
 * service-wide output format. No tag-name or Markdown heuristics are inferred.
 */
export const ThinkingDelimitersSchema = z.object({
  open: z.string().min(1).max(64),
  close: z.string().min(1).max(64),
}).refine(pair => pair.open.trim().length > 0 && pair.close.trim().length > 0 && pair.open !== pair.close,
  "Thinking markers must be distinct and contain non-whitespace text");

/** Input grammar belongs to one upstream step, never to the service's display policy. */
export const ThinkingParserSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("off") }).strict(),
  z.object({ mode: z.literal("think_tags"), unterminated: z.enum(["error", "reasoning"]).optional() }).strict(),
  z.object({ mode: z.literal("custom"), delimiters: ThinkingDelimitersSchema, unterminated: z.enum(["error", "reasoning"]).optional() }).strict(),
]);

export const ResponseFormatSchema = z.union([
  z.object({ type: z.literal("text") }),
  z.object({ type: z.literal("json_object") }),
  z.object({
    type: z.literal("json_schema"),
    name: z.string().optional(),
    schema: z.record(z.string(), z.unknown()),
    strict: z.boolean().optional(),
  }),
]);

/**
 * The patch a step/stage applies to the outgoing request. Every field is a
 * generation param the request families understand (unsupported ones are
 * dropped per family, or carried through `extra`), plus a `system` override.
 */
export const OverridesSchema = z
  .object({
    temperature: z.number().min(0).max(2),
    topP: z.number().min(0).max(1),
    topK: z.number().int().min(0),
    minP: z.number().min(0).max(1),
    maxTokens: z.number().int().min(1).max(1_000_000),
    completionTokenKey: z.enum(["max_tokens", "max_completion_tokens"]),
    anthropicThinking: z.record(z.string(), z.unknown()),
    /** Native Messages effort; independent of, and outranking, a thinking level's default. */
    anthropicEffort: z.enum(ANTHROPIC_EFFORTS),
    responsesReasoning: z.record(z.string(), z.unknown()),
    responsesText: z.record(z.string(), z.unknown()),
    cacheHint: z.boolean(),
    cacheTtlMinutes: z.number().int().min(1).max(60),
    forwardHeaders: z.object({
      family: z.enum(["openai_completion", "anthropic", "openai_responses"]),
      headers: z.record(z.string(), z.string()),
    }),
    passthrough: z.object({
      family: z.enum(["openai_completion", "anthropic", "openai_responses"]),
      params: z.record(z.string(), z.unknown()),
    }),
    stop: z.array(z.string()),
    frequencyPenalty: z.number().min(-2).max(2),
    presencePenalty: z.number().min(-2).max(2),
    repetitionPenalty: z.number().min(0).max(2),
    seed: z.number().int(),
    n: z.number().int().min(1).max(128),
    logprobs: z.boolean(),
    topLogprobs: z.number().int().min(0).max(20),
    logitBias: z.record(z.string(), z.number()),
    responseFormat: ResponseFormatSchema,
    parallelToolCalls: z.boolean(),
    serviceTier: z.string(),
    user: z.string(),
    verbosity: z.enum(["low", "medium", "high"]),
    thinking: ThinkingLevelSchema,
    /** Provider-specific params with no canonical field, merged in verbatim. */
    extra: z.record(z.string(), z.unknown()),
    /** Replace the system prompt for this step/stage. */
    system: z.string(),
  })
  .partial()
  .passthrough();

// --- Model Service (resilience step chain) --------------------------------

/** Exact client-declared server-tool names. A present step policy replaces the
 * whole service policy. Absence inherits; an explicit empty list is retained. */
export const ServerToolPolicySchema = z.object({
  mode: z.enum(["blacklist", "whitelist"]),
  names: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "Use an exact tool name with 1–64 letters, digits, underscores or hyphens")).max(200),
}).strict();
export type ServerToolPolicy = z.infer<typeof ServerToolPolicySchema>;

export const StepSchema = z.object({
  /** Internal catalog model name. */
  model: z.string().min(1),
  /** Provider name; (model, provider) must be a mapped pair in the catalog. */
  provider: z.string().min(1),
  retry: RetrySchema.optional(),
  /** When to advance to the next step. Omit = advance on any failure. */
  advanceOn: z.array(AdvanceTriggerSchema).optional(),
  /** @deprecated Use `overrides.thinking` instead. Folded automatically for backward compat. */
  thinking: ThinkingLevelSchema.optional(),
  /** Rich per-step parameter overrides. */
  overrides: OverridesSchema.optional(),
  /** Decode inline reasoning for this upstream before canonical history is stored.
   * Absent/off trusts native structured fields and never scans answer text. */
  thinkingParser: ThinkingParserSchema.optional(),
  /** Whole upstream override; absent inherits this Model Service's policy. */
  serverToolPolicy: ServerToolPolicySchema.optional(),
});

/**
 * What kind of API a Model Service serves. "chat" (the default) is the full
 * translated chat pipeline. "ocr" is a chat-pipeline category too: OCR models
 * (DeepSeek-OCR, GLM-OCR, ...) are vision chat models, so an ocr service is
 * served on the chat endpoints and may run inside a Micro Agent — it exists to
 * label the service and mark it as an OCR pre-pass candidate. Every other
 * category is a JSON/media passthrough to the provider's matching endpoint
 * (classification uses the Jev/Laya System One wire, not chat),
 * still running the step chain's retry/fallback; those are NOT allowed inside
 * a Micro Agent.
 */
export const ServiceCategorySchema = z.enum(["chat", "ocr", "image", "video", "tts", "stt", "embedding", "rerank", "classification"]);
export type ServiceCategory = z.infer<typeof ServiceCategorySchema>;

/** Categories served by the translated chat pipeline (vs. media passthrough). */
export function isChatPipeline(category: ServiceCategory): boolean {
  return category === "chat" || category === "ocr";
}

export const HostedToolOptionsSchema = z.object({
  streamMode: z.enum(["all", "progress", "final"]).default("progress"),
  maxRounds: z.number().int().min(1).max(32).default(8),
  maxCalls: z.number().int().min(1).max(128).default(16),
});
export type HostedToolOptions = z.infer<typeof HostedToolOptionsSchema>;

/**
 * Optional aggregate budget (bytes) for the URL attachments a service inlines
 * into a request. Absent or 0 selects the safe 50 MiB aggregate default.
 * A positive value sets an explicit per-service byte cap. A pass also has a
 * 32-URL count cap and shares one wall-clock deadline across all downloads.
 */
export const MAX_ATTACHMENT_LIMIT = 8 * 1024 * 1024 * 1024;
export const AttachmentBudgetSchema = z.number().int().min(0).max(MAX_ATTACHMENT_LIMIT);

export const ServiceStepsSchema = z.object({
  hostedTools: HostedToolOptionsSchema.optional(),
  /** Omitted = an empty blacklist, allowing extra upstream server tools. */
  serverToolPolicy: ServerToolPolicySchema.optional(),
  kind: z.literal("model_service").optional(),
  /** Omitted = "chat" (backward compatible with pre-category definitions). */
  category: ServiceCategorySchema.optional(),
  timeoutMs: z.number().int().min(1_000).max(7_200_000).default(60_000),
  steps: z.array(StepSchema).min(1, "a Model Service needs at least one step"),
  /**
   * Reliable streaming: for a streaming client request, stream the upstream
   * response and buffer it (a truncated stream retries under the step's rules)
   * before replaying the complete result. The client only ever gets a complete
   * response -- or a clean 502 -- never a partial stream. Omitted = off: relay
   * straight through (real token-by-token, but a mid-stream truncation can't be
   * retried once headers commit).
   */
  reliableStreaming: z.boolean().optional(),
  /** False bypasses inline thinking decoding and presentation, retaining saved
   * parser settings. Absent preserves the behavior of existing definitions. */
  thinkingProcessing: z.boolean().optional(),
  /** How thinking reaches this service's client. Omitted = "original". */
  thinkingFormat: ThinkingFormatSchema.optional(),
  /** Legacy input is rejected with migration guidance, never silently ignored. */
  thinkingDelimiters: z.unknown().optional().superRefine((value, ctx) => {
    if (value !== undefined) ctx.addIssue({ code: z.ZodIssueCode.custom,
      message: "Move thinkingDelimiters to each upstream step's thinkingParser: { mode: 'custom', delimiters: { open, close } }. Service presentation no longer scans text." });
  }),
  /**
   * Aggregate budget (bytes) for the URL attachments this service inlines.
   * Absent or 0 = the safe 50 MiB default. See {@link AttachmentBudgetSchema}.
   */
  maxAttachmentBytes: AttachmentBudgetSchema.optional(),
});

// --- Micro Agent (stage orchestration) ------------------------------------

export const AgentContextBlockSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("original_conversation") }),
  z.object({ kind: z.literal("text_conversation") }),
  z.object({ kind: z.literal("last_user") }),
  z.object({ kind: z.literal("last_user_text") }),
  z.object({ kind: z.literal("last_user_images") }),
  z.object({ kind: z.literal("stage_output"), stage: z.string().min(1), role: z.enum(["user", "assistant"]).default("assistant") }),
  z.object({ kind: z.literal("message"), role: z.enum(["user", "assistant"]).default("user"), text: z.string().default("") }),
  z.object({
    kind: z.literal("tool_turn"),
    name: z.string().min(1),
    input: z.string().default(""),
    result: z.string().default(""),
    isError: z.boolean().optional(),
    id: z.string().optional(),
  }),
]);

export const AgentConditionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("always") }),
  z.object({ type: z.literal("input_has_image") }),
  z.object({ type: z.literal("input_contains"), value: z.string().min(1) }),
  z.object({ type: z.literal("input_matches"), value: z.string().min(1) }),
  z.object({ type: z.literal("output_contains"), value: z.string().min(1), stage: z.string().optional() }),
  z.object({ type: z.literal("output_matches"), value: z.string().min(1), stage: z.string().optional() }),
]);

export const AgentTransitionSchema = z.object({
  when: AgentConditionSchema,
  goto: z.string().min(1),
  /** When goto="end": which stage's output to return. Omitted = the ending stage. */
  output: z.string().optional(),
});

export const AgentStageSchema = z.object({
  name: z.string().min(1).max(60),
  serverToolPolicy: z.never({ invalid_type_error: "Configure serverToolPolicy in the referenced Model Service or its upstream steps; Micro Agent stages do not define this policy" }).optional(),
  /** Name of a saved Model Service / Micro Agent for this stage. */
  service: z.string().min(1).optional(),
  /** Inline step chain (alternative to `service`). No service/steps = a router. */
  steps: z.array(StepSchema).min(1).optional(),
  /** Context blocks assembled into the messages. [] = pass the original through. */
  input: z.array(AgentContextBlockSchema).default([]),
  /**
   * Whether the stage's model may call the original request's tools. "none"
   * renders the tool definitions into the system prompt as reference but does
   * NOT register them (portable; tool_choice "none" is widely rejected).
   * Omitted/"inherit" passes tools + tool_choice through unchanged.
   */
  tools: z.enum(["inherit", "none"]).optional(),
  /** Legacy flat overrides (folded into `overrides` at consumption). */
  system: z.string().optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().min(1).max(1_000_000).optional(),
  /** @deprecated Use `overrides.thinking` instead. Folded automatically for backward compat. */
  thinking: ThinkingLevelSchema.optional(),
  /** Rich per-stage parameter overrides (includes the system prompt). */
  overrides: OverridesSchema.optional(),
  timeoutMs: z.number().int().min(1_000).max(7_200_000).optional(),
  /** Forward-only conditional edges. Absent/no-match = fall through to the next stage. */
  transitions: z.array(AgentTransitionSchema).optional(),
});

export const AgentOcrSchema = z.object({
  service: z.string().min(1).optional(),
  steps: z.array(StepSchema).min(1).optional(),
  /** System prompt for the OCR model; omitted = the built-in default. */
  prompt: z.string().optional(),
  /** Legacy flat overrides (folded at consumption). */
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().min(1).max(1_000_000).optional(),
  overrides: OverridesSchema.optional(),
  timeoutMs: z.number().int().min(1_000).max(7_200_000).optional(),
});

/** Audio-to-text (ASR) pre-pass config: an stt-category Model Service (or
 * inline steps) that transcribes input_audio attachments before the stages
 * run, mirroring the OCR pre-pass for images. */
export const AgentAsrSchema = z.object({
  service: z.string().min(1).optional(),
  steps: z.array(StepSchema).min(1).optional(),
  timeoutMs: z.number().int().min(1_000).max(7_200_000).optional(),
});

export const AgentSchema = z.object({
  hostedTools: HostedToolOptionsSchema.optional(),
  serverToolPolicy: z.never({ invalid_type_error: "Configure serverToolPolicy in each referenced Model Service or its upstream steps; Micro Agents do not define this policy" }).optional(),
  // Accept the frontend's legacy "agent" discriminant as well as "micro_agent".
  kind: z.union([z.literal("micro_agent"), z.literal("agent")]),
  timeoutMs: z.number().int().min(1_000).max(7_200_000).default(60_000),
  stages: z.array(AgentStageSchema).min(1, "a Micro Agent needs at least one stage"),
  /** Name of the stage whose output is returned; omitted = the last stage. */
  output: z.string().optional(),
  /** Optional image-to-text OCR pre-pass run before the first stage. */
  ocr: AgentOcrSchema.optional(),
  /** Optional audio-to-text ASR pre-pass run before the first stage. */
  asr: AgentAsrSchema.optional(),
  /** Reliable streaming for the agent as a whole (see ServiceStepsSchema). */
  reliableStreaming: z.boolean().optional(),
  /** False also bypasses decoding in this agent's referenced services/agents. */
  thinkingProcessing: z.boolean().optional(),
  /** How thinking reaches this agent's client (see ServiceStepsSchema). */
  thinkingFormat: ThinkingFormatSchema.optional(),
  /** A shared grammar is unsafe for heterogeneous stages/fallbacks. */
  thinkingDelimiters: z.unknown().optional().superRefine((value, ctx) => {
    if (value !== undefined) ctx.addIssue({ code: z.ZodIssueCode.custom,
      message: "Move thinkingDelimiters to thinkingParser on each upstream step (or referenced Model Service). Agents only control presentation." });
  }),
  /**
   * Aggregate budget (bytes) for the URL attachments every call this agent
   * makes may inline. Absent or 0 = unlimited; inherited by stages that do not
   * set their own.
   */
  maxAttachmentBytes: AttachmentBudgetSchema.optional(),
});

export type Trigger = z.infer<typeof TriggerSchema>;
export type AdvanceTrigger = z.infer<typeof AdvanceTriggerSchema>;
export type BackoffConfig = z.infer<typeof BackoffSchema>;
export type RetryConfig = z.infer<typeof RetrySchema>;
export type ThinkingLevelConfig = z.infer<typeof ThinkingLevelSchema>;
export type Overrides = z.infer<typeof OverridesSchema>;
export type ServiceStep = z.infer<typeof StepSchema>;
export type ServiceSteps = z.infer<typeof ServiceStepsSchema>;
export type AgentContextBlock = z.infer<typeof AgentContextBlockSchema>;
export type AgentCondition = z.infer<typeof AgentConditionSchema>;
export type AgentTransition = z.infer<typeof AgentTransitionSchema>;
export type AgentStage = z.infer<typeof AgentStageSchema>;
export type AgentOcr = z.infer<typeof AgentOcrSchema>;
export type AgentAsr = z.infer<typeof AgentAsrSchema>;
export type AgentDef = z.infer<typeof AgentSchema>;
export type ServiceDef = AgentDef | ServiceSteps;

export function isAgent(def: ServiceDef): def is AgentDef {
  const kind = (def as AgentDef).kind;
  return kind === "micro_agent" || kind === "agent";
}

/**
 * How a definition presents thinking to its client. Processing off (or an
 * absent format) means "original", a no-op. The canonical union keeps the
 * persisted enum and presentation code in sync.
 */
export function serviceThinkingFormat(def: ServiceDef): ThinkingFormat {
  return def.thinkingProcessing === false ? "original" : def.thinkingFormat ?? "original";
}

/** The effective category of a definition. Agents are always "chat". */
export function serviceCategory(def: ServiceDef): ServiceCategory {
  return isAgent(def) ? "chat" : (def.category ?? "chat");
}

/** Parse & validate a raw definition (Model Service steps or a Micro Agent). Throws ZodError. */
export function parseService(raw: unknown): ServiceDef {
  const kind = raw && typeof raw === "object" ? (raw as { kind?: unknown }).kind : undefined;
  if (kind === "micro_agent" || kind === "agent") {
    return AgentSchema.parse(raw);
  }
  return ServiceStepsSchema.parse(raw);
}

// --- override folding (legacy flat fields -> rich overrides) ----------------

/** Canonical override keys that map 1:1 to a GenerationParams/stream/system
 * field. Anything else on an overrides object is treated as a provider-specific
 * param and folded into `extra` so it reaches the upstream wire body. */
const CANONICAL_OVERRIDE_KEYS: ReadonlySet<string> = new Set(Object.keys(GENERATION_PARAM_KEYS));

/** Move any non-canonical keys on an overrides object into its `extra` record,
 * so vendor-specific / nested JSON keys are preserved and sent upstream instead
 * of being silently dropped by the wire-family renderers. */
function foldUnknownIntoExtra<T extends RequestOverrides | undefined>(ov: T): T {
  if (!ov) return ov;
  const extra: Record<string, unknown> = { ...(ov.extra as Record<string, unknown> | undefined ?? {}) };
  const out: Record<string, unknown> = {};
  let mutated = false;
  for (const [k, v] of Object.entries(ov)) {
    if (k === "stream" || k === "system") { out[k] = v; continue; }
    if (CANONICAL_OVERRIDE_KEYS.has(k)) { out[k] = v; continue; }
    extra[k] = v;
    mutated = true;
  }
  if (mutated || Object.keys(extra).length) out.extra = extra;
  else if (ov.extra !== undefined) out.extra = ov.extra;
  // `out` already carries every key, so return it as-is: re-spreading `ov` over
  // it would leave the non-canonical keys at the top level too, copied rather
  // than moved, and `extra` is the only place a renderer looks for them.
  return out as T;
}

/** Effective per-step overrides: the flat `thinking` folded under `overrides`,
 * and any unknown keys folded into `extra`. */
export function stepOverrides(step: ServiceStep): RequestOverrides | undefined {
  const flat = step.thinking !== undefined ? { thinking: step.thinking } : undefined;
  const merged = mergeOverrides(flat, step.overrides as RequestOverrides | undefined);
  return foldUnknownIntoExtra(merged);
}

/** Effective per-stage overrides: flat system/temperature/maxTokens/thinking folded under `overrides`,
 * and any unknown keys folded into `extra`. */
export function stageOverrides(stage: AgentStage): RequestOverrides | undefined {
  const flat: RequestOverrides = {};
  if (stage.system !== undefined) flat.system = stage.system;
  if (stage.temperature !== undefined) flat.temperature = stage.temperature;
  if (stage.maxTokens !== undefined) flat.maxTokens = stage.maxTokens;
  if (stage.thinking !== undefined) flat.thinking = stage.thinking;
  const merged = mergeOverrides(Object.keys(flat).length ? flat : undefined, stage.overrides as RequestOverrides | undefined);
  return foldUnknownIntoExtra(merged);
}

/** Effective OCR generation params (temperature defaults to 0), overrides winning over flat. */
export function ocrParams(ocr: AgentOcr): GenerationParams {
  const ov = (ocr.overrides ?? {}) as GenerationParams;
  const params: GenerationParams = { temperature: ov.temperature ?? ocr.temperature ?? 0 };
  const maxTokens = ov.maxTokens ?? ocr.maxTokens;
  if (maxTokens != null) params.maxTokens = maxTokens;
  return params;
}

/** Parse & validate a raw Model Service step chain. Throws ZodError on invalid. */
export function parseServiceSteps(raw: unknown): ServiceSteps {
  return ServiceStepsSchema.parse(raw);
}

/** Human-readable one-line summary of a service (for the dashboard). */
export function summarizeService(def: ServiceDef): string {
  const reliable = def.reliableStreaming ? " [reliable streaming]" : "";
  if (isAgent(def)) {
    const names = def.stages.map((s) => s.name);
    const branching = def.stages.some((s) => s.transitions && s.transitions.length > 0);
    const returns = def.output && def.output !== names[names.length - 1] ? ` (returns ${def.output})` : "";
    const ocr = def.ocr ? "OCR -> " : "";
    return `agent: ${ocr}${names.join(" -> ")}${branching ? " (branching)" : ""}${returns}${reliable}`;
  }
  const category = def.category && def.category !== "chat" ? `[${def.category}] ` : "";
  const parts = def.steps.map((s) => {
    let label = `${s.model}@${s.provider}`;
    // A step with no `retry` block is not a step without retries: runSteps
    // applies the same defaults, so the summary must say so.
    const attempts = s.retry?.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    if (attempts > 1) {
      const interval = s.retry?.intervalMs ?? 0;
      label += ` (retry ${attempts}x${interval ? ` ${interval}ms` : ""})`;
    }
    return label;
  });
  return `${category}${parts.length ? `try ${parts.join("; else ")}; else fail` : "(no steps)"}${reliable}`;
}
