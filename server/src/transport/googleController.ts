import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { tokenAllowsService } from "../auth/authorization";
import { presentsGoogleKey, requireClientToken } from "../auth/tokenAuth";
import type { ResolvedTarget } from "../catalog/catalog";
import { FormatConversionError } from "../core/format/errors";
import type { Family } from "../core/format/family";
import { googleFailure } from "../core/format/google/errors";
import { buildRequest, parseClientRequest, STREAM_FRAMING } from "../core/format/registry";
import type { Request } from "../core/ir/request";
import { estimateRequestTokens } from "../core/ir/usageEstimate";
import { buildErrorBody } from "../core/proxy/errors";
import { GOOGLE_API } from "../core/upstream/endpoints";
import type { ModelServiceRow, Token } from "../db/schema";
import { isAgent, stepOverrides, type ServiceStep } from "../execution/definition";
import { projectFor } from "../execution/modelService";
import { genId } from "../util/ids";
import type { ProxyDeps } from "./deps";
import { httpInfo, type ChatHandler, type IngressModelList, type IngressRoutes } from "./proxyController";

/** Fixed values of the Google client endpoints (ARCH §8). */
export const GOOGLE_INGRESS = Object.freeze({
  FAMILY: "google_generative_ai" as Family,
  /** `/v1beta` is the main family; `/v1` an alias of the model routes. */
  MAIN_PREFIX: "/v1beta",
  PREFIXES: Object.freeze(["/v1beta", "/v1"]),
  MODELS_PATH: "/models",
  TARGET_PARAM: "target",
  UNSUPPORTED_PATH: "/*",
  ACTION_SEPARATOR: ":",
  ACTIONS: Object.freeze({ GENERATE: "generateContent", STREAM: "streamGenerateContent", COUNT: "countTokens" }),
  /** `alt=sse` selects SSE; otherwise the stream is Google's chunked JSON array. */
  ALT_PARAM: "alt",
  ALT_SSE: "sse",
  MODEL_PREFIX: "models/",
  MODEL_FIELD: "model",
  ID_PREFIX: "trace",
  GENERATION_METHODS: Object.freeze(["generateContent", "streamGenerateContent", "countTokens"]),
  /** Body fields Hydrogen cannot serve (Gemini context caching). */
  UNSUPPORTED_FIELDS: Object.freeze(["cachedContent"]),
  /** countTokens: the wrapped request field and the upstream fields returned. */
  COUNT_REQUEST_FIELD: "generateContentRequest",
  COUNT_FIELDS: Object.freeze(["totalTokens", "cachedContentTokenCount", "promptTokensDetails", "cacheTokensDetails"]),
  COUNT_STATUS_OK_MIN: 200,
  COUNT_STATUS_OK_MAX: 299,
  COUNT_NETWORK_STATUS: 502,
  MESSAGES: Object.freeze({
    NOT_FOUND: "Requested entity was not found.",
    MODEL_NOT_FOUND: (name: string) => `Model 'models/${name}' not found.`,
    OUT_OF_SCOPE: (name: string) => `This API key is not allowed to use 'models/${name}'.`,
    INVALID_BODY: "Invalid request body.",
    UNSUPPORTED_FIELD: (field: string) => `'${field}' is not supported through this proxy.`,
    COUNT_NETWORK: "upstream countTokens request failed",
  }),
});

const G = GOOGLE_INGRESS;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `{service}:{action}` of a model route; the action is split at the last `:`. */
function splitTarget(target: string): { service: string; action: string } | null {
  const at = target.lastIndexOf(G.ACTION_SEPARATOR);
  return at <= 0 ? null : { service: target.slice(0, at), action: target.slice(at + 1) };
}

/** The upstream `:countTokens` URL of a Google target: its buffered
 * generation URL with the action replaced (ARCH §8.1). */
function countTokensUrl(target: ResolvedTarget): string {
  const url = new URL(target.urls.buffered);
  url.pathname = url.pathname.slice(0, -GOOGLE_API.BUFFERED_ACTION.length) + G.ACTION_SEPARATOR + G.ACTIONS.COUNT;
  return url.toString();
}

/**
 * The Google Gemini API client endpoints (card C11, ARCH §8): generation and
 * streaming hand off to the shared chat pipeline, `countTokens` is forwarded to
 * a Google first step or estimated, and the model list shows the services the
 * token may use. Registered through {@link IngressRoutes} by the proxy controller.
 */
export class GoogleController implements IngressRoutes {
  readonly modelList: IngressModelList = {
    family: G.FAMILY,
    claims: req => presentsGoogleKey(req),
    list: req => this.listModels(req),
  };

  constructor(private readonly deps: ProxyDeps) {}

  register(app: FastifyInstance, handle: ChatHandler): void {
    const { tokens } = this.deps;
    const listAuth = { onRequest: requireClientToken(tokens, G.FAMILY, false) };
    // countTokens is not a generation: it respects enabled/expiry, not quota.
    const actionAuth = {
      onRequest: (req: FastifyRequest, reply: FastifyReply) =>
        requireClientToken(tokens, G.FAMILY, this.targetOf(req)?.action !== G.ACTIONS.COUNT)(req, reply),
    };
    for (const prefix of G.PREFIXES) {
      const target = `${prefix}${G.MODELS_PATH}/:${G.TARGET_PARAM}`;
      app.post(target, actionAuth, (req, reply) => this.handleAction(req, reply, handle));
      app.get(target, listAuth, (req, reply) => this.getModel(req, reply));
    }
    app.get(G.MAIN_PREFIX + G.MODELS_PATH, listAuth, req => this.listModels(req));
    // cachedContents, files, tunedModels, Live, ...: not served.
    app.all(G.MAIN_PREFIX + G.UNSUPPORTED_PATH, (_req, reply) => this.notFound(reply, G.MESSAGES.NOT_FOUND));
  }

  private targetOf(req: FastifyRequest): { service: string; action: string } | null {
    const target = (req.params as Record<string, unknown>)[G.TARGET_PARAM];
    return typeof target === "string" ? splitTarget(target) : null;
  }

  private reply(reply: FastifyReply, status: number, message: string): FastifyReply {
    return reply.code(status).send(buildErrorBody(G.FAMILY, status, message));
  }

  private notFound(reply: FastifyReply, message: string): FastifyReply {
    return this.reply(reply, 404, message);
  }

  private handleAction(req: FastifyRequest, reply: FastifyReply, handle: ChatHandler): unknown {
    const target = this.targetOf(req);
    const actions: readonly string[] = Object.values(G.ACTIONS);
    if (!target || !actions.includes(target.action)) return this.notFound(reply, G.MESSAGES.NOT_FOUND);
    const body = req.body ?? {};
    if (!isRecord(body)) return this.reply(reply, 400, G.MESSAGES.INVALID_BODY);
    req.body = body;
    // countTokens may wrap the generation request (`{generateContentRequest}`).
    const count = target.action === G.ACTIONS.COUNT;
    const generation = count && isRecord(body[G.COUNT_REQUEST_FIELD]) ? body[G.COUNT_REQUEST_FIELD] as Record<string, unknown> : body;
    const unsupported = G.UNSUPPORTED_FIELDS.find(field => generation[field] != null);
    if (unsupported) return this.reply(reply, 400, G.MESSAGES.UNSUPPORTED_FIELD(unsupported));
    if (count) return this.countTokens(req, reply, target.service, generation);
    // The path names the service; a `model` in the body is ignored (ARCH §8.1).
    body[G.MODEL_FIELD] = G.MODEL_PREFIX + target.service;
    if (target.action === G.ACTIONS.GENERATE) return handle(req, reply, G.FAMILY, { stream: false });
    const sse = (req.query as Record<string, unknown> | undefined)?.[G.ALT_PARAM] === G.ALT_SSE;
    return handle(req, reply, G.FAMILY, { stream: true, framing: sse ? STREAM_FRAMING.SSE : STREAM_FRAMING.JSON_ARRAY });
  }

  /** Enabled services this token may use. */
  private visibleServices(token: Token): ModelServiceRow[] {
    return this.deps.services.list().filter(service => service.enabled && tokenAllowsService(token, service.id));
  }

  private modelEntry(service: ModelServiceRow): Record<string, unknown> {
    return {
      name: G.MODEL_PREFIX + service.name,
      displayName: service.name,
      ...(service.description ? { description: service.description } : {}),
      supportedGenerationMethods: G.GENERATION_METHODS,
    };
  }

  private listModels(req: FastifyRequest): unknown {
    return { models: this.visibleServices(req.clientToken!).map(service => this.modelEntry(service)) };
  }

  private getModel(req: FastifyRequest, reply: FastifyReply): unknown {
    const name = String((req.params as Record<string, unknown>)[G.TARGET_PARAM]);
    const service = this.visibleServices(req.clientToken!).find(row => row.name === name);
    return service ? this.modelEntry(service) : this.notFound(reply, G.MESSAGES.MODEL_NOT_FOUND(name));
  }

  /**
   * countTokens (ARCH §8.1): a Google first step gets the request rendered for
   * it (projection applied) at its upstream `:countTokens`; any other service
   * gets a local estimate. Logged, never billed as a generation.
   */
  private async countTokens(req: FastifyRequest, reply: FastifyReply, serviceName: string, generation: Record<string, unknown>): Promise<unknown> {
    const token = req.clientToken!;
    const http = httpInfo(req, value => this.deps.logger.capture(value));
    const service = this.deps.services.getByName(serviceName);
    if (!service || !service.enabled) return this.notFound(reply, G.MESSAGES.MODEL_NOT_FOUND(serviceName));
    if (!tokenAllowsService(token, service.id)) return this.reply(reply, 403, G.MESSAGES.OUT_OF_SCOPE(serviceName));
    let request: Request;
    try { request = this.parse(token, generation); }
    catch (error) { return this.reply(reply, 400, error instanceof FormatConversionError ? error.message : G.MESSAGES.INVALID_BODY); }

    const started = Date.now();
    const counted = await this.forwardCount(request, service, reply).catch(() => ({ status: G.COUNT_NETWORK_STATUS, message: G.MESSAGES.COUNT_NETWORK }));
    const result = counted ?? { body: { totalTokens: estimateRequestTokens({ system: request.system, messages: request.messages, tools: request.tools }) }, estimated: true };
    const status = "body" in result ? 200 : result.status;
    const clientBody = "body" in result ? result.body : buildErrorBody(G.FAMILY, result.status, result.message);
    this.deps.logger.record({
      traceId: genId(G.ID_PREFIX), tokenId: token.id, serviceId: service.id, requestedService: serviceName,
      ...("target" in result ? { servedModel: result.target.modelName, servedProvider: result.target.providerName, egress: G.FAMILY } : {}),
      ingress: G.FAMILY, streaming: false, httpStatus: status, http,
      responseBody: "estimated" in result ? { ...clientBody, estimated: true } : clientBody,
      latencyMs: Date.now() - started, error: "message" in result ? result.message : null,
    });
    return reply.code(status).send(clientBody);
  }

  /** The client request, restored for this token's binding (ARCH §6.4). */
  private parse(token: Token, body: Record<string, unknown>): Request {
    const replay = this.deps.replay;
    const binding = replay ? replay.keyring.clientBinding(token.id, token.keyHash) : null;
    return parseClientRequest(G.FAMILY, body, undefined, replay ? { envelope: replay.envelope, binding } : undefined).request;
  }

  /** The Google first step of a Model Service, if that is what serves it. */
  private googleStep(service: ModelServiceRow): { step: ServiceStep; target: ResolvedTarget; timeoutMs: number } | null {
    let def;
    try { def = this.deps.services.def(service); } catch { return null; }
    if (isAgent(def)) return null;
    const step = def.steps[0]!;
    const resolved = this.deps.catalog.resolve(step.model, step.provider, G.FAMILY);
    return resolved.ok && resolved.target.family === G.FAMILY ? { step, target: resolved.target, timeoutMs: def.timeoutMs } : null;
  }

  /** Forward countTokens to a Google first step; null = estimate locally. */
  private async forwardCount(request: Request, service: ModelServiceRow, reply: FastifyReply):
    Promise<{ body: Record<string, unknown>; target: ResolvedTarget } | { status: number; message: string; target: ResolvedTarget } | null> {
    const resolved = this.googleStep(service);
    if (!resolved) return null;
    const { step, target, timeoutMs } = resolved;
    const merged = request.withOverrides(stepOverrides(step));
    let rendered: Record<string, unknown>;
    try {
      const { data } = projectFor(merged, target, merged.params.thinking, this.deps.replay?.keyring);
      rendered = buildRequest(G.FAMILY, data).render({ upstreamModel: target.upstreamModel, providerMaxOutputTokens: target.providerMaxOutputTokens,
        replayPolicy: target.policy });
    } catch (error) {
      if (error instanceof FormatConversionError) return null;
      throw error;
    }
    const clientGone = new AbortController();
    reply.raw.once("close", () => { if (!reply.raw.writableFinished) clientGone.abort(); });
    const sent = await this.deps.transport.postJson(countTokensUrl(target), target.headers,
      { [G.COUNT_REQUEST_FIELD]: { [G.MODEL_FIELD]: G.MODEL_PREFIX + target.upstreamModel, ...rendered } },
      { timeoutMs, signal: clientGone.signal, proxy: target.upstream.proxy });
    if (sent.status >= G.COUNT_STATUS_OK_MIN && sent.status <= G.COUNT_STATUS_OK_MAX && isRecord(sent.json)) {
      const json = sent.json;
      return { body: Object.fromEntries(G.COUNT_FIELDS.filter(field => json[field] !== undefined).map(field => [field, json[field]])), target };
    }
    const failure = googleFailure(sent.json ?? sent.text);
    return { status: failure.status, message: failure.message, target };
  }
}
