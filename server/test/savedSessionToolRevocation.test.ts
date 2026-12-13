import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import "../src/core/format";
import { openDatabase, type OpenedDatabase } from "../src/db";
import { buildResponse, serializeStream } from "../src/core/format/registry";
import { fabricateStream } from "../src/core/ir/stream";
import type { ContentPart } from "../src/core/ir/content";
import type { Catalog } from "../src/catalog/catalog";
import type { Transport } from "../src/core/upstream/transport";
import { TokenRepo } from "../src/persistence/tokenRepo";
import { ServiceRepo } from "../src/persistence/serviceRepo";
import { ResponseRepo } from "../src/persistence/responseRepo";
import { HostedToolRepo } from "../src/persistence/hostedToolRepo";
import { HttpToolSchema, type HttpTool } from "../src/execution/toolHttp";
import { parseService } from "../src/execution/definition";
import { ServiceFactory } from "../src/execution/serviceFactory";
import { withLiveTools, type ServiceSnapshot } from "../src/execution/serviceSnapshot";
import { ResponsesController } from "../src/transport/responsesController";
import { ProxyController } from "../src/transport/proxyController";
import type { ProxyDeps } from "../src/transport/deps";
import { ActiveRequestRegistry } from "../src/observability/activeRequests";
import { UsageMeter } from "../src/observability/usageMeter";

/** Synthetic fixture values only; nothing here is a real endpoint or credential. */
const F = {
  key: Buffer.alloc(32, 23),
  adapterOrigin: "https://adapter.test/",
  url: "https://adapter.test/original",
  newUrl: "https://adapter.test/rotated",
  secret: "Bearer original-revocation-secret",
  newSecret: "Bearer rotated-revocation-secret",
  prefix: "provider_server_side_",
  toolName: "lookup",
  service: "svc",
  declaration: [{ type: "web_search" }],
} as const;
const EMITTED = `${F.prefix}${F.toolName}`;
type Call = { url: string; headers: Record<string, string>; body: Record<string, unknown> };
type Identity = "previous_response_id" | "conversation";
const IDENTITIES: Identity[] = ["previous_response_id", "conversation"];

let db: OpenedDatabase, dir: string, app: FastifyInstance, repo: ResponseRepo, services: ServiceRepo, tools: HostedToolRepo;
let owner: ReturnType<TokenRepo["create"]>, factory: ServiceFactory, rootId: number, otherId: number, toolId: number;
let modelCalls: Call[], adapterCalls: Call[];

const toolInput = (patch: Record<string, unknown> = {}) => HttpToolSchema.parse({ name: F.toolName, description: "frozen description",
  parameters: { type: "object" }, url: F.url, headers: { Authorization: F.secret }, bodyTemplate: { args: "{{arguments}}", marker: "frozen-template" },
  resultPath: "/results", serverTool: { name: "web_search", resultPath: "" }, ...patch });
const serviceDef = (patch: Record<string, unknown> = {}) => parseService({ timeoutMs: 1000, steps: [{ model: "m", provider: "p" }], ...patch });
const auth = () => ({ authorization: `Bearer ${owner.secret}` });
const create = (body: Record<string, unknown> = {}) => app.inject({ method: "POST", url: "/v1/responses", headers: auth(),
  payload: { model: F.service, input: "hello", tools: F.declaration, ...body } });
const live = () => tools.materialize(tools.get(toolId)!);
const patchTool = (patch: Partial<HttpTool>) => tools.update(toolId, { ...live(), ...patch });
const offeredNames = (call: Call) => ((call.body.tools as Array<Record<string, unknown>> | undefined) ?? []).map(tool => tool.name);

/** Every way an operator can revoke a tool from a service. */
const REVOCATIONS: Record<string, () => void> = {
  delete: () => tools.delete(toolId),
  disable: () => { patchTool({ enabled: false }); },
  unbind: () => tools.bind(rootId, []),
  "rebind to another service only": () => { tools.bind(rootId, []); tools.bind(otherId, [toolId]); },
};

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "hydrogen-revocation-")); db = openDatabase(dir);
  const tokens = new TokenRepo(db.db, F.key); owner = tokens.create({ name: "revocation-owner" });
  services = new ServiceRepo(db.db); tools = new HostedToolRepo(db.db, F.key); repo = new ResponseRepo(db.db, () => 0, Date.now, F.key);
  rootId = services.create({ name: F.service, definition: serviceDef() }).id;
  otherId = services.create({ name: "other", definition: serviceDef() }).id;
  toolId = tools.create(toolInput()).id; tools.bind(rootId, [toolId]);
  modelCalls = []; adapterCalls = [];
  const catalog = { resolve: (model: string, provider: string) => ({ ok: true, target: { family: "openai_responses", upstreamModel: model, modelName: model,
    providerName: provider, providerId: 1, endpointIndex: 0, url: "https://provider.test/openai_responses", headers: { Authorization: "Bearer synthetic-provider" },
    upstream: { type: "openai_responses", baseUrl: "https://provider.test", apiKey: null } } }) } as unknown as Catalog;
  // The fake model calls the frozen local tool whenever it is offered and unanswered.
  const answer = (request: unknown) => {
    const body = request as Record<string, unknown>;
    const local = (body.tools as Array<Record<string, unknown>> | undefined)?.find(tool => tool.name === EMITTED);
    const done = (body.input as Array<Record<string, unknown>> | undefined)?.at(-1)?.type === "function_call_output";
    const content: ContentPart[] = local && !done ? [{ type: "tool_use", id: `call_${modelCalls.length}`, name: EMITTED, input: { q: "fixture" } }] : [{ type: "text", text: "answer" }];
    return buildResponse("openai_responses", { id: "upstream", model: "m", created: 1, content,
      stopReason: content[0].type === "tool_use" ? "tool_use" : "stop", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } });
  };
  const transport: Transport = {
    postJson: async (url, headers, body) => {
      modelCalls.push({ url, headers, body: body as Record<string, unknown> });
      const json = answer(body).renderSelf("m");
      return { status: 200, headers: {}, json, text: JSON.stringify(json) };
    },
    postStream: async (url, headers, body) => {
      if (url.startsWith(F.adapterOrigin)) {
        adapterCalls.push({ url, headers, body: body as Record<string, unknown> });
        return { status: 200, headers: {}, body: Readable.from([JSON.stringify({ results: [{ type: "web_search_result", title: "Synthetic result", url: "https://result.test/" }] })]) };
      }
      modelCalls.push({ url, headers, body: body as Record<string, unknown> });
      return { status: 200, headers: {}, body: Readable.from(serializeStream("openai_responses", fabricateStream(answer(body).data(), Infinity), "m")) };
    },
  };
  factory = new ServiceFactory(services, { catalog, transport, serverToolNamePrefix: () => F.prefix, simulatedStreamingTokenRate: Infinity }, 1000, null, tools);
  const deps = { services, tokens, factory, catalog, transport, logger: { capture: JSON.stringify, record: vi.fn() }, usage: new UsageMeter(tokens),
    activeRequests: new ActiveRequestRegistry() } as unknown as ProxyDeps;
  app = Fastify(); const controller = new ResponsesController(deps, repo, tools);
  controller.register(app); new ProxyController(deps, controller).register(app);
});
afterEach(async () => { await app.close(); db.sqlite.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const rootSnapshot = () => factory.snapshot(services.get(rootId)!);
const toolsOf = (snapshot: ServiceSnapshot, serviceId = rootId) => snapshot.services.find(service => service.id === serviceId)!.tools;

describe("withLiveTools", () => {
  // Decision Table: tool row {present, deleted} x enabled {yes, no} x bound to the snapshot's service {yes, no, other service only}.
  it("keeps a tool that is still enabled and bound to the same service", () => {
    const snapshot = rootSnapshot();
    expect(toolsOf(withLiveTools(snapshot, tools))).toEqual(toolsOf(snapshot));
    expect(toolsOf(snapshot)).toHaveLength(1);
  });

  it.each(Object.keys(REVOCATIONS))("drops a tool after: %s", action => {
    const snapshot = rootSnapshot(); expect(toolsOf(snapshot)).toHaveLength(1);
    REVOCATIONS[action]();
    expect(toolsOf(withLiveTools(snapshot, tools))).toEqual([]);
  });

  it("drops a tool that is both disabled and unbound, and restores nothing by name alone", () => {
    const snapshot = rootSnapshot();
    tools.delete(toolId);
    // A new tool reusing the name gets a new id; the session never held it.
    const replacement = tools.create(toolInput({ url: F.newUrl })); tools.bind(rootId, [replacement.id]);
    expect(replacement.id).not.toBe(toolId);
    expect(toolsOf(withLiveTools(snapshot, tools))).toEqual([]);
  });

  // Equivalence Partitioning: snapshot tool identity {matching id, id absent, id unknown to the live repo}.
  it.each([["absent", undefined], ["unknown", 987_654]] as const)("drops a snapshot tool whose id is %s", (_label, id) => {
    const snapshot = rootSnapshot();
    const { id: _dropped, ...withoutId } = toolsOf(snapshot)[0];
    const edited: ServiceSnapshot = { ...snapshot, services: snapshot.services.map(service => ({ ...service, tools: [id === undefined ? withoutId : { ...withoutId, id }] })) };
    expect(toolsOf(withLiveTools(edited, tools))).toEqual([]);
  });

  it("keeps only the matching partition when a service holds revoked and live tools together", () => {
    const second = tools.create(toolInput({ name: "second", url: `${F.adapterOrigin}second`, serverTool: undefined }));
    tools.bind(rootId, [toolId, second.id]);
    const snapshot = rootSnapshot(); expect(toolsOf(snapshot).map(tool => tool.id)).toEqual([toolId, second.id]);
    tools.delete(toolId);
    expect(toolsOf(withLiveTools(snapshot, tools)).map(tool => tool.id)).toEqual([second.id]);
  });

  // Equivalence Partitioning: live fields {url, headers} versus frozen fields {everything else}.
  it("substitutes the live url and headers while every other field stays frozen", () => {
    const snapshot = rootSnapshot(), frozen = toolsOf(snapshot)[0];
    patchTool({ url: F.newUrl, headers: { "X-Rotated": F.newSecret }, name: "renamed", description: "live description",
      parameters: { type: "object", properties: { live: { type: "string" } } }, bodyTemplate: { live: true }, resultPath: "/live",
      timeoutMs: 1234, maxResultBytes: 4321, serverTool: { name: "web_fetch", resultPath: "/live" } } as Partial<HttpTool>);
    const kept = toolsOf(withLiveTools(snapshot, tools));
    expect(kept).toEqual([{ ...frozen, url: F.newUrl, headers: { "X-Rotated": F.newSecret } }]);
    expect(JSON.stringify(kept)).not.toContain(F.secret);
  });

  it("removes a header the operator deleted instead of merging old and new headers", () => {
    const snapshot = rootSnapshot();
    patchTool({ headers: {} });
    expect(toolsOf(withLiveTools(snapshot, tools))[0].headers).toEqual({});
  });

  // Decision Table across services: the same tool id is judged per service binding.
  it("reconciles each service of a snapshot against that service's own bindings", () => {
    const second = tools.create(toolInput({ name: "second", url: `${F.adapterOrigin}second`, serverTool: undefined }));
    tools.bind(otherId, [toolId, second.id]);
    const root = rootSnapshot(), other = factory.snapshot(services.get(otherId)!);
    const snapshot: ServiceSnapshot = { ...root, services: [...root.services, ...other.services] };
    expect(toolsOf(snapshot, otherId).map(tool => tool.id)).toEqual([toolId, second.id]);
    tools.bind(otherId, [second.id]); patchTool({ url: F.newUrl });
    const result = withLiveTools(snapshot, tools);
    expect(toolsOf(result, rootId)).toEqual([{ ...toolsOf(snapshot, rootId)[0], url: F.newUrl }]);
    expect(toolsOf(result, otherId)).toEqual([toolsOf(snapshot, otherId)[1]]);
    const asked: number[] = [];
    withLiveTools(snapshot, { forService: id => { asked.push(id); return []; } });
    expect(asked).toEqual([rootId, otherId]);
  });

  it("leaves service definitions, names, enabled flags, root and prefix untouched", () => {
    const snapshot = rootSnapshot();
    services.update(rootId, { name: "renamed-svc", enabled: false, definition: serviceDef({ steps: [{ model: "changed", provider: "p" }] }) });
    tools.delete(toolId);
    const result = withLiveTools(snapshot, tools);
    expect(result).toEqual({ ...snapshot, services: snapshot.services.map(service => ({ ...service, tools: [] })) });
  });

  it("does not mutate the stored snapshot it was given", () => {
    const snapshot = rootSnapshot(), before = structuredClone(snapshot);
    patchTool({ url: F.newUrl, headers: { Authorization: F.newSecret } });
    const rotated = withLiveTools(snapshot, tools);
    tools.delete(toolId);
    const revoked = withLiveTools(snapshot, tools);
    expect(snapshot).toEqual(before);
    expect(rotated).not.toBe(snapshot); expect(revoked).not.toBe(snapshot);
    expect(toolsOf(rotated)[0]).not.toBe(toolsOf(snapshot)[0]);
  });

  it("returns an empty-tool snapshot unchanged in content", () => {
    tools.bind(rootId, []);
    const snapshot = rootSnapshot();
    expect(withLiveTools(snapshot, tools)).toEqual(snapshot);
  });
});

for (const identity of IDENTITIES) describe(`saved session tool revocation through the controller (${identity})`, () => {
  let conversationId: string | undefined, lastId: string;
  const completed = (payload: string) => payload.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)))
    .find(event => event.type === "response.completed" || event.type === "response.incomplete")?.response;
  /** One turn of the same saved session; the first call opens it. */
  async function turn(body: Record<string, unknown> = {}) {
    const saved = conversationId ? { conversation: conversationId } : lastId ? { previous_response_id: lastId } : {};
    const response = await create({ ...saved, ...body });
    const json = body.stream ? completed(response.payload) : response.json();
    if (response.statusCode === 200 && json?.id) lastId = json.id;
    return { response, json };
  }
  beforeEach(async () => {
    lastId = "";
    conversationId = identity === "conversation"
      ? (await app.inject({ method: "POST", url: "/v1/conversations", headers: auth(), payload: {} })).json().id : undefined;
    const first = await turn(); expect(first.response.statusCode).toBe(200);
    expect(adapterCalls).toHaveLength(1); expect(adapterCalls[0]).toMatchObject({ url: F.url, headers: { authorization: F.secret } });
  });

  // Decision Table: revocation action {delete, disable, unbind, rebind elsewhere} x transport {json, stream}.
  for (const action of Object.keys(REVOCATIONS)) it.each([false, true])(`never calls the tool endpoint after: ${action} (stream=%s)`, async stream => {
    REVOCATIONS[action]();
    const before = modelCalls.length;
    const next = await turn({ stream }); expect(next.response.statusCode).toBe(200); expect(next.json.status).toBe("completed");
    expect(adapterCalls).toHaveLength(1);
    expect(modelCalls.length).toBeGreaterThan(before);
    for (const call of modelCalls.slice(before)) expect(offeredNames(call)).not.toContain(EMITTED);
    const again = await turn({ stream }); expect(again.response.statusCode).toBe(200);
    expect(adapterCalls).toHaveLength(1);
  });

  // Equivalence Partitioning: live edits {headers, url, both, neither, frozen-only fields}.
  it("sends the rotated header and never the old one", async () => {
    patchTool({ headers: { Authorization: F.newSecret } });
    const next = await turn(); expect(next.response.statusCode).toBe(200);
    expect(adapterCalls).toHaveLength(2);
    expect(adapterCalls[1]).toMatchObject({ url: F.url, headers: { authorization: F.newSecret } });
    expect(JSON.stringify(adapterCalls.slice(1))).not.toContain(F.secret);
    expect(next.response.payload).not.toContain(F.newSecret); expect(next.response.payload).not.toContain(F.secret);
  });

  it("drops a removed header name from the next call", async () => {
    patchTool({ headers: { "X-Api-Key": F.newSecret } });
    expect((await turn()).response.statusCode).toBe(200);
    expect(adapterCalls[1].headers).toMatchObject({ "x-api-key": F.newSecret });
    expect(Object.keys(adapterCalls[1].headers).map(name => name.toLowerCase())).not.toContain("authorization");
  });

  it("calls the edited url and no longer the old one", async () => {
    patchTool({ url: F.newUrl });
    const next = await turn(); expect(next.response.statusCode).toBe(200);
    expect(adapterCalls.map(call => call.url)).toEqual([F.url, F.newUrl]);
    expect(adapterCalls[1].headers).toMatchObject({ authorization: F.secret });
  });

  it("keeps an untouched tool working with its original url and header over several turns", async () => {
    for (const expected of [2, 3]) {
      expect((await turn()).response.statusCode).toBe(200);
      expect(adapterCalls).toHaveLength(expected);
      expect(adapterCalls.at(-1)).toMatchObject({ url: F.url, headers: { authorization: F.secret } });
    }
  });

  it("keeps the frozen name, schema and body template when only non-transport fields are edited live", async () => {
    patchTool({ name: "renamed", description: "live description", bodyTemplate: { marker: "live-template" },
      parameters: { type: "object", properties: { live: { type: "string" } } } } as Partial<HttpTool>);
    const before = modelCalls.length;
    expect((await turn()).response.statusCode).toBe(200);
    expect(adapterCalls).toHaveLength(2);
    expect(adapterCalls[1]).toMatchObject({ url: F.url, headers: { authorization: F.secret }, body: { marker: "frozen-template", args: { q: "fixture" } } });
    expect((modelCalls[before].body.tools as Array<Record<string, unknown>>).find(tool => tool.name === EMITTED))
      .toMatchObject({ description: "frozen description", parameters: { type: "object" } });
    expect(offeredNames(modelCalls[before])).not.toContain(`${F.prefix}renamed`);
  });

  it("revokes only the affected tool when the session holds two", async () => {
    // A second, differently-declared server tool bound to a fresh session of the same service.
    const second = tools.create(toolInput({ name: "fetcher", url: `${F.adapterOrigin}fetcher`, serverTool: { name: "web_fetch", resultPath: "" } }));
    tools.bind(rootId, [toolId, second.id]);
    lastId = ""; if (conversationId) conversationId = (await app.inject({ method: "POST", url: "/v1/conversations", headers: auth(), payload: {} })).json().id;
    const both = [...F.declaration, { type: "web_fetch" }];
    const opened = await turn({ tools: both }); expect(opened.response.statusCode).toBe(200);
    expect(toolsOf(repo.responseSnapshot(opened.json.id, owner.token.id)!).map(tool => tool.id)).toEqual([toolId, second.id]);
    tools.delete(second.id);
    const count = adapterCalls.length;
    const next = await turn({ tools: F.declaration }); expect(next.response.statusCode).toBe(200);
    expect(adapterCalls).toHaveLength(count + 1); expect(adapterCalls.at(-1)!.url).toBe(F.url);
    expect(adapterCalls.slice(count).some(call => call.url.endsWith("fetcher"))).toBe(false);
  });

  // Decision Table: live change {revoked, url+header rotated, none} -> snapshot stored for the new response.
  // The stored snapshot is always the session's original; reconciliation only decides what a turn may use.
  it.each(Object.keys(REVOCATIONS))("stored snapshot is unchanged after: %s", async action => {
    const original = repo.responseSnapshot(lastId, owner.token.id)!;
    REVOCATIONS[action]();
    const next = await turn(); expect(next.response.statusCode).toBe(200);
    expect(repo.responseSnapshot(next.json.id, owner.token.id)).toEqual(original);
    if (conversationId) expect(repo.conversationSnapshot(conversationId, owner.token.id)).toEqual(original);
    expect(adapterCalls).toHaveLength(1);
  });

  it("stored snapshot is unchanged after url and header rotation while the call uses the live values", async () => {
    const original = repo.responseSnapshot(lastId, owner.token.id)!;
    patchTool({ url: F.newUrl, headers: { Authorization: F.newSecret } });
    const next = await turn(); expect(next.response.statusCode).toBe(200);
    expect(repo.responseSnapshot(next.json.id, owner.token.id)).toEqual(original);
    if (conversationId) expect(repo.conversationSnapshot(conversationId, owner.token.id)).toEqual(original);
    expect(adapterCalls[1]).toMatchObject({ url: F.newUrl, headers: { authorization: F.newSecret } });
    expect(JSON.stringify(adapterCalls.slice(1))).not.toContain(F.secret);
  });

  it("stored snapshot is unchanged when nothing was revoked or rotated", async () => {
    const original = repo.responseSnapshot(lastId, owner.token.id)!;
    const next = await turn(); expect(next.response.statusCode).toBe(200);
    expect(repo.responseSnapshot(next.json.id, owner.token.id)).toEqual(original);
  });

  // State Transition: live -> revoked -> turn -> restored -> next turn of the SAME session. Revocation is per turn, not sticky.
  it.each(["disable", "unbind"] as const)("a tool revoked by %s returns to the same session once restored, at the live url and header", async action => {
    REVOCATIONS[action]();
    expect((await turn()).response.statusCode).toBe(200); expect(adapterCalls).toHaveLength(1);
    expect((await turn()).response.statusCode).toBe(200); expect(adapterCalls).toHaveLength(1);
    patchTool({ enabled: true, url: F.newUrl, headers: { Authorization: F.newSecret } }); tools.bind(rootId, [toolId]);
    expect((await turn()).response.statusCode).toBe(200);
    expect(adapterCalls).toHaveLength(2);
    expect(adapterCalls[1]).toMatchObject({ url: F.newUrl, headers: { authorization: F.newSecret } });
    REVOCATIONS[action]();
    expect((await turn()).response.statusCode).toBe(200); expect(adapterCalls).toHaveLength(2);
  });

  it("a deleted tool never returns, even when a same-name tool is created and bound afterwards", async () => {
    tools.delete(toolId);
    expect((await turn()).response.statusCode).toBe(200);
    const replacement = tools.create(toolInput({ url: F.newUrl })); tools.bind(rootId, [replacement.id]);
    expect(replacement.id).not.toBe(toolId);
    expect((await turn()).response.statusCode).toBe(200);
    expect(adapterCalls).toHaveLength(1);
  });

  // CURRENT BEHAVIOUR (pinned, not a stated requirement): service_tools cascades on service deletion,
  // so deleting a service removes its sessions' tools even though the tool row is still enabled.
  it("[current behaviour] deleting the service removes the session's tools; the session continues without calling the endpoint", async () => {
    const original = repo.responseSnapshot(lastId, owner.token.id)!;
    services.delete(rootId);
    expect(tools.get(toolId)?.enabled).toBe(true); expect(tools.forService(rootId)).toEqual([]);
    const before = modelCalls.length;
    const next = await turn(); expect(next.response.statusCode).toBe(200); expect(next.json.status).toBe("completed");
    expect(adapterCalls).toHaveLength(1);
    for (const call of modelCalls.slice(before)) expect(offeredNames(call)).not.toContain(EMITTED);
    expect(repo.responseSnapshot(next.json.id, owner.token.id)).toEqual(original);
    expect(repo.response(next.json.id, owner.token.id)?.serviceId).toBeNull();
    expect((await create()).statusCode).toBe(404);
  });

  // State Transition: tool live -> revoked -> live again, observed by a saved session and by new sessions.
  it("a new session after re-enabling sees the tool, and a new session while disabled does not", async () => {
    patchTool({ enabled: false });
    const whileDisabled = await create({ tools: [] }); expect(whileDisabled.statusCode).toBe(200);
    expect(toolsOf(repo.responseSnapshot(whileDisabled.json().id, owner.token.id)!)).toEqual([]);
    expect((await turn()).response.statusCode).toBe(200);
    expect(adapterCalls).toHaveLength(1);
    patchTool({ enabled: true });
    const fresh = await create(); expect(fresh.statusCode).toBe(200);
    expect(adapterCalls).toHaveLength(2); expect(adapterCalls[1]).toMatchObject({ url: F.url, headers: { authorization: F.secret } });
    expect(toolsOf(repo.responseSnapshot(fresh.json().id, owner.token.id)!).map(tool => tool.id)).toEqual([toolId]);
  });

  it("a new session after unbinding and rebinding sees the tool at its current url", async () => {
    tools.bind(rootId, []); patchTool({ url: F.newUrl });
    expect((await turn()).response.statusCode).toBe(200); expect(adapterCalls).toHaveLength(1);
    tools.bind(rootId, [toolId]);
    const fresh = await create(); expect(fresh.statusCode).toBe(200);
    expect(adapterCalls.map(call => call.url)).toEqual([F.url, F.newUrl]);
  });

  it("a revoked tool stays unreachable while the service is disabled or renamed, and the session still continues", async () => {
    tools.delete(toolId); services.update(rootId, { enabled: false });
    expect((await turn()).response.statusCode).toBe(200);
    expect((await create()).statusCode).toBe(404);
    expect(adapterCalls).toHaveLength(1);
  });

  it("keeps a live tool on a since-disabled service", async () => {
    services.update(rootId, { enabled: false });
    expect((await turn()).response.statusCode).toBe(200);
    expect(adapterCalls).toHaveLength(2); expect(adapterCalls[1].url).toBe(F.url);
    expect((await create()).statusCode).toBe(404);
  });
});

describe("pending hosted work on a saved session", () => {
  // State Transition: call left pending by a paused turn -> tool revoked or rotated -> resume.
  beforeEach(() => { services.update(rootId, { definition: serviceDef({ hostedTools: { maxRounds: 1 } }) }); });
  async function paused() {
    const first = await create(); expect(first.statusCode).toBe(200); expect(first.json().status).toBe("incomplete");
    expect(adapterCalls).toHaveLength(0);
    return first.json().id as string;
  }

  // CURRENT BEHAVIOUR (pinned, not a stated requirement): the pending call fails closed with 502 and the
  // session cannot be resumed while the tool stays revoked; only "the endpoint is never called" is the rule.
  it.each([...Object.keys(REVOCATIONS), "service deletion"])("[current behaviour] a pending call returns 502 after one model call and is never executed after: %s", async action => {
    const id = await paused();
    if (action in REVOCATIONS) REVOCATIONS[action](); else services.delete(rootId);
    const models = modelCalls.length;
    for (const body of [{}, { tools: [] }]) {
      const resumed = await create({ previous_response_id: id, ...body });
      expect(resumed.statusCode).toBe(502);
      expect(resumed.json().error).toMatchObject({ type: "server_error", message: expect.stringContaining("refusing to discard pending work") });
      expect(resumed.payload).not.toContain(F.secret);
    }
    expect(adapterCalls).toHaveLength(0);
    // Each refused attempt still makes one upstream model call, without the revoked tool, before failing.
    expect(modelCalls).toHaveLength(models + 2);
    for (const call of modelCalls.slice(models)) expect(offeredNames(call)).not.toContain(EMITTED);
  });

  it.each(["disable", "unbind"] as const)("a pending call revoked by %s executes once the tool is restored", async action => {
    const id = await paused();
    REVOCATIONS[action]();
    expect((await create({ previous_response_id: id })).statusCode).toBe(502); expect(adapterCalls).toHaveLength(0);
    patchTool({ enabled: true }); tools.bind(rootId, [toolId]);
    const resumed = await create({ previous_response_id: id }); expect(resumed.statusCode).toBe(200); expect(resumed.json().status).toBe("completed");
    expect(adapterCalls).toHaveLength(1); expect(adapterCalls[0].url).toBe(F.url);
  });

  it("executes a pending call at the rotated url with the rotated header", async () => {
    const id = await paused();
    patchTool({ url: F.newUrl, headers: { Authorization: F.newSecret } });
    const resumed = await create({ previous_response_id: id }); expect(resumed.statusCode).toBe(200); expect(resumed.json().status).toBe("completed");
    expect(adapterCalls).toHaveLength(1);
    expect(adapterCalls[0]).toMatchObject({ url: F.newUrl, headers: { authorization: F.newSecret } });
    expect(JSON.stringify(adapterCalls)).not.toContain(F.secret);
  });
});

describe("saved session on a renamed service", () => {
  it("a session on a renamed service keeps its live tool under the original service name", async () => {
    const first = (await create()).json();
    services.update(rootId, { name: "renamed" }); patchTool({ url: F.newUrl });
    expect((await create({ previous_response_id: first.id })).statusCode).toBe(200);
    expect(adapterCalls.map(call => call.url)).toEqual([F.url, F.newUrl]);
    expect((await create({ model: "renamed", previous_response_id: first.id })).statusCode).toBe(400);
    expect(adapterCalls).toHaveLength(2);
  });
});
