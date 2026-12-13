import { bestEffortLogger, redactQuery } from "./observability/requestLogger";
import Fastify, { type FastifyError, type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import fastifyCookie from "@fastify/cookie";
import fastifyStatic from "@fastify/static";
import fastifyRateLimit from "@fastify/rate-limit";
import { ZodError } from "zod";
import path from "node:path";
import fs from "node:fs";
import { resolveWebDir } from "./util/paths";
import { fuzzyRewriteUrl } from "./transport/fuzzyUrl";
import type { Container } from "./composition/container";
import { adminRoutes } from "./transport/adminRoutes";
import { ProxyController, proxyReplay } from "./transport/proxyController";
import { ResponsesController } from "./transport/responsesController";
import { GoogleController } from "./transport/googleController";
import { MediaController } from "./transport/mediaController";
import { toolDiscoveryRoutes } from "./transport/toolDiscoveryRoutes";

const MAX_BODY_BYTES = 25 * 1024 * 1024; // 25 MB (allow image payloads)
/** Ceiling on how long a client may take to deliver one complete request.
 * Fastify's default is 0 (unbounded), which lets a trickled body hold its
 * buffer forever. It bounds the REQUEST only: long responses are unaffected. */
const REQUEST_TIMEOUT_MS = 5 * 60 * 1000;

/** Fastify's default request log fields, with every credential query value
 * (the Google `?key=`, ARCH §8.2) masked before the URL is logged. */
export function serializeRequest(req: FastifyRequest): Record<string, unknown> {
  const [path, query] = splitUrl(req.url);
  return {
    method: req.method,
    url: query === null ? path : `${path}?${redactQuery(query) ?? ""}`,
    version: req.headers?.["accept-version"],
    host: req.host,
    remoteAddress: req.ip,
    remotePort: req.socket?.remotePort,
  };
}

/** A URL's path and its raw query (null without a `?`). */
function splitUrl(url: string): [string, string | null] {
  const at = url.indexOf("?");
  return at < 0 ? [url, null] : [url.slice(0, at), url.slice(at + 1)];
}

export async function buildApp(c: Container): Promise<FastifyInstance> {
  const cfg = c.config;
  const app = Fastify({
    bodyLimit: MAX_BODY_BYTES,
    requestTimeout: REQUEST_TIMEOUT_MS,
    // Honour X-Forwarded-* only as far as the operator declared (TRUST_PROXY).
    // Trusting unconditionally would let a directly exposed instance rotate
    // its rate-limit key with a spoofed X-Forwarded-For. Fastify 5.12 does
    // not support numeric values: translate hop counts to its callback API.
    trustProxy: typeof cfg.trustProxy === "number"
      ? (_address: string, hop: number) => hop < (cfg.trustProxy as number)
      : cfg.trustProxy,
    logger: { level: cfg.isProduction ? "info" : "debug", serializers: { req: serializeRequest } },
    // Fuzzy endpoint adapter: forgive doubled slashes, a missing /v1, or a
    // bare base URL by rewriting onto the canonical route before routing.
    rewriteUrl(req) {
      return fuzzyRewriteUrl(req.method, req.url, req.headers);
    },
  });

  // Keep admitted handlers leased even if a client disconnects during an
  // asynchronous password/KDF or model operation. Raw close alone is too early.
  app.addHook("onRoute", route => {
    if (route.url === "/admin/api/backup/restore") return;
    const handler = route.handler;
    route.handler = async function (req, reply) {
      const release = c.requestGate?.acquire();
      try { return await handler.call(this, req, reply); }
      finally { release?.(); }
    };
  });
  // Admission is locked synchronously before restore's asynchronous KDF.
  // Detached response/model jobs acquire an additional lease until they settle.
  app.addHook("onRequest", async (req, reply) => {
    if (req.url.split("?")[0] === "/admin/api/backup/restore") return;
    const release = c.requestGate?.acquire();
    if (release) { reply.raw.once("finish", release); reply.raw.once("close", release); }
  });
  await app.register(fastifyCookie, { secret: cfg.sessionSecret });
  await app.register(fastifyRateLimit, { global: false, max: 100, timeWindow: "1 minute" });

  app.setErrorHandler((err: FastifyError, req: FastifyRequest, reply: FastifyReply) => {
    if (err instanceof ZodError) {
      return reply.code(400).send({ error: err.issues.map((i) => i.message).join("; ") });
    }
    const msg = err.message || "";
    if (/UNIQUE constraint failed/i.test(msg)) {
      return reply.code(409).send({ error: "resource already exists (unique constraint)" });
    }
    if (/FOREIGN KEY constraint failed/i.test(msg)) {
      return reply.code(409).send({ error: "referenced resource is in use or missing" });
    }
    req.log.error({ err }, "unhandled error");
    const status = typeof err.statusCode === "number" ? err.statusCode : 500;
    return reply.code(status).send({ error: status >= 500 ? "internal server error" : msg });
  });

  // `build` is the git SHA baked in at image build time (GIT_SHA build arg),
  // so a deployment can be checked against the repo: without it there is no
  // way to tell whether a fix is actually running.
  app.get("/healthz", async () => ({ status: "ok", build: process.env.GIT_SHA || "dev" }));
  app.addHook("onListen", async () => {
    c.responsePruner.start(result => {
      if (result.deferred) app.log.warn({ reason: result.deferred, scanned: result.scanned, batches: result.batches }, "response retention deferred");
      if (result.responses || result.conversations) app.log.info({ responses: result.responses, conversations: result.conversations,
        scanned: result.scanned, batches: result.batches }, "response retention completed");
    }, error => app.log.warn({ err: error }, "response retention deferred"));
  });
  app.addHook("onClose", async () => { c.responsePruner.close(); c.statsCache.close(); });

  // Speech-to-text and image-edit passthroughs preserve multipart file parts;
  // buffer them raw (Fastify has no default parser for this content type).
  app.addContentTypeParser("multipart/form-data", { parseAs: "buffer" }, (_req, body, done) => done(null, body));

  const proxyDeps = {
    logMaxChars: () => c.settings.logPayloadMaxChars(),
    services: c.services,
    factory: c.factory,
    tokens: c.tokens,
    catalog: c.catalog,
    transport: c.transport,
    logger: bestEffortLogger(c.requestLogger),
    requestGate: c.requestGate,
    videoSigningKey: cfg.sessionSecret,
    // One keyring per process: the container's, shared with the catalog's
    // producer keys. A hand-assembled container without one gets its own.
    replay: c.replay ?? proxyReplay(cfg.masterKey),
    usage: c.usageMeter,
    activeRequests: c.activeRequests,
    streamCommitGraceMs: cfg.streamCommitGraceMs,
    streamPingIntervalMs: cfg.streamPingIntervalMs,
    jsonCommitGraceMs: cfg.jsonCommitGraceMs,
  };
  const responses = new ResponsesController(proxyDeps, c.responses, c.hostedTools);
  responses.register(app);
  new ProxyController(proxyDeps, responses, [new GoogleController(proxyDeps)]).register(app);
  new MediaController({ ...proxyDeps, providers: c.providers }).register(app);

  await app.register(scoped => toolDiscoveryRoutes(scoped, {
    services: c.services, tools: c.hostedTools, tokens: c.tokens, cursorKey: cfg.sessionSecret,
  }));

  await app.register((scoped) => adminRoutes(scoped, c), { prefix: "/admin/api" });

  app.addHook("onSend", async (req, reply, payload) => {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("X-Frame-Options", "DENY");
    reply.header("Referrer-Policy", "same-origin");
    if (req.method === "GET" && !req.url.startsWith("/v1") && !req.url.startsWith("/admin/api")) {
      reply.header("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; object-src 'none'");
    }
    return payload;
  });
  await registerWebDashboard(app);

  return app;
}

/** Serve the built SPA (if present) with client-side-routing fallback. */
async function registerWebDashboard(app: FastifyInstance): Promise<void> {
  const webDir = resolveWebDir();
  if (!webDir) {
    app.log.warn("web dashboard build not found; UI will not be served (dev uses the Vite server)");
    return;
  }
  await app.register(fastifyStatic, { root: webDir, wildcard: false });

  const indexHtml = path.join(webDir, "index.html");
  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith("/v1") || req.url.startsWith("/admin/api") || req.url.startsWith("/healthz")) {
      return reply.code(404).send({ error: "not found" });
    }
    if (req.method !== "GET" || !fs.existsSync(indexHtml)) {
      return reply.code(404).send({ error: "not found" });
    }
    return reply.type("text/html").send(fs.readFileSync(indexHtml));
  });
}
