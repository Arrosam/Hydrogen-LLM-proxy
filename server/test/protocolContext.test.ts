/**
 * Canonical-context contract at the adapter unit level.
 *
 * TEST BASIS: docs/protocol-conversion.md — conversion is ALWAYS wire -> ONE
 * canonical `core/ir` context -> wire, both directions, with no family-to-family
 * converter. An end-to-end net already exists (conversionMatrix's 3x3, conversion,
 * sameFamilyFidelity, format, protocolRegression), so this file adds only what
 * those cannot assert here: 9-pair identity through one parsed canonical Request,
 * one effort vocabulary, one inclusive Usage with per-wire documented keys,
 * file-id ownership (only Chat -> Anthropic was left by fileReferences.test.ts),
 * shared tool_choice strings, and construct/send/relay living once on WireRequest.
 * Techniques: EP, decision table, BVA (fully cached prompt), error paths.
 */
import { describe, expect, it } from "vitest";
import {
  AnthropicRequest,
  OpenAICompletionRequest,
  OpenAIResponsesRequest,
  WireRequest,
  buildRequest,
  buildResponse,
  parseRequest,
  parseResponse,
} from "../src/core/format";
import type { Family } from "../src/core/ir/params";
import type { ResponseData } from "../src/core/ir/stream";
import type { Usage } from "../src/core/ir/usage";

const FAMILIES: Family[] = ["openai_completion", "anthropic", "openai_responses"];
const TARGET = { upstreamModel: "upstream-model" };
const TEXT = "Canonical context";

/** One user text turn in each family's own wire shape, nothing else. */
const MINIMAL: Record<Family, Record<string, unknown>> = {
  openai_completion: { model: "svc", messages: [{ role: "user", content: TEXT }] },
  anthropic: { model: "svc", max_tokens: 1024, messages: [{ role: "user", content: [{ type: "text", text: TEXT }] }] },
  openai_responses: { model: "svc", input: [{ role: "user", content: [{ type: "input_text", text: TEXT }] }] },
};
/** Where a client reads the user's text back out of a rendered body. */
const RENDERED_USER_TEXT: Record<Family, (body: Record<string, unknown>) => unknown> = {
  openai_completion: (body) => (body.messages as Array<{ content: unknown }>)[0]?.content,
  anthropic: (body) => (body.messages as Array<{ content: Array<{ text?: string }> }>)[0]?.content[0]?.text,
  openai_responses: (body) => (body.input as Array<{ content: Array<{ text?: string }> }>)[0]?.content[0]?.text,
};

/** Run a render that must fail and return the error, so its kind can be asserted
 * without importing the family-side error module through the format barrel. */
function thrownBy(fn: () => unknown): Error | undefined {
  try { fn(); return undefined; } catch (error) { return error as Error; }
}

describe("EP: every ingress x egress pair crosses one canonical Request", () => {
  for (const ingress of FAMILIES) {
    for (const egress of FAMILIES) {
      it(`${ingress} -> ${egress}: the user text survives the canonical hop`, () => {
        const request = parseRequest(ingress, MINIMAL[ingress]);
        expect(request.messages, `${ingress} parses into the shared canonical user turn`).toEqual([
          // Anthropic marks its parsed turns as native, append-only history.
          { role: "user", content: [{ type: "text", text: TEXT }], ...(ingress === "anthropic" ? { anthropic: true } : {}) },
        ]);
        const body = buildRequest(egress, request.data()).render(TARGET);
        expect(RENDERED_USER_TEXT[egress](body), `${ingress} -> ${egress} keeps the text in ${egress}'s message shape`).toBe(TEXT);
      });
    }
  }
});

const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** The same named effort as each wire spells it: two sibling fields, one adaptive pair. */
const EFFORT_WIRE: Record<Family, (level: string) => Record<string, unknown>> = {
  openai_completion: (level) => ({ ...MINIMAL.openai_completion, reasoning_effort: level }),
  anthropic: (level) => ({ ...MINIMAL.anthropic, thinking: { type: "adaptive" }, output_config: { effort: level } }),
  openai_responses: (level) => ({ ...MINIMAL.openai_responses, reasoning: { effort: level } }),
};

describe("Decision table: the six effort levels are one canonical vocabulary", () => {
  for (const family of FAMILIES) {
    it.each(EFFORTS)(`${family} maps %s to that canonical level`, (level) => {
      expect(
        parseRequest(family, EFFORT_WIRE[family](level)).params.thinking,
        `${family}'s spelling of "${level}" parses to the same canonical params.thinking`,
      ).toBe(level);
    });
  }
  it("non-level values keep each family's documented meaning", () => {
    // The level words are shared; what a NON-level value means is each wire's own rule.
    const parsed = (family: Family, body: Record<string, unknown>) => parseRequest(family, body).params.thinking;
    expect(parsed("openai_completion", { ...MINIMAL.openai_completion, reasoning_effort: "disabled" }),
      "Chat Completions reads the off-switch word as canonical disabled").toBe("disabled");
    expect(parsed("openai_responses", { ...MINIMAL.openai_responses, reasoning: { effort: "none" } }),
      "Responses reads effort:none as canonical disabled").toBe("disabled");
    expect(parsed("anthropic", { ...MINIMAL.anthropic, thinking: { type: "adaptive" }, output_config: { effort: "not-a-level" } }),
      "Anthropic adaptive with an unrecognised effort means thinking on, not silence").toBe("enabled");
  });
});

const USAGE: Usage = { promptTokens: 100, completionTokens: 9, totalTokens: 109, cachedInputTokens: 70, cacheCreationInputTokens: 12, reasoningTokens: 4 };
/** The subset the inclusive OpenAI wires can express (no cache-write counter). */
const OPENAI_USAGE: Usage = { promptTokens: 100, completionTokens: 9, totalTokens: 109, cachedInputTokens: 70, reasoningTokens: 4 };
/** Response shell per family, so only the `usage` object varies. */
const RESPONSE_SHELL: Record<Family, Record<string, unknown>> = {
  openai_completion: { id: "r", model: "m", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] },
  anthropic: { id: "r", model: "m", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" },
  openai_responses: { id: "r", model: "m", status: "completed", output: [] },
};
/** The same conversation as each wire reports it: Anthropic states the EXCLUSIVE
 * remainder (18 + 70 read + 12 written), the OpenAI wires state the total (100). */
const WIRE_USAGE: Record<Family, Record<string, unknown>> = {
  openai_completion: { prompt_tokens: 100, completion_tokens: 9, total_tokens: 109, prompt_tokens_details: { cached_tokens: 70 }, completion_tokens_details: { reasoning_tokens: 4 } },
  openai_responses: { input_tokens: 100, output_tokens: 9, total_tokens: 109, input_tokens_details: { cached_tokens: 70 }, output_tokens_details: { reasoning_tokens: 4 } },
  anthropic: { input_tokens: 18, output_tokens: 9, cache_read_input_tokens: 70, cache_creation_input_tokens: 12, output_tokens_details: { thinking_tokens: 4 } },
};
const parsedUsage = (family: Family, usage: Record<string, unknown>): Usage =>
  parseResponse(family, { ...RESPONSE_SHELL[family], usage }).usage;

describe("BVA / decision table: one canonical Usage, three wire spellings", () => {
  it.each(FAMILIES)("%s parses into the shared canonical Usage", (family) => {
    const usage = parsedUsage(family, WIRE_USAGE[family]);
    // Creation tokens exist only on the wire that reports them; the rest is one object.
    expect(usage, `${family} folds to the one canonical accounting`).toEqual(family === "anthropic" ? USAGE : OPENAI_USAGE);
    expect(usage.promptTokens, `${family} reports the WHOLE prompt, cache hits/writes included`).toBe(100);
  });
  const USAGE_DATA: ResponseData = { id: "r", model: "m", created: 0, content: [{ type: "text", text: "ok" }], stopReason: "stop", usage: USAGE };
  const RENDERED_USAGE: Record<Family, Record<string, unknown>> = {
    openai_completion: { prompt_tokens: 100, completion_tokens: 9, total_tokens: 109, prompt_tokens_details: { cached_tokens: 70 }, completion_tokens_details: { reasoning_tokens: 4 } },
    openai_responses: { input_tokens: 100, output_tokens: 9, total_tokens: 109, input_tokens_details: { cached_tokens: 70 }, output_tokens_details: { reasoning_tokens: 4 } },
    anthropic: { input_tokens: 18, output_tokens: 9, output_tokens_details: { thinking_tokens: 4 }, cache_read_input_tokens: 70, cache_creation_input_tokens: 12 },
  };
  it.each(FAMILIES)("%s renders the documented usage keys", (family) => {
    const body = buildResponse(family, USAGE_DATA).render(family, "client-model");
    expect(body.usage, `${family} emits exactly its own usage spelling and no foreign key`).toEqual(RENDERED_USAGE[family]);
  });
  it("BVA: a fully cached prompt (exclusive input 0) still reports the whole prompt", () => {
    const usage = parsedUsage("anthropic", { input_tokens: 0, output_tokens: 5, cache_read_input_tokens: 100 });
    expect(usage.promptTokens, "the fold adds the cache read back onto the exclusive remainder").toBe(100);
    const chat = buildResponse("openai_completion", { ...USAGE_DATA, usage }).render("openai_completion", "client-model");
    const wire = chat.usage as { prompt_tokens: number; prompt_tokens_details: { cached_tokens: number } };
    expect(wire.prompt_tokens, "an OpenAI client reads the inclusive count, not the 0 remainder").toBe(100);
    expect(wire.prompt_tokens_details.cached_tokens, "the cache hit stays a subset of that count").toBe(100);
  });
});

describe("File-id ownership: an id resolves only in the API that issued it", () => {
  it("a Chat Completions file_id is refused by Anthropic, never forwarded", () => {
    const request = parseRequest("openai_completion", {
      model: "svc",
      messages: [{ role: "user", content: [{ type: "file", file: { file_id: "file-chat-1" } }] }],
    });
    const error = thrownBy(() => buildRequest("anthropic", request.data()).render(TARGET));
    expect(error, "rendering a foreign file id must fail rather than drop the attachment").toBeDefined();
    expect(error?.name, "the refusal is a request-shape FormatConversionError").toBe("FormatConversionError");
    expect(error?.message, "the message names the owning family").toContain("openai_completion file_id");
    expect(error?.message, "the message states the ownership rule").toContain("only resolves in the API that issued it");
  });
});

describe("Tool-choice: one canonical choice, each wire's own spelling", () => {
  for (const family of ["openai_completion", "openai_responses"] as Family[]) {
    it.each(["auto", "none", "required"] as const)(`${family} parses and re-renders the string %s`, (choice) => {
      const request = parseRequest(family, { ...MINIMAL[family], tool_choice: choice });
      expect(request.toolChoice, `${family} "${choice}" is the one canonical tool choice`).toEqual({ type: choice });
      expect(buildRequest(family, request.data()).render(TARGET).tool_choice, `${family} renders it back to "${choice}"`).toBe(choice);
    });
  }
  it("the family object form becomes the one canonical function choice", () => {
    const fromChat = parseRequest("openai_completion", {
      ...MINIMAL.openai_completion,
      tool_choice: { type: "function", function: { name: "lookup" } },
    });
    expect(fromChat.toolChoice, "Chat's nested function object parses to a generic tool choice").toEqual({ type: "tool", name: "lookup" });
    expect(buildRequest("openai_responses", fromChat.data()).render(TARGET).tool_choice, "Responses spells that same canonical choice flat").toEqual({ type: "function", name: "lookup" });
    const fromResponses = parseRequest("openai_responses", {
      ...MINIMAL.openai_responses,
      tool_choice: { type: "function", name: "lookup" },
    });
    expect(buildRequest("openai_completion", fromResponses.data()).render(TARGET).tool_choice, "Chat spells it nested again").toEqual({ type: "function", function: { name: "lookup" } });
  });
  it("a native object form stays scoped to the family that issued it", () => {
    const native = { type: "allowed_tools", mode: "required", tools: [] };
    const request = parseRequest("openai_responses", { ...MINIMAL.openai_responses, tool_choice: native });
    expect(request.toolChoice, "an unmodelled object is kept as a family-scoped raw choice, not reinterpreted").toEqual({ type: "raw", family: "openai_responses", value: native });
    expect(thrownBy(() => buildRequest("openai_completion", request.data()).render(TARGET))?.name, "a native choice cannot be sent to another family").toBe("FormatConversionError");
  });
});

describe("Architecture guard: one WireRequest base, no per-family outbound copy", () => {
  const REQUEST_CLASSES = [OpenAICompletionRequest, AnthropicRequest, OpenAIResponsesRequest];
  it("families extend WireRequest, declare only parse/render, and share the outbound steps", () => {
    expect(Object.hasOwn(WireRequest, "construct"), "the base owns the polymorphic constructor").toBe(true);
    for (const cls of REQUEST_CLASSES) {
      expect(Object.getPrototypeOf(cls), `${cls.name} must extend the shared adapter base`).toBe(WireRequest);
      expect(Object.hasOwn(cls, "parse"), `${cls.name} supplies its own wire parser`).toBe(true);
      expect(Object.hasOwn(cls.prototype, "render"), `${cls.name} supplies its own wire renderer`).toBe(true);
      expect(Object.hasOwn(cls, "construct"), `${cls.name} must not re-implement construct`).toBe(false);
      expect(Object.hasOwn(cls.prototype, "send"), `${cls.name} must not re-implement send`).toBe(false);
      expect(Object.hasOwn(cls.prototype, "relay"), `${cls.name} must not re-implement relay`).toBe(false);
    }
  });
});
