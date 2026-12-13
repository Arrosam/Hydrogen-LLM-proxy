import { addUsage, ZERO_USAGE } from "../core/ir/usage";
import { buildRequest } from "../core/format/registry";
import { requireAnswer } from "../core/ir/answer";
import { FormatConversionError } from "../core/format/errors";
import type { Family, RequestOverrides } from "../core/ir/params";
import type { Request } from "../core/ir/request";
import type { ToolResultPart, ToolUsePart } from "../core/ir/content";
import { inlineUrlFiles, needsUrlFileInlining } from "./fileFetch";
import { fabricateStream } from "../core/ir/stream";
import type { SendTarget, Transport } from "../core/upstream/transport";
import type { Catalog } from "../catalog/catalog";
import { runSteps, type AttemptResult } from "./steps";
import { stepOverrides, type ServiceStep, type ServiceSteps } from "./definition";
import type { Invocation, InvokeValue, StreamInvocation, StreamValue } from "./outcome";
import type { ProgressRecorder } from "../observability/progressRecorder";
import type { ActiveRequestRegistry } from "../observability/activeRequests";
import { DEFAULT_SERVER_TOOL_NAME_PREFIX, DEFAULT_SERVER_TOOL_POLICY, prepareServerTools, retainServerToolReceipts, ServerToolCapabilityError, ServerToolPreflightError, validateRenderedServerTools, validateServerToolBindings, validateServerToolRequest, localToolHistory, type HostedToolReceipt, type PreparedServerTools, type ServerToolAvailability, type ServerToolRuntime } from "./serverTools";

/** Merge allowlisted client feature headers (e.g. anthropic-beta) into the
 * upstream headers — only for an upstream of the SAME wire family, and never
 * overriding anything the provider config already sets (auth included). */
function mergeForwardHeaders(
  base: Record<string, string>,
  fwd: RequestOverrides["forwardHeaders"] | undefined,
  family: string,
): Record<string, string> {
  if (!fwd || fwd.family !== family) return base;
  // Canonical overrides may also supply this control, so enforce the ingress
  // allowlist here as well. A case variant must never replace configured auth.
  const allow = family === "anthropic" ? ["anthropic-beta"] : ["openai-beta", "http-referer", "x-title"];
  const configured = new Set(Object.keys(base).map(key => key.toLowerCase()));
  const forwarded: Record<string, string> = {};
  for (const [key, value] of Object.entries(fwd.headers)) {
    const normalized = key.toLowerCase();
    if (allow.includes(normalized) && !configured.has(normalized)) forwarded[normalized] = value;
  }
  return { ...forwarded, ...base };
}

/** Resolve a possibly-live token rate (number | getter). Default 2000. */
function resolveRate(r: number | (() => number) | undefined): number {
  if (r == null) return 2000;
  return typeof r === "function" ? r() : r;
}

/** Shared dependencies every executor needs. */
export interface ServiceDeps {
  catalog: Catalog;
  transport: Transport;
  /** Fetches URLs taken from a request body, under the strict address policy.
   * Optional so chat-only test stubs stay valid; absent means `transport`. */
  clientUrlTransport?: Transport;
  /** Optional active-request registry for real-time progress tracking. */
  progress?: ActiveRequestRegistry | null;
  /** Token rate (tokens/second) for simulated/fabricated streams. Default 2000.
   * A getter is accepted so the rate can be changed at runtime from the dashboard. */
  simulatedStreamingTokenRate?: number | (() => number);
  /** Auto-cache breakpoint lifetime in minutes (Settings, default 30). */
  promptCacheTtlMinutes?: number | (() => number);
  /** Prefix for declared Hydrogen server tools. An explicit empty value is valid. */
  serverToolNamePrefix?: string | (() => string);
}

export interface InvokeOptions {
  hosted?: import("./hostedToolLoop").HostedContext;
  /** Aborts the upstream call (client disconnect). */
  signal?: AbortSignal;
  /** Override the step-chain timeout (an agent stage may set its own). */
  timeoutMs?: number;
  /** Names of the agents currently on the call stack (nested-agent cycle guard). */
  stack?: string[];
  /** Progress recorder for emitting real-time events (null = no tracking). */
  progress?: ProgressRecorder | null;
  /** Aggregate URL-attachment budget (bytes) inherited from an enclosing agent. */
  maxAttachmentBytes?: number;
  /** An enclosing agent can disable inline thinking decoding for the entire run. */
  thinkingProcessing?: boolean;
  /** Frozen availability for the enclosing declared-tool loop. Bindings alone
   * never expose a function or give a model call local ownership. */
  serverTools?: ServerToolAvailability;
  /** Internal loop turn: a forced choice is released after the first round. */
  serverToolRound?: number;
  /** Release an HTTP precommit wait on a viable step or ordinary failure.
   * This does not select a step or invoke any external work. */
  onStepProgress?: () => void;
  /** Original caller tool input retained before agent stages can drop/replace
   * it. This private request never establishes tool execution ownership. */
  callerToolValidation?: { request: Request; validated?: true };
  /** Internal hosted continuation handoff. Called only after this sequential
   * step's local tool preflight, before attachment/model IO. The enclosing loop
   * caches the pending batch outcome; model retries reuse receipts, never work. */
  resumeToolCalls?: (prepared: PreparedServerTools) => Promise<AttemptResult<HostedToolReceipt[]>>;
  /** Saved continuation durability. Claim an exact pending instance before IO
   * and publish its result before events; the controller supplies owned storage. */
  onPendingToolExecution?: (call: ToolUsePart, result?: ToolResultPart) => Promise<AttemptResult<void>>;
}

/**
 * A Model Service: a resilience step chain. `invoke` runs the steps buffered and
 * returns one complete Response (each step streams its upstream and buffers, so
 * a truncated stream is a retryable failure and reasoning from stream-only
 * providers is captured). `stream` relays the winning upstream stream straight
 * to the client (commits on 2xx headers). Both apply the caller's overrides on
 * top of each step's own config, precedence override > step config > client.
 *
 * A Micro Agent extends this class and overrides `invoke`/`stream`, so it is
 * substitutable wherever a Model Service is expected (a stage can call either).
 */
export class ModelService {
  constructor(
    protected readonly def: ServiceSteps,
    protected readonly deps: ServiceDeps,
  ) {}

  /** The step chain's timeout, exposed so an agent stage can override it. */
  get timeoutMs(): number {
    return this.def.timeoutMs;
  }

  /** Exposed to orchestration wrappers so off also bypasses process presentation. */
  get thinkingProcessing(): boolean {
    return this.def.thinkingProcessing !== false;
  }

  get serverToolNamePrefix(): string {
    const prefix = this.deps.serverToolNamePrefix;
    return (typeof prefix === "function" ? prefix() : prefix) ?? DEFAULT_SERVER_TOOL_NAME_PREFIX;
  }

  private toolAvailability(opts: InvokeOptions): ServerToolAvailability {
    return { tools: opts.serverTools?.tools ?? [], prefix: opts.serverTools?.prefix ?? this.serverToolNamePrefix };
  }

  protected validateCallerTools(request: Request, overrides: RequestOverrides | undefined, opts: InvokeOptions, availability: ServerToolAvailability, family: Family): void {
    const caller = opts.callerToolValidation;
    if (caller?.validated) return;
    validateServerToolRequest(caller?.request ?? request.withOverrides(overrides), availability, family);
    if (caller) caller.validated = true;
  }

  /** Synchronous tool preflight for controllers before committing a stream or
   * reserving a background response. The first resolvable upstream step is the
   * selected step; capability failures are deferred to its sequential attempt.
   * Preflight never searches ahead for a matching step. */
  prepareTools(request: Request, overrides?: RequestOverrides, opts: InvokeOptions = {}): PreparedServerTools {
    const availability = this.toolAvailability(opts);
    validateServerToolBindings(availability.tools, request.family);
    for (const step of this.def.steps) {
      const resolved = this.deps.catalog.resolve(step.model, step.provider, request.family);
      if (!resolved.ok) continue;
      this.validateCallerTools(request, overrides, opts, availability, resolved.target.family);
      const merged = this.merge(request, step, overrides, opts);
      const policy = step.serverToolPolicy ?? this.def.serverToolPolicy ?? DEFAULT_SERVER_TOOL_POLICY;
      try {
        const prepared = prepareServerTools(merged, availability, policy, resolved.target.family);
        this.validateToolBody(prepared, resolved.target.family, resolved.target);
        return prepared;
      } catch (error) {
        if (!(error instanceof ServerToolCapabilityError)) throw error;
        return { request: merged, matched: new Map(), declaredNames: new Map(), policy, toolChoice: merged.toolChoice, preflightMismatch: error };
      }
    }
    this.validateCallerTools(request, overrides, opts, availability, request.family);
    return prepareServerTools(request.withOverrides(overrides), availability);
  }

  private validateToolBody(prepared: PreparedServerTools, family: Family, target: { upstreamModel: string; providerMaxOutputTokens?: number }): void {
    // Tool preflight must precede attachment downloads. Empty message content
    // renders the same effective tools/choice without needing file conversion.
    const toolRequest = buildRequest(family, { ...prepared.request.data(), messages: [] });
    try { validateRenderedServerTools(toolRequest.render(target), family, prepared); }
    catch (error) {
      // This preliminary render checks local tool capability only. Conversion
      // faults belong to the actual attempt, where normal fallback can run.
      if (!(error instanceof FormatConversionError)) throw error;
    }
  }

  private runtime(prepared: PreparedServerTools): ServerToolRuntime {
    const { request: _request, ...runtime } = prepared;
    return runtime;
  }

  /** Layer the request with the step's config then the caller's override (override wins). */
  private merge(request: Request, step: ServiceStep, overrides?: RequestOverrides, opts?: InvokeOptions): Request {
    let merged = request.withOverrides(stepOverrides(step)).withOverrides(overrides);
    if ((opts?.serverToolRound ?? 1) > 1) {
      const params = structuredClone(merged.params);
      if (params.extra) delete params.extra.tool_choice;
      if (params.passthrough) delete params.passthrough.params.tool_choice;
      merged = buildRequest(merged.family, { ...merged.data(), toolChoice: { type: "auto" }, params });
    }
    // Thread the operator's auto-cache TTL to renderers that need it (only the
    // Anthropic renderer reads it, and only when the client hinted caching).
    if (merged.params.cacheHint && merged.params.cacheTtlMinutes == null) {
      const ttl = this.deps.promptCacheTtlMinutes;
      merged = merged.withOverrides({ cacheTtlMinutes: typeof ttl === "function" ? ttl() : ttl ?? 30 });
    }
    return merged;
  }

  /** Inline any URL attachment the egress family cannot carry, announcing the
   * download so a slow fetch is visible in the live progress feed rather than
   * looking like the upstream hanging. */
  private async inlineFiles(
    merged: Request,
    family: Family,
    prog: ProgressRecorder | null,
    opts: { timeoutMs: number; signal?: AbortSignal; maxTotalBytes?: number },
  ): Promise<Request> {
    if (!needsUrlFileInlining(merged, family)) return merged;
    prog?.record("llm", "llm.files", `downloading URL attachment(s) to inline for ${family}`, { family });
    return inlineUrlFiles(merged, family, this.deps.clientUrlTransport ?? this.deps.transport, opts);
  }

  async invoke(request: Request, overrides?: RequestOverrides, opts: InvokeOptions = {}): Promise<Invocation> {
    const prog = opts.progress ?? null;
    const availability = this.toolAvailability(opts);
    try { validateServerToolBindings(availability.tools, request.family); }
    catch (error) {
      if (!(error instanceof ServerToolPreflightError)) throw error;
      return { result: error.failure(), attempts: 0, attemptPath: [] };
    }
    const dispatched = new Set<number>();
    const { result, path } = await runSteps<InvokeValue>(this.def, async (step, stepIndex) => {
      prog?.record("llm", "step.start", `step ${stepIndex + 1}: ${step.model}@${step.provider} attempt starting`);
      const res = this.deps.catalog.resolve(step.model, step.provider, request.family);
      if (!res.ok) {
        opts.onStepProgress?.();
        prog?.record("error", "step.resolve", `mapping ${step.model}@${step.provider}: ${res.error}`);
        return { ok: false, status: 0, kind: "error", message: `mapping ${step.model}@${step.provider}: ${res.error}` };
      }
      const t = res.target;
      const merged = this.merge(request, step, overrides, opts);
      let prepared: PreparedServerTools;
      try {
        this.validateCallerTools(request, overrides, opts, availability, t.family);
        prepared = prepareServerTools(merged, availability, step.serverToolPolicy ?? this.def.serverToolPolicy ?? DEFAULT_SERVER_TOOL_POLICY, t.family);
        this.validateToolBody(prepared, t.family, t);
      } catch (error) {
        if (!(error instanceof ServerToolPreflightError)) { opts.onStepProgress?.(); throw error; }
        return error.failure(!dispatched.has(stepIndex));
      }
      opts.onStepProgress?.();
      if (opts.resumeToolCalls) {
        // The handoff may execute an adapter. Later failures in this step must
        // not acquire pre-dispatch capability provenance after that possibility.
        dispatched.add(stepIndex);
        const resumed = await opts.resumeToolCalls(prepared);
        if (!resumed.ok) return { ...resumed, terminal: true, retryable: false };
        const history = structuredClone(prepared.request.messages);
        retainServerToolReceipts(history, resumed.value);
        if (Buffer.byteLength(JSON.stringify(history)) > 25 * 1024 * 1024) return { ok: false, kind: "error", status: 413,
          message: "Tool-loop context exceeds 25 MiB", terminal: true, retryable: false };
        prepared = { ...prepared, request: buildRequest(prepared.request.family, { ...prepared.request.data(), messages: history }) };
      }
      const timeoutMs = opts.timeoutMs ?? this.def.timeoutMs;
      // A URL attachment this family cannot carry is downloaded and inlined
      // first (see fileFetch). Resolved per step, because the very same request
      // needs no pre-pass at all on a family that takes URLs natively.
      if (needsUrlFileInlining(prepared.request, t.family)) dispatched.add(stepIndex);
      const ready = await this.inlineFiles(prepared.request, t.family, prog, {
        timeoutMs,
        signal: opts.signal,
        maxTotalBytes: opts.maxAttachmentBytes ?? this.def.maxAttachmentBytes,
      });
      const egress = buildRequest(t.family, { ...ready.data(), messages: localToolHistory(ready.messages) });
      const target: SendTarget = {
        thinkingParser: this.def.thinkingProcessing !== false && opts.thinkingProcessing !== false ? step.thinkingParser : undefined,
        upstreamModel: t.upstreamModel,
        anthropicVersion: t.anthropicVersion,
        url: t.url,
        headers: mergeForwardHeaders(t.headers, merged.params.forwardHeaders, t.family),
        providerMaxOutputTokens: t.providerMaxOutputTokens,
        timeoutMs,
        signal: opts.signal,
        proxy: t.upstream.proxy,
      };
      try { validateRenderedServerTools(egress.render(target), t.family, prepared); }
      catch (error) {
        if (!(error instanceof ServerToolPreflightError)) throw error;
        return error.failure();
      }
      prog?.record("llm", "llm.serialize", `parameters serialized for ${t.family} -> ${t.upstreamModel}`, { family: t.family, model: t.upstreamModel });
      prog?.record("llm", "llm.send", `request initiated to ${t.upstreamModel} (${t.providerName})`, { model: t.upstreamModel, provider: t.providerName, url: t.url });
      dispatched.add(stepIndex);
      const sent = await egress.send(this.deps.transport, target);
      if (!sent.ok) {
        prog?.record("llm", "llm.receive", `upstream returned ${sent.status}: ${sent.message}`, { status: sent.status });
        return { ok: false, status: sent.status, kind: sent.kind, message: sent.message, errorBody: sent.body, retryable: sent.retryable, usage: sent.usage };
      }
      prog?.record("llm", "llm.receive", `response generated and received from ${t.upstreamModel}`, { status: 200 });
      prog?.record("llm", "llm.result", `result parsed and ready for return`, { model: t.upstreamModel });
      // When thinking processing is enabled, the wire round-trip decoded this
      // step's grammar before collection. Otherwise inline text stays untouched.
      let response = sent.response;
      // Honor a "disabled" thinking level end-to-end even if the upstream ignored it.
      if (merged.params.thinking === "disabled") response = response.withoutReasoning();
      return {
        ok: true,
        value: {
          response,
          family: t.family,
          upstreamModel: t.upstreamModel,
          providerName: t.providerName,
          modelName: t.modelName,
          upstreamRequest: sent.sentBody,
          serverTools: this.runtime(prepared),
        },
      };
    }, { progress: prog, signal: opts.signal });
    const spent = path.reduce((sum, attempt) => addUsage(sum, attempt.usage ?? ZERO_USAGE), ZERO_USAGE);
    if (result.ok) result.value.response.usage = addUsage(result.value.response.usage, spent);
    else result.usage = spent;
    return { result, usage: spent, attemptPath: path, attempts: path.length };
  }

  /** Wrap a buffered invocation as a fabricated (paced) client stream. Shared by
   * reliable-streaming Model Services and Micro Agents (which always buffer).
   * The pacing rate is configurable via ServiceDeps.simulatedStreamingTokenRate.
   * `startedAt` is when the run began, so the upstream time (retries included)
   * counts against the pacing budget instead of being added to it. */
  protected fabricated(inv: Invocation, startedAt?: number): StreamInvocation {
    if (!inv.result.ok) return { result: { ...inv.result, usage: inv.usage ?? inv.result.usage }, attemptPath: inv.attemptPath, attempts: inv.attempts };
    const v = inv.result.value;
    const tokenRate = resolveRate(this.deps.simulatedStreamingTokenRate);
    return {
      result: {
        ok: true,
        value: {
          events: fabricateStream(v.response.data(), tokenRate, startedAt),
          family: v.family,
          upstreamModel: v.upstreamModel,
          providerName: v.providerName,
          modelName: v.modelName,
          upstreamRequest: v.upstreamRequest,
          serverTools: v.serverTools,
          hostedToolReceipts: v.hostedToolReceipts,
          // Reasoning was already stripped in invoke() if the level was disabled.
          dropReasoning: false,
        },
      },
      attemptPath: inv.attemptPath,
      attempts: inv.attempts,
    };
  }

  async stream(request: Request, overrides?: RequestOverrides, opts: InvokeOptions = {}): Promise<StreamInvocation> {
    const prog = opts.progress ?? null;
    const availability = this.toolAvailability(opts);
    const startedAt = Date.now();
    // Reliable streaming: buffer the upstream (retrying a truncated stream) and
    // replay the complete result as a paced simulated stream — the client never
    // gets a partial/truncated stream, at the cost of first-token latency.
    //
    // We do NOT override stream=false on the request: the client's streaming
    // preference is preserved. The invoke() path uses sendBuffered, which
    // honors the request's own stream flag — when stream=true the upstream is
    // streamed and collected (capturing reasoning from stream-only providers
    // and enabling truncation detection); when stream=false a plain JSON
    // request is sent. Either way the full response is buffered locally before
    // fabrication, so the client always receives a complete, paced stream.
    if (this.def.reliableStreaming) {
      return this.fabricated(await this.invoke(request, overrides, opts), startedAt);
    }
    try { validateServerToolBindings(availability.tools, request.family); }
    catch (error) {
      if (!(error instanceof ServerToolPreflightError)) throw error;
      return { result: error.failure(), attempts: 0, attemptPath: [] };
    }
    const dispatched = new Set<number>();
    const { result, path } = await runSteps<StreamValue>(this.def, async (step, stepIndex) => {
      prog?.record("llm", "step.start", `stream step ${stepIndex + 1}: ${step.model}@${step.provider} attempt starting`);
      const res = this.deps.catalog.resolve(step.model, step.provider, request.family);
      if (!res.ok) {
        opts.onStepProgress?.();
        prog?.record("error", "step.resolve", `mapping ${step.model}@${step.provider}: ${res.error}`);
        return { ok: false, status: 0, kind: "error", message: `mapping ${step.model}@${step.provider}: ${res.error}` };
      }
      const t = res.target;
      const merged = this.merge(request, step, overrides, opts);
      let prepared: PreparedServerTools;
      try {
        this.validateCallerTools(request, overrides, opts, availability, t.family);
        prepared = prepareServerTools(merged, availability, step.serverToolPolicy ?? this.def.serverToolPolicy ?? DEFAULT_SERVER_TOOL_POLICY, t.family);
        this.validateToolBody(prepared, t.family, t);
      } catch (error) {
        if (!(error instanceof ServerToolPreflightError)) { opts.onStepProgress?.(); throw error; }
        return error.failure(!dispatched.has(stepIndex));
      }
      opts.onStepProgress?.();
      if (opts.resumeToolCalls) {
        dispatched.add(stepIndex);
        const resumed = await opts.resumeToolCalls(prepared);
        if (!resumed.ok) return { ...resumed, terminal: true, retryable: false };
        const history = structuredClone(prepared.request.messages);
        retainServerToolReceipts(history, resumed.value);
        if (Buffer.byteLength(JSON.stringify(history)) > 25 * 1024 * 1024) return { ok: false, kind: "error", status: 413,
          message: "Tool-loop context exceeds 25 MiB", terminal: true, retryable: false };
        prepared = { ...prepared, request: buildRequest(prepared.request.family, { ...prepared.request.data(), messages: history }) };
      }
      const timeoutMs = opts.timeoutMs ?? this.def.timeoutMs;
      if (needsUrlFileInlining(prepared.request, t.family)) dispatched.add(stepIndex);
      const ready = await this.inlineFiles(prepared.request, t.family, prog, {
        timeoutMs,
        signal: opts.signal,
        maxTotalBytes: opts.maxAttachmentBytes ?? this.def.maxAttachmentBytes,
      });
      const egress = buildRequest(t.family, { ...ready.data(), messages: localToolHistory(ready.messages) });
      const target: SendTarget = {
        thinkingParser: this.def.thinkingProcessing !== false && opts.thinkingProcessing !== false ? step.thinkingParser : undefined,
        upstreamModel: t.upstreamModel,
        anthropicVersion: t.anthropicVersion,
        url: t.url,
        headers: mergeForwardHeaders(t.headers, merged.params.forwardHeaders, t.family),
        providerMaxOutputTokens: t.providerMaxOutputTokens,
        timeoutMs,
        signal: opts.signal,
        proxy: t.upstream.proxy,
      };
      try { validateRenderedServerTools(egress.withStream(true).render(target), t.family, prepared); }
      catch (error) {
        if (!(error instanceof ServerToolPreflightError)) throw error;
        return error.failure();
      }
      prog?.record("llm", "llm.serialize", `parameters serialized for ${t.family} -> ${t.upstreamModel} (streaming)`, { family: t.family, model: t.upstreamModel });
      prog?.record("llm", "llm.send", `stream request initiated to ${t.upstreamModel} (${t.providerName})`, { model: t.upstreamModel, provider: t.providerName, url: t.url });
      dispatched.add(stepIndex);
      const sent = await egress.relay(this.deps.transport, target);
      if (!sent.ok) {
        prog?.record("llm", "llm.receive", `upstream returned ${sent.status}: ${sent.message}`, { status: sent.status });
        return { ok: false, status: sent.status, kind: sent.kind, message: sent.message, errorBody: sent.body, retryable: sent.retryable, usage: sent.usage };
      }
      prog?.record("llm", "llm.receive", `stream committed from ${t.upstreamModel} (headers received)`, { status: sent.status });
      prog?.record("llm", "llm.result", `stream events ready for relay`, { model: t.upstreamModel });
      return {
        ok: true,
        value: {
          events: requireAnswer(sent.events),
          family: t.family,
          upstreamModel: t.upstreamModel,
          providerName: t.providerName,
          modelName: t.modelName,
          upstreamRequest: sent.sentBody,
          serverTools: this.runtime(prepared),
          dropReasoning: merged.params.thinking === "disabled",
        },
      };
    }, { progress: prog, signal: opts.signal });
    if (!result.ok) result.usage = path.reduce((sum, attempt) => addUsage(sum, attempt.usage ?? ZERO_USAGE), ZERO_USAGE);
    return { result, attemptPath: path, attempts: path.length };
  }
}
