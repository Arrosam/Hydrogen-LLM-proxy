import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";
import type { Family } from "./bodies";

/**
 * The real Fastify app in front of one real HTTP mock provider that speaks all
 * three upstream dialects (the path selects the dialect). Every request body
 * that reaches the provider is captured verbatim, so tests assert on the
 * OUTBOUND upstream request, not on a renderer in isolation.
 */
export const HARNESS = Object.freeze({
  UPSTREAM_MODEL: "up",
  MODEL: "m-forward-envelope",
  ANSWER: "Upstream answer text.",
  TIMEOUT_MS: 10_000,
  ROUTE: Object.freeze({ anthropic: "/v1/messages", openai_completion: "/v1/chat/completions", openai_responses: "/v1/responses" } as Record<Family, string>),
  PREFIX: Object.freeze({ anthropic: "anthropic", openai_completion: "chat", openai_responses: "responses" } as Record<Family, string>),
  SERVICE: Object.freeze({ anthropic: "to-anthropic", openai_completion: "to-chat", openai_responses: "to-responses" } as Record<Family, string>),
  /** An Anthropic provider whose replay policy drops foreign thinking, as the
   * D1 preset does for api.anthropic.com (ARCH 4.3, 4.4). Same mock provider. */
  DROP: Object.freeze({ SERVICE: "to-anthropic-drop", PROVIDER: "p-anthropic-drop", FAMILY: "anthropic" as Family, POLICY: Object.freeze({ foreignThinking: "drop" }) }),
  ENV: Object.freeze({ NODE_ENV: "test", ALLOW_PRIVATE_UPSTREAMS: "1", LOG_PAYLOAD_MAX_CHARS: "0", ADMIN_PASSWORD: "t0-admin-password", SESSION_SECRET: "t0-session-secret-synthetic" }),
});

export interface Captured { url: string; raw: string; body: Record<string, unknown> }
export interface Sent { status: number; payload: string; upstream: Captured[] }

const sse = (event: string, data: Record<string, unknown>) => `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`;
const chunk = (d: Record<string, unknown>) => `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", created: 1, model: HARNESS.UPSTREAM_MODEL, ...d })}\n\n`;
const message = { type: "message", id: "msg_up", status: "completed", role: "assistant", content: [{ type: "output_text", text: HARNESS.ANSWER, annotations: [] }] };
const responsesJson = { id: "resp_up", object: "response", created_at: 1, status: "completed", model: HARNESS.UPSTREAM_MODEL, output: [message], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };

const ANSWERS: Record<Family, { json: () => unknown; stream: () => string }> = {
  anthropic: {
    json: () => ({ id: "msg_up", type: "message", role: "assistant", model: HARNESS.UPSTREAM_MODEL, content: [{ type: "text", text: HARNESS.ANSWER }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }),
    stream: () => sse("message_start", { message: { id: "msg_up", model: HARNESS.UPSTREAM_MODEL, usage: { input_tokens: 1, output_tokens: 0 } } })
      + sse("content_block_start", { index: 0, content_block: { type: "text", text: "" } })
      + sse("content_block_delta", { index: 0, delta: { type: "text_delta", text: HARNESS.ANSWER } })
      + sse("content_block_stop", { index: 0 })
      + sse("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } })
      + sse("message_stop", {}),
  },
  openai_completion: {
    json: () => ({ id: "c1", object: "chat.completion", created: 1, model: HARNESS.UPSTREAM_MODEL, choices: [{ index: 0, message: { role: "assistant", content: HARNESS.ANSWER }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }),
    stream: () => chunk({ choices: [{ index: 0, delta: { role: "assistant", content: HARNESS.ANSWER }, finish_reason: null }] })
      + chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })
      + "data: [DONE]\n\n",
  },
  openai_responses: {
    json: () => responsesJson,
    stream: () => sse("response.created", { response: { id: "resp_up", model: HARNESS.UPSTREAM_MODEL, created_at: 1 } })
      + sse("response.output_item.added", { output_index: 0, item: { ...message, status: "in_progress", content: [] } })
      + sse("response.output_text.delta", { item_id: "msg_up", output_index: 0, content_index: 0, delta: HARNESS.ANSWER })
      + sse("response.output_item.done", { output_index: 0, item: message })
      + sse("response.completed", { response: responsesJson }),
  },
};

function familyOf(url: string): Family {
  return (Object.keys(HARNESS.PREFIX) as Family[]).find((f) => url.startsWith(`/${HARNESS.PREFIX[f]}/`)) ?? "openai_completion";
}

async function startProvider(captured: Captured[]): Promise<{ port: number; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on("data", (c: Buffer) => parts.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(parts).toString("utf8");
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(raw) as Record<string, unknown>; } catch { /* captured raw anyway */ }
      captured.push({ url: req.url ?? "", raw, body });
      const answer = ANSWERS[familyOf(req.url ?? "")];
      if (body.stream === true) res.writeHead(200, { "content-type": "text/event-stream" }).end(answer.stream());
      else res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer.json()));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return { port: (server.address() as AddressInfo).port, close: () => new Promise((r) => server.close(() => r())) };
}

export interface Harness {
  app: FastifyInstance;
  /** Every upstream body captured since the harness started (T0-4 scan). */
  all: Captured[];
  inject: (method: "POST" | "GET", url: string, payload?: unknown, authorized?: boolean) => Promise<Sent>;
  send: (ingress: Family, egress: Family, body: Record<string, unknown>, opts?: { stream?: boolean; authorized?: boolean }) => Promise<Sent>;
  /** Like send, addressed to a named service (e.g. HARNESS.DROP.SERVICE). */
  sendTo: (ingress: Family, service: string, body: Record<string, unknown>) => Promise<Sent>;
  close: () => Promise<void>;
}

export async function startHarness(families: readonly Family[]): Promise<Harness> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hydrogen-t0-"));
  Object.assign(process.env, HARNESS.ENV, { DATA_DIR: dataDir });
  const all: Captured[] = [];
  const provider = await startProvider(all);
  const { boot } = await import("../../../src/composition/container");
  const { buildApp } = await import("../../../src/app");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const c: any = await boot();
  const model = c.models.create({ name: HARNESS.MODEL });
  for (const f of families) {
    const p = c.providers.create({ name: `p-${f}`, type: f, baseUrl: `http://127.0.0.1:${provider.port}/${HARNESS.PREFIX[f]}/v1`, apiKey: "synthetic-upstream-key" });
    c.mappings.create({ modelId: model.id, providerId: p.id, upstreamModel: HARNESS.UPSTREAM_MODEL });
    c.services.create({ name: HARNESS.SERVICE[f], definition: { timeoutMs: HARNESS.TIMEOUT_MS, steps: [{ model: HARNESS.MODEL, provider: `p-${f}` }] } });
  }
  const drop = HARNESS.DROP;
  const dropProvider = c.providers.create({ name: drop.PROVIDER, type: drop.FAMILY, baseUrl: `http://127.0.0.1:${provider.port}/${HARNESS.PREFIX[drop.FAMILY]}/v1`, apiKey: "synthetic-upstream-key", replayPolicy: drop.POLICY });
  c.mappings.create({ modelId: model.id, providerId: dropProvider.id, upstreamModel: HARNESS.UPSTREAM_MODEL });
  c.services.create({ name: drop.SERVICE, definition: { timeoutMs: HARNESS.TIMEOUT_MS, steps: [{ model: HARNESS.MODEL, provider: drop.PROVIDER }] } });
  const secret: string = c.tokens.create({ name: "t0" }).secret;
  const app: FastifyInstance = await buildApp(c);
  const inject: Harness["inject"] = async (method, url, payload, authorized = true) => {
    const from = all.length;
    const r = await app.inject({ method, url, ...(payload === undefined ? {} : { payload: payload as object }), headers: authorized ? { authorization: `Bearer ${secret}` } : {} });
    return { status: r.statusCode, payload: r.payload, upstream: all.slice(from) };
  };
  return {
    app, all, inject,
    send: (ingress, egress, body, opts = {}) => inject("POST", HARNESS.ROUTE[ingress], { ...body, model: HARNESS.SERVICE[egress], stream: opts.stream ?? false }, opts.authorized ?? true),
    sendTo: (ingress, service, body) => inject("POST", HARNESS.ROUTE[ingress], { ...body, model: service, stream: false }),
    close: async () => { await app.close(); await provider.close(); c.sqlite.close(); fs.rmSync(dataDir, { recursive: true, force: true }); },
  };
}
