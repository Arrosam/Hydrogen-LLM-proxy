/**
 * Fake Gemini API upstream for T5 (ARCH §5.4, §8): serves
 * `:generateContent`, `:streamGenerateContent?alt=sse`, `:countTokens` and
 * `GET /models` on a local port, records every request (path, headers, body)
 * and answers from a scripted queue. Never contacts a live provider.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { UPSTREAMS } from "./rewrite/upstreams";

type Json = Record<string, any>;

export const FAKE_GOOGLE = Object.freeze({
  HOST: "127.0.0.1",
  API_KEY_HEADER: "x-goog-api-key",
  SSE_CONTENT_TYPE: "text/event-stream",
  JSON_CONTENT_TYPE: "application/json",
  MODELS_PATH: /\/models(\?|$)/,
  ACTION: /\/models\/([^/:]+):(generateContent|streamGenerateContent|countTokens)/,
});

export interface RecordedRequest { method: string; url: string; headers: IncomingMessage["headers"]; body: Json | null }

/** A scripted reply: a Gemini response body, an error body with a status, or raw SSE text. */
export type Reply = { body: Json } | { status: number; body: Json } | { sse: string };

export class FakeGoogle {
  readonly requests: RecordedRequest[] = [];
  private readonly queue: Reply[] = [];
  private server?: Server;

  /** Queue replies in order; when empty, the scripted first turn answers. */
  reply(...replies: Reply[]): this {
    this.queue.push(...replies);
    return this;
  }

  async start(): Promise<string> {
    this.server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const raw = Buffer.concat(chunks).toString("utf8");
      this.requests.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: raw ? JSON.parse(raw) : null });
      const action = FAKE_GOOGLE.ACTION.exec(req.url ?? "");
      if (req.method === "GET" && FAKE_GOOGLE.MODELS_PATH.test(req.url ?? "")) {
        res.setHeader("content-type", FAKE_GOOGLE.JSON_CONTENT_TYPE);
        res.end(JSON.stringify({ models: [{ name: `models/${UPSTREAMS.google_generative_ai.model}`, supportedGenerationMethods: ["generateContent", "countTokens"] }] }));
        return;
      }
      if (action?.[2] === "countTokens") {
        res.setHeader("content-type", FAKE_GOOGLE.JSON_CONTENT_TYPE);
        res.end(JSON.stringify({ totalTokens: 42 }));
        return;
      }
      const next = this.queue.shift() ?? { body: UPSTREAMS.google_generative_ai.response(1) };
      if ("status" in next) {
        res.statusCode = next.status;
        res.setHeader("content-type", FAKE_GOOGLE.JSON_CONTENT_TYPE);
        res.end(JSON.stringify(next.body));
      } else if ("sse" in next || action?.[2] === "streamGenerateContent") {
        res.setHeader("content-type", FAKE_GOOGLE.SSE_CONTENT_TYPE);
        res.end("sse" in next ? next.sse : UPSTREAMS.google_generative_ai.sse(next.body));
      } else {
        res.setHeader("content-type", FAKE_GOOGLE.JSON_CONTENT_TYPE);
        res.end(JSON.stringify(next.body));
      }
    });
    await new Promise<void>(resolve => this.server!.listen(0, FAKE_GOOGLE.HOST, resolve));
    return `http://${FAKE_GOOGLE.HOST}:${(this.server!.address() as AddressInfo).port}/v1beta`;
  }

  async stop(): Promise<void> {
    await new Promise<void>(resolve => this.server ? this.server.close(() => resolve()) : resolve());
  }
}
