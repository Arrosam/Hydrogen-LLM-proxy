/**
 * A partial update that OMITS a field must leave the stored value alone.
 *
 * zod 4 applies a `.default()` that sits inside an optional/partial field when
 * the key is missing, so an "update" schema derived from a "create" schema can
 * silently reset a stored value to the create-time default. Every case here
 * goes through the real admin HTTP routes (fastify inject, real session
 * cookie, temporary SQLite database) and reads the stored state back, so it
 * pins the behaviour of schema + route + repository together.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import type { Container } from "../src/composition/container";

/** Every literal the cases use: synthetic secrets, routes and field values. */
class Fixture {
  static readonly ADMIN_USER = "admin";
  static readonly ADMIN_PASSWORD = "omitted-fields-admin-pass";
  static readonly SESSION_SECRET = "omitted-fields-session-secret-0123456789";
  static readonly SESSION_COOKIE = "hydrogen_session";
  static readonly TMP_PREFIX = "hydrogen-omitted-fields-";
  static readonly API = "/admin/api";
  static readonly OK = 200;
  static readonly CREATED = 201;

  static readonly FAMILY = "openai_completion";
  static readonly ALT_FAMILY = "anthropic";
  static readonly SERVICE_TIMEOUT_MS = 30_000;

  static readonly PROXY = { host: "proxy.invalid", port: 8443, otherPort: 9443, username: "proxy-user", password: "proxy-synthetic-pass" };
  static readonly HTTP = "http";
  static readonly HTTPS = "https";

  static readonly TOOL_BASE = {
    url: "https://adapter.invalid/run",
    parameters: { type: "object" },
    bodyTemplate: { args: "{{arguments}}" },
  };
  static readonly TOOL_AUTH = { authorization: "Bearer synthetic-tool-secret" };
  static readonly TOOL_NEW_HEADERS = { "x-api-key": "synthetic-replacement-secret" };
  /** Every defaulted HttpTool field, set away from its default. */
  static readonly TOOL_NON_DEFAULTS = {
    description: "non-default description",
    resultPath: "/data/result",
    timeoutMs: 1_234,
    maxResultBytes: 4_321,
    enabled: false,
    serverTool: { name: "declared_name", resultType: "custom_result", resultPath: "/results" },
  };
  /** The create-time default each of those fields returns to (serverTool: absent). */
  static readonly TOOL_DEFAULTS = {
    description: "",
    resultPath: "",
    timeoutMs: 30_000,
    maxResultBytes: 65_536,
    enabled: true,
    serverTool: undefined,
  };
}

type Json = Record<string, unknown>;
type Method = "GET" | "POST" | "PATCH";

let app: FastifyInstance;
let c: Container;
let dataDir: string;
let cookie: string;
let seq = 0;

/** A name no other case uses, so cases never collide on a unique column. */
const unique = (stem: string) => `${stem}_${++seq}`;

async function call(method: Method, url: string, payload?: unknown, expected: number[] = [Fixture.OK, Fixture.CREATED]): Promise<Json> {
  const res = await app.inject({ method, url: `${Fixture.API}${url}`, payload: payload as never, headers: { cookie } });
  expect(expected, `${method} ${url} -> ${res.statusCode} ${res.body}`).toContain(res.statusCode);
  return res.json() as Json;
}

/** The record with `id` out of a list endpoint's `{ [key]: [...] }` envelope. */
async function listed(url: string, key: string, id: number): Promise<Json> {
  const rows = (await call("GET", url))[key] as Json[];
  const row = rows.find((r) => r.id === id);
  expect(row, `${key} ${id} is listed`).toBeTruthy();
  return row!;
}

const without = (record: Json, field: string): Json => {
  const { [field]: _dropped, ...rest } = record;
  return rest;
};

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), Fixture.TMP_PREFIX));
  process.env.NODE_ENV = "test";
  process.env.DATA_DIR = dataDir;
  process.env.ADMIN_PASSWORD = Fixture.ADMIN_PASSWORD;
  process.env.SESSION_SECRET = Fixture.SESSION_SECRET;

  const { boot } = await import("../src/composition/container");
  const { buildApp } = await import("../src/app");
  c = await boot();
  app = await buildApp(c);

  const res = await app.inject({
    method: "POST",
    url: `${Fixture.API}/login`,
    payload: { username: Fixture.ADMIN_USER, password: Fixture.ADMIN_PASSWORD },
  });
  expect(res.statusCode).toBe(Fixture.OK);
  const session = res.cookies.find((k) => k.name === Fixture.SESSION_COOKIE);
  cookie = `${session!.name}=${session!.value}`;
});

afterAll(async () => {
  await app.close();
  c.sqlite.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

// --- shared builders --------------------------------------------------------

const createProxy = async (over: Json = {}) =>
  (await call("POST", "/proxies", { name: unique("proxy"), host: Fixture.PROXY.host, port: Fixture.PROXY.port, ...over })).proxy as Json;
const readProxy = (id: number) => listed("/proxies", "proxies", id);
const patchProxy = (id: number, payload: Json) => call("PATCH", `/proxies/${id}`, payload);

const toolInput = (over: Json = {}): Json => ({ name: unique("tool"), ...Fixture.TOOL_BASE, ...over });
const createTool = async (input: Json) => (await call("POST", "/tools", input)).tool as Json;
const readTool = (id: number) => listed("/tools", "tools", id);
/** Headers never leave the API in clear; the decrypted ones are read from the repository. */
const storedToolHeaders = (id: number) => c.hostedTools.materialize(c.hostedTools.get(id)!).headers;

/** A provider + catalog model + mapping a chat service's steps can point at. */
async function createChain(): Promise<{ providerId: number; modelId: number; steps: Json }> {
  const provider = (await call("POST", "/providers", {
    name: unique("provider"),
    type: Fixture.FAMILY,
    baseUrl: "http://provider.invalid/v1",
    apiKey: "synthetic-chain-key",
  })).provider as Json;
  const model = (await call("POST", "/models", { name: unique("model") })).model as Json;
  await call("POST", "/mappings", { modelId: model.id, providerId: provider.id, upstreamModel: "upstream-model" });
  return {
    providerId: provider.id as number,
    modelId: model.id as number,
    steps: { timeoutMs: Fixture.SERVICE_TIMEOUT_MS, steps: [{ model: model.name, provider: provider.name }] },
  };
}

// --- 1. egress proxies ------------------------------------------------------

// ISTQB Equivalence Partitioning: the update payload partitions into "scheme
// omitted" (one representative per other updatable field) and "scheme present";
// the create payload into "scheme omitted" and "scheme present".
describe("EP: an egress proxy update that omits scheme keeps the stored scheme", () => {
  it.each([
    ["name", () => ({ name: unique("renamed") })],
    ["enabled", () => ({ enabled: false })],
    ["port", () => ({ port: Fixture.PROXY.otherPort })],
  ])("updating only %s leaves an https proxy on https", async (field, payload) => {
    const created = await createProxy({ scheme: Fixture.HTTPS });
    expect(created.scheme).toBe(Fixture.HTTPS);
    const id = created.id as number;
    const before = await readProxy(id);

    const patch = payload();
    const answered = (await patchProxy(id, patch)).proxy as Json;
    const after = await readProxy(id);

    expect(answered.scheme).toBe(Fixture.HTTPS);
    expect(after.scheme).toBe(Fixture.HTTPS);
    expect(after[field]).toEqual(patch[field as keyof typeof patch]);
    expect(without(after, field)).toEqual(without(before, field));
  });

  it("creating without scheme still defaults to http", async () => {
    const created = await createProxy();
    expect(created.scheme).toBe(Fixture.HTTP);
    expect((await readProxy(created.id as number)).scheme).toBe(Fixture.HTTP);
  });

  it("updating scheme explicitly works in both directions", async () => {
    const id = (await createProxy({ scheme: Fixture.HTTPS })).id as number;
    await patchProxy(id, { scheme: Fixture.HTTP });
    expect((await readProxy(id)).scheme).toBe(Fixture.HTTP);
    await patchProxy(id, { scheme: Fixture.HTTPS });
    expect((await readProxy(id)).scheme).toBe(Fixture.HTTPS);
  });
});

// --- 2. hosted tool headers -------------------------------------------------

// ISTQB State Transition: the stored-headers state {authorization} moves on a
// PATCH by its `headers` input -- omitted: stays; {}: cleared; new: replaced.
describe("State Transition: hosted tool headers across a PATCH", () => {
  async function toolWithAuth(): Promise<{ id: number; edit: Json }> {
    const edit = toolInput();
    const created = await createTool({ ...edit, headers: Fixture.TOOL_AUTH });
    expect(created.headerNames).toEqual(Object.keys(Fixture.TOOL_AUTH));
    return { id: created.id as number, edit };
  }

  it("omitted headers: the stored authorization header is kept", async () => {
    const { id, edit } = await toolWithAuth();
    const answered = (await call("PATCH", `/tools/${id}`, edit)).tool as Json;
    expect(answered.headerNames).toEqual(Object.keys(Fixture.TOOL_AUTH));
    expect(answered.hasHeaders).toBe(true);
    expect((await readTool(id)).headerNames).toEqual(Object.keys(Fixture.TOOL_AUTH));
    expect(storedToolHeaders(id)).toEqual(Fixture.TOOL_AUTH);
  });

  it("headers {}: the stored header is cleared", async () => {
    const { id, edit } = await toolWithAuth();
    const answered = (await call("PATCH", `/tools/${id}`, { ...edit, headers: {} })).tool as Json;
    expect(answered.headerNames).toEqual([]);
    expect(answered.hasHeaders).toBe(false);
    expect(storedToolHeaders(id)).toEqual({});
  });

  it("new headers: the stored header is replaced, not merged", async () => {
    const { id, edit } = await toolWithAuth();
    const answered = (await call("PATCH", `/tools/${id}`, { ...edit, headers: Fixture.TOOL_NEW_HEADERS })).tool as Json;
    expect(answered.headerNames).toEqual(Object.keys(Fixture.TOOL_NEW_HEADERS));
    expect(storedToolHeaders(id)).toEqual(Fixture.TOOL_NEW_HEADERS);
  });

  it("a kept header survives a second omitting PATCH, and never appears in a response", async () => {
    const { id, edit } = await toolWithAuth();
    for (const _round of [1, 2]) {
      const res = await app.inject({ method: "PATCH", url: `${Fixture.API}/tools/${id}`, payload: edit as never, headers: { cookie } });
      expect(res.statusCode).toBe(Fixture.OK);
      expect(res.body).not.toContain(Fixture.TOOL_AUTH.authorization);
    }
    expect(storedToolHeaders(id)).toEqual(Fixture.TOOL_AUTH);
  });
});

// --- 3. sweep ---------------------------------------------------------------

/**
 * One admin update route under sweep: how to create a record with every
 * optional field away from its default, how to read back everything stored,
 * and the single-field updates to try.
 */
interface SweepRoute {
  readonly label: string;
  /** The updatable fields, one decision-table rule each (static: vitest
   * collects cases before any record exists). */
  readonly fields: string[];
  create(): Promise<number>;
  /** Everything stored for the record, including state the API hides. */
  snapshot(id: number): Promise<Json>;
  patchUrl(id: number): string;
  /** field -> the update payload that changes ONLY that field. */
  updates(id: number): Promise<Record<string, Json>> | Record<string, Json>;
  /** Fields in the snapshot a given update is expected to change. */
  touched?(field: string): string[];
}

const routes: SweepRoute[] = [
  {
    label: "egress proxy",
    fields: ["name", "host", "port", "username", "enabled"],
    create: async () =>
      (await createProxy({ scheme: Fixture.HTTPS, username: Fixture.PROXY.username, password: Fixture.PROXY.password, enabled: false })).id as number,
    snapshot: async (id) => ({ ...(await readProxy(id)), password: c.proxies.toEgress(c.proxies.get(id)!).password }),
    patchUrl: (id) => `/proxies/${id}`,
    updates: () => ({
      name: { name: unique("renamed") },
      host: { host: "other-proxy.invalid" },
      port: { port: Fixture.PROXY.otherPort },
      username: { username: "other-user" },
      enabled: { enabled: true },
    }),
  },
  {
    label: "API token",
    fields: ["name", "maxRequests", "maxTokens", "expiresAt", "scopeServices", "enabled"],
    create: async () => {
      const { steps } = await createChain();
      const service = (await call("POST", "/services", { name: unique("scoped"), steps })).service as Json;
      const token = (await call("POST", "/tokens", {
        name: unique("token"),
        scopeServices: [service.id],
        maxRequests: 7,
        maxTokens: 9_000,
        expiresAt: Date.now() + 86_400_000,
        enabled: false,
      })).token as Json;
      return token.id as number;
    },
    snapshot: async (id) => ({ ...(await listed("/tokens", "tokens", id)), secret: c.tokens.revealSecret(id) }),
    patchUrl: (id) => `/tokens/${id}`,
    updates: () => ({
      name: { name: unique("renamed") },
      maxRequests: { maxRequests: 70 },
      maxTokens: { maxTokens: 90_000 },
      expiresAt: { expiresAt: Date.now() + 2 * 86_400_000 },
      scopeServices: { scopeServices: null },
      enabled: { enabled: true },
    }),
  },
  {
    label: "catalog model",
    fields: ["name", "description", "enabled"],
    create: async () => ((await call("POST", "/models", { name: unique("model"), description: "non-default description", enabled: false })).model as Json).id as number,
    snapshot: (id) => listed("/models", "models", id),
    patchUrl: (id) => `/models/${id}`,
    updates: () => ({
      name: { name: unique("renamed") },
      description: { description: "edited" },
      enabled: { enabled: true },
    }),
  },
  {
    label: "catalog mapping",
    fields: ["upstreamModel", "families", "priority", "enabled"],
    create: async () => {
      const { providerId } = await createChain();
      const model = (await call("POST", "/models", { name: unique("model") })).model as Json;
      const mapping = (await call("POST", "/mappings", {
        modelId: model.id,
        providerId,
        upstreamModel: "upstream-a",
        families: [Fixture.ALT_FAMILY],
        priority: 7,
        enabled: false,
      })).mapping as Json;
      return mapping.id as number;
    },
    snapshot: (id) => listed("/mappings", "mappings", id),
    patchUrl: (id) => `/mappings/${id}`,
    updates: () => ({
      upstreamModel: { upstreamModel: "upstream-b" },
      families: { families: [Fixture.FAMILY] },
      priority: { priority: 3 },
      enabled: { enabled: true },
    }),
  },
  {
    label: "user",
    fields: ["enabled", "role", "password"],
    create: async () =>
      ((await call("POST", "/users", { username: unique("user"), password: "synthetic-user-pass-1", role: "admin", enabled: false })).user as Json).id as number,
    snapshot: async (id) => ({ ...(await listed("/users", "users", id)), passwordHash: c.users.get(id)!.passwordHash }),
    patchUrl: (id) => `/users/${id}`,
    updates: () => ({
      enabled: { enabled: true },
      role: { role: "manager" },
      password: { password: "synthetic-user-pass-2" },
    }),
    touched: (field) => (field === "password" ? ["passwordHash", "mustChangePassword"] : [field]),
  },
  {
    label: "provider",
    fields: ["name", "type", "baseUrl", "altEndpoints", "extraHeaders", "maxOutputTokens", "proxyId", "enabled", "apiKey", "availableModels"],
    create: async () => {
      const proxy = await createProxy();
      const provider = (await call("POST", "/providers", {
        name: unique("provider"),
        type: Fixture.ALT_FAMILY,
        baseUrl: "http://swept-provider.invalid/v1",
        altEndpoints: [{ type: Fixture.FAMILY, baseUrl: "http://swept-alt.invalid/v1" }],
        apiKey: "synthetic-provider-key",
        extraHeaders: { "x-gateway-key": "synthetic-header-secret" },
        maxOutputTokens: 2_048,
        proxyId: proxy.id,
        enabled: false,
        availableModels: ["listed-a", "listed-b"],
      })).provider as Json;
      return provider.id as number;
    },
    snapshot: async (id) => ({
      ...(await listed("/providers", "providers", id)),
      apiKey: c.providers.toUpstream(c.providers.get(id)!).apiKey,
      availableModels: (await call("GET", `/providers/${id}/available-models`)).models,
    }),
    patchUrl: (id) => `/providers/${id}`,
    updates: async () => ({
      name: { name: unique("renamed") },
      type: { type: Fixture.FAMILY },
      baseUrl: { baseUrl: "http://edited-provider.invalid/v1" },
      altEndpoints: { altEndpoints: null },
      extraHeaders: { extraHeaders: { "x-other": "synthetic-other" } },
      maxOutputTokens: { maxOutputTokens: 4_096 },
      proxyId: { proxyId: (await createProxy()).id },
      enabled: { enabled: true },
      apiKey: { apiKey: "synthetic-rotated-key" },
      availableModels: { availableModels: ["listed-c"] },
    }),
    touched: (field) => (field === "apiKey" ? ["apiKey", "hasKey"] : [field]),
  },
  {
    label: "model service",
    fields: ["name", "description", "enabled", "toolIds", "steps"],
    create: async () => {
      const { steps } = await createChain();
      const tool = await createTool(toolInput());
      const service = (await call("POST", "/services", {
        name: unique("service"),
        description: "non-default description",
        steps,
        enabled: false,
        toolIds: [tool.id],
      })).service as Json;
      return service.id as number;
    },
    snapshot: (id) => listed("/services", "services", id),
    patchUrl: (id) => `/services/${id}`,
    updates: async () => ({
      name: { name: unique("renamed") },
      description: { description: "edited" },
      enabled: { enabled: true },
      toolIds: { toolIds: [] },
      steps: { steps: (await createChain()).steps },
    }),
    touched: (field) => (field === "steps" ? ["steps", "summary"] : [field]),
  },
];

// ISTQB Decision Table: conditions are (route, the one field the update
// carries); the action for EVERY rule is the same -- each stored field the
// update did not name is unchanged. One rule per route x field, each on a
// fresh record so a failing rule cannot mask or cause another.
describe("Decision Table: every admin update route keeps the fields an update omits", () => {
  for (const route of routes) {
    describe(route.label, () => {
      it.each(route.fields)("update carrying only %s leaves every other stored field unchanged", async (field) => {
        const id = await route.create();
        const payload = (await route.updates(id))[field];
        expect(Object.keys(payload), "the rule's update names exactly one field").toEqual([field]);
        const before = await route.snapshot(id);

        await call("PATCH", route.patchUrl(id), payload);
        const after = await route.snapshot(id);

        const touched = route.touched?.(field) ?? [field];
        const strip = (record: Json) => touched.reduce(without, record);
        expect(strip(after), `${route.label}: PATCH carrying only ${field}`).toEqual(strip(before));
        // The update itself must have taken effect, or the rule proves nothing.
        expect(touched.some((key) => JSON.stringify(after[key]) !== JSON.stringify(before[key])), `${route.label}.${field} was updated`).toBe(true);
      });
    });
  }
});

// ISTQB Decision Table (continued): one rule per defaulted hosted-tool field,
// created away from its default and omitted from the PATCH. The tool PATCH is a
// full replace of the definition; `headers` (above) is its single keep-if-omitted
// field, because the API never returns header values for a client to send back.
// [current behaviour] Identical under zod 3; pinned as the route's contract, not a stated requirement.
describe("Decision Table: [current behaviour] a hosted tool PATCH is a full replace", () => {
  it.each(Object.keys(Fixture.TOOL_DEFAULTS))("[current behaviour] tool PATCH is a full replace: omitted %s returns to its default", async (field) => {
    const edit = toolInput();
    const id = (await createTool({ ...edit, ...Fixture.TOOL_NON_DEFAULTS, headers: Fixture.TOOL_AUTH })).id as number;
    const before = await readTool(id);
    expect(before[field]).toEqual(Fixture.TOOL_NON_DEFAULTS[field as keyof typeof Fixture.TOOL_NON_DEFAULTS]);

    await call("PATCH", `/tools/${id}`, { ...edit, ...without(Fixture.TOOL_NON_DEFAULTS, field) });
    const after = await readTool(id);

    expect(after[field], `hosted tool ${field} after a PATCH that omitted it`).toEqual(Fixture.TOOL_DEFAULTS[field as keyof typeof Fixture.TOOL_DEFAULTS]);
    // Only the omitted field moves: the fields the PATCH carried, and the headers it omitted, stay.
    expect(without(after, field)).toEqual(without(before, field));
    expect(storedToolHeaders(id)).toEqual(Fixture.TOOL_AUTH);
  });
});
