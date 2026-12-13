import { historyMessages, publicHistoryItem, hasPrivateHistoryField, MAX_HISTORY_CONTEXT_BYTES, storedHistory, trustedHistory, withoutRetainedGenerations } from "../persistence/conversationHistory";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { Family } from "../core/format/family";
import { buildRequest, buildResponse, parseClientRequest } from "../core/format/registry";
import type { EnvelopeBinding } from "../core/envelope/types";
import { ingressAnthropicVersion } from "../core/format/anthropicVersion";
import { FormatConversionError } from "../core/format/errors";
import type { Message } from "../core/ir/content";
import type { StreamEvent } from "../core/ir/stream";
import type { RequestOverrides } from "../core/ir/params";
import { ZERO_USAGE } from "../core/ir/usage";
import { thinkingReplayError } from "../core/ir/thinkingReplay";
import { requireClientToken } from "../auth/tokenAuth";
import { buildErrorBody } from "../core/proxy/errors";
import { parseService, isChatPipeline, isAgent, serviceCategory, serviceThinkingFormat, stepOverrides } from "../execution/definition";
import { runHostedTools, HostedRunError } from "../execution/hostedToolLoop";
import { EXECUTION_REPLAY, generationOf, type Generation, type ModelService } from "../execution/modelService";
import { countAttempts } from "../execution/serviceCall";
import { collectServerToolCalls, serverToolDeclaration, serverToolParts, serverToolResponseContent, ServerToolPreflightError, validateServerToolInput, withPublicLocalCallIds } from "../execution/serverTools";
import { withLiveTools, type ServiceSnapshot } from "../execution/serviceSnapshot";
import { ResponseStateError, type ResponseRepo, type StoredResponse, type WireItem } from "../persistence/responseRepo";
import type { HostedToolRepo } from "../persistence/hostedToolRepo";
import { bestEffortLogger } from "../observability/requestLogger";
import { ProgressRecorder } from "../observability/progressRecorder";
import { genId } from "../util/ids";
import type { ProxyDeps } from "./deps";
import { JsonKeepalive } from "./jsonKeepalive";
import { messagesToItems, responseWire, type SealerFor } from "./responseWire";
import { liveResponseWire } from "./liveResponseWire";
import type { InvokeValue } from "../execution/outcome";

const metadata = z.record(z.string().max(64), z.string().max(512)).refine(v => Object.keys(v).length <= 16, "At most 16 metadata entries");
const items = z.array(z.record(z.string(), z.unknown())).max(100);
const page = z.object({ after: z.string().optional(), order: z.enum(["asc", "desc"]).default("desc"), limit: z.coerce.number().int().min(1).max(100).default(20) });
const idFrom = (req: FastifyRequest, key = "id") => z.record(z.string(), z.string()).parse(req.params)[key]!;
const active = (row: Pick<StoredResponse, "status">) => row.status === "queued" || row.status === "in_progress";
const list = (data: WireItem[], has_more = false) => ({ object: "list", data, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null, has_more });
/** Ceilings on concurrently active response jobs. The per-key one exists so a
 * single key cannot occupy the whole instance and lock every other key out. */
const MAX_ACTIVE_JOBS = 32;
const MAX_ACTIVE_JOBS_PER_KEY = 8;

type Job = { tokenId: number; abort: AbortController; done: Promise<WireItem>; bytes: number; status?: number; error?: string | null; errorBody?: WireItem };

function nativeFailure(family: Family, status: number, message: string, source?: unknown): WireItem {
  const body = buildErrorBody(family, status, message);
  const error = source && typeof source === "object" ? (source as WireItem).error : undefined;
  const code = error && typeof error === "object" ? (error as WireItem).code : undefined;
  // These terminal local failures already use the ingress protocol. Preserve
  // their defined code without copying a foreign provider's entire envelope.
  if (code === "hydrogen_tool_name_conflict" || code === "tool_not_found") (body.error as WireItem).code = code;
  return body;
}

/** A later fallback may replace tools even when the primary offers none. Its
 * model events must stay buffered until the winning ownership map is known. */
function hasToolOverlay(params?: RequestOverrides): boolean {
  return !!params && ((!!params.extra && Object.hasOwn(params.extra, "tools"))
    || (!!params.passthrough?.params && Object.hasOwn(params.passthrough.params, "tools")));
}

/** The executor, reporting each successful stream's generation before its first
 * event is relayed. The live wire needs it to show the generation's public call
 * handles and seal its blocks (ARCH §6.3); the hosted loop relays only events.
 * Every other member is the executor's own (prototype delegation). */
function reportingGenerations(executor: ModelService, seen: (generation: Generation | undefined) => void): ModelService {
  const stream: ModelService["stream"] = async (...args) => {
    const outcome = await executor.stream(...args);
    if (outcome.result.ok) seen(generationOf(outcome.result.value));
    return outcome;
  };
  return Object.create(executor, { stream: { value: stream } }) as ModelService;
}

/** Durable, API-Key-owned orchestration; the regular proxy remains the stateless path. */
export class ResponsesController {
  private readonly jobs = new Map<string, Job>();
  constructor(private readonly deps: ProxyDeps, private readonly repo: ResponseRepo, private readonly tools: HostedToolRepo) { this.deps = { ...deps, logger: bestEffortLogger(deps.logger) }; }

  accepts(body: unknown, family: Family): boolean {
    if (family === "openai_responses") return true;
    if (family !== "anthropic" || !body || typeof body !== "object") return false;
    const value = body as WireItem;
    if (value.hydrogen) return true;
    const service = typeof value.model === "string" ? this.deps.services.getByName(value.model) : undefined;
    return !!service && (this.deps.factory.hasHostedTools?.(service) ?? this.tools.forService(service.id).length > 0);
  }

  register(app: FastifyInstance): void {
    void app.register(async scoped => {
      scoped.setErrorHandler((error, req, reply) => {
        const status = error instanceof ResponseStateError ? error.statusCode : error instanceof z.ZodError ? 400 : 500;
        if (status === 500) req.log.error({ err: error }, "response state operation failed");
        return reply.code(status).send(buildErrorBody("openai_responses", status, status < 500 && error instanceof Error ? error.message : "Response state operation failed"));
      });
      this.registerStateRoutes(scoped);
    });
  }

  private registerStateRoutes(app: FastifyInstance): void {
    const auth = requireClientToken(this.deps.tokens, "openai_responses", false);
    const owned = (req: FastifyRequest) => {
      const row = this.repo.response(idFrom(req), req.clientToken!.id);
      if (!row || row.response.store === false) throw new ResponseStateError("Response not found");
      return row;
    };
    app.get("/v1/responses/:id", { onRequest: auth }, async (req, reply) => {
      const row = owned(req);
      const query = z.object({ stream: z.enum(["true", "false"]).optional(), starting_after: z.coerce.number().int().min(-1).optional() }).parse(req.query);
      if (query.stream === "true") return this.follow(reply, row, query.starting_after ?? -1);
      return row.response;
    });
    app.delete("/v1/responses/:id", { onRequest: auth }, req => {
      const row = owned(req); this.repo.deleteResponse(row.id, row.tokenId);
      return { id: row.id, object: "response", deleted: true };
    });
    app.post("/v1/responses/:id/cancel", { onRequest: auth }, req => {
      const row = owned(req);
      if (!row.background) throw new ResponseStateError("Only background responses can be cancelled", 400);
      if (!active(row)) return row.response;
      const cancelled = this.repo.transition(row.id, row.tokenId, "cancelled", { ...row.response, error: null });
      this.jobs.get(row.id)?.abort.abort();
      this.repo.addEvent(row.id, row.tokenId, { type: "response.cancelled", response: cancelled!.response });
      return cancelled!.response;
    });
    app.get("/v1/responses/:id/input_items", { onRequest: auth }, req => {
      const row = owned(req), query = page.parse(req.query);
      let data = row.inputItems.map(publicHistoryItem);
      if (query.order === "desc") data.reverse();
      if (query.after) {
        const index = data.findIndex(item => item.id === query.after);
        if (index < 0) throw new ResponseStateError("Item cursor not found", 400);
        data = data.slice(index + 1);
      }
      return list(data.slice(0, query.limit), data.length > query.limit);
    });
    const conversationBody = z.object({ metadata: metadata.default({}), items: items.default([]) });
    const present = (row: ReturnType<ResponseRepo["createConversation"]>) => ({ id: row.id, object: "conversation", created_at: Math.floor(row.createdAt.getTime() / 1000), metadata: row.metadata });
    const conversation = (req: FastifyRequest) => {
      const row = this.repo.conversation(idFrom(req), req.clientToken!.id);
      if (!row) throw new ResponseStateError("Conversation not found");
      return row;
    };
    app.post("/v1/conversations", { onRequest: auth }, req => {
      const body = conversationBody.parse(req.body ?? {});
      this.validateItems(body.items);
      return present(this.repo.createConversation(req.clientToken!.id, body.metadata, body.items));
    });
    app.get("/v1/conversations/:id", { onRequest: auth }, req => present(conversation(req)));
    app.post("/v1/conversations/:id", { onRequest: auth }, req => {
      const body = z.object({ metadata }).parse(req.body);
      return present(this.repo.updateConversation(idFrom(req), req.clientToken!.id, body.metadata));
    });
    app.delete("/v1/conversations/:id", { onRequest: auth }, req => {
      this.repo.deleteConversation(idFrom(req), req.clientToken!.id);
      return { id: idFrom(req), object: "conversation.deleted", deleted: true };
    });
    app.get("/v1/conversations/:id/items", { onRequest: auth }, req => {
      const result = this.repo.items(idFrom(req), req.clientToken!.id, page.parse(req.query));
      return list(result.data, result.has_more);
    });
    app.post("/v1/conversations/:id/items", { onRequest: auth }, req => {
      const body = z.object({ items }).parse(req.body);
      this.validateItems(body.items);
      return list(this.repo.appendItems(idFrom(req), req.clientToken!.id, body.items));
    });
    app.get("/v1/conversations/:id/items/:itemId", { onRequest: auth }, req => {
      const item = this.repo.item(idFrom(req), req.clientToken!.id, idFrom(req, "itemId"));
      if (!item) throw new ResponseStateError("Conversation item not found");
      return item;
    });
    app.delete("/v1/conversations/:id/items/:itemId", { onRequest: auth }, req => {
      this.repo.deleteItem(idFrom(req), req.clientToken!.id, idFrom(req, "itemId"));
      return present(conversation(req));
    });
    app.addHook("onClose", async () => {
      for (const job of this.jobs.values()) job.abort.abort();
      await Promise.allSettled([...this.jobs.values()].map(job => job.done));
    });
  }

  /** The generation-scoped carrier writer for the authenticated key (ARCH §6.7):
   * none without a binding or replay keys, nor for an unkeyed producer (ARCH §3). */
  private sealerFor(binding: EnvelopeBinding | null): SealerFor {
    return generation => binding && generation.source.provider !== EXECUTION_REPLAY.UNKEYED_PROVIDER
      ? this.deps.replay?.envelope.createSealer(binding, generation.source, generation.turn) : undefined;
  }

  private validateItems(input: WireItem[]): void {
    for (const item of input) {
      if (hasPrivateHistoryField(item)) throw new ResponseStateError("Reserved conversation item field", 400);
      if (!["message", "function_call", "function_call_output", "reasoning"].includes(String(item.type ?? "message"))) throw new ResponseStateError("Unsupported conversation input item type", 400);
    }
  }

  async create(req: FastifyRequest, reply: FastifyReply, family: Family): Promise<unknown> {
    try { return await this.createOwned(req, reply, family); }
    catch (error) {
      if (error instanceof ServerToolPreflightError) return reply.code(error.statusCode).send(error.errorBody);
      const status = error instanceof Error && "statusCode" in error ? Number(error.statusCode) : error instanceof z.ZodError || error instanceof FormatConversionError ? 400 : 500;
      return reply.code(status).send(buildErrorBody(family, status, status < 500 ? (error as Error).message : "Response execution failed"));
    }
  }

  private async createOwned(req: FastifyRequest, reply: FastifyReply, family: Family): Promise<unknown> {
    const body = z.record(z.string(), z.unknown()).parse(req.body), token = req.clientToken!;
    const flags = z.object({ stream: z.boolean().default(false), store: z.boolean().default(true), background: z.boolean().default(false), previous_response_id: z.string().nullable().optional(), conversation: z.union([z.string(), z.object({ id: z.string() })]).nullable().optional(), metadata: metadata.default({}) }).parse(body);
    if (flags.background && (!flags.store || family !== "openai_responses")) throw new ResponseStateError("Background requires Responses with store:true", 400);
    if (this.jobs.size >= MAX_ACTIVE_JOBS) throw new ResponseStateError("Too many active response jobs", 429);
    if ([...this.jobs.values()].filter(job => job.tokenId === token.id).length >= MAX_ACTIVE_JOBS_PER_KEY) throw new ResponseStateError("Too many active response jobs for this API key", 429);
    const extension = z.object({ previous_response_id: z.string().optional() }).parse(body.hydrogen ?? {});
    const previousId = flags.previous_response_id ?? extension.previous_response_id;
    const conversationId = typeof flags.conversation === "string" ? flags.conversation : flags.conversation?.id;
    if (previousId && conversationId) throw new ResponseStateError("previous_response_id and conversation cannot be combined", 400);
    const clean = { ...body }; for (const field of ["hydrogen", "previous_response_id", "conversation", "background"]) delete clean[field];
    if (family === "openai_responses" && body.input !== undefined && typeof body.input !== "string" && !Array.isArray(body.input)) throw new ResponseStateError("input must be a string or an item array", 400);
    if (body.prompt !== undefined) throw new ResponseStateError("Provider-stored prompt templates are not supported", 400);
    if (Array.isArray(body.input)) this.validateItems(z.array(z.record(z.string(), z.unknown())).parse(body.input));
    validateServerToolInput(clean, family);
    // Carriers open only under the authenticated key; private history is
    // loaded below from scoped state, never from matching public content.
    const replay = this.deps.replay;
    const binding = replay ? replay.keyring.clientBinding(token.id, token.keyHash) : null;
    const ingressReplay = replay ? { envelope: replay.envelope, binding } : undefined;
    let request = parseClientRequest(family, clean, ingressAnthropicVersion(family, req.headers["anthropic-version"]), ingressReplay).request;
    const allow = family === "anthropic" ? ["anthropic-beta"] : ["openai-beta", "http-referer", "x-title"];
    const forwarded: Record<string, string> = {};
    for (const name of allow) if (typeof req.headers[name] === "string") forwarded[name] = req.headers[name] as string;
    if (Object.keys(forwarded).length) request = request.withOverrides({ forwardHeaders: { family, headers: forwarded } });
    if (!request.requestedService) throw new ResponseStateError("Missing model", 400);
    if ((request.params.n ?? 1) > 1) throw new ResponseStateError("n > 1 is unsupported", 400);
    let prefix: Message[] = [];
    let previousSession: string | undefined;
    let snapshot: ServiceSnapshot | undefined;
    const conversation = conversationId ? this.repo.conversation(conversationId, token.id) : undefined;
    if (conversationId && !conversation) throw new ResponseStateError("Conversation not found");
    if (conversation) {
      const retainedItems = this.repo.allItems(conversation.id, token.id);
      prefix = historyMessages(retainedItems, ingressReplay);
      snapshot = this.repo.conversationSnapshot(conversation.id, token.id);
      if (!snapshot && (this.repo.hasConversationResponses(conversation.id, token.id) || retainedItems.some(hasPrivateHistoryField))) {
        throw new ResponseStateError("The conversation has no retained configuration; start a new session", 409);
      }
    }
    if (previousId) {
      const previous = this.repo.response(previousId, token.id);
      if (!previous || previous.response.store === false) throw new ResponseStateError("Previous response not found");
      if (active(previous) || previous.status === "failed" || previous.status === "cancelled") throw new ResponseStateError("Previous response is not ready for continuation", 409);
      snapshot = this.repo.responseSnapshot(previousId, token.id);
      if (!snapshot) throw new ResponseStateError("The previous response has no retained configuration; start a new session", 409);
      prefix = trustedHistory(previous.history);
      const previousHydrogen = previous.response.hydrogen as WireItem | undefined;
      if (typeof previousHydrogen?.session_id === "string") previousSession = previousHydrogen.session_id;
      this.repo.touchResponse(previousId, token.id);
    }
    if (!snapshot) {
      const current = this.deps.services.getByName(request.requestedService);
      if (!current || !current.enabled) throw new ResponseStateError("Model service not found");
      snapshot = this.deps.factory.snapshot(current);
    }
    // The stored snapshot stays as the session was created; what a turn may USE
    // is that snapshot minus every tool the operator has since revoked. Applied
    // per turn, so re-enabling a tool restores it and revoking it is immediate.
    const usable = withLiveTools(snapshot, this.tools);
    const service = usable.services.find(node => node.id === usable.rootId);
    if (!service) throw new Error("Session configuration has no root service");
    if (request.requestedService !== service.name) throw new ResponseStateError("A continued session must use its original model service name", 400);
    // Configuration is retained; API key ownership, scope, expiry and quota
    // still come from the currently authenticated key on every turn.
    if (token.scopeServices?.length && !token.scopeServices.includes(service.id)) throw new ResponseStateError("API key does not allow this service", 403);
    const definition = parseService(service.definition);
    if (!isChatPipeline(serviceCategory(definition))) throw new ResponseStateError("Use the service's dedicated endpoint", 400);
    // An echoed generation the history already retains is not added again.
    const input = withoutRetainedGenerations(prefix, request.messages);
    // A continuation supplies only new input. Every outstanding client call must be resolved.
    if (prefix.length) {
      const pending = new Set<string>();
      for (const message of prefix) for (const part of message.content) {
        if (part.type === "tool_use" && !part.serverTool) pending.add(part.id);
        // A private local receipt can share its provider ID with a client call;
        // only a client-owned result resolves an outstanding client call.
        if (part.type === "tool_result" && !part.hydrogenTool) pending.delete(part.toolUseId);
      }
      for (const message of input) for (const part of message.content) if (part.type === "tool_result") {
        if (!pending.delete(part.toolUseId)) throw new ResponseStateError("Tool result does not match an outstanding client call", 400);
      }
      if (pending.size) throw new ResponseStateError("Supply results for all outstanding client tool calls before continuing", 400);
    }
    request = buildRequest(family, { ...request.data(), messages: [...prefix, ...input] });
    const retainedToolInstances = new Set(request.messages.flatMap(message => message.content)
      .flatMap(part => part.type === "tool_use" && part.hydrogenTool?.instanceId ? [part.hydrogenTool.instanceId] : []));
    if (Buffer.byteLength(JSON.stringify(request.messages)) > MAX_HISTORY_CONTEXT_BYTES) throw new ResponseStateError("Response context exceeds 25 MiB", 413);
    const bound = service.tools;
    const serverToolNamePrefix = usable.serverToolNamePrefix;
    const executor = this.deps.factory.fromSnapshot(usable).executor;
    // Keep declarations intact until the executor evaluates its effective
    // step policy and request overrides. Reject before reserving/streaming.
    const prepared = executor.prepareTools(request, undefined, { serverTools: { tools: bound, prefix: serverToolNamePrefix } });
    const bufferTools = isAgent(definition)
      || prepared.matched.size > 0
      || [...(request.tools ?? []), ...(prepared.request.tools ?? [])].some(tool => serverToolDeclaration(tool))
      || request.messages.some(message => message.content.some(part => part.type === "tool_use" && !!part.hydrogenTool))
      || hasToolOverlay(request.params)
      || definition.steps.some(step => hasToolOverlay(stepOverrides(step)));
    const id = genId("resp"), created = Math.floor(Date.now() / 1000), started = Date.now();
    const sessionId = conversationId ?? previousSession ?? id;
    const initial: WireItem = { id, object: "response", created_at: created, status: "queued", model: service.name, output: [], error: null, incomplete_details: null,
      background: flags.background, store: flags.store, previous_response_id: previousId ?? null, conversation: conversationId ? { id: conversationId } : null, metadata: flags.metadata };
    const releaseJob = this.deps.requestGate?.acquire();
    const releaseQuota = req.quotaLease?.retain();
    let row: StoredResponse;
    try { row = this.repo.createResponse({ id, tokenId: token.id, serviceId: this.deps.services.get(service.id) ? service.id : null, previousResponseId: previousId, conversationId, status: "queued", background: flags.background, response: initial,
      inputItems: messagesToItems(request.messages, serviceThinkingFormat(definition)).map(item => ({ ...item, id: item.id ?? genId("item") })), history: request.messages }, conversation?.revision, snapshot); }
    catch (error) { releaseJob?.(); releaseQuota?.(); throw error; }
    const traceId = genId("req"), abort = new AbortController();
    const http = { method: req.method, path: req.url.split("?")[0]!, query: "", headers: req.headers as Record<string, unknown>, bodyPayload: this.deps.logger.capture(body) };
    req.body = undefined;
    this.deps.activeRequests.start({ traceId, tokenId: token.id, serviceId: service.id, serviceName: service.name, ingress: family, streaming: flags.stream });
    const progress = new ProgressRecorder(this.deps.activeRequests, traceId);
    let toolPreflightPassed: (() => void) | undefined;
    const viableStep = prepared.preflightMismatch ? new Promise<void>(resolve => { toolPreflightPassed = resolve; }) : undefined;
    const job: Job = { tokenId: token.id, abort, done: Promise.resolve(initial), bytes: 0 };
    this.jobs.set(id, job);
    const emit = async (event: WireItem): Promise<void> => {
      abort.signal.throwIfAborted();
      job.bytes += Buffer.byteLength(JSON.stringify(event));
      if (job.bytes > 25 * 1024 * 1024) throw new ResponseStateError("Response event log exceeds 25 MiB", 413);
      this.repo.addEvent(id, token.id, event);
    };
    try { this.repo.addEvent(id, token.id, family === "openai_responses" ? { type: "response.created", response: initial } : { type: "hydrogen.session", response_id: id }); }
    catch (error) {
      this.jobs.delete(id); this.deps.activeRequests.finish(traceId, 500, "Response reservation failed");
      releaseJob?.(); releaseQuota?.(); throw error;
    }
    job.done = Promise.resolve().then(async () => {
      let usage = { ...ZERO_USAGE }, calls: unknown = [], attempts = 0, status = 200, error: string | null = null;
      let output = initial;
      let served: InvokeValue | undefined;
      const envelope = { ...initial }; delete envelope.output; delete envelope.status; delete envelope.error; delete envelope.incomplete_details;
      // A possible server-tool round trip rules out the live path: it streams the model's
      // turn straight through, which is exactly the turn the round trip has to be
      // synthesized into. Those requests take the buffered path and fabricate
      // their stream, so the client receives the same blocks either way.
      // Ephemeral lossy output cannot be continued from retained history. Check
      // the complete canonical response before delivering its tool calls.
      const stateless = !flags.store && !conversationId;
      const lossyEphemeral = stateless && ["none", "think_tags"].includes(serviceThinkingFormat(definition));
      const sealerFor = this.sealerFor(binding);
      // The live wire starts with the first relayed event, once its generation is known.
      let generation: Generation | undefined;
      let live: ReturnType<typeof liveResponseWire> | undefined;
      const relay = flags.stream && !lossyEphemeral && !bufferTools && family === "openai_responses"
        ? (event: StreamEvent) => (live ??= liveResponseWire(service.name, envelope, emit, serviceThinkingFormat(definition), generation, sealerFor)).send(event) : undefined;
      try {
        abort.signal.throwIfAborted();
        this.repo.transition(id, token.id, "in_progress", { ...initial, status: "in_progress" });
        if (family === "openai_responses") await emit({ type: "response.in_progress", response: { ...initial, status: "in_progress" } });
        const run = await runHostedTools(relay ? reportingGenerations(executor, seen => { generation = seen; }) : executor, request, bound, this.deps.transport, { signal: abort.signal, sessionId, config: definition.hostedTools, serverToolNamePrefix,
          progress, onStepProgress: toolPreflightPassed, emit: flags.stream && !lossyEphemeral ? emit : undefined, onModelEvent: relay, thinkingFormat: serviceThinkingFormat(definition), logMaxChars: this.deps.logMaxChars,
          replayKeys: replay?.keyring,
          onPendingToolExecution: async (call, result) => {
            // A newly marked raw wire call has no prior private saved instance
            // to claim. It retains the existing per-invocation no-retry guard.
            if (!call.hydrogenTool?.instanceId || !retainedToolInstances.has(call.hydrogenTool.instanceId)) return { ok: true, value: undefined };
            try { this.repo.recordPendingTool(id, token.id, call, result); return { ok: true, value: undefined }; }
            catch (caught) { return { ok: false, kind: "error", status: caught instanceof ResponseStateError ? caught.statusCode : 502,
              message: caught instanceof ResponseStateError ? caught.message : "Failed to retain tool execution state", terminal: true, retryable: false }; }
          },
        });
        served = run.value;
        usage = run.value.response.usage; calls = run.calls; attempts = run.attempts;
        abort.signal.throwIfAborted();
        if (Buffer.byteLength(JSON.stringify(run.history)) > MAX_HISTORY_CONTEXT_BYTES) throw new ResponseStateError("Response history exceeds 25 MiB", 413);
        let final = run.value.response;
        // Give the client the provider-executed round trips it asked for. The
        // parts come from the run's UNTRUNCATED history, not the clipped trace,
        // and carry no knowledge of any particular tool or adapter.
        const serverTools = run.serverTools;
        if (serverTools.size) {
          const synthesisFamily = family === "openai_responses" ? "openai_responses" as const : family === "anthropic" ? "anthropic" as const : undefined;
          const parts = synthesisFamily ? serverToolParts(collectServerToolCalls(run.history, serverTools), synthesisFamily) : [];
          if (parts.length) {
            // The sequence comes from the history so every round survives, in
            // this wire's order: a text block, the call, its result, the answer.
            // Synthesis uses the exact call IDs the runtime owned. Ordinary
            // client calls retain their own names, including a server alias.
            const content = serverToolResponseContent(run.history, parts, prefix.length, new Set(run.declined));
            if (content.length) final = buildResponse(family, { ...final.data(), content });
          }
        }
        // Local executions show public handles, never the native call ids.
        const shownLocal = withPublicLocalCallIds(final.content);
        if (shownLocal !== final.content) final = buildResponse(family, { ...final.data(), content: shownLocal });
        const replayError = stateless ? thinkingReplayError(final.content, serviceThinkingFormat(definition), run.value.family) : undefined;
        if (replayError) throw new ResponseStateError(replayError, 400);
        const response = final.withThinkingFormat(serviceThinkingFormat(definition));
        const terminalStatus = ["length", "content_filter", "pause_turn"].includes(response.stopReason ?? "") ? "incomplete" : "completed";
        const extra: WireItem = { ...initial, status: terminalStatus, hydrogen: { response_id: id, session_id: sessionId, tool_calls: run.traces } };
        // Let the renderer supply output, usage and incomplete_details; the envelope supplies state fields.
        delete extra.output; delete extra.error; delete extra.incomplete_details;
        const streamed = await live?.close();
        const wire = streamed?.body ? { body: { ...streamed.body, hydrogen: extra.hydrogen }, events: streamed.terminal }
          : await responseWire(final, family, service.name, id, extra, serviceThinkingFormat(definition), sealerFor);
        for (const event of wire.events) if (event.type === "response.completed" || event.type === "response.incomplete") event.response = wire.body;
        abort.signal.throwIfAborted();
        output = wire.body;
        const terminal = wire.events.filter(event => ["response.completed", "response.incomplete", "message_stop"].includes(String(event.type)));
        for (const event of wire.events) if (!terminal.includes(event)) await emit(event);
        if (job.bytes + Buffer.byteLength(JSON.stringify(terminal)) + Buffer.byteLength(JSON.stringify(output)) > 25 * 1024 * 1024) throw new ResponseStateError("Response event log exceeds 25 MiB", 413);
        abort.signal.throwIfAborted();
        // Unprojected bound history, stored once, apart from the sealed public output (ARCH §9.1).
        const history = storedHistory(run.history);
        const completed = this.repo.transition(id, token.id, terminalStatus, output, history,
          conversationId ? messagesToItems(history.slice(prefix.length), serviceThinkingFormat(definition)) : undefined);
        if (completed) {
          for (const event of terminal) this.repo.addEvent(id, token.id, event);
          if (family === "anthropic") this.repo.addEvent(id, token.id, { type: "hydrogen.response.completed", response: output });
        } else output = this.repo.response(id, token.id)?.response ?? output;
      } catch (caught) {
        await live?.close().catch(() => undefined);
        const cancelled = abort.signal.aborted;
        status = cancelled ? 499 : caught instanceof HostedRunError || caught instanceof ResponseStateError || caught instanceof ServerToolPreflightError ? caught.statusCode : 502;
        error = cancelled ? "Response execution cancelled" : caught instanceof HostedRunError || caught instanceof ResponseStateError || caught instanceof ServerToolPreflightError ? caught.message : "Response execution failed";
        if (caught instanceof HostedRunError) { usage = caught.usage; calls = caught.calls; attempts = countAttempts(caught.calls); }
        job.errorBody = nativeFailure(family, status, error, caught instanceof HostedRunError || caught instanceof ServerToolPreflightError ? caught.errorBody : undefined);
        const code = (job.errorBody.error as WireItem).code;
        const failed = this.repo.transition(id, token.id, cancelled ? "cancelled" : "failed", { ...initial, error: { code: code ?? (cancelled ? "cancelled" : "execution_failed"), message: error } });
        output = failed?.response ?? this.repo.response(id, token.id)?.response ?? initial;
        if (failed) this.repo.addEvent(id, token.id, family === "anthropic" ? job.errorBody : { type: `response.${failed.status}`, response: output });
      } finally {
        job.status = status; job.error = error;
        this.deps.activeRequests.finish(traceId, status, error ?? undefined);
        this.jobs.delete(id);
        try {
        const tokenExists = !!this.deps.tokens.get(token.id);
        if (tokenExists) this.deps.usage.record(token.id, usage.totalTokens);
        this.deps.logger.record({ traceId, tokenId: tokenExists ? token.id : null, serviceId: this.deps.services.get(service.id) ? service.id : null, requestedService: service.name, ingress: family, streaming: flags.stream, httpStatus: status, http,
          servedModel: served?.modelName, servedProvider: served?.providerName, egress: served?.family, upstreamPayload: served ? this.deps.logger.capture(served.upstreamRequest) : undefined,
          responseBody: output, usage, latencyMs: Date.now() - started, attempts, attemptPath: calls, error });
        } finally { releaseJob?.(); releaseQuota?.(); }
      }
      return output;
    });
    // Streaming and background responses never await this promise. Without a
    // handler attached here, a failure in its bookkeeping (a log write on a
    // full disk, say) would be unhandled and take the process down; the paths
    // that DO await it still observe the rejection.
    job.done.catch(() => undefined);
    if (!flags.background) reply.raw.once("close", () => { if (!reply.raw.writableFinished) abort.abort(); });
    try {
      // A synchronous capability mismatch has not dispatched anything. Let the
      // actual sequential chain reach a viable step or final local failure before
      // committing. A viable step releases normal SSE/background/keepalive handling
      // before external work, so a slow compatible fallback cannot hold headers.
      if (viableStep) {
        await Promise.race([viableStep, job.done]);
        if ((job.status ?? 200) >= 400) return reply.code(job.status!).send(job.errorBody);
      }
      if (flags.stream) return await this.follow(reply, row);
      if (flags.background) return initial;
      const heartbeat = new JsonKeepalive(reply, this.deps.jsonCommitGraceMs ?? 30_000, this.deps.streamPingIntervalMs ?? 10_000);
      let output;
      try { output = await job.done; }
      catch (error) {
        if (heartbeat.committed) { heartbeat.finish(buildErrorBody(family, 500, "Response execution failed")); return; }
        throw error;
      } finally { heartbeat.stop(); }
      if ((job.status ?? 200) >= 400) {
        output = { ...(job.errorBody ?? buildErrorBody(family, job.status!, job.error ?? "Response execution failed")), hydrogen: { response_id: id } };
        if (!heartbeat.committed) reply.code(job.status!);
      }
      if (heartbeat.finish(output)) return;
      return output;
    } finally {
      if (!flags.store) {
        await job.done;
        this.repo.deleteResponse(id, token.id);
      }
    }
  }

  private async follow(reply: FastifyReply, row: StoredResponse, after = -1): Promise<void> {
    reply.hijack();
    reply.raw.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", "x-accel-buffering": "no" });
    let lastPing = Date.now();
    try {
      while (!reply.raw.destroyed && !reply.raw.writableEnded) {
        if (!this.repo.state(row.id, row.tokenId)) {
          reply.raw.write(`event: response.failed\ndata: ${JSON.stringify({ type: "response.failed", response: { id: row.id, status: "failed", error: { code: "response_deleted", message: "Response was deleted during replay" } } })}\n\n`);
          break;
        }
        const events = this.repo.events(row.id, row.tokenId, after);
        for (const event of events) {
          if (!reply.raw.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)) {
            await new Promise<void>(resolve => { const done = () => { reply.raw.off("drain", done); reply.raw.off("close", done); resolve(); }; reply.raw.once("drain", done); reply.raw.once("close", done); });
          }
          after = event.sequence_number as number;
          if (reply.raw.destroyed) break;
        }
        const current = this.repo.state(row.id, row.tokenId);
        if (!current) {
          if (!events.some(event => ["response.completed", "response.incomplete", "response.failed", "response.cancelled"].includes(String(event.type)))) {
            reply.raw.write(`event: response.failed\ndata: ${JSON.stringify({ type: "response.failed", response: { id: row.id, status: "failed", error: { code: "response_deleted", message: "Response was deleted during replay" } } })}\n\n`);
          }
          break;
        }
        if (events.length < 200 && !active(current) && (!this.jobs.has(row.id) || current.status === "cancelled")) break;
        if (Date.now() - lastPing > 10_000) { reply.raw.write(": ping\n\n"); lastPing = Date.now(); }
        if (!events.length) await delay(50);
      }
    } finally { if (!reply.raw.destroyed) reply.raw.end(); }
  }
}