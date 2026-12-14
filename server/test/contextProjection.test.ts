/**
 * T3 — per-attempt projection (ARCH §4.2 steps 1-9, §4.3-§4.5, AC 1-3, 11, 14).
 *
 * project() is exercised directly with attested histories. The decision table
 * per part is: exact owner (protocol x provider x model) x valid replay x
 * prefix unchanged x open tool round x target policy (carry/drop). Expected
 * properties are read from the target codec's rendered upstream body.
 */
import { describe, expect } from "vitest";
import { project } from "../src/core/context/project";
import { prefixDigest } from "../src/core/context/prefixDigest";
import { DEFAULT_REPLAY_POLICY, type ReplayPolicy } from "../src/core/context/policy";
import type { ProjectionTarget } from "../src/core/context/types";
import { buildRequest } from "../src/core/format/registry";
import type { Family } from "../src/core/ir/params";
import type { PartReplay, Producer } from "../src/core/ir/producer";
import type { RequestData } from "../src/core/ir/request";
import type { Message, ToolResultPart } from "../src/core/ir/content";
import { CLIENTS } from "./fixtures/rewrite/clients";
import { MODELS, PROVIDERS, RAW, TEXT } from "./fixtures/rewrite/constants";
import { hydrogenSyntax, ReplayHarness, rulesFor } from "./fixtures/rewrite/harness";
import { Generation, request, results, system, user } from "./fixtures/rewrite/history";
import { cardIt } from "./fixtures/rewrite/pending";
import { SYSTEM, SystemReplay } from "./fixtures/clientReplay/system";
import { EXECUTION_REPLAY } from "../src/execution/modelService";

type Json = Record<string, any>;

const h = new ReplayHarness();
const P = {
  A1: h.target("anthropic").producer,
  A2: h.target("anthropic", PROVIDERS.ANTHROPIC, MODELS.ANTHROPIC_OTHER).producer,
  A3: h.target("anthropic", PROVIDERS.ANTHROPIC_OTHER, MODELS.ANTHROPIC).producer,
  C: h.target("openai_completion").producer,
  C2: h.target("openai_completion", PROVIDERS.CHAT, MODELS.CHAT_OTHER).producer,
} satisfies Record<string, Producer>;

const SIG = { kind: "anthropic_signature", signature: RAW.ANTHROPIC_SIG_1 } as const;
const REDACTED = { kind: "anthropic_redacted", data: RAW.ANTHROPIC_REDACTED } as const;
const DETAILS: PartReplay = { kind: "chat_details", details: [{ type: "reasoning.encrypted", data: RAW.CHAT_ENCRYPTED, index: 0 }] };

async function targetFor(producer: Producer, policy: Partial<ReplayPolicy> = {}, manualThinking = false): Promise<ProjectionTarget> {
  return { producer, policy: { ...DEFAULT_REPLAY_POLICY, ...policy }, rules: await rulesFor(producer.protocol), manualThinking };
}

function render(family: Family, data: RequestData, model: string): Json {
  return buildRequest(family, data).render({ upstreamModel: model });
}

/** A signed Anthropic generation of `source`, prefix-bound to its first position. */
function signedTurn(producer: Producer, prefixData?: RequestData): Message {
  const source = { ...producer, ...(prefixData ? { prefixDigest: prefixDigest(prefixData, prefixData.messages.length) } : {}) };
  return new Generation(source).thinking(TEXT.THINKING_1, SIG).thinking("", REDACTED).text(TEXT.ANSWER_1).message();
}

/** The same signed generation ending in a call, followed by its result (an active tool loop). */
function signedToolTurn(producer: Producer, prefixData: RequestData): Message[] {
  const source = { ...producer, prefixDigest: prefixDigest(prefixData, prefixData.messages.length) };
  return [new Generation(source).thinking(TEXT.THINKING_1, SIG).thinking("", REDACTED).text(TEXT.ANSWER_1)
    .call("hloop1", RAW.ANTHROPIC_TOOL_1).message(), results("hloop1")];
}

/** Assistant blocks of an Anthropic upstream body. */
const anthropicBlocks = (body: Json) => body.messages.filter((m: Json) => m.role === "assistant").flatMap((m: Json) => m.content);

describe("T3 step 1/5 owner match and foreign handling (D2, O4, D1)", () => {
  const ROWS: ReadonlyArray<[string, Producer, boolean]> = [
    ["exact owner A1", P.A1, true], ["other model A2 (Claude-to-Claude)", P.A2, false],
    ["other provider key A3", P.A3, false], ["other protocol (Chat) same nothing", P.C, false],
  ];
  for (const [name, target, owned] of ROWS) for (const mode of ["carry", "drop"] as const) {
    const family = target.protocol;
    cardIt(["C3", "C5", "C6"], `A1 history -> ${name} under ${mode}: native=${owned}, readable thinking ${owned ? "native" : mode === "carry" ? "unsigned" : "absent"}`, async () => {
      const prefix = request([user(TEXT.PROMPT)]);
      const data = request([user(TEXT.PROMPT), ...signedToolTurn(P.A1, prefix)]);
      const { data: out, report } = project(data, await targetFor(target, { foreignThinking: mode }));
      const body = JSON.stringify(render(family, out, target.model));
      expect(body.includes(RAW.ANTHROPIC_SIG_1)).toBe(owned);
      expect(body.includes(RAW.ANTHROPIC_REDACTED)).toBe(owned);
      expect(body.includes(TEXT.THINKING_1)).toBe(owned || mode === "carry");
      expect(body).toContain(TEXT.ANSWER_1);
      expect(hydrogenSyntax(JSON.parse(body))).toEqual([]);
      const assistant = out.messages.find(m => m.role === "assistant")!;
      if (!owned) {
        for (const part of assistant.content) expect(part).not.toHaveProperty("binding");
        expect(report.owned).toBe(0);
        expect(report.foreign).toBeGreaterThan(0);
        if (mode === "carry") expect(report.carried).toBeGreaterThan(0);
        else expect(report.dropped).toBeGreaterThan(0);
      } else expect(report.owned).toBeGreaterThan(0);
    });
  }

  cardIt(["C3", "C5"], "carried foreign thinking is an unsigned Anthropic thinking block placed first (step 7 reasoning-first, foreign only)", async () => {
    const foreign = new Generation(P.C).text(TEXT.ANSWER_1).thinking(TEXT.THINKING_1, DETAILS).message();
    const { data } = project(request([user(TEXT.PROMPT), foreign, user(TEXT.FOLLOW_UP)]), await targetFor(P.A1));
    const blocks = anthropicBlocks(render("anthropic", data, P.A1.model));
    expect(blocks[0]).toEqual({ type: "thinking", thinking: TEXT.THINKING_1 });
    expect(blocks[1]).toMatchObject({ type: "text", text: TEXT.ANSWER_1 });
  });

  cardIt(["C3", "C5"], "owned messages are never reordered", async () => {
    const prefix = request([user(TEXT.PROMPT)]);
    const owned = new Generation({ ...P.A1, prefixDigest: prefixDigest(prefix, 1) }).text(TEXT.ANSWER_1).thinking(TEXT.THINKING_1, SIG).message();
    const { data } = project(request([user(TEXT.PROMPT), owned, user(TEXT.FOLLOW_UP)]), await targetFor(P.A1));
    expect(data.messages[1]!.content.map(p => p.type)).toEqual(["text", "reasoning"]);
    expect(anthropicBlocks(render("anthropic", data, P.A1.model)).map((b: Json) => b.type)).toEqual(["text", "thinking"]);
  });

  cardIt(["C3", "C6"], "carried thinking reaches Chat in exactly ONE configured field, never three (PLAN F4)", async () => {
    for (const field of ["reasoning_content", "reasoning", "reasoning_text"] as const) {
      const foreign = new Generation(P.A1).thinking(TEXT.THINKING_1, SIG).text(TEXT.ANSWER_1).call("hf4", undefined).message();
      const target = await targetFor(P.C, { chatReasoningField: field });
      const { data } = project(request([user(TEXT.PROMPT), foreign, results("hf4")]), target);
      const body = buildRequest("openai_completion", data).render({ upstreamModel: P.C.model, replayPolicy: target.policy });
      const assistant = (body.messages as Json[]).find(m => m.role === "assistant")!;
      const present = ["reasoning_content", "reasoning", "reasoning_text"].filter(k => assistant[k] !== undefined);
      expect(present).toEqual([field]);
      expect(assistant[field]).toBe(TEXT.THINKING_1);
      expect(assistant.reasoning_details).toBeUndefined();
    }
  });

  cardIt(["C3", "C6"], "owned Chat thinking keeps its native reasoning_details and plain reasoning field", async () => {
    const owned = new Generation(P.C).thinking(TEXT.THINKING_1, DETAILS).text(TEXT.ANSWER_1).call("hdet1", RAW.CHAT_TOOL_1).message();
    const { data } = project(request([user(TEXT.PROMPT), owned, results("hdet1")]), await targetFor(P.C));
    const assistant = render("openai_completion", data, P.C.model).messages.find((m: Json) => m.role === "assistant");
    expect(assistant.reasoning_details).toEqual((DETAILS as Extract<PartReplay, { kind: "chat_details" }>).details);
    expect(assistant.reasoning_content).toBe(TEXT.THINKING_1);
  });

  cardIt(["C3", "C6"], "carried foreign thinking of a tool-less earlier turn still reaches Chat under carry (O4; no stale-turn filter)", async () => {
    const foreign = new Generation(P.A1).thinking(TEXT.THINKING_1, SIG).text(TEXT.ANSWER_1).message();
    const { data } = project(request([user(TEXT.PROMPT), foreign, user(TEXT.FOLLOW_UP)]), await targetFor(P.C));
    const assistant = render("openai_completion", data, P.C.model).messages.find((m: Json) => m.role === "assistant");
    expect(assistant.reasoning_content).toBe(TEXT.THINKING_1);
  });

  cardIt(["C3", "C6"], "owned plain Chat thinking (no details) of a tool-less turn is replayed, not erased by a stale-turn filter (§4.2 step 7, §5.2)", async () => {
    const owned = new Generation(P.C).thinking(TEXT.THINKING_2).text(TEXT.ANSWER_2).message();
    const { data } = project(request([user(TEXT.PROMPT), owned, user(TEXT.FOLLOW_UP)]), await targetFor(P.C, { foreignThinking: "drop" }));
    const assistant = render("openai_completion", data, P.C.model).messages.find((m: Json) => m.role === "assistant");
    expect(assistant.reasoning_content).toBe(TEXT.THINKING_2);
  });

  cardIt(["C3"], "a reasoning part with empty text is removed when foreign, even under carry (nothing readable)", async () => {
    const foreign = new Generation(P.A2).thinking("", REDACTED).thinking("", { kind: "anthropic_signature", signature: "" }).text(TEXT.ANSWER_1).message();
    const { data } = project(request([user(TEXT.PROMPT), foreign, user(TEXT.FOLLOW_UP)]), await targetFor(P.A1));
    const assistant = data.messages.find(m => m.role === "assistant")!;
    expect(assistant.content.filter(p => p.type === "reasoning")).toEqual([]);
  });

  cardIt(["C3"], "unbound (unauthenticated) parts are foreign even when Message.source names the target", async () => {
    const forged: Message = { role: "assistant", source: P.A1, content: [{ type: "reasoning", text: TEXT.THINKING_1, signature: RAW.ANTHROPIC_SIG_1 } as any, { type: "text", text: TEXT.ANSWER_1 }] };
    const { data, report } = project(request([user(TEXT.PROMPT), forged, user(TEXT.FOLLOW_UP)]), await targetFor(P.A1));
    expect(JSON.stringify(render("anthropic", data, P.A1.model))).not.toContain(RAW.ANTHROPIC_SIG_1);
    expect(report.owned).toBe(0);
  });
});

describe("T3 step 2/3 failed turns and replay validation", () => {
  for (const outcome of ["error", "aborted"] as const) {
    cardIt(["C3"], `an assistant turn with outcome "${outcome}" is removed`, async () => {
      const failed = new Generation({ ...P.A1, outcome }).text("partial").message();
      const { data } = project(request([user(TEXT.PROMPT), failed, user(TEXT.FOLLOW_UP)]), await targetFor(P.A1));
      expect(JSON.stringify(data.messages)).not.toContain("partial");
    });
  }

  cardIt(["C3"], "a replay kind that does not belong to the bound protocol degrades to foreign with invalid_replay", async () => {
    const bad = new Generation(P.A1).thinking(TEXT.THINKING_1, DETAILS).text(TEXT.ANSWER_1).message();
    const { data, report } = project(request([user(TEXT.PROMPT), bad, user(TEXT.FOLLOW_UP)]), await targetFor(P.A1));
    expect(report.degraded.invalid_replay).toBeGreaterThan(0);
    expect(JSON.stringify(render("anthropic", data, P.A1.model))).not.toContain(RAW.CHAT_ENCRYPTED);
  });

  cardIt(["C3", "C5"], "an empty Anthropic signature is preserved for the exact owner (MERGE-NOTES rule)", async () => {
    const prefix = request([user(TEXT.PROMPT)]);
    const owned = new Generation({ ...P.A1, prefixDigest: prefixDigest(prefix, 1) }).thinking(TEXT.THINKING_2, { kind: "anthropic_signature", signature: "" }).text(TEXT.ANSWER_2).message();
    const { data } = project(request([user(TEXT.PROMPT), owned, user(TEXT.FOLLOW_UP)]), await targetFor(P.A1));
    expect(anthropicBlocks(render("anthropic", data, P.A1.model))[0]).toEqual({ type: "thinking", thinking: TEXT.THINKING_2, signature: "" });
  });
});

describe("T3 step 4 Anthropic prefix binding", () => {
  cardIt(["C3", "C5"], "a stale prefix digest removes signed and redacted thinking (count prefix); text stays", async () => {
    const stale = signedTurn(P.A1, request([user("a different earlier prompt")]));
    const { data, report } = project(request([user(TEXT.PROMPT), stale, user(TEXT.FOLLOW_UP)]), await targetFor(P.A1));
    const body = JSON.stringify(render("anthropic", data, P.A1.model));
    expect(body).not.toContain(RAW.ANTHROPIC_SIG_1);
    expect(body).not.toContain(RAW.ANTHROPIC_REDACTED);
    expect(body).toContain(TEXT.ANSWER_1);
    expect(report.degraded.prefix).toBeGreaterThan(0);
  });

  cardIt(["C3", "C5"], "a missing prefix digest counts as stale outside the open tool round", async () => {
    const { report } = project(request([user(TEXT.PROMPT), signedTurn(P.A1), user(TEXT.FOLLOW_UP)]), await targetFor(P.A1));
    expect(report.degraded.prefix).toBeGreaterThan(0);
  });

  for (const manual of [true, false]) {
    cardIt(["C3", "C5"], `open manual-thinking tool round keeps stale signed thinking only when manualThinking=${manual}`, async () => {
      const turn = new Generation(P.A1).thinking(TEXT.THINKING_1, SIG).call("hcall1", RAW.ANTHROPIC_TOOL_1).message();
      const { data } = project(request([user(TEXT.PROMPT), turn, results("hcall1")]), await targetFor(P.A1, {}, manual));
      expect(JSON.stringify(render("anthropic", data, P.A1.model)).includes(RAW.ANTHROPIC_SIG_1)).toBe(manual);
    });
  }

  cardIt(["C3"], "the open-round exception never bypasses D2 (another model gets no signature)", async () => {
    const turn = new Generation(P.A1).thinking(TEXT.THINKING_1, SIG).call("hcall1", RAW.ANTHROPIC_TOOL_1).message();
    const { data } = project(request([user(TEXT.PROMPT), turn, results("hcall1")]), await targetFor(P.A2, {}, true));
    expect(JSON.stringify(render("anthropic", data, P.A2.model))).not.toContain(RAW.ANTHROPIC_SIG_1);
  });

  cardIt(["C3"], "the digest ignores random turn ids and bindings but changes with system and tool edits", () => {
    const a = request([user(TEXT.PROMPT), signedTurn(P.A1), user(TEXT.FOLLOW_UP)]);
    const b = request([user(TEXT.PROMPT), signedTurn(P.A1), user(TEXT.FOLLOW_UP)]);
    expect(prefixDigest(a, 2)).toBe(prefixDigest(b, 2));
    expect(prefixDigest({ ...a, system: "edited system" }, 2)).not.toBe(prefixDigest(a, 2));
    expect(prefixDigest({ ...a, tools: [{ ...a.tools![0]!, description: "edited" }] }, 2)).not.toBe(prefixDigest(a, 2));
    expect(prefixDigest(a, 1)).not.toBe(prefixDigest(a, 2));
  });

  cardIt(["C3", "C5", "C6"], "a client protocol switch alone does not change the digest (Messages vs Chat parse of the same conversation)", () => {
    const history = [{ kind: "user", text: TEXT.PROMPT }, { kind: "assistant", repack: "stripped", received: { family: "anthropic", body: { content: [{ type: "text", text: TEXT.ANSWER_1 }] } } }, { kind: "user", text: TEXT.FOLLOW_UP }] as const;
    const m = h.ingest("anthropic", CLIENTS.anthropic.request(history as any)).data;
    const c = h.ingest("openai_completion", CLIENTS.openai_completion.request(history as any)).data;
    expect(prefixDigest(c, 2)).toBe(prefixDigest(m, 2));
  });
});

describe("T3 step 6/7 tool ids, orphans and held system messages", () => {
  cardIt(["C3", "C5"], "an owned call gets its native id back on the call and on every paired result", async () => {
    const prefix = request([user(TEXT.PROMPT)]);
    const turn = new Generation({ ...P.A1, prefixDigest: prefixDigest(prefix, 1) }).call("hpub01", RAW.ANTHROPIC_TOOL_1).message();
    const { data } = project(request([user(TEXT.PROMPT), turn, results("hpub01")]), await targetFor(P.A1));
    const body = render("anthropic", data, P.A1.model);
    expect(anthropicBlocks(body)[0]).toMatchObject({ type: "tool_use", id: RAW.ANTHROPIC_TOOL_1 });
    expect(body.messages.at(-1).content[0]).toMatchObject({ type: "tool_result", tool_use_id: RAW.ANTHROPIC_TOOL_1 });
  });

  cardIt(["C3", "C6"], "an owned Chat call replays its exact argument spelling; a foreign one is re-encoded", async () => {
    const owned = new Generation(P.C).call("hpub02", RAW.CHAT_TOOL_1, { city: "Zürich" }, undefined, '{"city": "Zürich"}').message();
    for (const [target, spelled] of [[P.C, true], [P.C2, false]] as const) {
      const { data } = project(request([user(TEXT.PROMPT), owned, results("hpub02")]), await targetFor(target));
      const args = render("openai_completion", data, target.model).messages.find((m: Json) => m.role === "assistant").tool_calls[0].function.arguments;
      expect(args === '{"city": "Zürich"}').toBe(spelled);
      expect(JSON.parse(args)).toEqual({ city: "Zürich" });
    }
  });

  cardIt(["C3", "C5", "C6"], "foreign ids are normalized for the target; colliding normalized ids stay distinct and paired within the limit", async () => {
    for (const target of [P.A1, P.C]) {
      const rules = await rulesFor(target.protocol);
      const long = "x".repeat(rules.maxToolIdLength + 10);
      const foreign = new Generation(P.A3.protocol === target.protocol && target === P.A1 ? P.C : P.A1)
        .call("a.b", undefined).call("a_b", undefined).call(long + "1", undefined).call(long + "2", undefined).message();
      const { data, report } = project(request([user(TEXT.PROMPT), foreign, results("a.b", "a_b", long + "1", long + "2")]), await targetFor(target));
      const calls = data.messages[1]!.content.flatMap(p => p.type === "tool_use" ? [p.id] : []);
      const linked = data.messages[2]!.content.flatMap(p => p.type === "tool_result" ? [(p as ToolResultPart).toolUseId] : []);
      expect(new Set(calls).size).toBe(4);
      expect(linked).toEqual(calls);
      for (const id of calls) {
        expect(id.length).toBeLessThanOrEqual(rules.maxToolIdLength);
        expect(rules.normalizeToolId(id)).toBe(id);
      }
      expect(report.idRemaps).toBeGreaterThan(0);
    }
  });

  cardIt(["C3"], "an orphaned call gets a synthetic error result before the next user message and at the end", async () => {
    const turn = new Generation(P.C).call("horphan1", undefined).message();
    const last = new Generation(P.C).call("horphan2", undefined).message();
    const { data, report } = project(request([user(TEXT.PROMPT), turn, user(TEXT.FOLLOW_UP), last]), await targetFor(P.C));
    const synthetic = data.messages.flatMap(m => m.content).filter((p): p is ToolResultPart => p.type === "tool_result");
    expect(synthetic.map(p => p.toolUseId)).toHaveLength(2);
    for (const p of synthetic) {
      expect(p.isError).toBe(true);
      expect(JSON.stringify(p.content)).toContain(TEXT.ORPHAN_RESULT);
    }
    const flat = data.messages.flatMap(m => m.content);
    const resultAt = flat.findIndex(p => p.type === "tool_result" && p.toolUseId === synthetic[0]!.toolUseId);
    const followUpAt = flat.findIndex(p => p.type === "text" && p.text === TEXT.FOLLOW_UP);
    expect(resultAt).toBeGreaterThan(-1);
    expect(resultAt).toBeLessThan(followUpAt);
    expect(flat.at(-1)).toMatchObject({ type: "tool_result", isError: true });
    expect(report.orphansRepaired).toBe(2);
  });

  cardIt(["C3"], "a system message between a call and its results is held until after them", async () => {
    const turn = new Generation(P.C).call("hheld1", undefined).message();
    const { data } = project(request([user(TEXT.PROMPT), turn, system("mid reminder"), results("hheld1")]), await targetFor(P.C));
    const roles = data.messages.map(m => m.role);
    expect(roles.indexOf("system")).toBeGreaterThan(data.messages.findIndex(m => m.content.some(p => p.type === "tool_result")));
  });
});

describe("T3 purity, determinism and fallback re-projection (§4.1 step 3, AC 14)", () => {
  cardIt(["C3"], "project never mutates its input and is deterministic", async () => {
    const data = request([user(TEXT.PROMPT), signedTurn(P.A1), user(TEXT.FOLLOW_UP)]);
    const snapshot = structuredClone(data);
    const target = await targetFor(P.C);
    const first = project(data, target);
    expect(data).toEqual(snapshot);
    expect(project(data, target)).toEqual(first);
  });

  cardIt(["C3"], "step fallback: B's projection from the original equals a direct projection (no A artifacts), both orders", async () => {
    const prefix = request([user(TEXT.PROMPT)]);
    const data = request([user(TEXT.PROMPT), signedTurn(P.A1, prefix), new Generation(P.C).thinking(TEXT.THINKING_2, DETAILS).call("hfb1", RAW.CHAT_TOOL_1).message(), results("hfb1")]);
    const [ta, tc] = [await targetFor(P.A1), await targetFor(P.C)];
    for (const [x, y] of [[ta, tc], [tc, ta]]) {
      project(data, x);
      const direct = project(structuredClone(data), y);
      expect(project(data, y)).toEqual(direct);
      const body = JSON.stringify(render(y.producer.protocol, direct.data, y.producer.model));
      expect(body.includes(RAW.ANTHROPIC_SIG_1)).toBe(y === ta);
      expect(body.includes(RAW.CHAT_ENCRYPTED)).toBe(y === tc);
    }
  });

  cardIt(["C3"], "report counts only: no content, ids or provider values", async () => {
    const { report } = project(request([user(TEXT.PROMPT), signedTurn(P.A1), user(TEXT.FOLLOW_UP)]), await targetFor(P.C));
    expect(Object.keys(report).sort()).toEqual(["carried", "degraded", "dropped", "dummySignatures", "foreign", "idRemaps", "orphansRepaired", "owned"]);
    expect(JSON.stringify(report)).not.toMatch(/RAW|p1_|toolu_|claude/);
  });
});

describe("T3 replay-rejection detectors (§4.3, §5)", () => {
  const CASES: ReadonlyArray<[Family, number, string, boolean]> = [
    ["anthropic", 400, "messages.1.content.0: Invalid signature in thinking block", true],
    ["anthropic", 400, "thinking block validation failed", true],
    ["anthropic", 400, "max_tokens too large", false],
    ["anthropic", 500, "signature service down", false],
    ["openai_completion", 400, "reasoning_content must be passed back to the API", true],
    ["openai_completion", 400, "invalid reasoning_details entry", true],
    ["openai_completion", 400, "context length exceeded", false],
    ["openai_responses", 404, "Item with id 'rs_x' not found", true],
    ["openai_responses", 400, "invalid encrypted_content", true],
    ["openai_responses", 400, "unknown parameter", false],
    ["google_generative_ai", 400, "Function call is missing a thought_signature", true],
    ["google_generative_ai", 400, "invalid thoughtSignature", true],
    ["google_generative_ai", 400, "Invalid JSON payload", false],
  ];
  for (const [family, status, message, rejected] of CASES) {
    cardIt([family === "anthropic" ? "C5" : family === "openai_completion" ? "C6" : family === "openai_responses" ? "C7" : "C8"],
      `${family} ${status} "${message}" -> replay rejection ${rejected}`, async () => {
        expect((await rulesFor(family)).isReplayRejection(status, message)).toBe(rejected);
      });
  }
  cardIt(["C9"], "a replay rejection sets ProviderFailure.replayRejected, names the provider in the request log and still advances to the next step without auto-retry", async () => {
    const sys = await SystemReplay.start();
    try {
      const [x, y] = [SYSTEM.FALLBACK.X, SYSTEM.FALLBACK.Y];
      // X would even be retried on a 400 by its own policy: a replay rejection must not be.
      sys.addService("t3-replay-rejection", ["p-" + x, "p-" + y], { maxAttempts: 3, on: [400], intervalMs: 0 });
      sys.faults.set(x, { kind: "status", status: 400, body: { type: "error", error: { type: "invalid_request_error", message: "thinking block validation failed" } } });
      const t = await sys.send("anthropic", "t3-replay-rejection", CLIENTS.anthropic.request([{ kind: "user", text: TEXT.PROMPT }]));
      expect(t.status, t.payload).toBe(200);
      expect(t.upstream.map(u => u.tag)).toEqual([x, y]);
      const flagged = sys.progress.filter(e => e.node === EXECUTION_REPLAY.REJECTED_NODE);
      expect(flagged.map(e => e.detail)).toEqual([{ provider: "p-" + x, status: 400 }]);
      const log = JSON.stringify(sys.requestLogs());
      expect(log).toContain("p-" + x);
      expect(log).toContain(EXECUTION_REPLAY.REJECTED_SUFFIX.trim());
      // Control: the same policy does retry an ordinary 400 on X before advancing.
      sys.faults.set(x, { kind: "status", status: 400, body: { type: "error", error: { type: "invalid_request_error", message: "max_tokens too large" } } });
      const control = await sys.send("anthropic", "t3-replay-rejection", CLIENTS.anthropic.request([{ kind: "user", text: TEXT.PROMPT }]));
      expect(control.upstream.map(u => u.tag)).toEqual([x, x, x, y]);
    } finally { await sys.close(); }
  }, 60_000);
});

describe("T3 Google targets (step 8 dummy signature, §5.4)", () => {
  cardIt(["C3", "C8"], "Gemini >= 3: the first unsigned functionCall of each model turn after the last real user input gets the documented dummy signature", async () => {
    const g3 = h.target("google_generative_ai").producer;
    const foreign = new Generation(P.C).call("hg1", undefined).call("hg2", undefined).message();
    const { data, report } = project(request([user(TEXT.PROMPT), foreign, results("hg1", "hg2")]), await targetFor(g3));
    const body = render("google_generative_ai", data, g3.model);
    const parts = body.contents.filter((c: Json) => c.role === "model").flatMap((c: Json) => c.parts).filter((p: Json) => p.functionCall);
    expect(parts[0].thoughtSignature).toBe(TEXT.GOOGLE_DUMMY_SIGNATURE);
    expect(parts[1].thoughtSignature).toBeUndefined();
    expect(report.dummySignatures).toBe(1);
  });
  cardIt(["C3", "C8"], "Gemini 2.5, googleDummySignature:false and turns before the last user input get no dummy signature", async () => {
    const g25 = h.target("google_generative_ai", PROVIDERS.GOOGLE, MODELS.GOOGLE_25).producer;
    const g3 = h.target("google_generative_ai").producer;
    const loop = (id: string) => new Generation(P.C).call(id, undefined).message();
    for (const [target, policy, messages] of [
      [g25, {}, [user(TEXT.PROMPT), loop("h1"), results("h1")]],
      [g3, { googleDummySignature: false }, [user(TEXT.PROMPT), loop("h1"), results("h1")]],
      [g3, {}, [user(TEXT.PROMPT), loop("h1"), results("h1"), user(TEXT.FOLLOW_UP)]],
    ] as const) {
      const { report } = project(request([...messages] as Message[]), await targetFor(target, policy));
      expect(report.dummySignatures).toBe(0);
    }
  });
  cardIt(["C3", "C8"], "an owned valid Gemini signature is replayed; an invalid one (non-base64 / bad padding) degrades with invalid_replay", async () => {
    const g3 = h.target("google_generative_ai").producer;
    for (const [sig, valid] of [[RAW.GOOGLE_SIG_TEXT, true], ["not base64!!", false], ["R09PR0xF", true], ["R09PR0x", false]] as const) {
      const turn = new Generation(g3).text(TEXT.ANSWER_1, { kind: "google_signature", thoughtSignature: sig }).message();
      const { data, report } = project(request([user(TEXT.PROMPT), turn, user(TEXT.FOLLOW_UP)]), await targetFor(g3));
      expect(JSON.stringify(render("google_generative_ai", data, g3.model)).includes(sig)).toBe(valid);
      expect((report.degraded.invalid_replay ?? 0) > 0).toBe(!valid);
    }
  });
});