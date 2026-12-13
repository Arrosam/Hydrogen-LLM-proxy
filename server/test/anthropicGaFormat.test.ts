/** Independent test-first oracle: docs/features/anthropic-protocol-tests.md, UC3–UC9. */
import { describe, expect, it } from "vitest";
import { AnthropicRequest, AnthropicResponse, OpenAICompletionRequest, OpenAIResponsesRequest } from "../src/core/format";
import {
  GA, browserCall, browserState, browserToolset, citations, clientTool, message, nativeCall, nativeResults,
  outputConfig, programmaticCall, request, searchResult, signedTurn, textDocument, usage, type Wire,
} from "./fixtures/anthropicGa";

const target = { upstreamModel: GA.upstreamModel };
const roundtrip = (body: Wire): Wire => AnthropicRequest.construct(AnthropicRequest.parse(structuredClone(body))).render(target);
const responseWire = (body: Wire): Wire => AnthropicResponse.parse(structuredClone(body)).render("anthropic", GA.service);
const otherFamilies = [OpenAICompletionRequest, OpenAIResponsesRequest] as const;

// Native history is an append-only protocol: role, citation pointers, opaque signatures,
// caller metadata and array/object result shapes are semantic, not cosmetic passthrough.
describe("EP UC3: system authority and exact assistant history", () => {
  const conversation = [
    { role: "user", content: [{ type: "text", text: "First question." }] },
    { role: "system", content: [{ type: "text", text: "New standing instruction.", cache_control: { type: "ephemeral" } }] },
    { role: "assistant", content: [{ type: "text", text: "First reply." }] },
    { role: "user", content: [{ type: "text", text: "Second question." }] },
    { role: "system", content: [{ type: "text", text: "Newest standing instruction." }] },
  ];
  it("preserves the top-level system and each in-order system message without demotion or hoisting", () => {
    const system = [{ type: "text", text: "Original system.", cache_control: { type: "ephemeral", ttl: "1h" } }];
    const body = request({ system, messages: conversation });
    const before = structuredClone(body);
    const out = roundtrip(body);
    expect(out.system).toEqual(system);
    expect(out.messages).toEqual(conversation);
    expect(body).toEqual(before);
  });

  it("keeps positioned system authority and order when mapped to Chat Completions", () => {
    const plain = conversation.map(({ role, content }) => ({ role, content: content.map(block => block.text).join("") }));
    const out: Wire = OpenAICompletionRequest.construct(AnthropicRequest.parse(request({ messages: plain }))).render(target);
    expect(out.messages.map((m: Wire) => m.role)).toEqual(plain.map(m => m.role));
    for (const [index, expected] of plain.entries()) {
      const content = out.messages[index].content;
      expect(typeof content === "string" ? content : content.map((block: Wire) => block.text).join("")).toBe(expected.content);
    }
  });

  it("keeps positioned system messages in Responses input, not global instructions", () => {
    const messages = [
      { role: "user", content: [{ type: "text", text: "Question" }] },
      { role: "system", content: [{ type: "text", text: "Instruction starts here" }] },
    ];
    const out: Wire = OpenAIResponsesRequest.construct(AnthropicRequest.parse(request({ messages }))).render(target);
    expect(out.instructions).toBeUndefined();
    expect(out.input.map((m: Wire) => m.role)).toEqual(["user", "system"]);
    expect(JSON.stringify(out.input[1])).toContain("Instruction starts here");
  });

  it("replays all signed, redacted, native-result and tool blocks in exact original order", () => {
    const messages = [
      { role: "user", content: [{ type: "text", text: "Fetch notes" }] },
      { role: "assistant", content: signedTurn },
      { role: "user", content: [{ type: "tool_result", tool_use_id: programmaticCall.id, content: "done" }] },
    ];
    const original = structuredClone(messages);
    expect(roundtrip(request({ messages })).messages).toEqual(messages);
    expect(messages).toEqual(original);
    expect(responseWire(message(signedTurn)).content).toEqual(signedTurn);
  });
});

describe("EP UC4: document source and citations contract", () => {
  const sources: Wire[] = [
    textDocument.source,
    { type: "content", content: "Unchunked custom source string." },
    { type: "content", content: [{ type: "text", text: "First chunk" }, { type: "text", text: "Second chunk" }] },
  ];
  it.each(sources)("preserves source, context, title, citations and cache_control: %j", source => {
    const document = { ...textDocument, source };
    const out = roundtrip(request({ messages: [{ role: "user", content: [document, { type: "text", text: "Summarize" }] }] }));
    expect(out.messages[0].content).toEqual([document, { type: "text", text: "Summarize" }]);
  });

  it.each(citations)("preserves the $type citation on its own text block", citation => {
    const blocks = [
      { type: "text", text: "Uncited introduction." },
      { type: "text", text: "Cited claim.", citations: [citation] },
      { type: "text", text: "Uncited ending." },
    ];
    expect(responseWire(message(blocks)).content).toEqual(blocks);
    const out = roundtrip(request({ messages: [
      { role: "user", content: [textDocument] }, { role: "assistant", content: blocks },
      { role: "user", content: [{ type: "text", text: "Continue" }] },
    ] }));
    expect(out.messages[1].content).toEqual(blocks);
  });

  it("keeps distinct claims and different citation indices instead of coalescing adjacent text", () => {
    const blocks = citations.map((citation, index) => ({ type: "text", text: `Claim ${index}.`, citations: [citation] }));
    expect(responseWire(message(blocks)).content).toEqual(blocks);
  });
});

describe("EP UC5: tool definitions and namespace/provenance", () => {
  const flags: Wire[] = [
    { strict: true }, { strict: false }, { input_examples: [{ query: "green" }, { query: "你好🙂" }] },
    { defer_loading: true }, { defer_loading: false }, { allowed_callers: ["direct"] },
    { allowed_callers: ["code_execution_20260120"] },
    { eager_input_streaming: true }, { eager_input_streaming: false }, { eager_input_streaming: null },
  ];
  it.each(flags)("preserves explicit user-tool options without truthiness stripping: %j", flag => {
    const tool = { ...clientTool, ...flag };
    const out = roundtrip(request({ tools: [tool] }));
    expect(out.tools).toEqual([tool]);
  });

  it("preserves compatible combined strict/examples/eager options", () => {
    const tool = { ...clientTool, strict: true, input_examples: [{ query: "green" }], allowed_callers: ["direct"], defer_loading: false, eager_input_streaming: false };
    expect(roundtrip(request({ tools: [tool] })).tools).toEqual([tool]);
  });

  it.each([
    { type: "web_search_20250305", name: "web_search", max_uses: 3, allowed_domains: ["source.invalid"], user_location: { type: "approximate", city: "Auckland", country: "NZ", timezone: "Pacific/Auckland" }, strict: true, defer_loading: false },
    { type: "web_fetch_20250910", name: "web_fetch", max_uses: 2, blocked_domains: ["blocked.invalid"], citations: { enabled: true }, max_content_tokens: 2048, allowed_callers: ["direct"] },
    { type: "code_execution_20260120", name: "code_execution", strict: false, allowed_callers: ["direct"] },
    { type: "tool_search_tool_regex_20251119", name: "tool_search_tool_regex" },
  ])("keeps native server-tool definitions and provider configuration intact: %j", tool => {
    expect(roundtrip(request({ tools: [tool] })).tools).toEqual([tool]);
  });

  it.each([browserToolset, { type: "computer_toolset_20260801", allowed_callers: ["direct"] }])("keeps parameterless toolset declaration %j", tool => {
    expect(roundtrip(request({ tools: [tool] })).tools).toEqual([tool]);
  });

  it.each([browserCall, programmaticCall, { ...programmaticCall, caller: { type: "direct" }, toolset_name: null }])("keeps caller/toolset_name on tool_use: %j", call => {
    expect(responseWire(message([call], { stop_reason: "tool_use" })).content).toEqual([call]);
    const messages = [{ role: "assistant", content: [call] }, { role: "user", content: [{ type: "tool_result", tool_use_id: call.id, content: "done", ...(call.toolset_name ? { toolset_name: call.toolset_name } : {}) }] }];
    expect(roundtrip(request({ messages })).messages).toEqual(messages);
  });

  it.each([textDocument, searchResult, { type: "tool_reference", tool_name: "lookup" }, browserState])("preserves nested tool_result content $type", nested => {
    const result = { type: "tool_result", tool_use_id: browserCall.id, toolset_name: "browser", is_error: false, content: [nested] };
    const out = roundtrip(request({ messages: [{ role: "assistant", content: [browserCall] }, { role: "user", content: [result] }] }));
    expect(out.messages[1].content).toEqual([result]);
  });

  it("preserves mixed nested result order and error/empty-string distinctions", () => {
    const contents: Wire[] = [textDocument, { type: "text", text: "" }, searchResult, { type: "tool_reference", tool_name: "lookup" }];
    const result = { type: "tool_result", tool_use_id: "toolu_1", is_error: true, content: contents, cache_control: { type: "ephemeral" } };
    const out = roundtrip(request({ messages: [{ role: "user", content: [result] }] }));
    expect(out.messages[0].content).toEqual([result]);
  });
});

describe("EP UC6: native server tools are not local tool receipts", () => {
  it.each(nativeResults)("preserves $type payload including object/array and provenance", result => {
    const blocks = [nativeCall, result, { type: "text", text: GA.answer }];
    const out = responseWire(message(blocks));
    expect(out.content).toEqual(blocks);
    const replay = roundtrip(request({ messages: [{ role: "assistant", content: blocks }, { role: "user", content: [{ type: "text", text: "Continue" }] }] }));
    expect(replay.messages[0].content).toEqual(blocks);
  });

  it("retains complete native history between thinking and the final answer", () => {
    const blocks = [{ type: "thinking", thinking: "", signature: GA.signature }, nativeCall, ...nativeResults, { type: "text", text: GA.answer }];
    expect(responseWire(message(blocks)).content).toEqual(blocks);
  });

  for (const family of ["openai_completion", "openai_responses"] as const) {
    it.each([
      { label: "toolset member provenance", content: [browserCall] },
      { label: "programmatic caller provenance", content: [programmaticCall] },
      { label: "native server result object", content: [nativeCall, nativeResults[2]] },
    ])(`Decision Table R12: ${family} response rejects unfaithful $label`, ({ content }) => {
      const parsed = AnthropicResponse.parse(message(content));
      expect(() => parsed.render(family, GA.service)).toThrow();
    });
  }
});

describe("EP UC7: native thinking and output_config", () => {
  const modes: Wire[] = [
    { type: "enabled", budget_tokens: 2048, display: "omitted" },
    { type: "enabled", budget_tokens: 2048, display: "summarized" },
    { type: "adaptive", display: "omitted" }, { type: "adaptive", display: "summarized" },
    { type: "between_tools" },
    { type: "disabled" },
  ];
  it.each(modes)("does not synthesize a different thinking mode or display: %j", thinking => {
    const out = roundtrip(request({ max_tokens: 4096, thinking }));
    expect(out.thinking).toEqual(thinking);
    expect(out.max_tokens).toBe(4096);
    expect(out.output_config).toBeUndefined();
  });

  it.each(["low", "medium", "high", "xhigh", "max"])("preserves native effort=%s without clamping it", effort => {
    const out = roundtrip(request({ output_config: { effort } }));
    expect(out.output_config).toEqual({ effort });
  });

  it("preserves format and effort together with native thinking", () => {
    const thinking = { type: "adaptive", display: "omitted" };
    const out = roundtrip(request({ thinking, output_config: outputConfig }));
    expect(out.thinking).toEqual(thinking);
    expect(out.output_config).toEqual(outputConfig);
  });

  it("maps a faithful JSON schema and effort to Chat Completions", () => {
    const out: Wire = OpenAICompletionRequest.construct(AnthropicRequest.parse(request({ output_config: outputConfig }))).render(target);
    expect(out.reasoning_effort).toBe("high");
    expect(out.response_format).toMatchObject({ type: "json_schema", json_schema: { schema: outputConfig.format.schema } });
  });

  it("maps a faithful JSON schema and effort to Responses", () => {
    const out: Wire = OpenAIResponsesRequest.construct(AnthropicRequest.parse(request({ output_config: outputConfig }))).render(target);
    expect(out.reasoning).toMatchObject({ effort: "high" });
    expect(out.text?.format).toMatchObject({ type: "json_schema", schema: outputConfig.format.schema });
  });

  const unfaithful: Array<{ label: string; extra: Wire }> = [
    { label: "between_tools", extra: { thinking: { type: "between_tools" } } },
    { label: "deferred tool", extra: { tools: [{ ...clientTool, defer_loading: true }] } },
    { label: "programmatic caller contract", extra: { tools: [{ ...clientTool, allowed_callers: ["code_execution_20260120"] }] } },
    { label: "eager streaming contract", extra: { tools: [{ ...clientTool, eager_input_streaming: true }] } },
    { label: "toolset member namespace", extra: { tools: [browserToolset], messages: [{ role: "assistant", content: [browserCall] }] } },
    { label: "native result object", extra: { messages: [{ role: "assistant", content: [nativeCall, nativeResults[2]] }] } },
    { label: "nested browser state", extra: { messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: browserCall.id, toolset_name: "browser", content: [browserState] }] }] } },
  ];
  for (const Destination of otherFamilies) {
    it.each(unfaithful)(`Decision Table R12: ${Destination.name} explicitly rejects $label instead of dropping it`, ({ extra }) => {
      const parsed = AnthropicRequest.parse(request(extra));
      expect(() => Destination.construct(parsed).render(target)).toThrow();
    });
  }
});

describe("EP UC9: native response metadata and inclusive accounting", () => {
  it.each([null, { cache_miss_reason: null }, { cache_miss_reason: { type: "system_changed", cache_missed_input_tokens: 37 } }])("preserves diagnostics %j", diagnostics => {
    expect(responseWire(message(undefined, { diagnostics })).diagnostics).toEqual(diagnostics);
  });

  it.each(["end_turn", "max_tokens", "stop_sequence", "tool_use", "pause_turn", "refusal", "model_context_window_exceeded", "future_ga_reason"])("retains raw stop_reason %s", stop_reason => {
    const extra = { stop_reason, stop_sequence: stop_reason === "stop_sequence" ? "END-FIXTURE" : null,
      stop_details: stop_reason === "refusal" ? { type: "refusal", category: "general_harms", explanation: "Synthetic refusal" } : null };
    const out = responseWire(message(undefined, extra));
    expect(out.stop_reason).toBe(stop_reason);
    expect(out.stop_sequence).toBe(extra.stop_sequence);
    expect(out.stop_details).toEqual(extra.stop_details);
  });

  it.each(["standard", "priority", "batch"])("preserves native usage tier=%s and null optional metadata", service_tier => {
    const out = responseWire(message(undefined, { container: null, diagnostics: null, usage: { ...usage, service_tier, inference_geo: null, speed: "standard" } }));
    expect(out.container).toBeNull();
    expect(out.diagnostics).toBeNull();
    expect(out.usage).toEqual({ ...usage, service_tier, inference_geo: null, speed: "standard" });
  });

  it("preserves all native usage detail without billing output details twice", () => {
    const parsed = AnthropicResponse.parse(message());
    expect(parsed.usage).toMatchObject({ promptTokens: 63, completionTokens: 17, totalTokens: 80, cachedInputTokens: 29, reasoningTokens: 13 });
    const out = parsed.render("anthropic", GA.service);
    expect(out.usage).toEqual(usage);
    expect(out.container).toEqual(message().container);
  });
});

describe("BVA UC8: zero-token budget stays a distinct native request", () => {
  it.each([0, 1])("preserves max_tokens=%s rather than replacing it with a truthy default", max_tokens => {
    expect(roundtrip(request({ max_tokens })).max_tokens).toBe(max_tokens);
  });
});
