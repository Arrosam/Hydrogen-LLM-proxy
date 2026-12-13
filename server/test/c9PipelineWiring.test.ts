/**
 * C9 probes (pipeline wiring, ARCH §4.1, §6.5, §7). Written by the C9
 * implementer (no separate-context test agent was available in this session);
 * black-box through public entry points: client parse + restore, ModelService
 * per-attempt projection and stamping, the client render with a sealer, the
 * round trip's URL choice, the file pre-pass and provider error mapping.
 */
import { describe, expect, it } from "vitest";
import { Readable } from "node:stream";
import "../src/core/format/index";
import { parseClientRequest, publicCallId, PUBLIC_CALL_ID } from "../src/core/format/registry";
import { ModelService, responseGeneration } from "../src/execution/modelService";
import { needsUrlFileInlining } from "../src/execution/fileFetch";
import { providerFailure } from "../src/core/upstream/providerError";
import { createReplayEnvelope } from "../src/core/envelope/restore";
import { ReplayKeyring } from "../src/security/replayKeys";
import type { Catalog } from "../src/catalog/catalog";
import type { Transport } from "../src/core/upstream/transport";
import type { Family } from "../src/core/ir/params";
import { parseStream, PublicCallIds, serializeStream } from "../src/core/format/registry";
import { withoutReasoning } from "../src/core/ir/stream";
import { newGenerationTurn } from "../src/core/ir/content";
import { generationDelivery } from "../src/transport/responseWire";
import { ReplayHarness } from "./fixtures/rewrite/harness";
import { CLIENTS } from "./fixtures/rewrite/clients";
import { RAW, TEXT } from "./fixtures/rewrite/constants";
import { byteChunks, TURNS, UPSTREAMS } from "./fixtures/rewrite/upstreams";

type Json = Record<string, any>;

const DATA = Object.freeze({
  MASTER: Buffer.alloc(32, 0x42),
  TOKEN_ID: 3,
  KEY_HASH: "probe-key-hash",
  SERVICE: "svc",
  FIRST_PARTY: "https://api.anthropic.com/v1",
  GATEWAY: "https://anthropic-gw.probe.example/v1",
  OTHER_GATEWAY: "https://second-gw.probe.example/v1",
  MODEL: "claude-probe",
  THINKING: "Readable foreign thinking.",
  SIGNATURE: "RAWSIGNATUREPROBE01",
  NATIVE_TOOL_ID: "toolu_PROBENATIVE01",
  BUFFERED_URL: "https://g.probe.example/v1beta/models/m:generateContent",
  STREAM_URL: "https://g.probe.example/v1beta/models/m:streamGenerateContent?alt=sse",
});

/** Provider rows the fake catalog resolves; step.provider selects one. */
const ROWS: Record<string, { id: number; baseUrl: string; family: Family }> = {
  first: { id: 1, baseUrl: DATA.FIRST_PARTY, family: "anthropic" },
  gateway: { id: 2, baseUrl: DATA.GATEWAY, family: "anthropic" },
  other: { id: 3, baseUrl: DATA.OTHER_GATEWAY, family: "anthropic" },
};

function catalog(): Catalog {
  return { exists: () => true, resolve: (model: string, provider: string) => {
    const row = ROWS[provider]!;
    return { ok: true, target: { family: row.family, upstreamModel: model, url: row.baseUrl + "/messages", headers: {},
      modelName: model, providerName: provider, providerId: row.id, endpointIndex: 0, upstream: { type: row.family, baseUrl: row.baseUrl, apiKey: null } } };
  } } as unknown as Catalog;
}

interface Capture { bodies: Json[]; urls: string[] }

/** A fake upstream: each call takes the next scripted [status, body]. */
function transport(script: Array<[number, Json]>, capture: Capture): Transport {
  const next = (url: string, body: unknown): [number, Json] => {
    capture.bodies.push(structuredClone(body as Json)); capture.urls.push(url);
    return script.shift()!;
  };
  return {
    async postJson(url, _h, body) { const [status, json] = next(url, body); return { status, headers: {}, json, text: JSON.stringify(json) }; },
    async postStream(url, _h, body) { const [status] = next(url, body); return { status, headers: {}, body: Readable.from([]) }; },
  };
}

const anthropicAnswer = (content: Json[]): Json => ({ id: "msg_up", type: "message", role: "assistant", model: DATA.MODEL, content,
  stop_reason: content.some(b => b.type === "tool_use") ? "tool_use" : "end_turn", usage: { input_tokens: 3, output_tokens: 2 } });

const service = (providers: string[], script: Array<[number, Json]>, capture: Capture) =>
  new ModelService({ timeoutMs: 1000, steps: providers.map(provider => ({ model: DATA.MODEL, provider, retry: { maxAttempts: 1 } })) } as never,
    { catalog: catalog(), transport: transport(script, capture) });

const keyring = new ReplayKeyring(DATA.MASTER);
const envelope = createReplayEnvelope(keyring);
const binding = keyring.clientBinding(DATA.TOKEN_ID, DATA.KEY_HASH);

/** A Chat client turn whose assistant history carries readable reasoning of unknown origin. */
const chatWithForeignThinking = (): Json => ({ model: DATA.SERVICE, max_tokens: 64, messages: [
  { role: "user", content: "q1" },
  { role: "assistant", content: "a1", reasoning_content: DATA.THINKING },
  { role: "user", content: "q2" },
] });

const thinkingBlocks = (body: Json): Json[] => (body.messages as Json[]).flatMap(m => Array.isArray(m.content) ? m.content : []).filter(b => b.type === "thinking" || b.type === "redacted_thinking");

describe("C9 D1: carried unknown-origin reasoning never reaches a first-party Anthropic upstream unsigned", () => {
  it("a provider on api.anthropic.com resolves to drop: no thinking block upstream", async () => {
    const capture: Capture = { bodies: [], urls: [] };
    const request = parseClientRequest("openai_completion", chatWithForeignThinking(), undefined, { envelope, binding }).request;
    const inv = await service(["first"], [[200, anthropicAnswer([{ type: "text", text: "ok" }])]], capture).invoke(request, undefined, { replayKeys: keyring });
    expect(inv.result.ok).toBe(true);
    expect(thinkingBlocks(capture.bodies[0]!)).toEqual([]);
    expect(JSON.stringify(capture.bodies[0])).not.toContain(DATA.THINKING);
  });

  it("a non-preset gateway keeps the default carry: the readable thinking arrives as thinking, without a signature", async () => {
    const capture: Capture = { bodies: [], urls: [] };
    const request = parseClientRequest("openai_completion", chatWithForeignThinking(), undefined, { envelope, binding }).request;
    await service(["gateway"], [[200, anthropicAnswer([{ type: "text", text: "ok" }])]], capture).invoke(request, undefined, { replayKeys: keyring });
    const blocks = thinkingBlocks(capture.bodies[0]!);
    expect(blocks.map(b => b.thinking)).toEqual([DATA.THINKING]);
    expect(blocks.every(b => b.signature === undefined)).toBe(true);
  });
});

describe("C9 pipeline: stamp the actual producer, seal, restore and replay natively", () => {
  it("a turn returned by the producer comes back with its native signature and tool id; the client saw only a short handle", async () => {
    const capture: Capture = { bodies: [], urls: [] };
    const answer = anthropicAnswer([{ type: "thinking", thinking: "plan", signature: DATA.SIGNATURE },
      { type: "tool_use", id: DATA.NATIVE_TOOL_ID, name: "get", input: { q: 1 } }]);
    const svc = service(["gateway"], [[200, answer], [200, anthropicAnswer([{ type: "text", text: "done" }])]], capture);
    const first = parseClientRequest("anthropic", { model: DATA.SERVICE, max_tokens: 64, messages: [{ role: "user", content: "go" }] }, undefined, { envelope, binding }).request;
    const inv = await svc.invoke(first, undefined, { replayKeys: keyring });
    if (!inv.result.ok) throw new Error(inv.result.message);
    const generation = responseGeneration(inv.result.value.response.content)!;
    const sealer = envelope.createSealer(binding, generation.source, generation.turn);
    const shown = inv.result.value.response.render("anthropic", DATA.SERVICE, { sealer }) as Json;
    const wire = JSON.stringify(shown);
    expect(wire).not.toContain(DATA.NATIVE_TOOL_ID);
    expect(wire).not.toContain(DATA.SIGNATURE);
    const call = (shown.content as Json[]).find(b => b.type === "tool_use")!;
    expect(call.id).toBe(publicCallId(DATA.NATIVE_TOOL_ID));
    expect(call.id.length).toBeLessThanOrEqual(40);

    const second = parseClientRequest("anthropic", { model: DATA.SERVICE, max_tokens: 64, messages: [
      { role: "user", content: "go" },
      { role: "assistant", content: shown.content },
      { role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: "r" }] },
    ] }, undefined, { envelope, binding });
    expect(second.restore?.generations).toBe(1);
    await svc.invoke(second.request, undefined, { replayKeys: keyring });
    const upstream = JSON.stringify(capture.bodies[1]);
    expect(upstream).toContain(DATA.SIGNATURE);
    expect(upstream).toContain(DATA.NATIVE_TOOL_ID);
    expect(upstream).not.toContain(call.id);
  });

  it("fallback: a failed first step leaves no trace; the winning step is the stamped producer", async () => {
    const capture: Capture = { bodies: [], urls: [] };
    const request = parseClientRequest("anthropic", { model: DATA.SERVICE, max_tokens: 64, messages: [{ role: "user", content: "go" }] }).request;
    const inv = await service(["gateway", "other"], [[503, { error: { type: "overloaded_error", message: "busy" } }],
      [200, anthropicAnswer([{ type: "text", text: "ok" }])]], capture).invoke(request, undefined, { replayKeys: keyring });
    if (!inv.result.ok) throw new Error(inv.result.message);
    expect(responseGeneration(inv.result.value.response.content)!.source.provider).toBe(keyring.producerKey(ROWS.other!.id, DATA.OTHER_GATEWAY));
  });

  it("a replay rejection is flagged, not retried on its step, and the next step still runs", async () => {
    const capture: Capture = { bodies: [], urls: [] };
    const request = parseClientRequest("anthropic", { model: DATA.SERVICE, max_tokens: 64, messages: [{ role: "user", content: "go" }] }).request;
    const inv = await service(["gateway", "other"], [[400, { type: "error", error: { type: "invalid_request_error", message: "Invalid signature in thinking block" } }],
      [200, anthropicAnswer([{ type: "text", text: "ok" }])]], capture).invoke(request, undefined, { replayKeys: keyring });
    expect(inv.result.ok).toBe(true);
    expect(capture.bodies).toHaveLength(2);
    expect(JSON.stringify(inv.attemptPath)).toContain("replay rejected");
  });
});

describe("C9 boundaries", () => {
  it("public handles: deterministic, idempotent, prefixed and within 40 characters", () => {
    const handle = publicCallId(DATA.NATIVE_TOOL_ID);
    expect(handle.startsWith(PUBLIC_CALL_ID.PREFIX)).toBe(true);
    expect(handle).toHaveLength(PUBLIC_CALL_ID.PREFIX.length + PUBLIC_CALL_ID.HASH_CHARS);
    expect(publicCallId(handle)).toBe(handle);
    expect(publicCallId("x".repeat(500)).length).toBeLessThanOrEqual(40);
  });

  it("Google URL capability: only Cloud Storage / Files API URIs travel as URLs", () => {
    const req = (url: string) => parseClientRequest("anthropic", { model: DATA.SERVICE, max_tokens: 8, messages: [{ role: "user", content: [
      { type: "document", source: { type: "url", url } }] }] }).request;
    expect(needsUrlFileInlining(req("gs://bucket/a.pdf"), "google_generative_ai")).toBe(false);
    expect(needsUrlFileInlining(req("https://generativelanguage.googleapis.com/v1beta/files/abc"), "google_generative_ai")).toBe(false);
    expect(needsUrlFileInlining(req("https://example.org/a.pdf"), "google_generative_ai")).toBe(true);
    expect(needsUrlFileInlining(req("https://example.org/a.pdf"), "anthropic")).toBe(false);
  });

  it.each([
    [{ error: { code: 429, message: "quota", status: "RESOURCE_EXHAUSTED" } }, 429],
    [{ error: { message: "down", status: "UNAVAILABLE" } }, 503],
    [{ error: { code: 400, message: "bad", status: "INVALID_ARGUMENT" } }, 400],
    [{ error: { message: "x", code: "context_length_exceeded" } }, 400],
  ])("Google error envelopes map to their HTTP status (%#)", (body, status) => {
    expect(providerFailure(body).status).toBe(status);
  });
});
describe("C9 live relay: reasoning hidden by presentation is still sealed (ARCH O8)", () => {
  const drain = async (stream: AsyncIterable<string>): Promise<string> => { let out = ""; for await (const s of stream) out += s; return out; };

  /** One live relay of the scripted Anthropic turn to `client`, optionally
   * behind the presentation filter that hides all reasoning. */
  async function relay(client: Family, hide: boolean) {
    const h = new ReplayHarness();
    const target = h.target("anthropic");
    const first = h.ingest(client, CLIENTS[client].request([{ kind: "user", text: TEXT.PROMPT }]));
    const { projected } = await h.egress(first.data, target);
    const source = await h.capture(target, projected);
    const generation = { source, turn: newGenerationTurn(), calls: new PublicCallIds() };
    const delivery = generationDelivery({ model: "svc" }, generation, g => h.envelope.createSealer(h.binding, g.source, g.turn));
    const upstream = UPSTREAMS.anthropic.sse(UPSTREAMS.anthropic.response(TURNS.FIRST));
    // The presentation filter runs after the tap, exactly as the proxy relay does.
    const tapped = delivery.observe(parseStream("anthropic", byteChunks(upstream)));
    const wire = await drain(serializeStream(client, hide ? withoutReasoning(tapped) : tapped, delivery.ctx, generation.calls));
    return { h, target, wire };
  }

  it("openai_responses client: the hidden reasoning's records are still delivered (same carrier count as unfiltered)", async () => {
    const count = async (hide: boolean) => {
      const { wire } = await relay("openai_responses", hide);
      expect(wire).not.toContain(RAW.ANTHROPIC_SIG_1);
      return CLIENTS.openai_responses.view(CLIENTS.openai_responses.assemble(wire)).carriers.length;
    };
    expect(await count(true)).toBe(await count(false));
  });

  // Responses is covered above by carrier count only: its echo does not restore
  // even without a filter at this commit (restore reports the values as ignored).
  for (const client of ["anthropic", "openai_completion", "google_generative_ai"] as const) {
    it(`${client} client: the relay hides the thinking, the next turn restores it natively for its producer`, async () => {
      const { h, target, wire } = await relay(client, true);
      expect(wire).not.toContain(TEXT.THINKING_1);
      expect(wire).not.toContain(RAW.ANTHROPIC_SIG_1);
      expect(wire).not.toContain(RAW.ANTHROPIC_REDACTED);

      const received = { family: client, body: CLIENTS[client].assemble(wire) };
      const results = CLIENTS[client].toolCalls(received).map(call => ({ id: call.id, name: call.name, output: TEXT.TOOL_RESULT_1 }));
      const second = h.ingest(client, CLIENTS[client].request([{ kind: "user", text: TEXT.PROMPT }, { kind: "assistant", received },
        ...(results.length ? [{ kind: "results" as const, results }] : [{ kind: "user" as const, text: TEXT.FOLLOW_UP }])]));
      const body = JSON.stringify((await h.egress(second.data, target)).body);
      expect(body).toContain(RAW.ANTHROPIC_SIG_1);
      expect(body).toContain(TEXT.THINKING_1);
      expect(body).toContain(RAW.ANTHROPIC_REDACTED);
    });
  }
});