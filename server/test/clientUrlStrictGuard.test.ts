/**
 * Client-supplied URLs do not inherit the operator's relaxed upstream policy.
 *
 * Black-box regression suite. ALLOW_PRIVATE_UPSTREAMS and the upstream
 * allowlist describe where the OPERATOR's providers live. A URL that arrives
 * from a client (a file/image URL in a request body) or from a non-admin
 * dashboard user (the provider test form) is not the operator's choice, so it
 * must be judged by the strict policy: no private, loopback, link-local or
 * metadata targets, whatever the relaxations say.
 *
 * The container is booted against a temporary DATA_DIR with synthetic
 * secrets. No real network: DNS is an in-memory table and the HTTP client's
 * request function is replaced by one that fails with a synthetic connection
 * error, so "a socket would have been opened" is observable as a call.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import nodeDns from "node:dns";
import type { FastifyInstance } from "fastify";
import type { Container } from "../src/composition/container";
import type { UpstreamClient } from "../src/core/upstream/client";

/** Every literal the suite relies on, named once. */
const S = {
  tmpPrefix: "hydrogen-client-url-guard-",
  env: {
    nodeEnv: "test",
    sessionSecret: "client-url-guard-session-secret-0123456789",
    allowPrivate: "true",
  },
  admin: { username: "admin", password: "client-url-guard-admin-pass" },
  manager: { username: "mgr", password: "client-url-guard-manager-pass", role: "manager" as const },
  sessionCookie: "hydrogen_session",
  routes: { login: "/admin/api/login", providerTest: "/admin/api/providers/test" },
  allowlist: ["10.0.0.0/8", "internal.example"],
  host: { internal: "internal.example", public: "public-upstream.example" },
  address: { internalResolved: "10.0.0.5", publicResolved: "8.8.8.8" },
  /** Port 9 (discard) on loopback: nothing listens there. */
  closedPort: 9,
  urlErrorName: "UpstreamUrlError",
  connectError: { code: "ECONNREFUSED", message: "connect ECONNREFUSED (synthetic: no socket is opened in this suite)" },
  timeoutMs: 2_000,
  provider: { type: "openai_completion", apiKey: "client-url-guard-form-key", basePath: "/v1" },
  /** Wording by which the URL policy announces a refusal. */
  policyRefusal: /disallowed|blocked|not allowed|not permitted|forbidden/i,
  status: { ok: 200 },
} as const;

/** Targets the strict policy must refuse although the operator relaxed both knobs. */
const STRICT_REFUSALS = [
  ["loopback literal", `http://127.0.0.1:${S.closedPort}/x`],
  ["private literal inside the allowlisted CIDR", "http://10.1.2.3/"],
  ["private literal outside the allowlist", "http://192.168.1.5/"],
  ["IPv6 loopback literal", "http://[::1]/"],
  ["link-local cloud metadata literal", "http://169.254.169.254/"],
  ["allowlisted hostname resolving to a private address", `http://${S.host.internal}/`],
] as const;

/** hostname -> addresses the fake resolver answers with. */
const dnsTable = vi.hoisted(() => new Map<string, string[]>());

const fakeLookup = vi.hoisted(() => {
  const NOT_FOUND = "ENOTFOUND";
  return async (host: string, options?: { all?: boolean }): Promise<unknown> => {
    const netModule = await import("node:net");
    const addresses = netModule.isIP(host) ? [host] : dnsTable.get(host);
    if (!addresses || addresses.length === 0) {
      throw Object.assign(new Error(`getaddrinfo ${NOT_FOUND} ${host}`), { code: NOT_FOUND });
    }
    const records = addresses.map((address) => ({ address, family: netModule.isIP(address) }));
    return options?.all ? records : records[0];
  };
});

/** Stands in for the HTTP client's request function: reaching it means the URL passed validation. */
const outboundRequest = vi.hoisted(() => vi.fn());

vi.mock("node:dns/promises", () => ({ default: { lookup: fakeLookup }, lookup: fakeLookup }));
vi.mock("undici", async (importOriginal) => ({ ...(await importOriginal<typeof import("undici")>()), request: outboundRequest }));

let container: Container;
let app: FastifyInstance;
let dataDir: string;
let adminCookie: string;
let managerCookie: string;

/** The new strict transport, looked up at call time so the suite loads before it lands. */
function clientUrlTransport(): UpstreamClient {
  const transport = (container as unknown as { clientUrlTransport?: UpstreamClient }).clientUrlTransport;
  if (!transport) throw new Error("container.clientUrlTransport is not exposed by the composition root");
  return transport;
}

async function login(username: string, password: string): Promise<string> {
  const res = await app.inject({ method: "POST", url: S.routes.login, payload: { username, password } });
  expect(res.statusCode).toBe(S.status.ok);
  const session = res.cookies.find((c) => c.name === S.sessionCookie);
  expect(session).toBeTruthy();
  return `${session!.name}=${session!.value}`;
}

/** Settle a transport call into the error it produced (undefined if it resolved). */
const failureOf = (call: Promise<unknown>): Promise<Error | undefined> =>
  call.then(() => undefined, (error: unknown) => error as Error);

const getStream = (transport: UpstreamClient, url: string) =>
  failureOf(transport.getStream(url, {}, { timeoutMs: S.timeoutMs }));

/** POST the provider test form as the given session and return the raw response. */
const testProvider = (cookie: string, baseUrl: string) =>
  app.inject({
    method: "POST",
    url: S.routes.providerTest,
    headers: { cookie },
    payload: { type: S.provider.type, baseUrl, apiKey: S.provider.apiKey },
  });

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), S.tmpPrefix));
  vi.stubEnv("NODE_ENV", S.env.nodeEnv);
  vi.stubEnv("DATA_DIR", dataDir);
  vi.stubEnv("ADMIN_PASSWORD", S.admin.password);
  vi.stubEnv("SESSION_SECRET", S.env.sessionSecret);
  vi.stubEnv("ALLOW_PRIVATE_UPSTREAMS", S.env.allowPrivate);

  const { boot } = await import("../src/composition/container");
  const { buildApp } = await import("../src/app");
  container = await boot();
  await container.users.create({ username: S.manager.username, password: S.manager.password, role: S.manager.role, enabled: true });
  container.settings.writeAllowlist([...S.allowlist]);

  app = await buildApp(container);
  adminCookie = await login(S.admin.username, S.admin.password);
  managerCookie = await login(S.manager.username, S.manager.password);
});

afterAll(async () => {
  await app?.close();
  container?.sqlite.close();
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

beforeEach(() => {
  dnsTable.clear();
  dnsTable.set(S.host.internal, [S.address.internalResolved]);
  dnsTable.set(S.host.public, [S.address.publicResolved]);
  vi.spyOn(nodeDns.promises, "lookup").mockImplementation(fakeLookup as never);
  outboundRequest.mockReset();
  outboundRequest.mockImplementation(async () => {
    throw Object.assign(new Error(S.connectError.message), { code: S.connectError.code });
  });
});

describe("precondition: the operator has relaxed the upstream policy", () => {
  it("ALLOW_PRIVATE_UPSTREAMS is on and the allowlist is stored", () => {
    expect(container.settings.allowPrivate()).toBe(true);
    expect(container.settings.allowlist()).toEqual([...S.allowlist]);
  });
});

// Technique: Equivalence Partitioning -- one representative per address class
// the relaxed policy would admit (loopback v4/v6, private in/out of the
// allowlisted CIDR, allowlisted hostname) plus the always-blocked metadata class.
describe("clientUrlTransport refuses private targets despite ALLOW_PRIVATE_UPSTREAMS and the allowlist", () => {
  it.each(STRICT_REFUSALS)("%s (%s) is rejected in validation, before any socket", async (_label, url) => {
    const error = await getStream(clientUrlTransport(), url);
    expect(error).toBeInstanceOf(Error);
    expect(error!.name).toBe(S.urlErrorName);
    expect(outboundRequest).not.toHaveBeenCalled();
  });

  it("control: a public target passes validation and reaches the connection stage", async () => {
    const error = await getStream(clientUrlTransport(), `http://${S.host.public}/file.png`);
    expect(error).toBeInstanceOf(Error);
    expect(error!.name).not.toBe(S.urlErrorName);
    expect(outboundRequest).toHaveBeenCalledTimes(1);
  });
});

// Technique: Decision Table.
//   transport          | target                       | expected
//   clientUrlTransport | relaxed-only target          | UpstreamUrlError (above)
//   transport          | loopback (allowPrivate)      | NOT UpstreamUrlError
//   transport          | allowlisted CIDR literal     | NOT UpstreamUrlError
//   transport          | allowlisted private hostname | NOT UpstreamUrlError
//   transport          | cloud metadata               | UpstreamUrlError (always)
describe("control: the provider transport keeps the operator's relaxed policy", () => {
  it.each([
    ["loopback literal on a closed port", `http://127.0.0.1:${S.closedPort}/`],
    ["private literal inside the allowlisted CIDR", "http://10.1.2.3/"],
    ["allowlisted hostname resolving to a private address", `http://${S.host.internal}/`],
  ])("%s (%s) is not refused by URL policy", async (_label, url) => {
    const error = await getStream(container.transport, url);
    expect(error).toBeInstanceOf(Error);
    expect(error!.name).not.toBe(S.urlErrorName);
    expect(outboundRequest).toHaveBeenCalledTimes(1);
  });

  it("cloud metadata stays refused on the provider transport too", async () => {
    const error = await getStream(container.transport, "http://169.254.169.254/");
    expect(error?.name).toBe(S.urlErrorName);
    expect(outboundRequest).not.toHaveBeenCalled();
  });

  it("the two transports are distinct instances", () => {
    expect(clientUrlTransport()).not.toBe(container.transport);
  });
});

// Technique: Decision Table -- POST /admin/api/providers/test with the form's own key.
//   role    | target                     | expected
//   manager | private (loopback)         | refused by URL policy, nothing sent
//   manager | private (allowlisted host) | refused by URL policy, nothing sent
//   admin   | private (loopback)         | not refused by policy (connection failure)
//   admin   | private (allowlisted host) | not refused by policy (connection failure)
//   manager | public                     | not refused by policy (connection failure)
//   admin   | public                     | not refused by policy (connection failure)
describe("provider test route: a non-admin's URL is judged by the strict policy", () => {
  const privateTargets = [
    ["loopback literal", `http://127.0.0.1:${S.closedPort}${S.provider.basePath}`],
    ["allowlisted hostname resolving to a private address", `http://${S.host.internal}${S.provider.basePath}`],
    ["private literal inside the allowlisted CIDR", `http://10.1.2.3${S.provider.basePath}`],
  ] as const;
  const publicTarget = `http://${S.host.public}${S.provider.basePath}`;

  /** A response is a failed test unless it is a 200 whose body says ok:true. */
  const reportsFailure = (res: { statusCode: number; body: string }): boolean => {
    if (res.statusCode !== S.status.ok) return true;
    return (JSON.parse(res.body) as { ok?: boolean }).ok !== true;
  };

  it.each(privateTargets)("manager testing a %s is refused by URL policy and nothing is sent", async (_label, baseUrl) => {
    const res = await testProvider(managerCookie, baseUrl);
    expect(reportsFailure(res)).toBe(true);
    expect(res.body).toMatch(S.policyRefusal);
    expect(res.body).not.toContain(S.connectError.message);
    expect(outboundRequest).not.toHaveBeenCalled();
  });

  it.each(privateTargets)("admin testing a %s is not refused by URL policy", async (_label, baseUrl) => {
    const res = await testProvider(adminCookie, baseUrl);
    expect(res.statusCode).toBe(S.status.ok);
    expect(reportsFailure(res)).toBe(true);
    expect(res.body).not.toMatch(S.policyRefusal);
    expect(outboundRequest).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["manager", () => managerCookie],
    ["admin", () => adminCookie],
  ] as const)("%s testing a public target is not refused by URL policy", async (_role, cookie) => {
    const res = await testProvider(cookie(), publicTarget);
    expect(res.statusCode).toBe(S.status.ok);
    expect(reportsFailure(res)).toBe(true);
    expect(res.body).not.toMatch(S.policyRefusal);
    expect(outboundRequest).toHaveBeenCalledTimes(1);
  });

  it("the manager's refusal never echoes the form's API key", async () => {
    const res = await testProvider(managerCookie, privateTargets[0][1]);
    expect(res.body).not.toContain(S.provider.apiKey);
  });
});
