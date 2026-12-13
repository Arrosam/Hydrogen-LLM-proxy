/**
 * Authentication is decided BEFORE the request body is read or parsed.
 *
 * Black-box regression suite: an unauthenticated caller must never be able to
 * make the server buffer or parse a body. The observable proof is the status
 * code ordering -- a caller without credentials who sends garbage gets the
 * auth answer (401/403), never the parser's answer (400/413) -- and, over a
 * real loopback socket, that the auth answer arrives while the announced body
 * has still not been sent at all.
 *
 * Only a temporary database and synthetic secrets are used; the only sockets
 * opened are to this process's own loopback listener.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import type { FastifyInstance } from "fastify";

/** Every literal the suite relies on, named once. */
const T = {
  tmpPrefix: "hydrogen-auth-before-body-",
  env: {
    nodeEnv: "test",
    sessionSecret: "auth-before-body-session-secret-0123456789",
  },
  admin: { username: "admin", password: "auth-before-body-admin-pass" },
  manager: { username: "mgr", password: "auth-before-body-manager-pass", role: "manager" as const },
  sessionCookie: "hydrogen_session",
  forgedSession: "not-a-real-session-token",
  tokenName: "auth-before-body-client",
  invalidApiKey: "sk-synthetic-key-that-was-never-issued",
  jsonContentType: "application/json",
  invalidJson: '{"this is": not json',
  loopback: "127.0.0.1",
  /** The global body limit the product documents (25 MiB). */
  globalBodyLimitBytes: 25 * 1024 * 1024,
  /** Smallest overshoot of the limit (BVA: limit + 1). */
  overLimitBy: 1,
  padChar: "a",
  /** How long an auth answer may take when no body byte is ever sent. */
  noBodyAnswerTimeoutMs: 3_000,
  status: { ok: 200, badRequest: 400, unauthorized: 401, forbidden: 403, tooLarge: 413 },
  routes: {
    login: "/admin/api/login",
    restore: "/admin/api/backup/restore",
    providers: "/admin/api/providers",
    changePassword: "/admin/api/change-password",
    healthz: "/healthz",
    chat: "/v1/chat/completions",
    messages: "/v1/messages",
    responses: "/v1/responses",
  },
} as const;

const ADMIN_ROUTES = [T.routes.restore, T.routes.providers, T.routes.changePassword] as const;
const PUBLIC_API_ROUTES = [T.routes.chat, T.routes.messages, T.routes.responses] as const;

let app: FastifyInstance;
let sqlite: { close: () => void };
let dataDir: string;
let adminCookie: string;
let managerCookie: string;
let apiKey: string;
let port: number;

async function login(username: string, password: string): Promise<string> {
  const res = await app.inject({ method: "POST", url: T.routes.login, payload: { username, password } });
  expect(res.statusCode).toBe(T.status.ok);
  const session = res.cookies.find((c) => c.name === T.sessionCookie);
  expect(session).toBeTruthy();
  return `${session!.name}=${session!.value}`;
}

/** POST a raw string body declared as JSON, with optional credentials. */
const postRaw = (url: string, body: string, headers: Record<string, string> = {}) =>
  app.inject({ method: "POST", url, payload: body, headers: { "content-type": T.jsonContentType, ...headers } });

const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
const session = (cookie: string) => ({ cookie });

/** A syntactically valid JSON restore body whose size is limit + overshoot. */
function oversizedJsonBody(): string {
  const envelope = (pad: string) => JSON.stringify({ passphrase: T.admin.password, backup: { pad } });
  const padLength = T.globalBodyLimitBytes + T.overLimitBy - Buffer.byteLength(envelope(""));
  const body = envelope(T.padChar.repeat(padLength));
  expect(Buffer.byteLength(body)).toBe(T.globalBodyLimitBytes + T.overLimitBy);
  return body;
}

/**
 * Announce a JSON body of `announcedBytes` over a real socket but never send a
 * single body byte. Resolves with the status code if the server answers from
 * the headers alone; rejects on timeout if it waits for the body.
 */
function statusWithoutSendingBody(url: string, announcedBytes: number, headers: Record<string, string> = {}): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const req = http.request({
      host: T.loopback,
      port,
      path: url,
      method: "POST",
      headers: { "content-type": T.jsonContentType, "content-length": String(announcedBytes), ...headers },
    });
    const timer = setTimeout(() => {
      req.destroy();
      reject(new Error(`no answer within ${T.noBodyAnswerTimeoutMs} ms: the server is waiting for the request body`));
    }, T.noBodyAnswerTimeoutMs);
    req.once("response", (res) => {
      clearTimeout(timer);
      res.resume();
      req.destroy();
      resolve(res.statusCode ?? 0);
    });
    req.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.flushHeaders();
  });
}

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), T.tmpPrefix));
  vi.stubEnv("NODE_ENV", T.env.nodeEnv);
  vi.stubEnv("DATA_DIR", dataDir);
  vi.stubEnv("ADMIN_PASSWORD", T.admin.password);
  vi.stubEnv("SESSION_SECRET", T.env.sessionSecret);

  const { boot } = await import("../src/composition/container");
  const { buildApp } = await import("../src/app");
  const c = await boot();
  await c.users.create({ username: T.manager.username, password: T.manager.password, role: T.manager.role, enabled: true });
  apiKey = c.tokens.create({ name: T.tokenName }).secret;
  sqlite = c.sqlite;

  app = await buildApp(c);
  await app.listen({ host: T.loopback, port: 0 });
  port = (app.server.address() as AddressInfo).port;
  adminCookie = await login(T.admin.username, T.admin.password);
  managerCookie = await login(T.manager.username, T.manager.password);
});

afterAll(async () => {
  await app?.close();
  sqlite?.close();
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

// Technique: Equivalence Partitioning -- credential partition "none" crossed
// with body partition "unparseable"; one representative per guarded route.
describe("admin API: unauthenticated callers get 401 before the body is parsed", () => {
  it.each(ADMIN_ROUTES)("POST %s with invalid JSON and no session answers 401, not 400", async (url) => {
    const res = await postRaw(url, T.invalidJson);
    expect(res.statusCode).toBe(T.status.unauthorized);
  });

  // Error guessing: a present-but-forged cookie is the same partition as none.
  it.each(ADMIN_ROUTES)("POST %s with invalid JSON and a forged session cookie answers 401", async (url) => {
    const res = await postRaw(url, T.invalidJson, session(`${T.sessionCookie}=${T.forgedSession}`));
    expect(res.statusCode).toBe(T.status.unauthorized);
  });
});

// Technique: Boundary Value Analysis on the 25 MiB global limit (limit + 1).
describe("admin API: body size limits never answer before authentication", () => {
  it("unauthenticated restore one byte over the 25 MiB global limit answers 401, not 413 or 400", async () => {
    const res = await postRaw(T.routes.restore, oversizedJsonBody());
    expect(res.statusCode).toBe(T.status.unauthorized);
  });

  it("an admin's over-25-MiB restore body is not rejected as too large (raised restore limit still applies)", async () => {
    const res = await postRaw(T.routes.restore, oversizedJsonBody(), session(adminCookie));
    expect(res.statusCode).not.toBe(T.status.tooLarge);
    expect(res.statusCode).not.toBe(T.status.unauthorized);
    expect(res.statusCode).not.toBe(T.status.forbidden);
  });
});

// Technique: Decision Table -- restore with an unparseable body.
//   session | role    | expected
//   none    | -       | 401 (covered above)
//   valid   | manager | 403 (role check precedes parsing)
//   valid   | admin   | 400 (auth passed, parser rejects: control)
describe("admin API: role check on restore precedes body parsing", () => {
  it("manager POST restore with invalid JSON answers 403, not 400", async () => {
    const res = await postRaw(T.routes.restore, T.invalidJson, session(managerCookie));
    expect(res.statusCode).toBe(T.status.forbidden);
  });

  it("admin POST restore with invalid JSON answers 400 (control: auth passed, body rejected)", async () => {
    const res = await postRaw(T.routes.restore, T.invalidJson, session(adminCookie));
    expect(res.statusCode).toBe(T.status.badRequest);
  });
});

// Technique: Decision Table -- API key {absent, invalid, valid} x invalid JSON,
// repeated for each public wire format.
describe("public API: API key is checked before the body is parsed", () => {
  it.each(PUBLIC_API_ROUTES)("POST %s with no API key and invalid JSON answers 401", async (url) => {
    const res = await postRaw(url, T.invalidJson);
    expect(res.statusCode).toBe(T.status.unauthorized);
  });

  it.each(PUBLIC_API_ROUTES)("POST %s with an invalid API key and invalid JSON answers 401", async (url) => {
    const res = await postRaw(url, T.invalidJson, bearer(T.invalidApiKey));
    expect(res.statusCode).toBe(T.status.unauthorized);
  });

  it.each(PUBLIC_API_ROUTES)("POST %s with a valid API key and invalid JSON answers 400 (control)", async (url) => {
    const res = await postRaw(url, T.invalidJson, bearer(apiKey));
    expect(res.statusCode).toBe(T.status.badRequest);
  });
});

// Technique: State Transition -- request lifecycle headers-received ->
// (auth decision) -> body-read. A rejected caller must be answered in the
// headers-received state; the body-read state is never entered, so the answer
// arrives although no body byte is ever written to the socket.
describe("real socket: the auth answer does not wait for the request body", () => {
  it("unauthenticated restore is answered 401 while the announced over-limit body is still unsent", async () => {
    const status = await statusWithoutSendingBody(T.routes.restore, T.globalBodyLimitBytes + T.overLimitBy);
    expect(status).toBe(T.status.unauthorized);
  });

  it("manager restore is answered 403 while the announced body is still unsent", async () => {
    const status = await statusWithoutSendingBody(T.routes.restore, Buffer.byteLength(T.invalidJson), session(managerCookie));
    expect(status).toBe(T.status.forbidden);
  });

  it.each(PUBLIC_API_ROUTES)("POST %s without an API key is answered 401 while the announced body is still unsent", async (url) => {
    const status = await statusWithoutSendingBody(url, Buffer.byteLength(T.invalidJson));
    expect(status).toBe(T.status.unauthorized);
  });
});

// Technique: Equivalence Partitioning -- routes that are public by design must
// keep parsing their body / answering without credentials.
describe("unauthenticated routes still work", () => {
  it("POST login with bad credentials answers 401 from the handler, with a parsed body", async () => {
    const res = await app.inject({
      method: "POST",
      url: T.routes.login,
      payload: { username: T.admin.username, password: T.manager.password },
    });
    expect(res.statusCode).toBe(T.status.unauthorized);
  });

  it("POST login with invalid JSON answers 400 (the body of a public route is still parsed)", async () => {
    const res = await postRaw(T.routes.login, T.invalidJson);
    expect(res.statusCode).toBe(T.status.badRequest);
  });

  it("GET /healthz answers 200", async () => {
    const res = await app.inject({ method: "GET", url: T.routes.healthz });
    expect(res.statusCode).toBe(T.status.ok);
  });
});

// Technique: Boundary Value Analysis -- 0 means "no timeout" and is the one
// forbidden value; the timeout must be finite and strictly positive.
describe("server request timeout", () => {
  it("app.server.requestTimeout is a positive finite number", () => {
    const { requestTimeout } = app.server;
    expect(Number.isFinite(requestTimeout)).toBe(true);
    expect(requestTimeout).toBeGreaterThan(0);
  });
});
