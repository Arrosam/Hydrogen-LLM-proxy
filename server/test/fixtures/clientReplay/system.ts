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
  ENV: Object.freeze({ NODE_ENV: "test", ALLOW_PRIVATE_UPSTREAMS: "1", LOG_PAYLOAD_MAX_CHARS: "0",
    ADMIN_PASSWORD: "t8-system-admin-password", SESSION_SECRET: "t8-system-session-secret-synthetic" }),
  TMP_PREFIX: "hydrogen-t8-system-",
  PROVIDER_KEY: "synthetic-t8-upstream-key",
  MODEL: "t8-model",
  TIMEOUT_MS: 10_000,
  FAIL_STATUS: 503,
  FAIL_BODY: Object.freeze({ error: { type: "overloaded_error", message: "synthetic fake upstream failure" } }),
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

export interface Captured { tag: string; url: string; body: Json }
export interface HttpTurn { status: number; payload: string; received: Received; upstream: Captured[] }

/** One provider row of the fake: its tag (URL prefix) and protocol. */
interface Row { tag: string; family: Family }

export class SystemReplay {
  /** Producer key of each row tag, as the catalog derives it. */
  readonly producerKeys = new Map<string, string>();
  /**
   * @param captured bodies of every upstream request since start
   * @param failing tags whose requests fail with SYSTEM.FAIL_STATUS
   */
  private constructor(readonly captured: Captured[], readonly failing: Set<string>, private readonly app: FastifyInstance,
    private readonly server: http.Server, private readonly c: any, private readonly dataDir: string,
    private readonly secret: string, readonly token: SealedFor) {}

  get keyring(): ReplayKeyring { return this.c.replay.keyring; }

  static async start(): Promise<SystemReplay> {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), SYSTEM.TMP_PREFIX));
    Object.assign(process.env, SYSTEM.ENV, { DATA_DIR: dataDir });
    const captured: Captured[] = [];
    const failing = new Set<string>();
    const rows = new Map<string, Row>();
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const url = req.url ?? "";
        const tag = url.split("/")[1] ?? "";
        const row = rows.get(tag);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Json;
        captured.push({ tag, url, body });
        if (!row || failing.has(tag)) {
          res.writeHead(SYSTEM.FAIL_STATUS, { "content-type": "application/json" }).end(JSON.stringify(SYSTEM.FAIL_BODY));
          return;
        }
        const wire = UPSTREAMS[row.family];
        const answer = wire.response(TURN_BY_HISTORY[Math.min(wire.generations(body).length, TURN_BY_HISTORY.length - 1)]!);
        const stream = body.stream === true || url.includes(SYSTEM.GOOGLE_STREAM);
        if (stream) res.writeHead(200, { "content-type": "text/event-stream" }).end(wire.sse(answer));
        else res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
      });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const { boot } = await import("../../../src/composition/container");
    const { buildApp } = await import("../../../src/app");
    const c: any = await boot();
    const created = c.tokens.create({ name: "t8-system" });
    const app: FastifyInstance = await buildApp(c);
    const h = new SystemReplay(captured, failing, app, server, c, dataDir, created.secret, created.token);
    const model = c.models.create({ name: SYSTEM.MODEL });
    const addRow = (tag: string, family: Family): string => {
      rows.set(tag, { tag, family });
      const baseUrl = `${origin}/${tag}${SYSTEM.BASE[family]}`;
      const provider = c.providers.create({ name: `p-${tag}`, type: family, baseUrl, apiKey: SYSTEM.PROVIDER_KEY });
      c.mappings.create({ modelId: model.id, providerId: provider.id, upstreamModel: UPSTREAMS[family].model });
      h.producerKeys.set(tag, h.keyring.producerKey(provider.id, baseUrl));
      return `p-${tag}`;
    };
    const service = (name: string, providers: string[]) => c.services.create({ name, definition: { timeoutMs: SYSTEM.TIMEOUT_MS,
      steps: providers.map(provider => ({ model: SYSTEM.MODEL, provider, retry: { maxAttempts: 1 } })) } });
    for (const family of Object.keys(SYSTEM.PREFIX) as Family[]) service(SystemReplay.serviceOf(family), [addRow(SYSTEM.PREFIX[family], family)]);
    const [x, y] = [addRow(SYSTEM.FALLBACK.X, "anthropic"), addRow(SYSTEM.FALLBACK.Y, "anthropic")];
    service(SystemReplay.fallbackService("XY"), [x, y]);
    service(SystemReplay.fallbackService("YX"), [y, x]);
    return h;
  }

  /** The service whose single step targets the upstream protocol `family`. */
  static serviceOf(family: Family): string { return `t8-${SYSTEM.PREFIX[family]}`; }
  /** A two-step Anthropic service: "XY" tries X first, "YX" tries Y first. */
  static fallbackService(order: "XY" | "YX"): string { return `t8-fallback-${order.toLowerCase()}`; }

  /** POST one client request through the public route of `client`. */
  async send(client: Family, service: string, body: Json, stream = false): Promise<HttpTurn> {
    const from = this.captured.length;
    const google = client === "google_generative_ai";
    const url = google ? SYSTEM.GOOGLE_ROUTE(service, stream) : SYSTEM.CLIENT_ROUTE[client]!;
    const payload = google ? body : { ...body, model: service, ...(stream ? { stream: true } : {}) };
    const r = await this.app.inject({ method: "POST", url, payload, headers: { authorization: `Bearer ${this.secret}` } });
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

  async close(): Promise<void> {
    await this.app.close();
    await new Promise<void>(resolve => this.server.close(() => resolve()));
    this.c.sqlite.close();
    fs.rmSync(this.dataDir, { recursive: true, force: true });
  }
}
