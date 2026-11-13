/**
 * Independent black-box review tests for the Anthropic protocol fixes.
 * R1 prewarm compatibility, R2 explicit effort precedence, R3 override validation.
 * Expectations come from the requirements and official Messages docs, not from
 * the implementation. Loopback-only upstream, synthetic keys, temporary DB.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AnthropicRequest, OpenAICompletionRequest, OpenAIResponsesRequest } from "../src/core/format";
import { FormatConversionError } from "../src/core/format/errors";
import { OverridesSchema, parseService } from "../src/execution/definition";
import { GA, clientTool, message, outputConfig, request, usage, type Wire } from "./fixtures/anthropicGa";

/** Review fixture data: every literal the cases share lives here. */
const R = Object.freeze({
  tmpPrefix: "hydrogen-review-anthropic-fixes-",
  codecModel: "m",
  opusModel: "claude-opus-5-5",
  chatUpstreamModel: "review-chat-up",
  anthropicProvider: "review-anthropic-provider",
  chatProvider: "review-chat-provider",
  responsesProvider: "review-responses-provider",
  prewarmService: "review-prewarm",
  effortServices: { anthropic: "review-effort-anthropic", chat: "review-effort-chat", responses: "review-effort-responses" },
  stepOverride: { thinking: "low", anthropicEffort: "max" },
  validEfforts: ["low", "medium", "high", "xhigh", "max"],
  invalidEfforts: ["minimal", "bogus", "", 1, "HIGH"],
  enabledThinking: { type: "enabled", budget_tokens: 1024 },
  prewarmError: /max_tokens|pre.?warm|zero|0/i,
});

const warmUsage = { ...usage, output_tokens: 0, output_tokens_details: { thinking_tokens: 0 } };
const warmReply = () => message([], { stop_reason: "max_tokens", stop_sequence: null, usage: warmUsage });

let app: FastifyInstance;
let upstream: FastifyInstance;
let c: any;
let secret: string;
let dataDir: string;
let replyMessage: Wire;
const seen: Array<{ url: string; body: Wire; headers: Wire }> = [];

function record(req: any): void {
  seen.push({ url: req.url, body: structuredClone(req.body), headers: structuredClone(req.headers) });
}

beforeAll(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), R.tmpPrefix));
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("DATA_DIR", dataDir);
  vi.stubEnv("ALLOW_PRIVATE_UPSTREAMS", "1");
  vi.stubEnv("LOG_PAYLOAD_MAX_CHARS", "0");
  vi.stubEnv("ADMIN_PASSWORD", "synthetic-review-admin-password");
  vi.stubEnv("SESSION_SECRET", "synthetic-review-session-secret-0123456789");
  upstream = Fastify();
  upstream.post("/v1/messages", async req => { record(req); return structuredClone(replyMessage); });
  upstream.post("/v1/chat/completions", async req => {
    record(req);
    return { id: "chat_review", object: "chat.completion", model: "up", choices: [{ index: 0, message: { role: "assistant", content: GA.answer }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
  });
  upstream.post("/v1/responses", async req => {
    record(req);
    return { id: "resp_review", object: "response", status: "completed", model: "up", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: GA.answer }] }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
  });
  await upstream.listen({ host: "127.0.0.1", port: 0 });
  const address = upstream.server.address();
  if (typeof address !== "object" || !address) throw new Error("loopback fixture failed to bind");
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  const { boot } = await import("../src/composition/container");
  const { buildApp } = await import("../src/app");
  c = await boot();
  const model = c.models.create({ name: GA.model });
  const providers = [
    { name: R.anthropicProvider, type: "anthropic", anthropicVersion: GA.latest, baseUrl: baseUrl.slice(0, -3), upstreamModel: R.opusModel },
    { name: R.chatProvider, type: "openai_completion", baseUrl, upstreamModel: R.chatUpstreamModel },
    { name: R.responsesProvider, type: "openai_responses", baseUrl, upstreamModel: R.chatUpstreamModel },
  ];
  for (const { upstreamModel, ...provider } of providers) {
    const created = c.providers.create({ ...provider, apiKey: GA.providerKey });
    c.mappings.create({ modelId: model.id, providerId: created.id, upstreamModel });
  }
  c.services.create({ name: R.prewarmService, definition: { timeoutMs: GA.timeoutMs, steps: [{ model: GA.model, provider: R.anthropicProvider }] } });
  const effortProviders = { anthropic: R.anthropicProvider, chat: R.chatProvider, responses: R.responsesProvider } as const;
  for (const [family, name] of Object.entries(R.effortServices)) {
    c.services.create({ name, definition: { timeoutMs: GA.timeoutMs,
      steps: [{ model: GA.model, provider: effortProviders[family as keyof typeof effortProviders], overrides: { ...R.stepOverride } }] } });
  }
  secret = c.tokens.create({ name: "review-client" }).secret;
  app = await buildApp(c);
}, 30_000);

beforeEach(() => { seen.length = 0; replyMessage = message(); });
afterAll(async () => {
  await app?.close();
  await upstream?.close();
  c?.sqlite.close();
  // Only remove the exact mkdtemp-owned directory, never an inherited DATA_DIR.
  if (dataDir && path.dirname(fs.realpathSync(dataDir)) === fs.realpathSync(os.tmpdir()) && path.basename(dataDir).startsWith(R.tmpPrefix)) fs.rmSync(dataDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function post(extra: Wire = {}, model: string = R.prewarmService) {
  return app.inject({ method: "POST", url: "/v1/messages", headers: { authorization: `Bearer ${secret}`, "anthropic-version": GA.latest }, payload: request({ model, ...extra }) });
}

/** Prewarm configurations the docs allow alongside max_tokens: 0. */
const acceptedPrewarm: Array<{ label: string; extra: Wire }> = [
  { label: "EP thinking=adaptive", extra: { thinking: { type: "adaptive" } } },
  { label: "EP thinking=adaptive + effort=medium", extra: { thinking: { type: "adaptive" }, output_config: { effort: "medium" } } },
  { label: "EP thinking=adaptive + effort=max", extra: { thinking: { type: "adaptive" }, output_config: { effort: "max" } } },
  { label: "EP thinking=disabled", extra: { thinking: { type: "disabled" } } },
  { label: "EP thinking=between_tools", extra: { thinking: { type: "between_tools" } } },
  { label: "DT adaptive + tool_choice=auto", extra: { thinking: { type: "adaptive" }, tools: [clientTool], tool_choice: { type: "auto" } } },
  { label: "DT disabled + tool_choice=none", extra: { thinking: { type: "disabled" }, tools: [clientTool], tool_choice: { type: "none" } } },
];

/** Each row has exactly one documented incompatibility; a compatible thinking mode must not rescue it. */
const rejectedPrewarm: Array<{ label: string; extra: Wire }> = [
  { label: "EP thinking=enabled", extra: { thinking: R.enabledThinking } },
  { label: "DT adaptive + stream=true", extra: { thinking: { type: "adaptive" }, stream: true } },
  { label: "DT adaptive + output_config.format", extra: { thinking: { type: "adaptive" }, output_config: outputConfig } },
  { label: "DT adaptive + tool_choice=any", extra: { thinking: { type: "adaptive" }, tools: [clientTool], tool_choice: { type: "any" } } },
  { label: "DT disabled + tool_choice=tool", extra: { thinking: { type: "disabled" }, tools: [clientTool], tool_choice: { type: "tool", name: clientTool.name } } },
  { label: "DT between_tools + tool_choice=any", extra: { thinking: { type: "between_tools" }, tools: [clientTool], tool_choice: { type: "any" } } },
];

describe("R1 Decision Table (HTTP): max_tokens=0 prewarm compatibility with thinking modes", () => {
  it.each(acceptedPrewarm)("accepts and forwards unchanged: $label", async ({ extra }) => {
    replyMessage = warmReply();
    const response = await post({ max_tokens: 0, ...extra });
    expect(response.statusCode).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0].body.max_tokens).toBe(0);
    expect(seen[0].body.thinking).toEqual(extra.thinking);
    if (extra.output_config) expect(seen[0].body.output_config).toEqual(extra.output_config);
    if (extra.tool_choice) expect(seen[0].body.tool_choice).toEqual(extra.tool_choice);
    expect(response.json()).toMatchObject({ content: [], stop_reason: "max_tokens", usage: warmUsage });
  });

  it.each(rejectedPrewarm)("rejects with 400 before any upstream call: $label", async ({ extra }) => {
    const response = await post({ max_tokens: 0, ...extra });
    expect(response.statusCode).toBe(400);
    expect(response.payload).toMatch(R.prewarmError);
    expect(seen).toHaveLength(0);
  });

  it("BVA max_tokens=1 with adaptive thinking is an ordinary request (not prewarm)", async () => {
    const response = await post({ max_tokens: 1, thinking: { type: "adaptive" } });
    expect(response.statusCode).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0].body.max_tokens).toBe(1);
    expect(seen[0].body.thinking).toEqual({ type: "adaptive" });
  });
});

describe("R1 Equivalence Partitioning (codec): AnthropicRequest parse -> render for prewarm", () => {
  const targets = [
    { label: "default target", target: { upstreamModel: R.codecModel } },
    { label: `anthropicVersion ${GA.latest}`, target: { upstreamModel: R.codecModel, anthropicVersion: GA.latest } },
  ] as const;
  const codecAccepted = acceptedPrewarm.filter(row => !row.extra.tools);
  for (const { label: targetLabel, target } of targets) {
    it.each(codecAccepted)(`renders max_tokens=0 without throwing (${targetLabel}): $label`, ({ extra }) => {
      const body = request({ max_tokens: 0, ...extra });
      const rendered: Wire = AnthropicRequest.parse(body).render(target as any);
      expect(rendered.max_tokens).toBe(0);
      expect(rendered.thinking).toEqual(extra.thinking);
      if (extra.output_config) expect(rendered.output_config).toEqual(extra.output_config);
    });
    it(`throws FormatConversionError for thinking=enabled (${targetLabel})`, () => {
      const body = request({ max_tokens: 0, thinking: R.enabledThinking });
      expect(() => AnthropicRequest.parse(body).render(target as any)).toThrow(FormatConversionError);
    });
  }
});

/** Pairs where the explicit effort differs from whatever the thinking level would derive. */
const precedence: Array<{ thinking: any; anthropicEffort: string }> = [
  { thinking: "enabled", anthropicEffort: "high" },
  { thinking: "low", anthropicEffort: "max" },
  { thinking: "high", anthropicEffort: "low" },
  { thinking: "max", anthropicEffort: "medium" },
  { thinking: "medium", anthropicEffort: "xhigh" },
  { thinking: { budget: 4096 }, anthropicEffort: "low" },
];

const families = {
  anthropic: (req: any, upstreamModel: string) => AnthropicRequest.construct(req).render({ upstreamModel })?.output_config?.effort,
  openai_completion: (req: any, upstreamModel: string) => OpenAICompletionRequest.construct(req).render({ upstreamModel }).reasoning_effort,
  openai_responses: (req: any, upstreamModel: string) => (OpenAIResponsesRequest.construct(req).render({ upstreamModel }).reasoning as Wire | undefined)?.effort,
} as const;

describe("R2 Decision Table (codec): explicit anthropicEffort beats a thinking-derived effort", () => {
  const base = () => AnthropicRequest.parse(request());

  it.each(precedence)("Anthropic withOverrides render: thinking=$thinking + effort=$anthropicEffort", overrides => {
    const rendered: Wire = base().withOverrides(overrides as any).render({ upstreamModel: R.opusModel });
    expect(rendered.output_config?.effort).toBe(overrides.anthropicEffort);
  });

  for (const [family, effortOf] of Object.entries(families)) {
    it.each(precedence)(`${family} construct: thinking=$thinking + effort=$anthropicEffort`, overrides => {
      expect(effortOf(base().withOverrides(overrides as any), R.codecModel)).toBe(overrides.anthropicEffort);
    });
    it.each(["low", "high"])(`${family}: thinking=%s without anthropicEffort still derives an effort`, thinking => {
      const effort = effortOf(base().withOverrides({ thinking } as any), R.codecModel);
      expect(typeof effort).toBe("string");
      expect(effort).not.toBe("");
    });
  }
});

describe("R2 system (HTTP): step overrides {thinking: low, anthropicEffort: max} reach every egress family", () => {
  it.each([
    { family: "anthropic", service: R.effortServices.anthropic, effort: (body: Wire) => body.output_config?.effort },
    { family: "openai_completion", service: R.effortServices.chat, effort: (body: Wire) => body.reasoning_effort },
    { family: "openai_responses", service: R.effortServices.responses, effort: (body: Wire) => body.reasoning?.effort },
  ])("$family upstream body carries the explicit effort", async ({ service, effort }) => {
    const response = await post({}, service);
    expect(response.statusCode).toBe(200);
    expect(seen).toHaveLength(1);
    expect(effort(seen[0].body)).toBe(R.stepOverride.anthropicEffort);
  });
});

describe("R3 Equivalence Partitioning: OverridesSchema anthropicEffort validation", () => {
  it.each(R.validEfforts)("accepts valid effort %j", anthropicEffort => {
    const parsed = OverridesSchema.safeParse({ anthropicEffort });
    expect(parsed.success).toBe(true);
    if (parsed.success) expect((parsed.data as Wire).anthropicEffort).toBe(anthropicEffort);
  });
  it.each(R.invalidEfforts)("rejects invalid effort %j", anthropicEffort => {
    expect(OverridesSchema.safeParse({ anthropicEffort }).success).toBe(false);
  });
  it("accepts absent anthropicEffort (field is optional)", () => {
    expect(OverridesSchema.safeParse({ thinking: "low" }).success).toBe(true);
  });
  it("accepts explicit effort combined with a thinking level", () => {
    expect(OverridesSchema.safeParse({ ...R.stepOverride }).success).toBe(true);
  });
  it.each([
    { label: "valid", anthropicEffort: "xhigh", ok: true },
    { label: "invalid", anthropicEffort: "bogus", ok: false },
  ])("service definition with a $label step effort is accepted=$ok by parseService", ({ anthropicEffort, ok }) => {
    const definition = { steps: [{ model: GA.model, provider: R.anthropicProvider, overrides: { anthropicEffort } }] };
    if (ok) expect(() => parseService(definition)).not.toThrow();
    else expect(() => parseService(definition)).toThrow();
  });
});
