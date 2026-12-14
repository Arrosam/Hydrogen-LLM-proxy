/**
 * System-level T8 harness (ARCH 4.1, 12.2, 12.6): the REAL app (container +
 * Fastify routes, real execution, real sealing and restore) in front of ONE
 * local fake HTTP server that speaks all four upstream protocols with the
 * scripted turns of fixtures/rewrite/upstreams.ts. No live provider is called;
 * every key is synthetic and the database lives in a temporary directory.
 *
 * The fake answers by counting the generations already in the request body
 * (0 -> turn 1, 1 -> turn 2, 2 -> turn 3), so any client path X->Y->X gets the
 * same scripted producer output as the library-level harness.
 */
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import type { Family } from "../../../src/core/ir/params";
import type { ReplayKeyring } from "../../../src/security/replayKeys";
import { CLIENTS, type HistoryItem, type Received } from "../rewrite/clients";
import { TEXT } from "../rewrite/constants";
import { TURNS, UPSTREAMS, type TurnNo } from "../rewrite/upstreams";
import { resultsFor } from "./paths";
import type { SealedFor } from "../generation";

type Json = Record<string, any>;

/** Data class of the system harness. */
export const SYSTEM = Object.freeze({
  ENV: Object.freeze({ NODE_ENV: "test", ALLOW_PRIVATE_UPSTREAMS: "1", LOG_PAYLOAD_MAX_CHARS: "1000000",
    ADMIN_PASSWORD: "t8-system-admin-password", SESSION_SECRET: "t8-system-session-secret-synthetic" }),
  TMP_PREFIX: "hydrogen-t8-system-",
  PROVIDER_KEY: "synthetic-t8-upstream-key",
  MODEL: "t8-model",
  TIMEOUT_MS: 10_000,
  FAIL_STATUS: 503,
  FAIL_BODY: Object.freeze({ error: { type: "overloaded_error", message: "synthetic fake upstream failure" } }),
  /** SSE frames a held or truncated stream sends before it stops (the first delta included). */
  PARTIAL_FRAMES: 3,
  SSE_SEPARATOR: "\n\n",
  /** URL path prefix of each upstream protocol on the fake server. */
  PREFIX: Object.freeze({ anthropic: "anthropic", openai_completion: "chat", openai_responses: "responses", google_generative_ai: "google" } as Record<Family, string>),
  /** Base path appended to the fake origin, per protocol. */
  BASE: Object.freeze({ anthropic: "", openai_completion: "/v1", openai_responses: "/v1", google_generative_ai: "/v1beta" } as Record<Family, string>),
  CLIENT_ROUTE: Object.freeze({ anthropic: "/v1/messages", openai_completion: "/v1/chat/completions", openai_responses: "/v1/responses" } as Record<string, string>),
  GOOGLE_STREAM: "streamGenerateContent",
  GOOGLE_ROUTE: (service: string, stream: boolean) => `/v1beta/models/${encodeURIComponent(service)}:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}`,
  /** Two Anthropic rows on different base URLs: two producers (ARCH 3), for fallback. */
  FALLBACK: Object.freeze({ X: "anthropic-x", Y: "anthropic-y" }),
});

/** Scripted turn of a request: the number of generations it already carries. */
const TURN_BY_HISTORY: readonly TurnNo[] = [TURNS.FIRST, TURNS.SECOND, TURNS.THIRD];

export interface Captured { tag: string; url: string; body: Json; headers: http.IncomingHttpHeaders; closedEarly?: boolean }
export interface HttpTurn { status: number; payload: string; received: Received; upstream: Captured[] }
/** How a test request authenticates (ARCH 8.2). */
export type AuthStyle = "bearer" | "x-api-key" | "none" | "wrong";
export interface SendOptions { stream?: boolean; auth?: AuthStyle; headers?: Record<string, string> }
/** A scripted upstream misbehaviour of one row tag. */
export type Fault =
  | { kind: "status"; status: number; body: Json }
  /** Stream the first frames, then end without a terminal event. */
  | { kind: "truncate" }
  /** Stream the first frames, then hold the connection until the client goes. */
  | { kind: "hold" };
/** One progress event as the active-request registry received it. */
export interface ProgressEvent { traceId: string; phase: string; node: string; message: string; detail?: Record<string, unknown> }

/** One provider row of the fake: its tag (URL prefix) and protocol. */
interface Row { tag: string; family: Family }

export class SystemReplay {
  /** Producer key of each row tag, as the catalog derives it. */
  readonly producerKeys = new Map<string, string>();
  /**
   * @param captured bodies of every upstream request since start
   * @param failing tags whose requests fail with SYSTEM.FAIL_STATUS
   */
  /** Progress events of every request since start (ARCH 7). */
  readonly progress: ProgressEvent[] = [];
  /** Scripted faults by row tag (see Fault). */
  readonly faults: Map<string, Fault>;
  private constructor(readonly captured: Captured[], readonly failing: Set<string>, faults: Map<string, Fault>, readonly app: FastifyInstance,
    private readonly server: http.Server, readonly c: any, private readonly dataDir: string,
    private readonly secret: string, readonly token: SealedFor, private readonly origin: string, private readonly model: { id: number }) {
    this.faults = faults;
    const registry = c.activeRequests;
    const record = registry.record.bind(registry);
    registry.record = (traceId: string, phase: string, node: string, message: string, detail?: Record<string, unknown>) => {
      this.progress.push({ traceId, phase, node, message, ...(detail ? { detail: structuredClone(detail) } : {}) });
      record(traceId, phase, node, message, detail);
    };
  }

  get keyring(): ReplayKeyring { return this.c.replay.keyring; }

  /** @param allowPrivate false boots WITHOUT ALLOW_PRIVATE_UPSTREAMS, so the SSRF guard applies to the loopback fake. */
  static async start(opts: { allowPrivate?: boolean } = {}): Promise<SystemReplay> {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), SYSTEM.TMP_PREFIX));
    Object.assign(process.env, SYSTEM.ENV, { DATA_DIR: dataDir });
    if (opts.allowPrivate === false) delete process.env.ALLOW_PRIVATE_UPSTREAMS;
    const captured: Captured[] = [];
    const failing = new Set<string>();
    const faults = new Map<string, Fault>();
    const rows = new Map<string, Row>();
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const url = req.url ?? "";
        const tag = url.split("/")[1] ?? "";
        const row = rows.get(tag);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Json;
        const entry: Captured = { tag, url, body, headers: req.headers };
        captured.push(entry);
        const fault = faults.get(tag) ?? (failing.has(tag) || !row ? { kind: "status" as const, status: SYSTEM.FAIL_STATUS, body: SYSTEM.FAIL_BODY } : undefined);
        if (fault?.kind === "status") {
          res.writeHead(fault.status, { "content-type": "application/json" }).end(JSON.stringify(fault.body));
          return;
        }
        const wire = UPSTREAMS[row!.family];
        const answer = wire.response(TURN_BY_HISTORY[Math.min(wire.generations(body).length, TURN_BY_HISTORY.length - 1)]!);
        const stream = body.stream === true || url.includes(SYSTEM.GOOGLE_STREAM);
        if (!stream) { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer)); return; }
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (!fault) { res.end(wire.sse(answer)); return; }
        const frames = wire.sse(answer).split(SYSTEM.SSE_SEPARATOR).slice(0, SYSTEM.PARTIAL_FRAMES);
        res.write(frames.join(SYSTEM.SSE_SEPARATOR) + SYSTEM.SSE_SEPARATOR);
        if (fault.kind === "truncate") res.end();
        else res.on("close", () => { entry.closedEarly = true; });
      });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const { boot } = await import("../../../src/composition/container");
    const { buildApp } = await import("../../../src/app");
    const c: any = await boot();
    const created = c.tokens.create({ name: "t8-system" });
    const app: FastifyInstance = await buildApp(c);
    const model = c.models.create({ name: SYSTEM.MODEL });
    const h = new SystemReplay(captured, failing, faults, app, server, c, dataDir, created.secret, created.token, origin, model);
    h.rows = rows;
    for (const family of Object.keys(SYSTEM.PREFIX) as Family[]) h.addService(SystemReplay.serviceOf(family), [h.addRow(SYSTEM.PREFIX[family], family)]);
    const [x, y] = [h.addRow(SYSTEM.FALLBACK.X, "anthropic"), h.addRow(SYSTEM.FALLBACK.Y, "anthropic")];
    h.addService(SystemReplay.fallbackService("XY"), [x, y]);
    h.addService(SystemReplay.fallbackService("YX"), [y, x]);
    return h;
  }

  private rows = new Map<string, Row>();

  /** A provider row served by the fake under URL prefix `tag` (or at `baseUrl`); returns its name. */
  addRow(tag: string, family: Family, baseUrl = `${this.origin}/${tag}${SYSTEM.BASE[family]}`): string {
    this.rows.set(tag, { tag, family });
    const provider = this.c.providers.create({ name: `p-${tag}`, type: family, baseUrl, apiKey: SYSTEM.PROVIDER_KEY });
    this.c.mappings.create({ modelId: this.model.id, providerId: provider.id, upstreamModel: UPSTREAMS[family].model });
    this.producerKeys.set(tag, this.keyring.producerKey(provider.id, baseUrl));
    return `p-${tag}`;
  }

  /** A service over `providers` in order; `retry` is each step's retry policy. */
  addService(name: string, providers: string[], retry: Json = { maxAttempts: 1 }): void {
    this.c.services.create({ name, definition: { timeoutMs: SYSTEM.TIMEOUT_MS,
      steps: providers.map(provider => ({ model: SYSTEM.MODEL, provider, retry })) } });
  }

  /** Every stored request-log row with its payloads (ARCH 7). */
  requestLogs(): unknown[] {
    return this.c.logs.query({ limit: 1000 }).rows.map((row: { id: number }) => this.c.logs.get(row.id));
  }

  /** The service whose single step targets the upstream protocol `family`. */
  static serviceOf(family: Family): string { return `t8-${SYSTEM.PREFIX[family]}`; }
  /** A two-step Anthropic service: "XY" tries X first, "YX" tries Y first. */
  static fallbackService(order: "XY" | "YX"): string { return `t8-fallback-${order.toLowerCase()}`; }

  /** The authentication headers of one style (ARCH 8.2). */
  authHeaders(auth: AuthStyle = "bearer"): Record<string, string> {
    if (auth === "none") return {};
    if (auth === "wrong") return { authorization: "Bearer " + SYSTEM.PROVIDER_KEY };
    return auth === "x-api-key" ? { "x-api-key": this.secret } : { authorization: `Bearer ${this.secret}` };
  }

  /** The client route and body of one request. */
  route(client: Family, service: string, body: Json, stream: boolean): { url: string; payload: Json } {
    const google = client === "google_generative_ai";
    return { url: google ? SYSTEM.GOOGLE_ROUTE(service, stream) : SYSTEM.CLIENT_ROUTE[client]!,
      payload: google ? body : { ...body, model: service, ...(stream ? { stream: true } : {}) } };
  }

  /** POST one client request through the public route of `client`. */
  async send(client: Family, service: string, body: Json, streamOrOpts: boolean | SendOptions = false): Promise<HttpTurn> {
    const opts: SendOptions = typeof streamOrOpts === "boolean" ? { stream: streamOrOpts } : streamOrOpts;
    const stream = opts.stream ?? false;
    const from = this.captured.length;
    const { url, payload } = this.route(client, service, body, stream);
    const r = await this.app.inject({ method: "POST", url, payload, headers: { ...this.authHeaders(opts.auth), ...opts.headers } });
    const received: Received = { family: client, body: r.statusCode === 200 ? (stream ? CLIENTS[client].assemble(r.payload) : r.json()) : {} };
    return { status: r.statusCode, payload: r.payload, received, upstream: this.captured.slice(from) };
  }

  /** The T8 three-turn path X->Y->X through the HTTP routes (same shape as
   * runPath). Stops after the first turn that is not HTTP 200. */
  async path(upstream: Family, first: Family, second: Family, stream = false): Promise<HttpTurn[]> {
    const service = SystemReplay.serviceOf(upstream);
    const user: HistoryItem = { kind: "user", text: TEXT.PROMPT };
    const t1 = await this.send(first, service, CLIENTS[first].request([user]), stream);
    if (t1.status !== 200) return [t1];
    const results = resultsFor(t1.received);
    const echo1: HistoryItem = { kind: "assistant", received: t1.received };
    const t2 = await this.send(second, service, CLIENTS[second].request([user, echo1, results]), stream);
    if (t2.status !== 200) return [t1, t2];
    const history: HistoryItem[] = [user, echo1, results, { kind: "assistant", received: t2.received }, { kind: "user", text: TEXT.FOLLOW_UP }];
    return [t1, t2, await this.send(first, service, CLIENTS[first].request(history), stream)];
  }

  /** Listen on a real loopback port (for client cancellation). Returns the origin. */
  async listen(): Promise<string> {
    return this.app.listen({ host: "127.0.0.1", port: 0 });
  }

  async close(): Promise<void> {
    // Sockets a test client left open (cancelled streams, keep-alive) must not block shutdown.
    this.app.server.closeAllConnections();
    await this.app.close();
    this.server.closeAllConnections();
    await new Promise<void>(resolve => this.server.close(() => resolve()));
    this.c.sqlite.close();
    fs.rmSync(this.dataDir, { recursive: true, force: true });
  }
}
