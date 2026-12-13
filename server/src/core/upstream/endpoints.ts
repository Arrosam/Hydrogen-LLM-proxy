import { familyForProviderType, type ProviderType } from "../format/family";
import { DEFAULT_ANTHROPIC_VERSION, parseAnthropicVersion, type AnthropicVersion } from "../format/anthropicVersion";
import type { EgressProxy } from "./egress/types";
import type { UpstreamUrls } from "./transport";

/** Operator-owned wire configuration for a primary or alternate endpoint. */
export interface ProviderEndpointConfig {
  type: ProviderType;
  baseUrl: string;
  /** Unset/null keeps the legacy format; extra headers never select a version. */
  anthropicVersion?: AnthropicVersion | null;
}

/** A materialized provider (decrypted key) ready to be called upstream. */
export interface UpstreamProvider extends ProviderEndpointConfig {
  apiKey: string | null;
  extraHeaders?: Record<string, string> | null;
  /**
   * Send this provider's traffic through a proxy instead of connecting
   * directly. Absent/null = direct, which is what every provider does unless
   * an admin attached one.
   *
   * It lives here because this interface is already "the provider, resolved
   * for making a call" -- the same object that carries the decrypted key and
   * the extra headers. Every path that reaches an upstream already carries one,
   * so the proxy reaches the socket by the route provider identity already
   * travels rather than by a second one threaded alongside it.
   */
  proxy?: EgressProxy | null;
}

/** Backward-compatible name for the version used by unconfigured endpoints. */
export const ANTHROPIC_VERSION = DEFAULT_ANTHROPIC_VERSION;

/** One endpoint a provider serves, with its position in the provider's list. */
export interface ProviderEndpoint extends ProviderEndpointConfig {
  /** 0 = the primary endpoint, 1..n = the declared alternates, in order. The
   * index is stable for a given provider row, so it can be handed to a client
   * (video job ids) and resolved back to the same endpoint on a later request. */
  index: number;
}

/** Every endpoint carries only its own version; alternates never inherit it. */
export function providerEndpoints(p: ProviderEndpointConfig & {
  altEndpoints?: ProviderEndpointConfig[] | null;
}): ProviderEndpoint[] {
  return [
    { index: 0, type: p.type, baseUrl: p.baseUrl, anthropicVersion: p.anthropicVersion },
    ...(p.altEndpoints ?? []).map((e, i) => ({ index: i + 1, type: e.type, baseUrl: e.baseUrl, anthropicVersion: e.anthropicVersion })),
  ];
}

/**
 * The media/passthrough surface (`/embeddings`, `/images/generations`, `/images/edits`,
 * `/audio/*`, `/rerank`, `/videos`) uses JSON/Bearer endpoints under the
 * provider's base URL. The Jev/Laya `/systemone` surface uses the same routing
 * and authentication convention, but its own typed-decision body, not chat.
 * Both OpenAI provider types can route these passthroughs; Anthropic cannot.
 */
export function servesOpenAiMedia(t: ProviderType): boolean {
  return OPENAI_MEDIA_FAMILIES.includes(familyForProviderType(t));
}

/** Families whose endpoints serve the OpenAI media/passthrough surface. */
const OPENAI_MEDIA_FAMILIES: readonly ProviderType[] = ["openai_completion", "openai_responses"];

/** Google Gemini API wire constants (ARCH §5.4). */
export const GOOGLE_API = Object.freeze({
  /** Default base URL of the Gemini API (`v1beta` REST family). */
  DEFAULT_BASE_URL: "https://generativelanguage.googleapis.com/v1beta",
  MODELS_PATH: "/models",
  BUFFERED_ACTION: ":generateContent",
  STREAM_ACTION: ":streamGenerateContent",
  /** Query that selects SSE framing for the stream action. */
  STREAM_QUERY: Object.freeze({ alt: "sse" }),
  /** Upstream API-key header; the key never goes into the `?key=` query. */
  AUTH_HEADER: "x-goog-api-key",
  /** Discovery page size and pagination fields. */
  LIST_QUERY: Object.freeze({ pageSize: "1000" }),
  PAGE_TOKEN_PARAM: "pageToken",
  NEXT_PAGE_TOKEN_FIELD: "nextPageToken",
});

/** Chat-endpoint path appended to the base URL, for families whose URL does
 * not depend on the model (Google is built per model in {@link chatUrls}). */
const CHAT_PATHS: Readonly<Partial<Record<ProviderType, string>>> = Object.freeze({
  anthropic: "/v1/messages",
  openai_completion: "/chat/completions",
  openai_responses: "/responses",
});

/** Models-list path per family; every other family uses `/models`. */
const MODELS_PATHS: Readonly<Partial<Record<ProviderType, string>>> = Object.freeze({
  anthropic: "/v1/models",
});
const DEFAULT_MODELS_PATH = "/models";

/**
 * Headers a caller-supplied `extraHeaders` map may not set: hop-by-hop headers
 * and framing/routing headers that must be controlled by the proxy, not by
 * whoever configured the provider.
 */
const BLOCKED_EXTRA_HEADERS = new Set([
  "host",
  "content-length",
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
]);

function endpointUrl(base: string, suffix: string, query: Readonly<Record<string, string>> = {}): string {
  const url = new URL(base);
  url.pathname = url.pathname.replace(/\/+$/, "") + suffix;
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
  return url.toString();
}

/** The chat/messages/responses endpoint URL of a provider whose URL does not
 * depend on the model. Throws for Google: use {@link chatUrls}. */
export function chatUrl(p: UpstreamProvider): string {
  const path = CHAT_PATHS[familyForProviderType(p.type)];
  if (path === undefined) throw new Error(`${p.type} endpoint URLs depend on the model; use chatUrls`);
  return endpointUrl(p.baseUrl, path);
}

/**
 * The generation URLs of an endpoint per transport mode (ARCH §5.4). Google:
 * `{base}/models/{model}:generateContent` and
 * `:streamGenerateContent?alt=sse`; every other family uses one URL for both.
 */
export function chatUrls(p: UpstreamProvider, upstreamModel: string): UpstreamUrls {
  if (familyForProviderType(p.type) !== "google_generative_ai") {
    const url = chatUrl(p);
    return { buffered: url, stream: url };
  }
  const g = GOOGLE_API;
  const model = `${g.MODELS_PATH}/${encodeURIComponent(upstreamModel)}`;
  return {
    buffered: endpointUrl(p.baseUrl, model + g.BUFFERED_ACTION),
    stream: endpointUrl(p.baseUrl, model + g.STREAM_ACTION, g.STREAM_QUERY),
  };
}

export function embeddingsUrl(p: UpstreamProvider): string {
  return endpointUrl(p.baseUrl, "/embeddings");
}

/** OpenAI-style media endpoints (non-chat service categories). */
export function imagesUrl(p: UpstreamProvider, operation: "generations" | "edits" = "generations"): string {
  return endpointUrl(p.baseUrl, `/images/${operation}`);
}

export function speechUrl(p: UpstreamProvider): string {
  return endpointUrl(p.baseUrl, "/audio/speech");
}

export function transcriptionsUrl(p: UpstreamProvider): string {
  return endpointUrl(p.baseUrl, "/audio/transcriptions");
}

/** Jina/Cohere-compatible rerank endpoint. */
export function rerankUrl(p: UpstreamProvider): string {
  return endpointUrl(p.baseUrl, "/rerank");
}

/** Jev / Laya typed semantic decisions. `/batch` is a Laya extension. */
export function systemOneUrl(p: UpstreamProvider, suffix: "" | "/batch" = ""): string {
  return endpointUrl(p.baseUrl, `/systemone${suffix}`);
}

export function videosUrl(p: UpstreamProvider, suffix = ""): string {
  return endpointUrl(p.baseUrl, `/videos${suffix}`);
}

/** The models-list URL; Google adds its page size and an optional page token. */
export function modelsUrl(p: UpstreamProvider, pageToken?: string): string {
  const family = familyForProviderType(p.type);
  const path = MODELS_PATHS[family] ?? DEFAULT_MODELS_PATH;
  if (family !== "google_generative_ai") return endpointUrl(p.baseUrl, path);
  const g = GOOGLE_API;
  return endpointUrl(p.baseUrl, path, { ...g.LIST_QUERY, ...(pageToken ? { [g.PAGE_TOKEN_PARAM]: pageToken } : {}) });
}

/**
 * Build the outgoing header set. Custom headers are applied first (hop-by-hop /
 * routing headers stripped, keys lowercased), then the provider's configured
 * auth OVERWRITES any caller-supplied auth so extraHeaders can't inject a second
 * auth header via a case variant.
 */
export function buildHeaders(p: UpstreamProvider, extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (p.extraHeaders) {
    for (const [k, v] of Object.entries(p.extraHeaders)) {
      const key = k.toLowerCase();
      if (!BLOCKED_EXTRA_HEADERS.has(key)) headers[key] = v;
    }
  }
  const family = familyForProviderType(p.type);
  if (family === "anthropic") {
    if (p.apiKey) headers["x-api-key"] = p.apiKey;
  } else if (family === "google_generative_ai") {
    if (p.apiKey) headers[GOOGLE_API.AUTH_HEADER] = p.apiKey;
  } else if (p.apiKey) {
    headers["authorization"] = `Bearer ${p.apiKey}`;
  }
  if (extra) for (const [k, v] of Object.entries(extra)) headers[k.toLowerCase()] = v;
  // Version is an operator-owned format choice, never a custom/client header.
  // Unset still wins over old ignored extraHeaders, retaining legacy behavior.
  if (family === "anthropic") {
    headers["anthropic-version"] = parseAnthropicVersion(p.anthropicVersion);
  }
  return headers;
}
