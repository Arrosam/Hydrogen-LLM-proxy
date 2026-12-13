import { describe, expect, it } from "vitest";
import { project } from "../src/core/context/project";
import { prefixDigest } from "../src/core/context/prefixDigest";
import { DEFAULT_REPLAY_POLICY, type ReplayPolicy } from "../src/core/context/policy";
import type { ProjectionTarget, ProtocolReplayRules } from "../src/core/context/types";
import type { ContentPart, Message, ToolUsePart } from "../src/core/ir/content";
import type { AssistantSource, BlockBinding, PartReplay, Producer } from "../src/core/ir/producer";
import type { Family } from "../src/core/ir/params";
import type { RequestData } from "../src/core/ir/request";

// C3 probes for the projection engine (ARCH §4.2 steps 1-9). Written by the
// card implementer in the same context (no separate-context subagent was
// available). Techniques: decision table for D2 x policy, equivalence classes
// of replay validity, boundary values on tool-id length and prefix digests,
// state transitions of the orphan-repair walk.

const A: Producer = { protocol: "anthropic", provider: "p1_a", model: "claude-x" };
const G: Producer = { protocol: "google_generative_ai", provider: "p1_g", model: "gemini-3-pro" };

function rules(protocol: Family, over: Partial<ProtocolReplayRules> = {}): ProtocolReplayRules {
  return {
    protocol,
    isValidReplay: (_p: ContentPart, r: PartReplay) => !(r.kind === "anthropic_signature" && r.signature === "BAD"),
    prefixBound: protocol === "anthropic",
    normalizeToolId: (id: string) => id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 12),
    maxToolIdLength: 12,
    foreignReasoningFirst: protocol === "anthropic",
    needsDummySignature: (model: string) => model.startsWith("gemini-3"),
    isReplayRejection: () => false,
    ...over,
  };
}

function target(producer: Producer, policy: Partial<ReplayPolicy> = {}, manualThinking = false): ProjectionTarget {
  return { producer, policy: { ...DEFAULT_REPLAY_POLICY, ...policy }, rules: rules(producer.protocol), manualThinking };
}

function bind(source: AssistantSource, ordinal: number, replay?: PartReplay, call?: BlockBinding["call"]): BlockBinding {
  return { source, turn: "t1", ordinal, ...(replay ? { replay } : {}), ...(call ? { call } : {}) };
}

function req(messages: Message[], extra: Partial<RequestData> = {}): RequestData {
  return { requestedService: "svc", messages, params: {}, stream: false, ...extra };
}

const user = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] });
const results = (...ids: string[]): Message => ({ role: "user", content: ids.map(id => ({ type: "tool_result", toolUseId: id, content: [{ type: "text", text: "ok" }] })) });
const call = (id: string, binding?: BlockBinding): ToolUsePart => ({ type: "tool_use", id, name: "f", input: { a: 1 }, ...(binding ? { binding } : {}) });

describe("owner match (D2) and foreign thinking (D1)", () => {
  const signed = (source: AssistantSource): Message => ({
    role: "assistant",
    content: [
      { type: "text", text: "answer", binding: bind(source, 1) },
      { type: "reasoning", text: "think", binding: bind(source, 0, { kind: "anthropic_signature", signature: "SIG" }) },
    ],
  });

  it("replays natively only on an exact protocol, provider and model match", () => {
    const source = { ...A, prefixDigest: prefixDigest(req([user("q")]), 1) };
    const { data, report } = project(req([user("q"), signed(source), user("next")]), target(A));
    const reasoning = data.messages[1].content.find(p => p.type === "reasoning");
    expect(reasoning?.binding?.replay).toEqual({ kind: "anthropic_signature", signature: "SIG" });
    expect(report.owned).toBe(2);
    expect(report.foreign).toBe(0);
  });

  it.each([
    ["model", { ...A, model: "claude-y" }],
    ["provider", { ...A, provider: "p1_other" }],
    ["protocol", { ...A, protocol: "openai_completion" as Family }],
  ])("treats a different %s as foreign: carry keeps unsigned text, reasoning first", (_field, producer) => {
    const { data, report } = project(req([user("q"), signed(producer), user("next")]), target(A));
    expect(data.messages[1].content).toEqual([{ type: "reasoning", text: "think" }, { type: "text", text: "answer" }]);
    expect(report.carried).toBe(1);
    expect(report.foreign).toBe(2);
  });

  it("drops foreign thinking under the drop policy and never turns it into text", () => {
    const { data, report } = project(req([user("q"), signed({ ...A, model: "claude-y" }), user("n")]), target(A, { foreignThinking: "drop" }));
    expect(data.messages[1].content).toEqual([{ type: "text", text: "answer" }]);
    expect(report.dropped).toBe(1);
  });

  it("removes foreign redacted / empty reasoning even under carry, and an assistant left empty", () => {
    const other = { ...A, model: "claude-y" };
    const msgs: Message[] = [user("q"), { role: "assistant", content: [
      { type: "reasoning", text: "", binding: bind(other, 0, { kind: "anthropic_redacted", data: "D" }) },
      { type: "reasoning", text: "   ", origin: "anthropic", signature: "legacy" },
    ] }, user("n")];
    const { data, report } = project(req(msgs), target(A));
    expect(data.messages.map(m => m.role)).toEqual(["user", "user"]);
    expect(report.dropped).toBe(2);
  });

  it("strips legacy replay fields and argument spelling from unbound (client) parts", () => {
    const msgs: Message[] = [user("q"), { role: "assistant", content: [
      { type: "reasoning", text: "t", origin: "anthropic", signature: "s", itemId: "rs_1" },
      { ...call("c1"), argumentsText: "{\"a\":1.0}", argumentsOrigin: "anthropic" },
    ] }, results("c1")];
    const { data } = project(req(msgs), target(A));
    expect(data.messages[1].content[0]).toEqual({ type: "reasoning", text: "t" });
    expect(data.messages[1].content[1]).not.toHaveProperty("argumentsText");
  });

  it("never trusts a binding on a user message", () => {
    const msgs: Message[] = [{ role: "user", content: [{ type: "text", text: "q", binding: bind({ ...A }, 0) }] }];
    expect(project(req(msgs), target(A)).data.messages[0].content[0]).not.toHaveProperty("binding");
  });
});

describe("replay validation (step 3)", () => {
  it("degrades a replay the rules reject, and a kind bound to another protocol", () => {
    const msgs: Message[] = [user("q"), { role: "assistant", content: [
      { type: "reasoning", text: "a", binding: bind({ ...A }, 0, { kind: "anthropic_signature", signature: "BAD" }) },
      { type: "reasoning", text: "b", binding: bind({ ...A }, 1, { kind: "google_signature", thoughtSignature: "x" }) },
    ] }, user("n")];
    const { data, report } = project(req(msgs), target(A));
    expect(data.messages[1].content).toEqual([{ type: "reasoning", text: "a" }, { type: "reasoning", text: "b" }]);
    expect(report.degraded.invalid_replay).toBe(2);
  });

  it("degrades a whole Responses item group when one member is invalid", () => {
    const R: Producer = { protocol: "openai_responses", provider: "p1_r", model: "gpt" };
    const t = { ...target(R), rules: rules("openai_responses", { isValidReplay: (p: ContentPart) => !(p.type === "text" && p.text === "bad") }) };
    const item = (group: number, itemKind: "message" | "reasoning"): PartReplay => ({ kind: "responses_item", itemKind, group, itemId: "msg_1" });
    const msgs: Message[] = [user("q"), { role: "assistant", content: [
      { type: "text", text: "ok", binding: bind({ ...R }, 0, item(0, "message")) },
      { type: "text", text: "bad", binding: bind({ ...R }, 1, item(0, "message")) },
      { type: "reasoning", text: "r", binding: bind({ ...R }, 2, item(2, "reasoning")) },
    ] }, user("n")];
    const { data, report } = project(req(msgs), t);
    const content = data.messages[1].content;
    expect(content[0]).not.toHaveProperty("binding");
    expect(content[1]).not.toHaveProperty("binding");
    expect(content[2]).toHaveProperty("binding");
    expect(report.degraded.invalid_replay).toBe(2);
  });
});

describe("failed turns (step 2)", () => {
  it("skips error/aborted generations and the results of their calls", () => {
    const failed: AssistantSource = { ...A, outcome: "error" };
    const msgs: Message[] = [user("q"), { role: "assistant", source: failed, content: [call("c1", bind(failed, 0))] }, results("c1"), user("retry")];
    const { data } = project(req(msgs), target(A));
    expect(data.messages.map(m => m.content.map(p => p.type))).toEqual([["text"], ["text"]]);
  });
});

describe("tool ids (step 6)", () => {
  it("restores an owned native id and argument spelling, and rewrites the paired result", () => {
    const b = bind({ ...A }, 0, undefined, { publicId: "hc_1", nativeId: "toolu_native", argumentsText: "{\"a\": 1}" });
    const { data, report } = project(req([user("q"), { role: "assistant", content: [call("hc_1", b)] }, results("hc_1")]), target(A));
    expect(data.messages[1].content[0]).toMatchObject({ id: "toolu_native", argumentsText: "{\"a\": 1}", argumentsOrigin: "anthropic" });
    expect(data.messages[2].content[0]).toMatchObject({ toolUseId: "toolu_native" });
    expect(report.idRemaps).toBe(1);
  });

  it("normalizes foreign handles to the target rule and resolves collisions within the length limit", () => {
    const msgs: Message[] = [
      user("q"), { role: "assistant", content: [call("call|aaaaaaaaaaaaaaa1"), call("call|aaaaaaaaaaaaaaa2")] },
      results("call|aaaaaaaaaaaaaaa1", "call|aaaaaaaaaaaaaaa2"),
    ];
    const { data } = project(req(msgs), target(A));
    const ids = data.messages[1].content.map(p => (p as ToolUsePart).id);
    expect(ids[0]).toBe("call_aaaaaaa");
    expect(ids[1]).not.toBe(ids[0]);
    expect(ids[1].length).toBeLessThanOrEqual(12);
    expect(ids[1]).toMatch(/^[a-zA-Z0-9_-]+$/);
    expect(data.messages[2].content.map(p => p.type === "tool_result" && p.toolUseId)).toEqual(ids);
  });

  it("keeps ids unique across turns that reuse a handle, pairing results per turn", () => {
    const msgs: Message[] = [user("q"), { role: "assistant", content: [call("c0")] }, results("c0"), { role: "assistant", content: [call("c0")] }, results("c0")];
    const { data } = project(req(msgs), target(A));
    const first = (data.messages[1].content[0] as ToolUsePart).id;
    const second = (data.messages[3].content[0] as ToolUsePart).id;
    expect(first).toBe("c0");
    expect(second).not.toBe("c0");
    expect(data.messages[4].content[0]).toMatchObject({ toolUseId: second });
  });

  it("is deterministic", () => {
    const msgs: Message[] = [user("q"), { role: "assistant", content: [call("x"), call("x")] }, results("x")];
    expect(project(req(msgs), target(A))).toEqual(project(req(msgs), target(A)));
  });
});

describe("turn repair (step 7)", () => {
  it("synthesizes an error result for an orphaned call before the next user input", () => {
    const { data, report } = project(req([user("q"), { role: "assistant", content: [call("c1")] }, user("next")]), target(A));
    expect(data.messages[2].content[0]).toEqual({ type: "tool_result", toolUseId: "c1", isError: true, content: [{ type: "text", text: "No result provided" }] });
    expect(data.messages[2].content[1]).toEqual({ type: "text", text: "next" });
    expect(report.orphansRepaired).toBe(1);
  });

  it("adds a missing result to the existing results message and at the end", () => {
    const { data } = project(req([user("q"), { role: "assistant", content: [call("c1"), call("c2")] }, results("c1")]), target(A));
    expect(data.messages[2].content.map(p => p.type === "tool_result" && p.toolUseId)).toEqual(["c1", "c2"]);
    const end = project(req([user("q"), { role: "assistant", content: [call("c9")] }]), target(A)).data.messages;
    expect(end[2]).toMatchObject({ role: "user", content: [{ toolUseId: "c9", isError: true }] });
  });

  it("holds a system message between a call and its results until after them", () => {
    const sys: Message = { role: "system", content: [{ type: "text", text: "s" }] };
    const { data } = project(req([user("q"), { role: "assistant", content: [call("c1")] }, sys, results("c1"), user("n")]), target(A));
    expect(data.messages.map(m => m.role)).toEqual(["user", "assistant", "user", "system", "user"]);
  });

  it("never answers a provider-executed call", () => {
    const { data, report } = project(req([user("q"), { role: "assistant", content: [{ ...call("s1"), serverTool: true }] }]), target(A));
    expect(data.messages).toHaveLength(2);
    expect(report.orphansRepaired).toBe(0);
  });

  it("never reorders owned messages", () => {
    const msgs: Message[] = [user("q"), { role: "assistant", content: [
      { type: "text", text: "a", binding: bind({ ...A }, 0) }, { type: "reasoning", text: "r", binding: bind({ ...A }, 1) },
    ] }, user("n")];
    expect(project(req(msgs), target(A)).data.messages[1].content.map(p => p.type)).toEqual(["text", "reasoning"]);
  });
});

describe("Gemini dummy signature (step 8)", () => {
  const loop = (first: ToolUsePart): Message[] => [user("old"), { role: "assistant", content: [call("o")] }, results("o"), user("q"),
    { role: "assistant", content: [first, call("b")] }, results(first.id, "b")];

  it("signs only the first unsigned call of each active-loop model turn", () => {
    const { data, report } = project(req(loop(call("a"))), target(G));
    expect(data.messages[1].content[0]).not.toHaveProperty("binding");
    expect(data.messages[4].content[0]).toMatchObject({ binding: { replay: { kind: "google_signature", thoughtSignature: "skip_thought_signature_validator" } } });
    expect(data.messages[4].content[1]).not.toHaveProperty("binding");
    expect(report.dummySignatures).toBe(1);
  });

  it("keeps a valid owned signature and respects the policy and model switches", () => {
    const owned = call("a", bind({ ...G }, 0, { kind: "google_signature", thoughtSignature: "c2ln" }));
    expect(project(req(loop(owned)), target(G)).report.dummySignatures).toBe(0);
    expect(project(req(loop(call("a"))), target(G, { googleDummySignature: false })).report.dummySignatures).toBe(0);
    expect(project(req(loop(call("a"))), target({ ...G, model: "gemini-2.5-pro" })).report.dummySignatures).toBe(0);
  });
});

describe("prefix binding (step 4) and prefixDigest", () => {
  const signedTurn = (digest: string | undefined, signature = "SIG"): Message => ({ role: "assistant", content: [
    { type: "reasoning", text: "t", binding: bind({ ...A, ...(digest ? { prefixDigest: digest } : {}) }, 0, { kind: "anthropic_signature", signature }) },
    { type: "text", text: "a", binding: bind({ ...A }, 1) },
  ] });
  const base = req([user("q")], { system: "sys" });

  it("keeps signed thinking while the prefix digest matches", () => {
    const d = prefixDigest(base, 1);
    const { data, report } = project(req([user("q"), signedTurn(d), user("n")], { system: "sys" }), target(A));
    expect(data.messages[1].content).toHaveLength(2);
    expect(report.degraded.prefix).toBeUndefined();
  });

  it("removes signed thinking after a system edit or with no recorded digest", () => {
    const d = prefixDigest(base, 1);
    const edited = project(req([user("q"), signedTurn(d), user("n")], { system: "changed" }), target(A));
    expect(edited.data.messages[1].content.map(p => p.type)).toEqual(["text"]);
    expect(edited.report.degraded.prefix).toBe(1);
    expect(project(req([user("q"), signedTurn(undefined), user("n")]), target(A)).report.degraded.prefix).toBe(1);
  });

  it("keeps an empty signature, and the open manual-thinking tool round", () => {
    expect(project(req([user("q"), signedTurn(undefined, ""), user("n")]), target(A)).report.degraded.prefix).toBeUndefined();
    const round: Message = { ...signedTurn(undefined), content: [...signedTurn(undefined).content, call("c1")] };
    const msgs = [user("q"), round, results("c1")];
    expect(project(req(msgs), target(A, {}, true)).report.degraded.prefix).toBeUndefined();
    expect(project(req(msgs), target(A, {}, false)).report.degraded.prefix).toBe(1);
  });

  it("ignores presentation and generation ids but covers content, tools and replay", () => {
    const plain = req([user("q")], { system: "s" });
    const presented = req([{ role: "user", name: "n", content: [{ type: "text", text: "q", cacheControl: { type: "ephemeral" }, citations: [] }] }], { system: "s", systemBlocks: [{}] });
    expect(prefixDigest(presented, 1)).toBe(prefixDigest(plain, 1));
    expect(prefixDigest(req([user("q2")], { system: "s" }), 1)).not.toBe(prefixDigest(plain, 1));
    const tools = req([user("q")], { system: "s", tools: [{ name: "f", parameters: {} }] });
    expect(prefixDigest(tools, 1)).not.toBe(prefixDigest(plain, 1));
    const turnA = req([signedTurn("x")]);
    const turnB = req([{ ...signedTurn("y"), content: signedTurn("y").content.map(p => ({ ...p, binding: { ...p.binding!, turn: "other" } })) }]);
    expect(prefixDigest(turnA, 1)).toBe(prefixDigest(turnB, 1));
    expect(prefixDigest(req([signedTurn("x", "OTHER")]), 1)).not.toBe(prefixDigest(turnA, 1));
    expect(prefixDigest(plain, 0)).toBe(prefixDigest(req([], { system: "s" }), 0));
  });
});

describe("purity", () => {
  it("never mutates its input", () => {
    const msgs: Message[] = [user("q"), { role: "assistant", content: [call("a|b"), { type: "reasoning", text: "r", binding: bind({ ...A, model: "o" }, 1) }] }, user("n")];
    const input = req(msgs);
    const snapshot = structuredClone(input);
    project(input, target(A));
    expect(input).toEqual(snapshot);
  });
});
