/** Authorized second review addendum: explicit overrides, terminal precedence and native history. */
import { describe, expect, it } from "vitest";
import { AnthropicRequest, AnthropicResponse } from "../src/core/format";
import { buildRequest, buildResponse } from "../src/core/format/registry";
import { collectStream, fabricateStream } from "../src/core/ir/stream";
import { requireAnswer } from "../src/core/ir/answer";
import { buildStageRequest } from "../src/execution/agentContext";
import { parseService } from "../src/execution/definition";
import { runHostedTools } from "../src/execution/hostedToolLoop";
import { historyItems, historyMessages } from "../src/persistence/conversationHistory";
import { legacyAsText } from "./fixtures/generation";
import { GA, citations, drain, message, outputConfig, request, signedTurn, source, type Wire } from "./fixtures/anthropicGa";

const target = { upstreamModel: GA.upstreamModel };

describe("Decision Table TC-40 UC7 AC7: authorized explicit thinking override precedence", () => {
  it.each(["adaptive", "between_tools"])("explicit disable clears stale ingress effort from %s without dropping format", type => {
    const parsed = AnthropicRequest.parse(request({ thinking: { type }, output_config: outputConfig }));
    const rendered: Wire = parsed.withOverrides({ thinking: "disabled" }).render(target);
    expect(rendered.thinking).toEqual({ type: "disabled" });
    expect(rendered.output_config?.effort).toBeUndefined();
    expect(rendered.output_config?.format).toEqual(outputConfig.format);
  });
  it("explicit independent effort patch survives a simultaneous disable override", () => {
    const parsed = AnthropicRequest.parse(request({ thinking: { type: "adaptive" }, output_config: outputConfig }));
    const rendered: Wire = parsed.withOverrides({ thinking: "disabled", anthropicEffort: "low" } as any).render(target);
    expect(rendered.thinking).toEqual({ type: "disabled" });
    expect(rendered.output_config).toEqual({ ...outputConfig, effort: "low" });
  });
  it("wire-disabled plus independent effort stays intact when there is no override", () => {
    const parsed = AnthropicRequest.parse(request({ thinking: { type: "disabled" }, output_config: { ...outputConfig, effort: "low" } }));
    const rendered: Wire = parsed.render(target);
    expect(rendered.thinking).toEqual({ type: "disabled" });
    expect(rendered.output_config).toEqual({ ...outputConfig, effort: "low" });
  });
});

describe("Decision Table TC-41 UC9 AC9: canonical terminal intent wins stale wire metadata", () => {
  it("canonical pause_turn overrides previously parsed native tool_use stop reason", async () => {
    const parsed = AnthropicResponse.parse(message([{ type: "text", text: GA.answer }], { stop_reason: "tool_use", stop_sequence: null }));
    const changed = { ...parsed.data(), stopReason: "pause_turn" as const };
    expect(buildResponse("anthropic", changed).render("anthropic", GA.service).stop_reason).toBe("pause_turn");
    const collected = await collectStream(fabricateStream(changed, Infinity));
    expect(buildResponse("anthropic", collected.data).render("anthropic", GA.service).stop_reason).toBe("pause_turn");
  });
  it.each(["model_context_window_exceeded", "future_ga_reason"])("unchanged canonical termination still preserves native %s", raw => {
    const parsed = AnthropicResponse.parse(message(undefined, { stop_reason: raw, stop_sequence: null }));
    expect(buildResponse("anthropic", parsed.data()).render("anthropic", GA.service).stop_reason).toBe(raw);
  });
});

describe("State Transition TC-42 UC8/UC10 AC8/AC10: initial/full canonical parts are actionable answers", () => {
  const actions: Array<{ label: string; event: Wire }> = [
    { label: "initial text_start part", event: { type: "text_start", index: 0, part: { type: "text", text: "Initial answer" } } },
    { label: "complete text part", event: { type: "content_part", index: 0, part: { type: "text", text: "Whole answer", citations: [citations[0]] } } },
    { label: "complete client tool call", event: { type: "content_part", index: 0, part: { type: "tool_use", id: "toolu_action", name: "lookup", input: {} } } },
    { label: "required native server call", event: { type: "content_part", index: 0, part: { type: "opaque", family: "anthropic", required: true, value: { type: "server_tool_use", id: "srvtoolu_action", name: "web_search", input: { query: "fixture" } } } } },
  ];
  it.each(actions)("does not mark $label as an empty answer", async ({ event }) => {
    const events = [event, { type: "finish", stopReason: "stop", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } }];
    const guarded = await drain(requireAnswer(source(events as any)));
    expect(guarded.at(-1)).toEqual(events.at(-1));
  });
  it.each([
    { type: "text_start", index: 0, part: { type: "text", text: "" } },
    { type: "content_part", index: 0, part: { type: "text", text: "   " } },
    { type: "content_part", index: 0, part: { type: "reasoning", text: "Thought only" } },
  ])("retains the blank/reasoning-only safeguard for %j", async event => {
    const guarded = await drain(requireAnswer(source([event, { type: "finish", stopReason: "stop" }] as any)));
    expect(guarded.at(-1)).toMatchObject({ type: "finish", error: expect.stringMatching(/answer/i) });
  });
});

describe("State Transition TC-43 UC3/UC6 AC3/AC6: origin survives full-history staging and appends", () => {
  const seed = () => AnthropicRequest.parse(request({ messages: [
    { role: "user", content: [{ type: "text", text: "First" }] },
    { role: "assistant", content: signedTurn },
    { role: "user", content: [{ type: "text", text: "Continue" }] },
  ] }));
  it("conversation item roundtrip retains native message authority; unproven legacy replay becomes text (ARCH 9.1)", () => {
    const parsed = seed();
    const before = structuredClone(parsed.messages);
    // Client-echoed raw signatures carry no v2 proof: stored history keeps the
    // native message authority and block order, but the legacy replay fields
    // become text once (ARCH 9.1 step 2, D3, 0.2 "Raw client signatures").
    const stored = historyMessages(historyItems(parsed.messages));
    expect(stored).toEqual(legacyAsText(before));
    expect(stored[1]).toMatchObject({ anthropic: true });
    expect(JSON.stringify(stored)).not.toMatch(/opaque-signature|opaque-redacted|second-opaque-signature/);
    expect(parsed.messages).toEqual(before);
  });
  it("full-history stage keeps native messages including origin and block order", () => {
    const parsed = seed();
    const stage = (parseService({ kind: "micro_agent", stages: [{ name: "native", input: [], steps: [{ model: "m", provider: "p" }] }] }) as any).stages[0];
    const staged = buildStageRequest(parsed, stage, new Map(), new Map(), false);
    expect(staged.messages).toEqual(parsed.messages);
    expect(AnthropicRequest.construct(staged).render(target).messages).toEqual(parsed.render(target).messages);
  });
  it("hosted response append marks native assistant history and preserves exact wire blocks", async () => {
    const parsed = seed();
    const response = AnthropicResponse.parse(message(signedTurn));
    const executor = { invoke: async () => ({ attempts: 1, attemptPath: [], result: { ok: true, value: {
      family: "anthropic", providerName: "fixture", modelName: "fixture", upstreamModel: GA.upstreamModel,
      upstreamRequest: {}, response,
    } } }) };
    const transport = { postStream: async () => { throw new Error("no tools declared; never execute transport"); } };
    const run = await runHostedTools(executor as any, parsed, [], transport as any, { sessionId: "ga-history-fixture" });
    const appended = run.history.at(-1) as Wire;
    expect(appended.role).toBe("assistant");
    expect(appended.anthropic).toBe(true);
    expect(appended.content).toEqual(response.content);
    const rebuilt = buildRequest("anthropic", { ...parsed.data(), messages: run.history } as any);
    expect(rebuilt.render(target).messages.at(-1).content).toEqual(signedTurn);
  });
});
