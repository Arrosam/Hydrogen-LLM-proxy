import { buildHeaders, GOOGLE_API, modelsUrl, type UpstreamProvider } from "../core/upstream/endpoints";
import { familyForProviderType, type ProviderType } from "../core/format/family";
import type { TransportJsonResult, TransportOptions } from "../core/upstream/transport";

/** The slice of the transport model discovery needs (a plain GET). */
export interface ModelListTransport {
  getJson(url: string, headers: Record<string, string>, opts: TransportOptions): Promise<TransportJsonResult>;
}

export interface ModelDiscovery {
  ok: boolean;
  /** Upstream HTTP status, or 0 when the request never completed. */
  status: number;
  /** Human-readable outcome — shown verbatim by the dashboard on failure. */
  message: string;
  models: string[];
}

/** Upper bound on how many ids we keep from one response. A gateway fronting
 * every model on the internet must not be able to write an unbounded list. */
export const MAX_DISCOVERED_MODELS = 2000;

/** Longest model id we keep; anything past this is not a real model id. */
export const MAX_MODEL_ID_LENGTH = 200;

const DISCOVERY_TIMEOUT_MS = 15_000;

/** Most list pages one discovery follows (Google paginates); a provider that
 * keeps returning page tokens cannot hold the test open forever. */
const MAX_DISCOVERY_PAGES = 20;

/** Gemini model-list fields (ARCH §5.4): only models that can generate are kept,
 * and their `models/` resource prefix is removed. */
const GOOGLE_MODEL_LIST = Object.freeze({
  METHODS_FIELD: "supportedGenerationMethods",
  GENERATE_METHOD: "generateContent",
  NAME_PREFIX: "models/",
});

/** The array of entries in a /models response, whichever shape it arrived in. */
function entriesOf(json: unknown): unknown[] {
  if (Array.isArray(json)) return json;
  if (!json || typeof json !== "object") return [];
  const obj = json as Record<string, unknown>;
  // OpenAI and Anthropic both use `data`; several self-hosted gateways use `models`.
  for (const key of ["data", "models"]) {
    if (Array.isArray(obj[key])) return obj[key] as unknown[];
  }
  return [];
}

/** The id of one entry: a bare string, or the first id-ish field of an object. */
function idOf(entry: unknown): string | null {
  if (typeof entry === "string") return entry;
  if (!entry || typeof entry !== "object") return null;
  const obj = entry as Record<string, unknown>;
  for (const key of ["id", "name", "model"]) {
    const v = obj[key];
    if (typeof v === "string" && v.trim()) return v;
  }
  return null;
}

/**
 * Pull the model ids out of a /models response. Deliberately lenient: providers
 * agree on `data[].id` but plenty of OpenAI-compatible gateways answer with a
 * bare array, a `models` key, or plain strings, and a list we can't read makes
 * the picker useless. Order is preserved (providers tend to send their own
 * ranking) and duplicates dropped.
 */
export function parseModelList(json: unknown): string[] {
  return [...addIds(new Set<string>(), new ModelListing().ids(json))];
}

/** Add valid, new ids to `seen` in order, up to {@link MAX_DISCOVERED_MODELS}. */
function addIds(seen: Set<string>, ids: Iterable<string | null>): Set<string> {
  for (const raw of ids) {
    if (seen.size >= MAX_DISCOVERED_MODELS) break;
    const id = raw?.trim();
    if (id && id.length <= MAX_MODEL_ID_LENGTH) seen.add(id);
  }
  return seen;
}

/** How a family's models endpoint lists ids: one lenient, unpaginated page. */
class ModelListing {
  url(provider: UpstreamProvider, _pageToken?: string): string {
    return modelsUrl(provider);
  }

  ids(json: unknown): (string | null)[] {
    return entriesOf(json).map(idOf);
  }

  /** Token of the next page; undefined = this was the last page. */
  nextPageToken(_json: unknown): string | undefined {
    return undefined;
  }
}

/** Gemini `models.list`: paginated by `nextPageToken`, only generating models,
 * ids without the `models/` prefix (ARCH §5.4). */
class GoogleModelListing extends ModelListing {
  override url(provider: UpstreamProvider, pageToken?: string): string {
    return modelsUrl(provider, pageToken);
  }

  override ids(json: unknown): (string | null)[] {
    const g = GOOGLE_MODEL_LIST;
    return entriesOf(json)
      .filter((entry) => {
        const methods = (entry as Record<string, unknown> | null)?.[g.METHODS_FIELD];
        return Array.isArray(methods) && methods.includes(g.GENERATE_METHOD);
      })
      .map((entry) => {
        const id = idOf(entry);
        return id?.startsWith(g.NAME_PREFIX) ? id.slice(g.NAME_PREFIX.length) : id;
      });
  }

  override nextPageToken(json: unknown): string | undefined {
    const token = (json as Record<string, unknown> | null)?.[GOOGLE_API.NEXT_PAGE_TOKEN_FIELD];
    return typeof token === "string" && token ? token : undefined;
  }
}

function listingFor(type: ProviderType): ModelListing {
  return familyForProviderType(type) === "google_generative_ai" ? new GoogleModelListing() : new ModelListing();
}

/**
 * Ask a provider what it serves. This is also the provider connection test:
 * reaching the models endpoint exercises the base URL, the key and the extra
 * headers in one call, so a readable list is proof the provider is usable.
 */
export async function discoverModels(
  transport: ModelListTransport,
  provider: UpstreamProvider,
  timeoutMs = DISCOVERY_TIMEOUT_MS,
): Promise<ModelDiscovery> {
  const family = familyForProviderType(provider.type);
  const listing = listingFor(provider.type);
  const headers = buildHeaders(provider);
  const seen = new Set<string>();
  const tokens = new Set<string>();
  try {
    let pageToken: string | undefined;
    let status = 0;
    for (let page = 0; page < MAX_DISCOVERY_PAGES; page++) {
      const res = await transport.getJson(listing.url(provider, pageToken), headers, { timeoutMs, proxy: provider.proxy });
      status = res.status;
      if (res.status < 200 || res.status >= 300) {
        const text = (res.text ?? "").trim();
        const short = text.length > 200 ? `${text.slice(0, 200)}...` : text;
        return {
          ok: false,
          status: res.status,
          message: `Upstream returned ${res.status} for the ${family} models endpoint. ${short}`.trim(),
          models: [],
        };
      }
      addIds(seen, listing.ids(res.json));
      pageToken = listing.nextPageToken(res.json);
      if (!pageToken || tokens.has(pageToken) || seen.size >= MAX_DISCOVERED_MODELS) break;
      tokens.add(pageToken);
    }
    const models = [...seen];
    return {
      ok: true,
      status,
      message: models.length
        ? `Connection OK — ${models.length} model${models.length === 1 ? "" : "s"} reported.`
        : "Connection OK, but the models endpoint reported no models.",
      models,
    };
  } catch (e) {
    return { ok: false, status: 0, message: e instanceof Error ? e.message : String(e), models: [] };
  }
}
