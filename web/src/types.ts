import type { AnthropicVersion } from "../../server/src/core/format/anthropicVersion";
import type { Family } from "../../server/src/core/ir/params";
import type { ReplayPolicy } from "../../server/src/core/context/policy";
export type { AnthropicVersion, Family, ReplayPolicy };

export type Role = "admin" | "manager";
/** A provider's type is its wire format (the server's Family). */
export type ProviderType = Family;

export interface User {
  id: number;
  username: string;
  role: Role;
  enabled: boolean;
  mustChangePassword: boolean;
  createdAt: number;
}

export interface ProviderEndpoint {
  type: ProviderType;
  baseUrl: string;
  anthropicVersion?: AnthropicVersion | null;
}

export interface Provider extends ProviderEndpoint {
  id: number;
  name: string;
  hasKey: boolean;
  extraHeaders: Record<string, string> | null;
  /** Optional hard cap on output tokens (thinking budgets fit under it). null = none. */
  maxOutputTokens: number | null;
  enabled: boolean;
  createdAt: number;
  altEndpoints?: ProviderEndpoint[] | null;
  /** Egress proxy this provider's upstream traffic is routed through. */
  proxyId?: number | null;
  /** Stored partial replay policy; null = defaults (server ARCH §4.4). */
  replayPolicy?: Partial<ReplayPolicy> | null;
}

/**
 * An egress proxy profile: the optional network hop between Hydrogen and a
 * provider. Purely a transport concern -- it changes how a provider is reached,
 * never what is sent or how the answer is read.
 */
export interface Proxy {
  id: number;
  name: string;
  scheme: "http" | "https";
  host: string;
  port: number;
  username: string | null;
  hasPassword: boolean;
  enabled: boolean;
  createdAt: number;
}

/** The result of proving a proxy can actually reach something. */
export interface ProxyTestResult {
  ok: boolean;
  status: number;
  latencyMs: number;
  url: string;
  message: string;
}

/** The model ids a provider reported from its own /models endpoint. */
export interface ProviderModels {
  providerId: number;
  models: string[];
  /** When the list was last refreshed; null when nothing is stored. */
  fetchedAt: number | null;
}

/** The result of testing a provider: reachability plus what it serves. */
export interface ProviderTestResult {
  ok: boolean;
  status: number;
  message: string;
  models: string[];
}

export interface Model {
  id: number;
  name: string;
  description: string | null;
  enabled: boolean;
  createdAt: number;
}

export interface Mapping {
  id: number;
  modelId: number;
  providerId: number;
  upstreamModel: string;
  priority: number;
  enabled: boolean;
}

export type Trigger = number | "timeout" | "network" | "error";
export type AdvanceTrigger = Trigger | "exhausted";

export interface RetryPolicy {
  on: Trigger[];
  maxAttempts: number;
  intervalMs: number;
}

export type ThinkingEffort = "low" | "medium" | "high" | "xhigh" | "max";
export type ThinkingLevel = "disabled" | "auto" | "enabled" | ThinkingEffort | { budget: number };

/**
 * Rich per-step/stage parameter overrides. Mirrors the server's OverridesSchema.
 * Every field is optional; omitted fields inherit from the client request.
 */
export interface Overrides {
  temperature?: number;
  topP?: number;
  topK?: number;
  minP?: number;
  maxTokens?: number;
  stop?: string[];
  frequencyPenalty?: number;
  presencePenalty?: number;
  repetitionPenalty?: number;
  seed?: number;
  n?: number;
  logprobs?: boolean;
  topLogprobs?: number;
  logitBias?: Record<string, number>;
  responseFormat?:
    | { type: "text" }
    | { type: "json_object" }
    | { type: "json_schema"; name?: string; schema: Record<string, unknown>; strict?: boolean };
  parallelToolCalls?: boolean;
  serviceTier?: string;
  user?: string;
  verbosity?: "low" | "medium" | "high";
  thinking?: ThinkingLevel;
  /** Provider-specific params with no canonical field, merged in verbatim. */
  extra?: Record<string, unknown>;
  /** Replace the system prompt for this step/stage. */
  system?: string;
}

/** Plain client-declared names, matched exactly without type/version qualifiers. */
export interface ServerToolPolicy {
  mode: "blacklist" | "whitelist";
  names: string[];
}

export interface ServiceStep {
  model: string;
  provider: string;
  retry?: RetryPolicy;
  advanceOn?: AdvanceTrigger[];
  thinking?: ThinkingLevel;
  overrides?: Overrides;
  thinkingParser?: ThinkingParser;
  /** Present replaces the entire service policy; absent inherits it. */
  serverToolPolicy?: ServerToolPolicy;
}

/** What kind of API a Model Service serves. Omitted = "chat". "ocr" runs the
 * chat pipeline too (OCR models are vision chat models) and IS usable inside
 * a Micro Agent; the other categories use native passthrough endpoints and
 * are NOT. "classification" serves Jev / Laya's typed questions, not OpenAI
 * chat. Mirrors the server's ServiceCategorySchema. */
export type ServiceCategory = "chat" | "ocr" | "image" | "video" | "tts" | "stt" | "embedding" | "rerank" | "classification";

/** Categories served by the translated chat pipeline (usable in Micro Agents). */
export function isChatPipelineCategory(c: ServiceCategory): boolean {
  return c === "chat" || c === "ocr";
}

/**
 * How a service presents the model's thinking to its client. Mirrors the
 * server's ThinkingFormatSchema; "original" (and absence) is a strict no-op.
 */
export type ThinkingFormat = "original" | "reasoning_content" | "reasoning" | "think_tags" | "none";

export const THINKING_FORMATS: ThinkingFormat[] = ["original", "reasoning_content", "reasoning", "think_tags", "none"];

/**
 * Literal thinking boundaries, for a model whose trace is not tag-shaped
 * (harmony channels, corner-bracket markers). Mirrors the server's
 * ThinkingDelimitersSchema; the scanner matches these literally instead of
 * guessing from shape.
 */
export interface ThinkingDelimiters {
  open: string;
  close: string;
}

/** Explicit input grammar for one upstream, independent of client presentation. */
export type ThinkingParser =
  | { mode: "off" }
  | { mode: "think_tags"; unterminated?: "error" | "reasoning" }
  | { mode: "custom"; delimiters: ThinkingDelimiters; unterminated?: "error" | "reasoning" };

export interface ServiceSteps {
  hostedTools?: HostedToolOptions;
  /** Absent uses an empty blacklist, permitting extra upstream server tools. */
  serverToolPolicy?: ServerToolPolicy;
  category?: ServiceCategory;
  timeoutMs: number;
  steps: ServiceStep[];
  reliableStreaming?: boolean;
  /** False bypasses inline thinking parsing and format translation, including nested calls. */
  thinkingProcessing?: boolean;
  thinkingFormat?: ThinkingFormat;
  /** Legacy field retained only for explicit migration in the editor; rejected by the server. */
  thinkingDelimiters?: ThinkingDelimiters;
  /** Aggregate budget (bytes) for URL attachments inlined for this service. 0/absent = unlimited. */
  maxAttachmentBytes?: number;
}

// --- Agent (compositional Micro Agent) ---
export type AgentContextBlock =
  | { kind: "original_conversation" }
  | { kind: "text_conversation" }
  | { kind: "last_user" }
  | { kind: "last_user_text" }
  | { kind: "last_user_images" }
  | { kind: "stage_output"; stage: string; role: "user" | "assistant" }
  | { kind: "message"; role: "user" | "assistant"; text: string }
  | { kind: "tool_turn"; name: string; input: string; result: string; isError?: boolean; id?: string };

export type AgentCondition =
  | { type: "always" }
  | { type: "input_has_image" }
  | { type: "input_contains"; value: string }
  | { type: "input_matches"; value: string }
  | { type: "output_contains"; value: string; stage?: string }
  | { type: "output_matches"; value: string; stage?: string };

export interface AgentTransition {
  when: AgentCondition;
  goto: string; // a later stage's name, or "end"
  output?: string; // when goto="end": which stage's output to return (this/earlier stage)
}

export interface AgentStage {
  name: string;
  service?: string; // referenced Model Service (its fallback chain runs for the stage)
  steps?: ServiceStep[]; // legacy inline steps
  input: AgentContextBlock[];
  system?: string;
  tools?: "inherit" | "none"; // "none" lists tools in the prompt as reference, not registered/callable
  temperature?: number;
  maxTokens?: number;
  thinking?: ThinkingLevel;
  overrides?: Overrides;
  timeoutMs?: number;
  transitions?: AgentTransition[];
}

export interface AgentAsr {
  service?: string;
  steps?: ServiceStep[];
  timeoutMs?: number;
}

export interface AgentOcr {
  service?: string; // referenced Model Service running the OCR/multimodal model
  steps?: ServiceStep[]; // legacy inline steps
  prompt?: string; // OCR system prompt; empty = built-in default
  temperature?: number;
  maxTokens?: number;
  overrides?: Overrides;
  timeoutMs?: number;
}

export interface AgentDef {
  hostedTools?: HostedToolOptions;
  /** "micro_agent" is the canonical discriminant; "agent" is the legacy one the editor used to emit. */
  kind: "micro_agent" | "agent";
  timeoutMs: number;
  stages: AgentStage[];
  output?: string;
  ocr?: AgentOcr; // optional image-to-text pre-pass run before the first stage
  asr?: AgentAsr; // optional audio-to-text (ASR) pre-pass run before the first stage
  reliableStreaming?: boolean;
  /** False bypasses inline thinking parsing and format translation, including nested calls. */
  thinkingProcessing?: boolean;
  thinkingFormat?: ThinkingFormat;
  /** Legacy field retained only for explicit migration in the editor; rejected by the server. */
  thinkingDelimiters?: ThinkingDelimiters;
  /** Aggregate budget (bytes) for URL attachments inlined by each call. 0/absent = unlimited. */
  maxAttachmentBytes?: number;
}

/** A service definition is either the resilience workflow or an agent. */
export type ServiceDef = ServiceSteps | AgentDef;

export function isAgentDef(def: ServiceDef | null | undefined): def is AgentDef {
  const kind = def && (def as AgentDef).kind;
  return kind === "micro_agent" || kind === "agent";
}

/** The effective category of a definition (agents are always "chat"). */
export function serviceCategoryOf(def: ServiceDef | null | undefined): ServiceCategory {
  if (!def || isAgentDef(def)) return "chat";
  return def.category ?? "chat";
}

export interface ModelService {
  toolIds?: number[];
  id: number;
  name: string;
  description: string | null;
  steps: ServiceDef;
  enabled: boolean;
  summary: string;
  createdAt: number;
}

export interface Token {
  id: number;
  name: string;
  keyPrefix: string;
  ownerUserId: number | null;
  scopeServices: number[] | null;
  maxRequests: number | null;
  maxTokens: number | null;
  usedRequests: number;
  usedTokens: number;
  expiresAt: number | null;
  enabled: boolean;
  createdAt: number;
  /** False on tokens issued before secrets were stored (hash-only). */
  hasStoredKey: boolean;
}

export interface LogSummary {
  id: number;
  createdAt: number;
  tokenId: number | null;
  serviceId: number | null;
  serviceName: string | null;
  ingressFormat: string;
  egressFormat: string | null;
  streaming: boolean;
  httpStatus: number;
  /** EVERY input token, cache reads and writes included. */
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** Input tokens served from the provider's cache. A SUBSET of promptTokens. */
  cachedInputTokens: number;
  /** Input tokens written INTO the cache. Also a subset of promptTokens. */
  cacheCreationInputTokens: number;
  /** Thinking tokens inside completionTokens. Also a subset. */
  reasoningTokens: number;
  latencyMs: number;
  attempts: number;
  error: string | null;
}

export interface StatsSummary {
  requests: number;
  errors: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  /** Subset of promptTokens the providers served from cache. */
  cachedInputTokens: number;
  /** Prompt tokens written INTO an Anthropic cache (reported separately). */
  cacheCreationInputTokens: number;
  /** Subset of completionTokens spent on reasoning. */
  reasoningTokens: number;
  avgLatencyMs: number;
}

export interface TimePoint {
  day: string;
  requests: number;
  totalTokens: number;
  errors: number;
  /** Already averaged server-side; summing these across days would be wrong. */
  avgLatencyMs: number;
}

export interface GroupCount {
  key: string;
  requests: number;
  totalTokens: number;
}
// --- Model Bench ----------------------------------------------------------

/** One saved service as the bench's target picker sees it. `valid` is false
 * when the stored definition no longer parses -- it is still listed, because
 * "this service is broken" is exactly what a bench should be able to show. */
export interface BenchServiceInfo {
  id: number;
  name: string;
  enabled: boolean;
  category: ServiceCategory;
  kind: "model_service" | "micro_agent";
  valid: boolean;
}

/** One model x provider mapping, with the endpoint families it can reach. */
export interface BenchMapping {
  modelId: number;
  model: string;
  providerId: number;
  provider: string;
  upstreamModel: string;
  families: Family[];
  enabled: boolean;
}

export interface BenchTargets {
  services: BenchServiceInfo[];
  mappings: BenchMapping[];
}

export interface HostedToolOptions {
  streamMode: "all" | "progress" | "final";
  maxRounds: number;
  maxCalls: number;
}
/**
 * Opt a tool into provider-executed ("server-side") round trips. A client that
 * declares `name` as a server tool receives the call and its result; the tool's
 * adapter decides what an entry contains, and `resultPath` says where the entry
 * array sits in the adapter's JSON.
 */
export interface ServerToolContract {
  name: string;
  resultType: string;
  resultPath: string;
}
export interface HostedTool {
  id: number;
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  url: string;
  bodyTemplate: unknown;
  resultPath: string;
  timeoutMs: number;
  maxResultBytes: number;
  enabled: boolean;
  headerNames: string[];
  hasHeaders: boolean;
  serverTool?: ServerToolContract;
}
