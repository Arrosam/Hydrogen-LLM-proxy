import { describe, expect, it } from "vitest";
import {
  DEFAULT_REPLAY_POLICY, FOREIGN_THINKING_DROP_HOSTS, presetReplayPolicy, resolveReplayPolicy, type ReplayPolicy,
} from "../src/core/context/policy";
import { REPLAY_PROTOCOL, isRedacted, type PartReplay } from "../src/core/ir/producer";
import { FAMILIES } from "../src/core/ir/params";
import type { ContentPart } from "../src/core/ir/content";

// C1 probes for the pure helpers frozen with the rewrite's interfaces
// (ARCH §2.3, §4.4, D1). Techniques: equivalence partitioning over host
// classes, boundary values on host spelling, decision table for
// stored-vs-default resolution.

const DROP = { foreignThinking: "drop" };

describe("presetReplayPolicy (D1)", () => {
  it.each([
    ["https://api.anthropic.com", DROP],
    ["https://api.anthropic.com/v1", DROP],
    ["https://API.Anthropic.COM/v1", DROP],
    ["http://api.openai.com:8443/v1", DROP],
    ["https://api.openai.com/v1?x=1", DROP],
  ])("presets drop for the first-party host %s", (url, expected) => {
    expect(presetReplayPolicy([url])).toEqual(expected);
  });

  it.each([
    "https://eu.api.anthropic.com/v1",
    "https://api.anthropic.com.evil.example/v1",
    "https://xapi.openai.com/v1",
    "https://api.openai.co/v1",
    "https://api.deepseek.com/anthropic",
    "https://openrouter.ai/api/v1",
    "https://gateway.example/api.anthropic.com/v1",
    "https://api.anthropic.com./v1",
    "api.anthropic.com",
    "not a url",
    "",
  ])("leaves %j on the carry default", (url) => {
    expect(presetReplayPolicy([url])).toEqual({});
  });

  it("matches when any alternate endpoint is on a preset host", () => {
    expect(presetReplayPolicy(["https://proxy.example/v1", "https://api.openai.com/v1"])).toEqual(DROP);
  });

  it("returns no preset for an empty URL list", () => {
    expect(presetReplayPolicy([])).toEqual({});
  });

  it("returns a fresh object each call", () => {
    const a = presetReplayPolicy(["https://api.anthropic.com"]);
    a.foreignThinking = "carry";
    expect(presetReplayPolicy(["https://api.anthropic.com"])).toEqual(DROP);
  });

  it("lists exactly the two official hosts", () => {
    expect([...FOREIGN_THINKING_DROP_HOSTS]).toEqual(["api.anthropic.com", "api.openai.com"]);
    expect(Object.isFrozen(FOREIGN_THINKING_DROP_HOSTS)).toBe(true);
  });
});

describe("resolveReplayPolicy", () => {
  const defaults: ReplayPolicy = { foreignThinking: "carry", chatReasoningField: "reasoning_content", googleDummySignature: true };

  it("defaults are carry, reasoning_content and dummy signatures on, frozen", () => {
    expect(DEFAULT_REPLAY_POLICY).toEqual(defaults);
    expect(Object.isFrozen(DEFAULT_REPLAY_POLICY)).toBe(true);
  });

  it.each([
    ["null", null, defaults],
    ["empty", {}, defaults],
    ["undefined fields", { foreignThinking: undefined, googleDummySignature: undefined }, defaults],
    ["drop only", { foreignThinking: "drop" }, { ...defaults, foreignThinking: "drop" }],
    ["chat field only", { chatReasoningField: "reasoning" }, { ...defaults, chatReasoningField: "reasoning" }],
    ["false boolean is kept", { googleDummySignature: false }, { ...defaults, googleDummySignature: false }],
    ["every field", { foreignThinking: "drop", chatReasoningField: "reasoning_text", googleDummySignature: false },
      { foreignThinking: "drop", chatReasoningField: "reasoning_text", googleDummySignature: false }],
  ] as const)("%s", (_name, stored, expected) => {
    expect(resolveReplayPolicy(stored as Partial<ReplayPolicy> | null)).toEqual(expected);
  });

  it("ignores keys outside the policy", () => {
    const stored = { foreignThinking: "drop", unknown: 1 } as unknown as Partial<ReplayPolicy>;
    expect(resolveReplayPolicy(stored)).toEqual({ ...defaults, foreignThinking: "drop" });
  });

  it("returns a fresh object and never mutates its input or the defaults", () => {
    const stored: Partial<ReplayPolicy> = { foreignThinking: "drop" };
    const resolved = resolveReplayPolicy(stored);
    resolved.chatReasoningField = "reasoning";
    expect(stored).toEqual({ foreignThinking: "drop" });
    expect(DEFAULT_REPLAY_POLICY.chatReasoningField).toBe("reasoning_content");
    expect(resolveReplayPolicy(null)).not.toBe(resolveReplayPolicy(null));
  });
});

describe("REPLAY_PROTOCOL and isRedacted", () => {
  it("binds every replay kind to one known protocol", () => {
    expect(REPLAY_PROTOCOL).toEqual({
      anthropic_signature: "anthropic", anthropic_redacted: "anthropic", anthropic_native: "anthropic",
      responses_item: "openai_responses", google_signature: "google_generative_ai", chat_details: "openai_completion",
    });
    for (const family of Object.values(REPLAY_PROTOCOL)) expect(FAMILIES).toContain(family);
    expect(Object.isFrozen(REPLAY_PROTOCOL)).toBe(true);
  });

  it("FAMILIES gains google_generative_ai as the fourth protocol", () => {
    expect([...FAMILIES]).toEqual(["openai_completion", "anthropic", "openai_responses", "google_generative_ai"]);
  });

  const source = { protocol: "anthropic" as const, provider: "p1_x", model: "m" };
  const bound = (replay?: PartReplay): ContentPart =>
    ({ type: "reasoning", text: "", binding: { source, turn: "t", ordinal: 0, ...(replay ? { replay } : {}) } });

  it.each([
    ["redacted binding", bound({ kind: "anthropic_redacted", data: "d" }), true],
    ["signature binding", bound({ kind: "anthropic_signature", signature: "" }), false],
    ["binding without replay", bound(), false],
    ["unbound reasoning", { type: "reasoning", text: "" } as ContentPart, false],
    ["legacy redacted flag only", { type: "reasoning", text: "", redacted: true, signature: "x" } as ContentPart, false],
    ["text with a redacted-looking binding", { type: "text", text: "", binding: { source, turn: "t", ordinal: 0, replay: { kind: "anthropic_redacted", data: "d" } } } as ContentPart, false],
  ] as const)("%s", (_name, part, expected) => {
    expect(isRedacted(part)).toBe(expected);
  });
});
