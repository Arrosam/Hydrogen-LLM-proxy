import { tokenAllowsService } from "../auth/authorization";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ServerResponse } from "node:http";
import type { Socket } from "node:net";
import type { Family } from "../core/format/family";
import { parseClientRequest, serializeStream, STREAM_FRAMING, type StreamFraming } from "../core/format/registry";
import { ReplayCapacityError } from "../core/envelope/records";
import { createReplayEnvelope, type RestoreReport } from "../core/envelope/restore";
import type { ClientReplaySealer, EnvelopeBinding } from "../core/envelope/types";
import { ReplayKeyring } from "../security/replayKeys";
import { EXECUTION_REPLAY, generationOf, responseGeneration, type Generation } from "../execution/modelService";
import type { Response } from "../core/ir/response";
import { ingressAnthropicVersion } from "../core/format/anthropicVersion";
import { FormatConversionError } from "../core/format/errors";
import { buildErrorBody, buildErrorFrame, errorFrame, failureMessage, failureStatus, pingFrame } from "../core/proxy/errors";
import {
  newAccumulator,
  tapStream,
  withoutReasoning,
  type StreamAccumulator,
} from "../core/ir/stream";
import { ZERO_USAGE, type Usage } from "../core/ir/usage";
import { estimateRequestTokens, settleUsage } from "../core/ir/usageEstimate";
import { missingAnswerFor, requireAnswer } from "../core/ir/answer";
import { UpstreamStreamError } from "../core/ir/toolArguments";
import type { AttemptFailure } from "../execution/steps";
import { validateServerToolInput } from "../execution/serverTools";
import type { StreamValue } from "../execution/outcome";
import { isChatPipeline, serviceCategory, serviceThinkingFormat } from "../execution/definition";
import { clientThinkingFormat, thinkTagsText, withThinkingFormat, type ClientPresentation, type ThinkingFormat } from "../core/ir/thinkingFormat";
import { requireThinkingReplay, thinkingReplayError, ThinkingReplayError } from "../core/ir/thinkingReplay";
import { requireClientToken } from "../auth/tokenAuth";
import { genId } from "../util/ids";
import { asMillis } from "../util/time";
import type { ModelServiceRow, Token } from "../db/schema";
import { bestEffortLogger, redactQuery, type HttpRequestInfo } from "../observability/requestLogger";
import { ProgressRecorder } from "../observability/progressRecorder";
import { JsonKeepalive } from "./jsonKeepalive";
import { generationDelivery, presentedSealer } from "./responseWire";
import type { ProxyDeps, ProxyReplay } from "./deps";

/** Replay vocabulary of the client proxy (ARCH §6.5, §7). */
export const PROXY_REPLAY = Object.freeze({
  RESTORE_NODE: "envelope.restore",
  REJECTED_NODE: "envelope.rejected",
  /** A generation whose replay cannot fit the carrier budgets is a server-side
   * delivery failure; the body says nothing about its content (ARCH §6.5). */
  CAPACITY_STATUS: 500,
});

/** Key material and envelope of one deployment secret; none without a key
 * (test harnesses that boot without one get no restore and no sealing). */
export function proxyReplay(masterKey: Buffer | undefined): ProxyReplay | undefined {
  if (!masterKey) return undefined;
  const keyring = new ReplayKeyring(masterKey);
  // An unedited echo of a think_tags presentation restores (ARCH §6.4).
  return { keyring, envelope: createReplayEnvelope(keyring, [thinkTagsText]) };
}

/** What a route decides instead of the body (Google ingress, ARCH §8.1): the
 * action selects streaming, `alt=sse` the stream framing. */
export interface IngressOptions {
  stream?: boolean;
  framing?: StreamFraming;
}

/** A chat request handler for one client protocol. */
export type ChatHandler = (req: FastifyRequest, reply: FastifyReply, ingress: Family, options?: IngressOptions) => Promise<unknown>;

/** A model list an ingress answers on the shared `GET /v1/models` route when
 * the request is in its style (ARCH §8.1 `/v1` alias). */
export interface IngressModelList {
  family: Family;
  claims(req: FastifyRequest): boolean;
  list(req: FastifyRequest, reply: FastifyReply): unknown;
}

/** Further client protocol routes served by the same chat pipeline (the
 * Google ingress, card C11): registered by {@link ProxyController.register}. */
export interface IngressRoutes {
  register(app: FastifyInstance, handle: ChatHandler): void;
  modelList?: IngressModelList;
}

/** Preserve the defined codes of typed local tool preflight failures. All
 * other failures keep the existing ingress envelope and privacy boundary. */
function proxyFailureBody(family: Family, status: number, message: string, failure: AttemptFailure): Record<string, unknown> {
  const body = buildErrorBody(family, status, message);
  if ((!failure.terminal && !failure.localToolMismatch) || !failure.errorBody || typeof failure.errorBody !== "object") return body;
  const source = (failure.errorBody as Record<string, unknown>).error;
  const code = source && typeof source === "object" ? (source as Record<string, unknown>).code : undefined;
  const envelope = body.error as Record<string, unknown>;
  // Google's code slot is the numeric HTTP status its clients parse; it keeps it.
  if (typeof envelope.code === "number") return body;
  if (code === "hydrogen_tool_name_conflict" || code === "tool_not_found") envelope.code = code;
  return body;
}

function proxyFailureFrame(family: Family, status: number, message: string, failure: AttemptFailure, framing: StreamFraming,
  opened = false): string {
  return errorFrame(family, proxyFailureBody(family, status, message, failure), framing, opened);
}

interface RequestCtx {
  traceId: string;
  token: Token;
  service: ModelServiceRow;
  serviceName: string;
  http: HttpRequestInfo;
  started: number;
  ingress: Family;
  /** How this service presents thinking to its client (ir/thinkingFormat.ts). */
  thinkingFormat: ThinkingFormat;
  /** The authenticated client binding sealed values are scoped to; null = no sealing. */
  binding: EnvelopeBinding | null;
  /** Wire framing of a client stream (SSE unless a Google JSON-array route). */
  framing: StreamFraming;
  /** Google `includeThoughts` (ARCH §5.4): false hides readable thought parts
   * from this client; their sealed records still travel. */
  presentation: ClientPresentation;
  /** What this client is shown: the service format unless the client itself
   * suppressed readable thoughts (ARCH §6.4). Replay checks use `thinkingFormat`. */
  presentedFormat: ThinkingFormat;
}

/**
 * Snapshot the client request for the log, serializing the body immediately and
 * then releasing it.
 *
 * `req.body` is cleared deliberately: Fastify holds the request object for as
 * long as the reply lives, which on a hijacked streaming response is the whole
 * relay. Nothing downstream reads it — the canonical request has already been
 * parsed out of it — so the only thing that reference achieved was keeping the
 * parsed conversation alive until the log row was written.
 */
export function httpInfo(req: FastifyRequest, capture: (v: unknown) => string): HttpRequestInfo {
  const [path, query = ""] = req.url.split("?");
  const info: HttpRequestInfo = {
    method: req.method,
    path,
    // A credential query value (Google `?key=`) never enters any log path (ARCH §8.2).
    query: redactQuery(query) ?? "",
    headers: req.headers as Record<string, unknown>,
    bodyPayload: capture(req.body),
  };
  (req as { body?: unknown }).body = undefined;
  return info;
}



/**
 * Resolve once the response has actually finished writing, or false if the
 * connection died first.
 *
 * `res.write()` returning true only means the bytes reached the kernel, so a
 * relay loop can run to completion — and report success — over a connection the
 * peer has already abandoned. Waiting for 'finish' is what distinguishes a
 * delivered response from one that evaporated in the socket buffer.
 *
 * A peer that stops reading without closing would otherwise hold the log row
 * hostage, so the wait is bounded; on expiry we assume what the old code always
 * assumed, that the write succeeded.
 *
 * Arm this BEFORE calling end(): 'finish' can be emitted synchronously from it.
 */
function responseFlushed(raw: ServerResponse, guardMs = 5_000): Promise<boolean> {
  if (raw.writableFinished) return Promise.resolve(true);
  if (raw.destroyed) return Promise.resolve(false);
  return new Promise((resolve) => {
    const settle = (delivered: boolean): void => {
      clearTimeout(timer);
      raw.off("finish", onFinish);
      raw.off("close", onClose);
      raw.off("error", onError);
      resolve(delivered);
    };
    const onFinish = (): void => settle(true);
    const onClose = (): void => settle(raw.writableFinished === true);
    const onError = (): void => settle(false);
    const timer = setTimeout(() => settle(false), guardMs);
    timer.unref?.();
    raw.once("finish", onFinish);
    raw.once("close", onClose);
    raw.once("error", onError);
  });
}

// Do NOT set `connection` here. Node only frames the body itself when the user
// has not supplied a Connection header: forcing "keep-alive" made it skip that
// logic, and an HTTP/1.0 peer (nginx's default proxy_http_version) then
// received a body with no Transfer-Encoding, no Content-Length, and a claim
// that the connection persists — a message whose end cannot be found.
const SSE_HEADERS = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-cache, no-transform",
  "x-accel-buffering": "no",
} as const;

/** Response headers of a client stream per framing; Google's JSON array is JSON. */
const STREAM_HEADERS: Readonly<Record<StreamFraming, Record<string, string>>> = Object.freeze({
  [STREAM_FRAMING.SSE]: SSE_HEADERS,
  [STREAM_FRAMING.JSON_ARRAY]: { ...SSE_HEADERS, "content-type": "application/json; charset=utf-8" },
});

/**
 * Dead-air guard for a streaming request. A buffering executor (Micro Agent,
 * Reliable Streaming) — or a slow upstream first token — can be silent for
 * minutes, and every intermediary and client kills a silent connection long
 * before that: the answer then arrives at a connection nobody is listening to,
 * and the log records a 200 the client never saw. After a short grace window
 * this commits the SSE response and emits protocol keep-alive frames until the
 * outcome arrives, so bytes are always flowing. The cost: a failure slower than
 * the grace window must be delivered as an in-stream error event instead of an
 * HTTP status (a fast failure still gets its real status).
 */
class SseKeepalive {
  committed = false;
  private readonly graceTimer: NodeJS.Timeout;
  private pingTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly reply: FastifyReply,
    private readonly family: Family,
    graceMs: number,
    private readonly intervalMs: number,
    private readonly framing: StreamFraming,
  ) {
    this.graceTimer = setTimeout(() => this.commit(), graceMs);
    this.graceTimer.unref?.();
  }

  private commit(): void {
    const raw = this.reply.raw;
    if (this.committed || raw.destroyed || raw.headersSent) return;
    this.reply.hijack();
    this.committed = true;
    try { raw.writeHead(200, STREAM_HEADERS[this.framing]); raw.write(pingFrame(this.family, this.framing)); }
    catch { this.stop(); raw.destroy(); return; }
    raw.once("close", () => this.stop());
    this.pingTimer = setInterval(() => {
      if (raw.destroyed || raw.writableEnded) {
        this.stop();
        return;
      }
      try { raw.write(pingFrame(this.family, this.framing)); } catch { this.stop(); raw.destroy(); }
    }, this.intervalMs);
    this.pingTimer.unref?.();
  }

  /** The outcome has arrived: stop the grace/ping timers. */
  stop(): void {
    clearTimeout(this.graceTimer);
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }
}


/**
 * Watch a client socket AFTER its response finished writing, and report whether
 * the peer disproves delivery.
 *
 * 'finish' means every byte reached the kernel's send buffer — for a response
 * small enough to fit there (a few hundred KB to a few MB), it fires instantly
 * even when the peer has stopped reading, and the log records a 200 the client
 * never received. The disproof arrives moments later on the socket itself:
 *   - 'error' / 'close' with hadError: the peer reset while unacknowledged data
 *     was still in flight — delivery failed.
 *   - inbound 'data': the peer sent its next request, which means it consumed
 *     our response — delivery confirmed.
 *   - clean 'close': a peer that closes with unread data in its receive queue
 *     resets instead of FIN-ing, so a graceful close implies it read everything.
 *   - window expiry: no evidence either way; assume delivered, as before.
 */
function watchDelivery(socket: Socket, onFailed: (reason: string) => void, windowMs = 15_000): void {
  if (socket.destroyed) return;
  const done = (failed: string | null): void => {
    clearTimeout(timer);
    socket.off("error", onError);
    socket.off("close", onClose);
    socket.off("data", onData);
    if (failed) onFailed(failed);
  };
  const onError = (e: Error): void => done(`connection reset after the response was written (${e.message}); delivery not confirmed`);
  const onClose = (hadError: boolean): void =>
    done(hadError ? "connection reset after the response was written; delivery not confirmed" : null);
  const onData = (): void => done(null);
  const timer = setTimeout(() => done(null), windowMs);
  timer.unref?.();
  socket.on("error", onError);
  socket.on("close", onClose);
  socket.on("data", onData);
}

/** The client-facing proxy: parse -> resolve service -> invoke/stream -> log. */
export class ProxyController {
  constructor(private readonly deps: ProxyDeps, private readonly stateful?: {
    accepts(body: unknown, family: Family): boolean;
    create(req: FastifyRequest, reply: FastifyReply, family: Family): Promise<unknown>;
  }, private readonly ingressRoutes: readonly IngressRoutes[] = []) { this.deps = { ...deps, logger: bestEffortLogger(deps.logger) }; }

  register(app: FastifyInstance): void {
    const { tokens } = this.deps;
    app.post("/v1/chat/completions", { onRequest: requireClientToken(tokens, "openai_completion") }, (req, reply) =>
      this.handleChat(req, reply, "openai_completion"),
    );
    app.post("/v1/messages", { onRequest: requireClientToken(tokens, "anthropic") }, (req, reply) =>
      this.handleChat(req, reply, "anthropic"),
    );
    app.post("/v1/responses", { onRequest: requireClientToken(tokens, "openai_responses") }, (req, reply) =>
      this.handleChat(req, reply, "openai_responses"),
    );
    app.get(
      "/v1/models",
      {
        onRequest: (req: FastifyRequest, reply: FastifyReply) => {
          const family: Family = this.modelListOf(req)?.family ?? (req.headers["anthropic-version"] ? "anthropic" : "openai_completion");
          return requireClientToken(tokens, family, false)(req, reply);
        },
      },
      (req, reply) => this.modelListOf(req)?.list(req, reply) ?? this.handleListModels(req),
    );
    for (const routes of this.ingressRoutes) {
      routes.register(app, (req, reply, ingress, options) => this.handleChat(req, reply, ingress, options));
    }
  }

  /** The ingress whose style a `GET /v1/models` request is in, if any. */
  private modelListOf(req: FastifyRequest): IngressModelList | undefined {
    return this.ingressRoutes.find(routes => routes.modelList?.claims(req))?.modelList;
  }

  /** The generation-scoped writer of sealed carriers (ARCH §6.7); none without a binding. */
  private sealerFor(ctx: RequestCtx, generation: Generation | undefined): ClientReplaySealer | undefined {
    // An unkeyed producer can never own replay (ARCH §3): nothing to seal.
    const keyed = generation && generation.source.provider !== EXECUTION_REPLAY.UNKEYED_PROVIDER;
    return ctx.binding && keyed ? this.deps.replay?.envelope.createSealer(ctx.binding, generation.source, generation.turn) : undefined;
  }

  /** The client body of a buffered response: `presented` is rendered, the
   * `captured` generation is sealed for the client binding (replay capture
   * precedes presentation, ARCH §2.5). A replay that cannot fit the carrier
   * budgets yields a content-free error. */
  private renderClientBody(ctx: RequestCtx, captured: Response, presented: Response): { body: Record<string, unknown> } | { error: string; status: number } {
    const generation = this.sealerFor(ctx, responseGeneration(captured.content));
    const sealer = generation && presentedSealer(generation, captured, presented);
    try { return { body: presented.render(ctx.ingress, ctx.serviceName, { thinkingFormat: ctx.presentedFormat, ...ctx.presentation, ...(sealer ? { sealer } : {}) }) }; }
    catch (error) {
      if (!(error instanceof ReplayCapacityError)) throw error;
      return { error: ReplayCapacityError.MESSAGE, status: PROXY_REPLAY.CAPACITY_STATUS };
    }
  }

  /** Content-free restore counters for the progress feed (ARCH §7). */
  private recordRestore(prog: ProgressRecorder, report: RestoreReport | undefined): void {
    if (!report?.carriers) return;
    prog.record("init", report.rejected ? PROXY_REPLAY.REJECTED_NODE : PROXY_REPLAY.RESTORE_NODE, "client replay values checked", { ...report });
  }

  private replyError(reply: FastifyReply, family: Family, status: number, message: string): FastifyReply {
    return reply.code(status).send(buildErrorBody(family, status, message));
  }

  private async handleChat(req: FastifyRequest, reply: FastifyReply, ingress: Family, options: IngressOptions = {}): Promise<unknown> {
    const releaseWork = this.deps.requestGate?.acquire();
    const releaseQuota = req.quotaLease?.retain();
    try { return await this.handleChatOwned(req, reply, ingress, options); }
    finally { releaseQuota?.(); releaseWork?.(); }
  }

  private async handleChatOwned(req: FastifyRequest, reply: FastifyReply, ingress: Family, options: IngressOptions = {}): Promise<unknown> {
    if (this.stateful?.accepts(req.body, ingress)) return this.stateful.create(req, reply, ingress);
    const token = req.clientToken!;
    // Take the local reference BEFORE httpInfo clears req.body, then let it go as
    // soon as the canonical request exists: from that point the parsed wire shape
    // is dead weight, and on a streaming call it would otherwise stay live for
    // the length of the whole relay.
    let body: Record<string, unknown> | null = (req.body ?? {}) as Record<string, unknown>;
    const http = httpInfo(req, (v) => this.deps.logger.capture(v));

    const replay = this.deps.replay;
    const binding = replay ? replay.keyring.clientBinding(token.id, token.keyHash) : null;
    let request, restore;
    try {
      validateServerToolInput(body, ingress);
      ({ request, restore } = parseClientRequest(ingress, body, ingressAnthropicVersion(ingress, req.headers["anthropic-version"]),
        replay ? { envelope: replay.envelope, binding } : undefined));
    } catch (error) {
      // Conversion validators emit field-level, content-free descriptions. Do
      // not reflect arbitrary parser exceptions or raw client/provider payloads.
      return this.replyError(reply, ingress, 400, error instanceof FormatConversionError ? error.message : "Invalid request body.");
    }
    body = null;
    if (options.stream !== undefined) request = request.withStream(options.stream);

    const serviceName = request.requestedService;
    if (!serviceName) {
      return this.replyError(reply, ingress, 400, "Missing 'model' (must be a Model Service or Micro Agent name).");
    }

    // Reject what cannot be honored rather than silently narrowing it: only
    // choices[0] would survive translation, which is worse than an honest 400.
    if ((request.params.n ?? 1) > 1) {
      return this.replyError(reply, ingress, 400, "n > 1 is not supported through this proxy; send one request per completion.");
    }

    // Carry allowlisted client feature headers to same-family upstreams
    // (anthropic-beta feature flags, attribution headers). Auth never forwards.
    const fwd: Record<string, string> = {};
    const allow = ingress === "anthropic" ? ["anthropic-beta"] : ["openai-beta", "http-referer", "x-title"];
    for (const key of allow) {
      const v = req.headers[key];
      if (typeof v === "string" && v) fwd[key] = v;
      else if (Array.isArray(v) && v.length) fwd[key] = v.join(",");
    }
    if (Object.keys(fwd).length) request.params.forwardHeaders = { family: ingress, headers: fwd };

    const traceId = genId("trace");
    const service = this.deps.services.getByName(serviceName);
    if (!service || !service.enabled) {
      this.deps.logger.record({
        traceId, tokenId: token.id, serviceId: null, requestedService: serviceName, ingress, streaming: request.stream,
        httpStatus: 404, http, latencyMs: 0, error: `unknown model '${serviceName}'`,
      });
      return this.replyError(reply, ingress, 404, `Model '${serviceName}' not found. The 'model' field must be a Model Service or Micro Agent name.`);
    }

    if (!tokenAllowsService(token, service.id)) {
      this.deps.logger.record({
        traceId, tokenId: token.id, serviceId: service.id, requestedService: serviceName, ingress, streaming: request.stream,
        httpStatus: 403, http, latencyMs: 0, error: "service out of token scope",
      });
      return this.replyError(reply, ingress, 403, `This API key is not allowed to use '${serviceName}'.`);
    }

    // Media passthrough categories (image/tts/embedding/...) have their own
    // endpoints; the chat pipeline serves chat and ocr services.
    let thinkingFormat: ThinkingFormat = "original";
    try {
      const def = this.deps.services.def(service);
      const category = serviceCategory(def);
      if (!isChatPipeline(category)) {
        this.deps.logger.record({
          traceId, tokenId: token.id, serviceId: service.id, requestedService: serviceName, ingress, streaming: request.stream,
          httpStatus: 400, http, latencyMs: 0, error: `'${serviceName}' is a ${category} service`,
        });
        return this.replyError(reply, ingress, 400, `'${serviceName}' is a ${category} service; use its dedicated endpoint instead of chat.`);
      }
      thinkingFormat = serviceThinkingFormat(def);
    } catch { /* an unparsable definition falls through to the 500 below */ }

    const started = Date.now();
    let executor;
    try {
      executor = this.deps.factory.forRow(service).executor;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      this.deps.logger.record({
        traceId, tokenId: token.id, serviceId: service.id, requestedService: serviceName, ingress, streaming: request.stream,
        httpStatus: 500, http, latencyMs: Date.now() - started, error: `invalid Model Service definition: ${message}`,
      });
      this.deps.usage.record(token.id, 0);
      return this.replyError(reply, ingress, 500, `Model '${serviceName}' has an invalid definition.`);
    }

    const presentation = request.params.includeThoughts === undefined ? {} : { includeThoughts: request.params.includeThoughts };
    const ctx: RequestCtx = { traceId, token, service, serviceName, http, started, ingress, thinkingFormat, binding,
      framing: options.framing ?? STREAM_FRAMING.SSE, presentation, presentedFormat: clientThinkingFormat(thinkingFormat, presentation) };
    // Register the request for real-time progress monitoring.
    this.deps.activeRequests.start({ traceId, tokenId: token.id, serviceId: service.id, serviceName, ingress, streaming: request.stream });
    try {
      const prog = new ProgressRecorder(this.deps.activeRequests, traceId);
      prog.record("init", "request.received", `request received: ${ingress} -> ${serviceName}`, { streaming: request.stream });
      prog.record("init", "request.parsed", "request body parsed and service resolved");
      this.recordRestore(prog, restore);
      const replayKeys = replay?.keyring;

      // A client that abandons the connection aborts the upstream work: nobody
      // will receive the answer, so every further retry only burns quota — and
      // the log row must end up saying 499, not 200.
      const clientGone = new AbortController();
      reply.raw.once("close", () => {
        if (!reply.raw.writableFinished) clientGone.abort();
      });

      if (request.stream) {
        // Keep bytes flowing while the executor works: commit the SSE response
        // after the grace window and ping until the outcome arrives.
        const keepalive = new SseKeepalive(
          reply, ingress,
          this.deps.streamCommitGraceMs ?? 2_500,
          this.deps.streamPingIntervalMs ?? 10_000,
          ctx.framing,
        );
        const outcome = await executor.stream(request, undefined, { progress: prog, signal: clientGone.signal, replayKeys }).finally(() => keepalive.stop());
        keepalive.stop();
        if (!outcome.result.ok) {
          if (clientGone.signal.aborted) return this.replyClientGone(reply, ctx, true, { ...outcome, usage: outcome.result.usage });
          if (keepalive.committed) {
            // The 200 is already on the wire; the failure travels in-stream.
            return this.replyFailureInStream(reply, ctx, outcome.result, { attemptPath: outcome.attemptPath, attempts: outcome.attempts });
          }
          this.deps.activeRequests.finish(traceId, failureStatus(outcome.result), failureMessage(outcome.result));
          return this.replyFailure(reply, ctx, outcome.result, { streaming: true, attemptPath: outcome.attemptPath, attempts: outcome.attempts });
        }
        await this.relay(reply, ctx, outcome.result.value, { attempts: outcome.attempts, attemptPath: outcome.attemptPath, committed: keepalive.committed });
        return; // the relay has already delivered and finalized the response
      }

      // Keep bytes flowing on the JSON response too: an OCR/vision answer can
      // take minutes, and a silent connection dies at the first intermediary.
      const jsonKeepalive = new JsonKeepalive(
        reply,
        this.deps.jsonCommitGraceMs ?? 30_000,
        this.deps.streamPingIntervalMs ?? 10_000,
      );
      const outcome = await executor.invoke(request, undefined, { progress: prog, signal: clientGone.signal, replayKeys }).finally(() => jsonKeepalive.stop());
      jsonKeepalive.stop();
      if (!outcome.result.ok) {
        if (clientGone.signal.aborted) return this.replyClientGone(reply, ctx, false, outcome);
        this.deps.activeRequests.finish(traceId, failureStatus(outcome.result), failureMessage(outcome.result));
        if (jsonKeepalive.committed) {
          // The 200 (and heartbeat whitespace) is already on the wire; the
          // failure travels as the error JSON body.
          return this.replyFailureInBody(reply, ctx, outcome.result, { attemptPath: outcome.attemptPath, attempts: outcome.attempts });
        }
        return this.replyFailure(reply, ctx, outcome.result, { streaming: false, attemptPath: outcome.attemptPath, attempts: outcome.attempts });
      }

      const value = outcome.result.value;
      // Capture the exact wire body sent upstream NOW and drop the reference.
      // Rendering it produced a complete second copy of the conversation -- every
      // base64 image in it -- and the delivery below can take a long time for a
      // slow client. The size-bounded string is all the request log ever needed,
      // so the full body has no reason to stay live across the send.
      const upstreamPayload = this.deps.logger.capture(value.upstreamRequest);
      value.upstreamRequest = {};
      // A stateless client must be able to replay the canonical reasoning on
      // its next turn. Reject incompatible presentation before shaping, rather
      // than silently falling back to original and leaking hidden thinking.
      const replayError = thinkingReplayError(value.response.content, thinkingFormat, value.family);
      const shapedResponse = replayError ? value.response : value.response.withThinkingFormat(ctx.presentedFormat);
      const answerError = replayError ?? missingAnswerFor(request, value.response) ??
        missingAnswerFor(request, shapedResponse);
      const rendered = answerError ? undefined : this.renderClientBody(ctx, value.response, shapedResponse);
      const responseError = answerError ?? (rendered && "error" in rendered ? rendered.error : undefined);
      const responseStatus = replayError ? 400 : rendered && "status" in rendered ? rendered.status : responseError ? 502 : 200;
      const clientBody = rendered && "body" in rendered ? rendered.body : buildErrorBody(ingress, responseStatus, responseError!);
      // Deliver first, then log what actually happened: writing the 200 row
      // before send() is how a response nobody received was recorded as success.
      const socket = reply.raw.socket;
      const settled = responseFlushed(reply.raw);
      if (jsonKeepalive.committed) {
        // Headers + whitespace already sent; append the JSON document and end.
        try {
          if (!reply.raw.destroyed && !reply.raw.writableEnded) {
            reply.raw.write(JSON.stringify(clientBody));
            reply.raw.end();
          }
        } catch { /* the connection died first; responseFlushed reports it */ }
      } else {
        reply.code(responseStatus).send(clientBody);
      }
      const flushed = await settled;
      const status = flushed ? responseStatus : 499;
      const error = flushed ? responseError ?? null : "connection closed before the response was fully sent";
      prog.record("done", "request.complete", `request completed in ${Date.now() - started}ms`, { httpStatus: status });
      this.deps.activeRequests.finish(traceId, status, error ?? undefined);
      this.deps.logger.record({
        traceId, tokenId: token.id, serviceId: service.id, requestedService: serviceName,
        servedModel: value.modelName, servedProvider: value.providerName,
        ingress, egress: value.family, streaming: false, httpStatus: status, http,
        upstreamPayload,
        responseBody: responseError && !replayError ? { ...clientBody, upstream_response: value.response.toLogPayload() } : clientBody,
        usage: value.response.usage, latencyMs: Date.now() - started,
        attempts: outcome.attempts, attemptPath: outcome.attemptPath, error,
      });
      // The upstream consumed these tokens whether or not the delivery landed.
      this.deps.usage.record(token.id, value.response.usage.totalTokens);
      if (status === 200 && socket) {
        watchDelivery(socket, (reason) => {
          this.deps.logger.amendDeliveryFailure(traceId, reason);
          this.deps.activeRequests.amendCompleted(traceId, 499, reason);
        });
      }
      return reply;
    } catch (error) {
      this.deps.activeRequests.finish(traceId, 500, error instanceof Error ? error.message : String(error));
      if (reply.raw.headersSent && !reply.raw.writableEnded) reply.raw.destroy();
      throw error;
    }
  }

  /** The client hung up while the upstream work was still running; the work was
   * aborted and there is no one left to answer. Log 499 and release the reply. */
  private replyClientGone(
    reply: FastifyReply,
    ctx: RequestCtx,
    streaming: boolean,
    o: { attemptPath: unknown; attempts: number; usage?: Usage },
  ): undefined {
    const error = "client disconnected before the response could be sent; upstream work aborted";
    this.deps.activeRequests.finish(ctx.traceId, 499, error);
    this.deps.logger.record({
      traceId: ctx.traceId, tokenId: ctx.token.id, serviceId: ctx.service.id, requestedService: ctx.serviceName,
      ingress: ctx.ingress, streaming, httpStatus: 499, http: ctx.http, usage: o.usage,
      latencyMs: Date.now() - ctx.started, attempts: o.attempts, attemptPath: o.attemptPath, error,
    });
    this.deps.usage.record(ctx.token.id, o.usage?.totalTokens ?? 0);
    // The connection is already dead — detach Fastify and close it out.
    reply.hijack();
    try { reply.raw.destroy(); } catch { /* already closed */ }
    return undefined;
  }

  /** The last attempt's retry context, appended to the logged error so the
   * log carries the full diagnosis trail. */
  private retrySuffix(attemptPath: unknown): string {
    const lastAttempt = (attemptPath as Array<{ retry?: { reason: string; retryIndex: number; delayMs: number; suppressed: boolean } }>)?.slice(-1)[0];
    return lastAttempt?.retry
      ? ` [retry#${lastAttempt.retry.retryIndex} delay=${lastAttempt.retry.delayMs}ms suppressed=${lastAttempt.retry.suppressed}: ${lastAttempt.retry.reason}]`
      : "";
  }

  /**
   * A failure on a streaming request whose 200 was already committed by the
   * keep-alive: the error is delivered as the protocol's in-stream error event
   * (Anthropic-style `error` event / OpenAI error chunk) with no terminator
   * after it, so it cannot read as a completed answer. The log row keeps the
   * SEMANTIC status (503, 502, ...) so failures stay countable and filterable
   * even though the wire status was 200.
   */
  private replyFailureInStream(
    reply: FastifyReply,
    ctx: RequestCtx,
    failure: AttemptFailure,
    o: { attemptPath: unknown; attempts: number },
  ): void {
    const status = failureStatus(failure);
    const usage = failure.usage ?? ZERO_USAGE;
    const message = failureMessage(failure);
    const raw = reply.raw;
    try {
      if (!raw.destroyed && !raw.writableEnded) {
        raw.write(proxyFailureFrame(ctx.ingress, status, message, failure, ctx.framing));
        raw.end();
      }
    } catch { /* the connection died first; the log below still tells the truth */ }
    this.deps.logger.record({
      traceId: ctx.traceId, tokenId: ctx.token.id, serviceId: ctx.service.id, requestedService: ctx.serviceName,
      ingress: ctx.ingress, streaming: true, httpStatus: status, http: ctx.http, usage,
      latencyMs: Date.now() - ctx.started, attempts: o.attempts, attemptPath: o.attemptPath,
      error: `${message}${this.retrySuffix(o.attemptPath)} (delivered as in-stream error event)`,
    });
    this.deps.usage.record(ctx.token.id, usage.totalTokens);
    this.deps.activeRequests.finish(ctx.traceId, status, message);
  }

  /**
   * A failure on a NON-streaming request whose 200 was already committed by the
   * JSON keep-alive: the error is delivered as the protocol's error JSON body
   * (the only channel left on a committed response). The log row keeps the
   * SEMANTIC status, exactly like the SSE variant above. The caller has already
   * finished the active-request entry.
   */
  private replyFailureInBody(
    reply: FastifyReply,
    ctx: RequestCtx,
    failure: AttemptFailure,
    o: { attemptPath: unknown; attempts: number },
  ): void {
    const status = failureStatus(failure);
    const usage = failure.usage ?? ZERO_USAGE;
    const message = failureMessage(failure);
    const raw = reply.raw;
    try {
      if (!raw.destroyed && !raw.writableEnded) {
        raw.write(JSON.stringify(proxyFailureBody(ctx.ingress, status, message, failure)));
        raw.end();
      }
    } catch { /* the connection died first; the log below still tells the truth */ }
    this.deps.logger.record({
      traceId: ctx.traceId, tokenId: ctx.token.id, serviceId: ctx.service.id, requestedService: ctx.serviceName,
      ingress: ctx.ingress, streaming: false, httpStatus: status, http: ctx.http, usage,
      latencyMs: Date.now() - ctx.started, attempts: o.attempts, attemptPath: o.attemptPath,
      error: `${message}${this.retrySuffix(o.attemptPath)} (delivered as error body after keep-alive commit)`,
    });
    this.deps.usage.record(ctx.token.id, usage.totalTokens);
  }

  private replyFailure(
    reply: FastifyReply,
    ctx: RequestCtx,
    failure: AttemptFailure,
    o: { streaming: boolean; attemptPath: unknown; attempts: number },
  ): FastifyReply {
    const status = failureStatus(failure);
    const usage = failure.usage ?? ZERO_USAGE;
    const message = failureMessage(failure);
    // When the failure was retried (e.g. 499), append the last retry context so
    // the log + client-facing error carry the full diagnosis trail.
    const detailedError = message + this.retrySuffix(o.attemptPath);
    this.deps.logger.record({
      traceId: ctx.traceId, tokenId: ctx.token.id, serviceId: ctx.service.id, requestedService: ctx.serviceName,
      ingress: ctx.ingress, streaming: o.streaming, httpStatus: status, http: ctx.http, usage,
      latencyMs: Date.now() - ctx.started, attempts: o.attempts, attemptPath: o.attemptPath, error: detailedError,
    });
    this.deps.usage.record(ctx.token.id, usage.totalTokens);
    return reply.code(status).send(proxyFailureBody(ctx.ingress, status, message, failure));
  }

  /** Relay a canonical event stream to the client, tapping it for the request log.
   * Hijacks the Fastify reply so lifecycle hooks do not race with the async
   * writer, then writes each SSE chunk directly to the raw response and flushes
   * immediately. The log records exactly what the accumulator saw from the
   * upstream, and a disconnect is detected via write errors so the log status
   * reflects delivery failure. */
  private async relay(reply: FastifyReply, ctx: RequestCtx, value: StreamValue, o: { attempts: number; attemptPath: unknown; committed?: boolean }): Promise<void> {
    const acc: StreamAccumulator = newAccumulator();
    const generation = generationOf(value);
    const delivery = generationDelivery({ model: ctx.serviceName, thinkingFormat: ctx.presentedFormat, ...ctx.presentation }, generation, g => this.sealerFor(ctx, g));
    // The generation's blocks are captured before any presentation filter, so
    // reasoning the client does not see is still sealed for its producer.
    // Reasoning dropped for a disabled thinking level is not part of the
    // generation (as on the buffered path): it is discarded first, before the
    // replay-required check and capture, so identical settings succeed alike
    // buffered and streamed; presentation-only suppression still follows capture.
    const kept = value.dropReasoning ? withoutReasoning(value.events) : value.events;
    const events = delivery.observe(requireAnswer(requireThinkingReplay(kept, ctx.thinkingFormat, value.family)));
    // Shaped BEFORE the tap, so the log records the copy the client actually
    // received rather than a canonical form it never saw. Replay validation must
    // precede any filter that could erase the evidence needed to reject safely.
    const shaped = withThinkingFormat(events, ctx.presentedFormat);
    const outGen = serializeStream(ctx.ingress, tapStream(requireAnswer(shaped), acc), delivery.ctx, generation?.calls, ctx.framing);

    // Capture the upstream body now and drop it. The log row for a stream is
    // written when the last chunk has been relayed, which can be minutes later;
    // until this changed, the full translated conversation stayed live that whole
    // time for no purpose other than being serialized at the end.
    // Sized while the body still exists: if the client hangs up before the
    // upstream's final usage frame, this is what the prompt is charged as.
    const promptEstimate = estimateRequestTokens(value.upstreamRequest);
    const upstreamPayload = this.deps.logger.capture(value.upstreamRequest);
    value.upstreamRequest = {};

    const raw = reply.raw;
    // Do not commit until the first actual frame. A zero-frame failure can
    // still return a real HTTP error rather than discarding a buffered head.
    let committed = o.committed === true;
    // Whether a stream frame (not a keep-alive) is on the wire: a JSON-array
    // error frame then continues the open array instead of opening one.
    let opened = false;

    // Start an async writer that drains the generator into the raw response.
    // Using raw.write + raw.flush (instead of Readable.from) avoids the
    // internal Readable highWaterMark buffer that can hold unflushed chunks
    // when the client disconnects mid-stream.
    return (async () => {
      let streamError: string | null = null;
      let protocolError = false;
      let replayError = false;
      let capacityError = false;
      let clientDisconnected = false;
      try {
        for await (const chunk of outGen) {
          if (raw.destroyed || raw.writableEnded) {
            clientDisconnected = true;
            break;
          }
          if (!committed) {
            reply.hijack();
            raw.writeHead(200, STREAM_HEADERS[ctx.framing]);
            committed = true;
          }
          const ok = raw.write(chunk);
          opened = true;
          // Flush immediately so the chunk reaches the client (not buffered).
          const flushable = raw as unknown as { flush?: () => void };
          if (typeof flushable.flush === "function") flushable.flush();
          // Apply backpressure: wait for 'drain' if the internal buffer is full.
          if (!ok && !raw.destroyed) {
            await new Promise<void>((resolve) => {
              const onDrain = (): void => { raw.off("close", onClose); resolve(); };
              const onClose = (): void => { raw.off("drain", onDrain); resolve(); };
              raw.once("drain", onDrain);
              raw.once("close", onClose);
            });
          }
          if (raw.destroyed) {
            clientDisconnected = true;
            break;
          }
        }
      } catch (e) {
        streamError = e instanceof Error ? e.message : String(e);
        protocolError = e instanceof UpstreamStreamError;
        replayError = e instanceof ThinkingReplayError;
        // No end record was issued: the generation is not committed (ARCH §6.3, §6.5).
        capacityError = e instanceof ReplayCapacityError;
      } finally {
        // Capture the socket now: Node detaches it from the response on finish,
        // and the delivery watch below needs it after that point.
        const socket = raw.socket;
        // Terminate the response before anything else: the client must not wait
        // on database I/O, and a throwing logger must not leave the stream open.
        const settled = responseFlushed(raw);
        if (!raw.writableEnded && !raw.destroyed) {
          // The upstream died after we committed 200, so the answer we relayed
          // is short. Ending cleanly here would hand the client a well-formed
          // HTTP message it would read as complete. Abort instead: an unfinished
          // chunked body is an error in every HTTP client.
          const answerIsShort = streamError !== null || acc.incomplete;
          const failureCode = replayError ? 400 : capacityError ? PROXY_REPLAY.CAPACITY_STATUS : acc.failure?.status ?? 502;
          try {
            if (!committed && answerIsShort) {
              reply.code(failureCode).send(buildErrorBody(ctx.ingress, failureCode, acc.error ?? streamError ?? "upstream stream ended before completion (truncated)"));
            } else if (acc.error || protocolError || replayError || capacityError) {
              raw.write(buildErrorFrame(ctx.ingress, failureCode, acc.error ?? streamError!, ctx.framing, opened));
              raw.end();
            } else if (answerIsShort) raw.destroy();
            else raw.end();
          } catch { /* already closed */ }
        }
        // Only now can we tell whether the client actually got the response.
        const flushed = await settled;

        const usage: Usage = settleUsage(acc.usage, promptEstimate, acc.text + acc.reasoning + acc.toolCalls.map(call => call.args).join(""));
        const responseBody: Record<string, unknown> = {
          streamed: true, role: "assistant", content: acc.text, stop_reason: acc.stopReason, usage,
        };
        if (acc.reasoning) responseBody.reasoning = acc.reasoning;
        if (acc.toolCalls.length) responseBody.tool_calls = acc.toolCalls;
        let error = streamError;
        let status = 200;
        if (streamError) {
          status = replayError ? 400 : capacityError ? PROXY_REPLAY.CAPACITY_STATUS : protocolError ? 502 : 499;
          if (replayError) {
            responseBody.incomplete = true;
            responseBody.error = streamError;
          }
        }
        else if (clientDisconnected) {
          status = 499;
          error = "client disconnected before stream completed";
        }
        else if (acc.incomplete) {
          status = acc.failure?.status ?? 502;
          error = acc.error ?? "upstream stream ended before completion (truncated)";
          responseBody.incomplete = true;
          if (acc.error) responseBody.error = acc.error;
        }
        else if (!flushed) {
          // Every byte was written, but the connection died before they left
          // the machine. Reporting 200 here is what hid this failure.
          status = 499;
          error = "connection closed before the response was fully sent";
        }
        this.deps.activeRequests.finish(ctx.traceId, status, error ?? undefined);
        this.deps.logger.record({
          traceId: ctx.traceId, tokenId: ctx.token.id, serviceId: ctx.service.id, requestedService: ctx.serviceName,
          servedModel: value.modelName, servedProvider: value.providerName,
          ingress: ctx.ingress, egress: value.family, streaming: true, httpStatus: status, http: ctx.http,
          upstreamPayload,
          responseBody, usage, latencyMs: Date.now() - ctx.started, attempts: o.attempts, attemptPath: o.attemptPath, error,
        });
        this.deps.usage.record(ctx.token.id, usage.totalTokens);
        // A 200 at this point still only means "handed to the kernel". Keep
        // watching the socket: if the peer resets it before sending anything
        // else, the tail of the response never arrived — demote the row to 499
        // so the log stops claiming a delivery that did not happen.
        if (status === 200 && socket) {
          watchDelivery(socket, (reason) => {
            this.deps.logger.amendDeliveryFailure(ctx.traceId, reason);
            this.deps.activeRequests.amendCompleted(ctx.traceId, 499, reason);
          });
        }
      }
    })()
      // Awaiting does not buffer frames: they are written as they arrive.
      // Everything above is inside try/finally, but a
      // throw from the finally's own bookkeeping -- a log write on a full disk,
      // say -- would otherwise be an unhandled rejection and kill the whole
      // process, turning one request's failure into an outage for every client.
      .catch((e: unknown) => {
        this.deps.activeRequests.finish(ctx.traceId, 500, "stream bookkeeping failed");
        if (!raw.writableEnded && !raw.destroyed) raw.destroy();
        try {
          reply.log.error({ err: e }, "stream relay bookkeeping failed");
        } catch {
          /* nothing left to report it with */
        }
      });
  }

  private handleListModels(req: FastifyRequest): unknown {
    const isAnthropic = typeof req.headers["anthropic-version"] === "string";
    const services = this.deps.services.list().filter((m) => m.enabled && tokenAllowsService(req.clientToken!, m.id));
    const created = (m: ModelServiceRow): number => asMillis(m.createdAt);

    if (isAnthropic) {
      return {
        data: services.map((m) => ({ type: "model", id: m.name, display_name: m.name, created_at: new Date(created(m)).toISOString() })),
        has_more: false,
        first_id: services[0]?.name ?? null,
        last_id: services[services.length - 1]?.name ?? null,
      };
    }
    return {
      object: "list",
      data: services.map((m) => ({ id: m.name, object: "model", created: Math.floor(created(m) / 1000), owned_by: "hydrogen" })),
    };
  }
}