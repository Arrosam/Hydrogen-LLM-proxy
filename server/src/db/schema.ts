import { sql } from "drizzle-orm";
import { integer, sqliteTable, text, uniqueIndex, index } from "drizzle-orm/sqlite-core";
import type { Message } from "../core/ir/content";
import type { HttpTool } from "../execution/toolHttp";
import type { EncryptedBlob } from "../security/crypto";
import { ANTHROPIC_VERSIONS } from "../core/format/anthropicVersion";
import { FAMILIES } from "../core/ir/params";
import type { ProviderEndpointConfig } from "../core/upstream/endpoints";
import type { ReplayPolicy } from "../core/context/policy";

/** Epoch-millis timestamp column defaulting to "now" at the DB level. */
const createdAt = () =>
  integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .default(sql`(strftime('%s','now') * 1000)`);

// ---------------------------------------------------------------------------
// Users — dashboard accounts. Roles: 'admin' | 'manager'.
// ---------------------------------------------------------------------------
export const users = sqliteTable(
  "users",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    username: text("username").notNull(),
    passwordHash: text("password_hash").notNull(),
    role: text("role", { enum: ["admin", "manager"] }).notNull().default("manager"),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    mustChangePassword: integer("must_change_password", { mode: "boolean" }).notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => ({ usernameIdx: uniqueIndex("users_username_idx").on(t.username) }),
);

// ---------------------------------------------------------------------------
// Egress proxies — an outbound network hop a provider's traffic is sent
// through. Purely a transport concern: a proxy changes HOW Hydrogen reaches a
// provider, never what is sent or how the answer is read.
//
// The password is AES-256-GCM encrypted under the master key, the same scheme
// as provider API keys and client tokens.
// ---------------------------------------------------------------------------
export const proxies = sqliteTable(
  "proxies",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    name: text("name").notNull(),
    /** Only the schemes undici's ProxyAgent speaks. SOCKS would need a
     * hand-written connector and is deliberately not offered yet. */
    scheme: text("scheme", { enum: ["http", "https"] }).notNull().default("http"),
    host: text("host").notNull(),
    port: integer("port").notNull(),
    username: text("username"),
    /** Master-key-encrypted proxy password (same columns as providers/tokens). */
    passwordCiphertext: text("password_ciphertext"),
    passwordIv: text("password_iv"),
    passwordTag: text("password_tag"),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => ({ nameIdx: uniqueIndex("proxies_name_idx").on(t.name) }),
);

// ---------------------------------------------------------------------------
// Providers — upstream API endpoints. The API key is AES-256-GCM encrypted.
// ---------------------------------------------------------------------------
export const providers = sqliteTable(
  "providers",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    name: text("name").notNull(),
    type: text("type", { enum: FAMILIES }).notNull(),
    baseUrl: text("base_url").notNull(),
    /** Operator-selected Anthropic wire version. Null retains legacy behavior. */
    anthropicVersion: text("anthropic_version", { enum: ANTHROPIC_VERSIONS }),
    keyCiphertext: text("key_ciphertext"),
    keyIv: text("key_iv"),
    keyTag: text("key_tag"),
    /** Extra headers sent upstream, as a JSON object of string -> string. */
    extraHeaders: text("extra_headers", { mode: "json" }).$type<Record<string, string>>(),
    /** Additional wire-format endpoints this provider serves, beyond the
     * primary `type`+`baseUrl` (e.g. the same gateway exposing both Chat
     * Completions and Responses). Same API key and extra headers apply. */
    altEndpoints: text("alt_endpoints", { mode: "json" }).$type<ProviderEndpointConfig[]>(),
    /** Optional hard cap on the max output tokens this provider accepts; the
     * thinking policy fits budgets under it so a request is never rejected. */
    maxOutputTokens: integer("max_output_tokens"),
    /** Send this provider's upstream traffic through a proxy. Null = connect
     * directly, which is what every provider did before proxies existed and
     * what every provider still does until one is chosen. `set null` on delete
     * so removing a proxy degrades to a direct connection rather than
     * orphaning the provider. */
    proxyId: integer("proxy_id").references(() => proxies.id, { onDelete: "set null" }),
    /** Stored partial replay policy over DEFAULT_REPLAY_POLICY (ARCH §4.4).
     * Null = every default ("carry" foreign thinking). Written by the admin API
     * (with the D1 preset at creation) and once by the preset migration. */
    replayPolicy: text("replay_policy", { mode: "json" }).$type<Partial<ReplayPolicy>>(),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => ({ nameIdx: uniqueIndex("providers_name_idx").on(t.name) }),
);

// ---------------------------------------------------------------------------
// Provider model catalogs — the model ids a provider itself reported from its
// /models endpoint, captured when the provider is tested. Not configuration:
// a cache of what the upstream offers, so mapping a model can be a pick from a
// list instead of a hand-typed id. Replaced wholesale on every refresh.
// ---------------------------------------------------------------------------
export const providerAvailableModels = sqliteTable(
  "provider_available_models",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    providerId: integer("provider_id").notNull().references(() => providers.id, { onDelete: "cascade" }),
    /** The upstream model id, verbatim as the provider reported it. */
    modelId: text("model_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => ({
    pairIdx: uniqueIndex("provider_available_models_pair_idx").on(t.providerId, t.modelId),
    providerIdx: index("provider_available_models_provider_idx").on(t.providerId),
  }),
);

// ---------------------------------------------------------------------------
// Models — internal catalog. Served to clients only through Model Services.
// ---------------------------------------------------------------------------
export const models = sqliteTable(
  "models",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    name: text("name").notNull(),
    description: text("description"),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => ({ nameIdx: uniqueIndex("models_name_idx").on(t.name) }),
);

// ---------------------------------------------------------------------------
// Model <-> Provider mapping. Supplies the upstream model id for a pair.
// ---------------------------------------------------------------------------
export const modelProviders = sqliteTable(
  "model_providers",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    modelId: integer("model_id").notNull().references(() => models.id, { onDelete: "cascade" }),
    providerId: integer("provider_id").notNull().references(() => providers.id, { onDelete: "cascade" }),
    upstreamModel: text("upstream_model").notNull(),
    /** Wire families this mapping may use, of the provider's available
     * endpoints. Null/empty = the provider's primary type only. */
    families: text("families", { mode: "json" }).$type<string[]>(),
    priority: integer("priority").notNull().default(0),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => ({ pairIdx: uniqueIndex("model_providers_pair_idx").on(t.modelId, t.providerId) }),
);

// ---------------------------------------------------------------------------
// Model Services — the only entity exposed to clients. `definition` holds a
// ModelService (resilience step chain) or a MicroAgent (stage orchestration),
// each of which may override a rich set of request parameters per step/stage.
// ---------------------------------------------------------------------------
export const modelServices = sqliteTable(
  "model_services",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    name: text("name").notNull(),
    description: text("description"),
    /** "model_service" | "micro_agent" — mirrors definition.kind, denormalized
     * for cheap listing/filtering. */
    kind: text("kind", { enum: ["model_service", "micro_agent"] }).notNull().default("model_service"),
    definition: text("definition_json", { mode: "json" }).$type<unknown>().notNull(),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => ({ nameIdx: uniqueIndex("service_name_idx").on(t.name) }),
);

// ---------------------------------------------------------------------------
// Client tokens. The SHA-256 hash is what authentication looks up; the secret
// itself is also kept, AES-256-GCM under the master key (same scheme as
// provider API keys), so an admin can copy an issued key again later.
// ---------------------------------------------------------------------------
export const tokens = sqliteTable(
  "tokens",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    name: text("name").notNull(),
    keyHash: text("key_hash").notNull(),
    keyPrefix: text("key_prefix").notNull(),
    /** Master-key-encrypted secret. Null on tokens issued before v1.5.2 —
     * those were hash-only and can never be shown again. */
    keyCiphertext: text("key_ciphertext"),
    keyIv: text("key_iv"),
    keyTag: text("key_tag"),
    ownerUserId: integer("owner_user_id").references(() => users.id, { onDelete: "set null" }),
    /** Array of service ids this token may call; null/empty = all. */
    scopeServices: text("scope_services_json", { mode: "json" }).$type<number[] | null>(),
    maxRequests: integer("max_requests"),
    maxTokens: integer("max_tokens"),
    usedRequests: integer("used_requests").notNull().default(0),
    usedTokens: integer("used_tokens").notNull().default(0),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    createdAt: createdAt(),
  },
  (t) => ({ hashIdx: uniqueIndex("tokens_hash_idx").on(t.keyHash) }),
);

/** Operator-owned HTTP tools. Authentication headers are encrypted separately. */
export const hostedTools = sqliteTable("hosted_tools", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  config: text("config_json", { mode: "json" }).$type<Omit<HttpTool, "headers">>().notNull(),
  headersSecret: text("headers_secret", { mode: "json" }).$type<EncryptedBlob>().notNull(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  createdAt: createdAt(),
}, t => ({ nameIdx: uniqueIndex("hosted_tools_name_idx").on(t.name) }));

/** Bindings live outside service definition JSON, so renaming a tool preserves them. */
export const serviceTools = sqliteTable("service_tools", {
  serviceId: integer("service_id").notNull().references(() => modelServices.id, { onDelete: "cascade" }),
  toolId: integer("tool_id").notNull().references(() => hostedTools.id, { onDelete: "cascade" }),
}, t => ({ pairIdx: uniqueIndex("service_tools_pair_idx").on(t.serviceId, t.toolId) }));

export const responseConversations = sqliteTable("response_conversations", {
  id: text("id").primaryKey(),
  tokenId: integer("token_id").notNull().references(() => tokens.id, { onDelete: "cascade" }),
  metadata: text("metadata_json", { mode: "json" }).$type<Record<string, string>>().notNull(),
  /** Incremented by item mutations; used to reject overlapping conversation turns. */
  revision: integer("revision").notNull().default(0),
  /** Private session configuration; tool credentials must never be plaintext. */
  serviceSnapshotSecret: text("service_snapshot_secret", { mode: "json" }).$type<EncryptedBlob>(),
  createdAt: createdAt(),
  touchedAt: integer("touched_at").notNull(),
}, t => ({ ownerIdx: index("response_conversations_token_idx").on(t.tokenId), ageIdx: index("response_conversations_touch_idx").on(t.touchedAt) }));

export const conversationItems = sqliteTable("conversation_items", {
  sequence: integer("sequence").primaryKey({ autoIncrement: true }),
  id: text("id").notNull(),
  conversationId: text("conversation_id").notNull().references(() => responseConversations.id, { onDelete: "cascade" }),
  item: text("item_json", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
}, t => ({ itemIdx: uniqueIndex("conversation_items_id_idx").on(t.conversationId, t.id), orderIdx: index("conversation_items_order_idx").on(t.conversationId, t.sequence) }));

export const storedResponses = sqliteTable("stored_responses", {
  id: text("id").primaryKey(),
  tokenId: integer("token_id").notNull().references(() => tokens.id, { onDelete: "cascade" }),
  serviceId: integer("service_id").references(() => modelServices.id, { onDelete: "set null" }),
  previousResponseId: text("previous_response_id"),
  conversationId: text("conversation_id"),
  status: text("status", { enum: ["queued", "in_progress", "completed", "failed", "cancelled", "incomplete"] }).notNull(),
  background: integer("background", { mode: "boolean" }).notNull().default(false),
  response: text("response_json", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
  inputItems: text("input_items_json", { mode: "json" }).$type<Record<string, unknown>[]>().notNull(),
  /** Full independent snapshot: deleting an ancestor never corrupts a completed child. */
  history: text("history_json", { mode: "json" }).$type<Message[]>().notNull(),
  /** Independent encrypted configuration snapshot, retained after ancestor deletion. */
  serviceSnapshotSecret: text("service_snapshot_secret", { mode: "json" }).$type<EncryptedBlob>(),
  createdAt: createdAt(),
  touchedAt: integer("touched_at").notNull(),
}, t => ({ ownerIdx: index("stored_responses_token_idx").on(t.tokenId), ageIdx: index("stored_responses_touch_idx").on(t.touchedAt), statusIdx: index("stored_responses_status_idx").on(t.status) }));

// ---------------------------------------------------------------------------
// Request logs — one row per client request. Captures the full HTTP request
// (method, path, headers, body — redacted) and response, plus the model and
// provider that actually served it as first-class indexed columns so usage can
// be sliced by model/provider with a plain GROUP BY (no JSON scanning).
// ---------------------------------------------------------------------------
export const requestLogs = sqliteTable(
  "request_logs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    /** Correlates the client request with its upstream attempts. */
    traceId: text("trace_id").notNull(),
    tokenId: integer("token_id").references(() => tokens.id, { onDelete: "set null" }),
    serviceId: integer("service_id").references(() => modelServices.id, { onDelete: "set null" }),
    /** The service/agent name the client asked for (the wire "model" field). */
    requestedService: text("requested_service"),
    /** The catalog model that actually served the request (winning attempt). */
    servedModel: text("served_model"),
    /** The provider that actually served the request (winning attempt). */
    servedProvider: text("served_provider"),

    ingressFormat: text("ingress_format", { enum: FAMILIES }).notNull(),
    egressFormat: text("egress_format", { enum: FAMILIES }),
    streaming: integer("streaming", { mode: "boolean" }).notNull().default(false),
    httpStatus: integer("http_status").notNull(),

    // Full HTTP request/response capture (token/secret headers redacted).
    requestMethod: text("request_method"),
    requestPath: text("request_path"),
    requestQuery: text("request_query"),
    requestHeaders: text("request_headers_json", { mode: "json" }).$type<Record<string, string>>(),
    requestBody: text("request_body"),
    /** The exact wire body sent upstream (after service overrides/translation),
     * for seeing the effective temperature/thinking/etc. Null when no upstream
     * call was made (auth/resolve errors) or for embeddings passthrough. */
    upstreamRequestBody: text("upstream_request_body"),
    responseHeaders: text("response_headers_json", { mode: "json" }).$type<Record<string, string>>(),
    responseBody: text("response_body"),

    promptTokens: integer("prompt_tokens").notNull().default(0),
    completionTokens: integer("completion_tokens").notNull().default(0),
    totalTokens: integer("total_tokens").notNull().default(0),
    /** Prompt tokens the provider served from its cache. A SUBSET of
     * promptTokens, not an addition to it -- see the convention in
     * core/ir/usage.ts. Kept because the cached share is what a prompt-caching
     * setup is judged on, and it is billed at a fraction of the miss rate.
     *
     * NOTE for rows written before v1.7.4: an Anthropic-served request stored
     * `promptTokens` as that wire's `input_tokens`, which EXCLUDES both cache
     * counters, so on those rows the subset rule does not hold and the prompt
     * count is short by the cached share. Newer rows are normalized at the
     * parse boundary. */
    cachedInputTokens: integer("cached_input_tokens").notNull().default(0),
    /** Anthropic cache_creation_input_tokens: prompt tokens written INTO the
     * cache on this request (billed at a premium). Also a SUBSET of
     * promptTokens, and reported on its own because the two cache counters are
     * priced differently. */
    cacheCreationInputTokens: integer("cache_creation_input_tokens").notNull().default(0),
    /** Reasoning tokens inside completionTokens (a subset, same as cached). */
    reasoningTokens: integer("reasoning_tokens").notNull().default(0),
    latencyMs: integer("latency_ms").notNull().default(0),
    attempts: integer("attempts").notNull().default(0),
    /** Structured attempt tree (steps / nested agent calls) for the detail view. */
    attemptPath: text("attempt_path_json", { mode: "json" }).$type<unknown>(),
    error: text("error"),
    createdAt: createdAt(),
  },
  (t) => ({
    createdIdx: index("request_logs_created_idx").on(t.createdAt),
    traceIdx: index("request_logs_trace_idx").on(t.traceId),
    tokenIdx: index("request_logs_token_idx").on(t.tokenId),
    serviceIdx: index("request_logs_service_idx").on(t.serviceId),
    requestedIdx: index("request_logs_requested_idx").on(t.requestedService),
    servedModelIdx: index("request_logs_served_model_idx").on(t.servedModel),
    servedProviderIdx: index("request_logs_served_provider_idx").on(t.servedProvider),
    statusIdx: index("request_logs_status_idx").on(t.httpStatus),
  }),
);

// ---------------------------------------------------------------------------
// Image (OCR) description cache. Content-addressed: the key is a hash of the
// image itself, the value the description an OCR model produced for it, so the
// same picture is never transcribed twice. `lastUsedAt` is the eviction key --
// the storage budget in settings is enforced by deleting least-recently-used
// rows -- and it is re-stamped on every hit, which is why it is indexed.
//
// Not part of a backup package: nothing here is configuration or history, and
// every row can be rebuilt by re-running OCR.
// ---------------------------------------------------------------------------
export const imageCache = sqliteTable(
  "image_cache",
  {
    /** SHA-256 of the image content — see execution/ocrCache.ts `imageHash`. */
    hash: text("hash").primaryKey(),
    description: text("description").notNull(),
    /** What this row costs against the budget: hash + description, UTF-8 bytes.
     * Stored rather than derived so the running total is one indexed SUM. */
    sizeBytes: integer("size_bytes").notNull(),
    lastUsedAt: integer("last_used_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: createdAt(),
  },
  (t) => ({ lastUsedIdx: index("image_cache_last_used_idx").on(t.lastUsedAt) }),
);

// ---------------------------------------------------------------------------
// Key/value settings (master-key sentinel, SSRF allowlist, log retention).
// ---------------------------------------------------------------------------
export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

export const responseEvents = sqliteTable("response_events", {
  sequence: integer("sequence").primaryKey({ autoIncrement: true }),
  responseId: text("response_id").notNull().references(() => storedResponses.id, { onDelete: "cascade" }),
  event: text("event", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
}, t => ({ responseIdx: index("response_events_response_idx").on(t.responseId, t.sequence) }));

export type User = typeof users.$inferSelect;
export type Provider = typeof providers.$inferSelect;
export type ProxyRow = typeof proxies.$inferSelect;
export type ProviderAvailableModel = typeof providerAvailableModels.$inferSelect;
export type Model = typeof models.$inferSelect;
export type ModelProvider = typeof modelProviders.$inferSelect;
export type ModelServiceRow = typeof modelServices.$inferSelect;
export type Token = typeof tokens.$inferSelect;
export type RequestLog = typeof requestLogs.$inferSelect;
export type ImageCacheRow = typeof imageCache.$inferSelect;
