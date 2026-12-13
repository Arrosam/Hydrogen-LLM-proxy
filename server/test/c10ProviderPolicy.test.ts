/**
 * Card C10 probes (ARCH §3, §4.4, §5.4, §8.2, §9.2): Google endpoint URLs, auth
 * header and discovery; catalog producer/policy/urls; D1 presets at creation
 * and in the one-time migration; request-log credential redaction.
 * Synthetic keys and temporary databases only; no live provider is called.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type BetterSqlite3 from "better-sqlite3";
import type { FastifyInstance } from "fastify";
import { openDatabase, type DB } from "../src/db";
import { buildHeaders, chatUrl, chatUrls, modelsUrl, servesOpenAiMedia, type UpstreamProvider } from "../src/core/upstream/endpoints";
import { discoverModels, type ModelListTransport } from "../src/catalog/modelDiscovery";
import { applyReplayPresets, REPLAY_PRESETS_MIGRATION } from "../src/persistence/migrations/replayPresets";
import { ProviderRepo } from "../src/persistence/providerRepo";
import { ModelRepo } from "../src/persistence/modelRepo";
import { MappingRepo } from "../src/persistence/mappingRepo";
import { Catalog } from "../src/catalog/catalog";
import { ReplayKeyring } from "../src/security/replayKeys";
import { RequestLogger, redactQuery } from "../src/observability/requestLogger";
import type { LogInsert, RequestLogRepo } from "../src/persistence/requestLogRepo";

const MASTER = Buffer.alloc(32, 0x11);
const SECRET = "synthetic-google-key-XYZ";
const GOOGLE_BASE = "https://generativelanguage.googleapis.com/v1beta";
const google = (over: Partial<UpstreamProvider> = {}): UpstreamProvider =>
  ({ type: "google_generative_ai", baseUrl: GOOGLE_BASE, apiKey: SECRET, ...over });

describe("Google upstream endpoints (ARCH §5.4)", () => {
  it("builds per-model buffered and SSE stream URLs with the model id encoded", () => {
    expect(chatUrls(google(), "gemini-3-pro")).toEqual({
      buffered: `${GOOGLE_BASE}/models/gemini-3-pro:generateContent`,
      stream: `${GOOGLE_BASE}/models/gemini-3-pro:streamGenerateContent?alt=sse`,
    });
    expect(chatUrls(google({ baseUrl: `${GOOGLE_BASE}/` }), "a/b c").buffered)
      .toBe(`${GOOGLE_BASE}/models/a%2Fb%20c:generateContent`);
  });

  it("keeps one URL for both modes on the other families, and chatUrl refuses Google", () => {
    const chat: UpstreamProvider = { type: "openai_completion", baseUrl: "https://x.example/v1", apiKey: null };
    expect(chatUrls(chat, "m")).toEqual({ buffered: chatUrl(chat), stream: chatUrl(chat) });
    expect(() => chatUrl(google())).toThrow();
  });

  it("authenticates with x-goog-api-key only, never a Bearer header or ?key=", () => {
    const headers = buildHeaders(google({ extraHeaders: { "X-Goog-Api-Key": "injected" } }));
    expect(headers["x-goog-api-key"]).toBe(SECRET);
    expect(headers.authorization).toBeUndefined();
    expect(chatUrls(google(), "m").stream).not.toContain("key=");
    expect(headers["x-goog-api-key"]).not.toBe("injected");
  });

  it("lists models with a page size and page token, and does not serve OpenAI media", () => {
    expect(modelsUrl(google())).toBe(`${GOOGLE_BASE}/models?pageSize=1000`);
    expect(modelsUrl(google(), "tok 2")).toBe(`${GOOGLE_BASE}/models?pageSize=1000&pageToken=tok+2`);
    expect(servesOpenAiMedia("google_generative_ai")).toBe(false);
    expect(servesOpenAiMedia("openai_completion")).toBe(true);
  });
});

describe("Google model discovery", () => {
  function pages(bodies: { status?: number; json: unknown }[]): ModelListTransport & { urls: string[]; headers: Record<string, string>[] } {
    const urls: string[] = [];
    const headers: Record<string, string>[] = [];
    return {
      urls,
      headers,
      async getJson(url, h) {
        urls.push(url);
        headers.push(h);
        const body = bodies[Math.min(urls.length - 1, bodies.length - 1)]!;
        return { status: body.status ?? 200, headers: {}, json: body.json, text: JSON.stringify(body.json) };
      },
    };
  }
  const model = (name: string, methods: string[]) => ({ name, supportedGenerationMethods: methods });

  it("follows nextPageToken, keeps generating models and strips the models/ prefix", async () => {
    const t = pages([
      { json: { models: [model("models/gemini-3-pro", ["generateContent", "countTokens"]), model("models/embedding-1", ["embedContent"])], nextPageToken: "p2" } },
      { json: { models: [model("models/gemini-2.5-flash", ["generateContent"]), model("models/gemini-3-pro", ["generateContent"])] } },
    ]);
    const out = await discoverModels(t, google());
    expect(out).toMatchObject({ ok: true, status: 200, models: ["gemini-3-pro", "gemini-2.5-flash"] });
    expect(t.urls).toEqual([`${GOOGLE_BASE}/models?pageSize=1000`, `${GOOGLE_BASE}/models?pageSize=1000&pageToken=p2`]);
    expect(t.headers.every(h => h["x-goog-api-key"] === SECRET)).toBe(true);
    expect(t.urls.join(" ")).not.toContain(SECRET);
  });

  it("stops on a repeated page token and reports a failing page", async () => {
    const loop = pages([{ json: { models: [model("models/a", ["generateContent"])], nextPageToken: "same" } }]);
    expect((await discoverModels(loop, google())).models).toEqual(["a"]);
    expect(loop.urls).toHaveLength(2);
    const failing = pages([{ json: { models: [], nextPageToken: "p2" } }, { status: 403, json: { error: { message: "denied" } } }]);
    expect(await discoverModels(failing, google())).toMatchObject({ ok: false, status: 403, models: [] });
  });
});

describe("one-time replay preset migration (ARCH §9.2, D1)", () => {
  let dir: string;
  let sqlite: BetterSqlite3.Database;
  let db: DB;
  let repo: ProviderRepo;
  const lines: { fields: Record<string, unknown>; message: string }[] = [];
  const log = { info: (fields: Record<string, unknown>, message: string) => lines.push({ fields, message }) };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "hydrogen-c10-presets-"));
    ({ db, sqlite } = openDatabase(dir));
    repo = new ProviderRepo(db, MASTER);
    lines.length = 0;
  });
  afterEach(() => {
    sqlite.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("presets null rows on preset hosts once, logs each, and never overwrites a manual choice", () => {
    const anthropic = repo.create({ name: "a", type: "anthropic", baseUrl: "https://api.anthropic.com/v1?x=secret-q", apiKey: "k1" });
    const altOpenAi = repo.create({ name: "b", type: "openai_completion", baseUrl: "https://gw.example/v1", enabled: false,
      altEndpoints: [{ type: "openai_responses", baseUrl: "https://API.OPENAI.COM/v1" }] });
    const subdomain = repo.create({ name: "c", type: "openai_responses", baseUrl: "https://eu.api.openai.com/v1" });
    const manual = repo.create({ name: "d", type: "anthropic", baseUrl: "https://api.anthropic.com", replayPolicy: { foreignThinking: "carry" } });
    const other = repo.create({ name: "e", type: "google_generative_ai", baseUrl: GOOGLE_BASE });

    expect(applyReplayPresets(db, log)).toEqual({ evaluated: 5, applied: 2, unchanged: 3 });
    const policy = (id: number) => repo.get(id)!.replayPolicy;
    expect(policy(anthropic.id)).toEqual({ foreignThinking: "drop" });
    expect(policy(altOpenAi.id)).toEqual({ foreignThinking: "drop" });
    expect(policy(subdomain.id)).toBeNull();
    expect(policy(manual.id)).toEqual({ foreignThinking: "carry" });
    expect(policy(other.id)).toBeNull();

    const applied = lines.filter(l => l.message === REPLAY_PRESETS_MIGRATION.APPLIED_MESSAGE);
    expect(applied.map(l => l.fields)).toEqual([
      { providerId: anthropic.id, providerName: "a", host: "api.anthropic.com", foreignThinking: "drop" },
      { providerId: altOpenAi.id, providerName: "b", host: "api.openai.com", foreignThinking: "drop" },
    ]);
    expect(lines.filter(l => l.message === REPLAY_PRESETS_MIGRATION.SUMMARY_MESSAGE)).toHaveLength(1);
    expect(JSON.stringify(lines)).not.toMatch(/secret-q|\/v1|k1/);

    repo.update(anthropic.id, { replayPolicy: null });
    lines.length = 0;
    expect(applyReplayPresets(db, log)).toEqual({ evaluated: 0, applied: 0, unchanged: 0 });
    expect(policy(anthropic.id)).toBeNull();
    expect(lines).toEqual([]);
  });

  it("sets the marker even when there are no providers", () => {
    applyReplayPresets(db, log);
    expect(sqlite.prepare("select value from settings where key = ?").get(REPLAY_PRESETS_MIGRATION.MARKER_KEY))
      .toEqual({ value: REPLAY_PRESETS_MIGRATION.MARKER_VALUE });
  });

  it("catalog targets carry a stable opaque producer, the resolved policy and per-mode URLs", () => {
    const p = repo.create({ name: "g", type: "google_generative_ai", baseUrl: GOOGLE_BASE, replayPolicy: { foreignThinking: "drop" },
      altEndpoints: [{ type: "openai_completion", baseUrl: "https://compat.example/v1" }] });
    const models = new ModelRepo(db);
    const mappings = new MappingRepo(db);
    const m = models.create({ name: "svc-model" });
    mappings.create({ modelId: m.id, providerId: p.id, upstreamModel: "gemini-3-pro", families: ["google_generative_ai", "openai_completion"] });
    const keyring = new ReplayKeyring(MASTER);
    const catalog = new Catalog(models, repo, mappings, keyring);
    const g = catalog.resolve("svc-model", "g", "google_generative_ai");
    const c = catalog.resolve("svc-model", "g", "openai_completion");
    if (!g.ok || !c.ok) throw new Error("resolution failed");
    expect(g.target.producer).toEqual({ protocol: "google_generative_ai", provider: keyring.producerKey(p.id, GOOGLE_BASE), model: "gemini-3-pro" });
    expect(g.target.producer.provider).toMatch(/^p1_[A-Za-z0-9_-]{22}$/);
    expect(JSON.stringify(g.target.producer)).not.toContain("googleapis");
    expect(new Catalog(models, repo, mappings, new ReplayKeyring(MASTER)).resolve("svc-model", "g", "google_generative_ai"))
      .toMatchObject({ ok: true, target: { producer: g.target.producer } });
    expect(c.target.producer.provider).not.toBe(g.target.producer.provider);
    expect(c.target.producer.protocol).toBe("openai_completion");
    expect(g.target.policy).toEqual({ foreignThinking: "drop", chatReasoningField: "reasoning_content", googleDummySignature: true });
    expect(g.target.urls.stream).toBe(`${GOOGLE_BASE}/models/gemini-3-pro:streamGenerateContent?alt=sse`);
    expect(g.target.url).toBe(g.target.urls.buffered);
    expect(g.target.headers["x-goog-api-key"]).toBeUndefined();
  });
});

describe("admin API replayPolicy (ARCH §4.4, D1)", () => {
  let app: FastifyInstance;
  let sqlite: { close: () => void };
  let dataDir: string;
  let cookie: string;
  const ADMIN_PASSWORD = "c10-admin-pass";

  beforeAll(async () => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hydrogen-c10-admin-"));
    process.env.NODE_ENV = "test";
    process.env.DATA_DIR = dataDir;
    process.env.ADMIN_PASSWORD = ADMIN_PASSWORD;
    process.env.SESSION_SECRET = "c10-session-secret-0123456789abcdef";
    const { boot } = await import("../src/composition/container");
    const { buildApp } = await import("../src/app");
    const c = await boot();
    sqlite = c.sqlite;
    app = await buildApp(c);
    const res = await app.inject({ method: "POST", url: "/admin/api/login", payload: { username: "admin", password: ADMIN_PASSWORD } });
    const session = res.cookies.find(k => k.name === "hydrogen_session")!;
    cookie = `${session.name}=${session.value}`;
  });
  afterAll(async () => {
    await app.close();
    sqlite.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  const call = (method: "GET" | "POST" | "PATCH", url: string, payload?: unknown) =>
    app.inject({ method, url: `/admin/api/providers${url}`, payload: payload as never, headers: { cookie } });
  const create = async (name: string, baseUrl: string, extra: Record<string, unknown> = {}) => {
    const res = await call("POST", "", { name, type: "openai_responses", baseUrl, ...extra });
    expect(res.statusCode).toBe(201);
    return res.json().provider as { id: number; replayPolicy: unknown };
  };

  it("stores the preset at creation unless foreignThinking is explicit", async () => {
    expect((await create("off", "https://api.openai.com/v1")).replayPolicy).toEqual({ foreignThinking: "drop" });
    expect((await create("off-alt", "https://gw.example/v1", { altEndpoints: [{ type: "anthropic", baseUrl: "https://api.anthropic.com" }] })).replayPolicy)
      .toEqual({ foreignThinking: "drop" });
    expect((await create("explicit", "https://api.openai.com/v1", { replayPolicy: { foreignThinking: "carry" } })).replayPolicy)
      .toEqual({ foreignThinking: "carry" });
    expect((await create("merged", "https://api.openai.com/v1", { replayPolicy: { chatReasoningField: "reasoning" } })).replayPolicy)
      .toEqual({ foreignThinking: "drop", chatReasoningField: "reasoning" });
    expect((await create("plain", "https://gw2.example/v1")).replayPolicy).toBeNull();
  });

  it("PATCH stores exactly what is sent and never re-applies the preset", async () => {
    const p = await create("edit", "https://gw3.example/v1");
    const moved = await call("PATCH", `/${p.id}`, { baseUrl: "https://api.anthropic.com" });
    expect(moved.json().provider.replayPolicy).toBeNull();
    const set = await call("PATCH", `/${p.id}`, { replayPolicy: { googleDummySignature: false } });
    expect(set.json().provider.replayPolicy).toEqual({ googleDummySignature: false });
    const listed = (await call("GET", "")).json().providers.find((x: { id: number }) => x.id === p.id);
    expect(listed.replayPolicy).toEqual({ googleDummySignature: false });
  });

  it("rejects unknown policy keys and values", async () => {
    expect((await call("POST", "", { name: "bad1", type: "anthropic", baseUrl: "https://x.example", replayPolicy: { foreignThinking: "keep" } })).statusCode).toBe(400);
    expect((await call("POST", "", { name: "bad2", type: "anthropic", baseUrl: "https://x.example", replayPolicy: { other: 1 } })).statusCode).toBe(400);
    expect((await call("POST", "", { name: "g", type: "google_generative_ai", baseUrl: GOOGLE_BASE })).statusCode).toBe(201);
  });
});

describe("request-log redaction of Google credentials (ARCH §8.2)", () => {
  it("replaces only the key parameter value, keeping the rest byte for byte", () => {
    expect(redactQuery("alt=sse&key=" + SECRET + "&x=a%20b")).toBe("alt=sse&key=[redacted]&x=a%20b");
    expect(redactQuery("KEY=" + SECRET)).toBe("KEY=[redacted]");
    expect(redactQuery("%6Bey=" + SECRET)).toBe("%6Bey=[redacted]");
    expect(redactQuery("keys=1&monkey=2")).toBe("keys=1&monkey=2");
    expect(redactQuery("")).toBeNull();
  });

  it("never writes x-goog-api-key or ?key= into a request-log row", () => {
    const rows: LogInsert[] = [];
    const logger = new RequestLogger({ insert: (row: LogInsert) => (rows.push(row), rows.length) } as unknown as RequestLogRepo, 1000);
    logger.record({
      traceId: "t", tokenId: null, serviceId: null, requestedService: "svc", ingress: "google_generative_ai",
      streaming: true, httpStatus: 200, latencyMs: 1,
      http: { method: "POST", path: "/v1beta/models/svc:streamGenerateContent", query: `alt=sse&key=${SECRET}`,
        headers: { "X-Goog-Api-Key": SECRET, "x-trace": "keep" }, bodyPayload: "{}" },
    });
    expect(JSON.stringify(rows)).not.toContain(SECRET);
    expect(rows[0]!.requestHeaders).toMatchObject({ "x-goog-api-key": "[redacted]", "x-trace": "keep" });
  });
});
