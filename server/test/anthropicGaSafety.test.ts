/** Review-derived tests-first safety addendum. Production-blind, approved UC/AC only. */
import { describe, expect, it } from "vitest";
import { AnthropicRequest, parseStream, serializeStream } from "../src/core/format";
import { buildRequest, buildResponse } from "../src/core/format/registry";
import { FormatConversionError } from "../src/core/format/errors";
import { parseSSE } from "../src/core/ir/stream";
import {
  GA, browserCall, citations, drain, message, nativeCall, nativeFrames, nativeResults,
  programmaticCall, request, searchResult, source, sse, type Wire,
} from "./fixtures/anthropicGa";

const target = { upstreamModel: GA.upstreamModel };
const destinations = ["openai_completion", "openai_responses"] as const;

function isSuccessTerminal(family: typeof destinations[number], data: string): boolean {
  if (data === "[DONE]") return true;
  const frame = JSON.parse(data);
  return family === "openai_responses" ? frame.type === "response.completed"
    : Array.isArray(frame.choices) && frame.choices.some((choice: Wire) => choice.finish_reason != null);
}

async function assertRejectedLive(content: Wire[], family: typeof destinations[number]): Promise<void> {
  const received: string[] = [];
  let failure: unknown;
  try {
    const events = parseStream("anthropic", source(nativeFrames(message(content)).map(sse)));
    for await (const chunk of serializeStream(family, events, { model: GA.service })) received.push(chunk);
  } catch (error) { failure = error; }
  expect(failure).toBeInstanceOf(FormatConversionError);
  const frames = await drain(parseSSE(source(received)));
  expect(frames.some(frame => isSuccessTerminal(family, frame.data))).toBe(false);
}

describe("State Transition TC-36 UC4–UC6 AC4–AC6/AC10: direct live cross-family no-loss guard", () => {
  const required: Array<{ label: string; content: Wire[] }> = [
    { label: "document citation on text", content: [{ type: "text", text: "A sourced claim.", citations: [citations[0]] }] },
    { label: "native server result object", content: [nativeCall, nativeResults[2], { type: "text", text: GA.answer }] },
    { label: "native code result object without caller", content: [nativeResults[4], { type: "text", text: GA.answer }] },
    { label: "programmatic tool caller", content: [programmaticCall] },
    { label: "toolset namespace without caller", content: [{ ...browserCall, caller: undefined }] },
  ];
  for (const family of destinations) {
    it.each(required)(`${family} rejects unrepresentable $label on the live event path`, async ({ content }) => {
      await assertRejectedLive(content, family);
    });
    it(`${family} still completes compatible plain text on the direct live path`, async () => {
      const wire = serializeStream(family, parseStream("anthropic", source(nativeFrames(message()).map(sse))), { model: GA.service });
      const frames = await drain(parseSSE(wire));
      expect(frames.some(frame => isSuccessTerminal(family, frame.data))).toBe(true);
      expect(frames.map(frame => frame.data).join("\n")).toContain(GA.answer);
    });
  }
});

describe("Decision Table TC-37 UC5–UC7 AC5/AC7: required foreign opaque targeting Anthropic", () => {
  const foreign = {
    type: "opaque", family: "openai_responses", required: true,
    value: { type: "computer_call_output", call_id: "call_foreign", output: { type: "computer_screenshot", image_url: "data:image/png;base64,AA==" } },
  };
  it("request render rejects a mandatory foreign block rather than dropping it", () => {
    const seed = AnthropicRequest.parse(request()).data();
    const canonical = buildRequest("anthropic", { ...seed, messages: [{ role: "user", content: [{ type: "text", text: "Before" }, foreign] }] } as any);
    expect(() => canonical.render(target)).toThrowError(FormatConversionError);
  });
  it.each(["render", "renderSelf"] as const)("response %s rejects a mandatory foreign block rather than dropping it", method => {
    const canonical = buildResponse("anthropic", { id: "msg_foreign", model: GA.service, created: 0,
      content: [{ type: "text", text: "Before" }, foreign], stopReason: "stop", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
    } as any);
    expect(() => method === "render" ? canonical.render("anthropic", GA.service) : canonical.renderSelf(GA.service))
      .toThrowError(FormatConversionError);
  });
});

describe("EP TC-38 UC5/UC6 AC5/AC6: native namespace without caller", () => {
  const blocks = [
    { type: "server_tool_use", id: "srvtoolu_namespace", name: "web_fetch", input: { url: "https://source.invalid/notes" }, toolset_name: "browser" },
    { ...nativeResults[2], tool_use_id: "srvtoolu_namespace", toolset_name: "browser" },
  ].map(block => { const copy = structuredClone(block); delete (copy as Wire).caller; return copy; });
  it.each(blocks)("preserves toolset_name on $type even with no caller property", block => {
    const messages = [{ role: "assistant", content: [block] }, { role: "user", content: [{ type: "text", text: "Continue" }] }];
    const parsed = AnthropicRequest.parse(request({ messages }));
    expect(parsed.render(target).messages).toEqual(messages);
  });
});

describe("State Transition TC-39 UC3–UC5 AC3–AC5: rendering never mutates canonical history", () => {
  it.each([searchResult, { type: "tool_reference", tool_name: "lookup" }])("cacheHint renders a copy of $type without contaminating later requests", block => {
    const parsed = AnthropicRequest.parse(request({ messages: [{ role: "user", content: [block] }] }));
    parsed.params.cacheHint = true;
    const before = structuredClone(parsed.data());
    const cached = parsed.render(target);
    expect(JSON.stringify(cached)).toContain("cache_control");
    expect(parsed.data()).toEqual(before);
    parsed.params.cacheHint = false;
    const plain = parsed.render(target);
    expect(JSON.stringify(plain.messages)).not.toContain("cache_control");
    expect(plain.messages).toEqual(request({ messages: [{ role: "user", content: [block] }] }).messages);
  });
});
