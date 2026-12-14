/**
 * T0 — independent tests for card C0 (2.3.2 forward-compat strip), written from
 * ARCH.md only (design/dsh-mode-rewrite @ e61c040: §6, §0.2, §11.4) and the
 * public surface: ENVELOPE_MARKERS, stripForwardEnvelopes(family, body) and
 * parseRequest. The implementation bodies were not read.
 *
 * Techniques:
 *  - EQUIVALENCE PARTITIONING: client protocol {Messages, Chat, Responses} x
 *    echoed slot (one per §11.4 table row) x envelope form (block, end,
 *    fragment, repacked from each source protocol incl. Google).
 *  - BOUNDARY VALUE ANALYSIS: magic only / magic + 1 byte / 3-byte "HYr" /
 *    "HYr3" / oversize (> 64 KiB); `hy2_` exactly, `hy2` without underscore,
 *    case variants; id length limits (Chat 40, Anthropic 64); an empty summary.
 *  - DECISION TABLE: Chat detail {data envelope?} x {format hydrogen-v2?};
 *    Responses reasoning {envelope?} x {readable summary/content?}; Anthropic
 *    thinking {envelope?} x {readable text?}. Amended 2026-12-13: an envelope
 *    removes the whole block/item whether or not its text is readable.
 *  - STATE TRANSITION: stateful Responses (previous_response_id, conversation
 *    items) — envelope-bearing input stored and replayed on a later turn.
 *  - ERROR GUESSING: malformed shapes, unauthenticated requests.
 *
 * Oracle: the ARCH table defines the stripped body exactly (fixtures/bodies.ts
 * `stripped`). The strip result and the outbound upstream body must equal what
 * that hand-stripped body yields; envelope-free bodies must reach the upstream
 * byte-identical to a golden captured on `main` (T0-1).
 *
 * Rewrite (feat/dsh-mode-rewrite, ARCH revision 3): the unit strip tests still
 * pin `stripForwardEnvelopes` (C0, deleted by C13). Through the real app the
 * rewrite OPENS envelopes instead of stripping them (6.4): a value that does
 * not verify loses its carrier, but readable reasoning stays and follows the
 * target's D1 policy (O4). The system tests therefore compare with
 * `degraded` and with the reviewed `golden-rewrite.json` (TEST-CHANGES.md T0).
 */
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ENVELOPE_MARKERS } from "../src/core/envelope/markers";
import { stripForwardEnvelopes } from "../src/core/format/forwardEnvelope";
import { parseRequest } from "../src/core/format";
import { degraded, echo, FAMILIES, IDS, raw, stripped, TEXT, type Family } from "./fixtures/forwardEnvelope/bodies";
import { ENVELOPE, ENVELOPES, envelopeLeaks, expectedReplacementId, NOT_ENVELOPES, NOT_RESERVED_IDS } from "./fixtures/forwardEnvelope/frames";
import { captureGolden, normalizeUpstream, STREAM_MODES, type GoldenEntry } from "./fixtures/forwardEnvelope/golden";
import { HARNESS, startHarness, type Harness, type Sent } from "./fixtures/forwardEnvelope/harness";

type Body = Record<string, unknown>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const strip = (f: Family, body: Body): Body => stripForwardEnvelopes(f, body as any) as Body;
const clone = <T>(v: T): T => structuredClone(v);
const LIMITS = Object.freeze({ CHAT_TOOL_ID: 40, ANTHROPIC_TOOL_ID: 64, ID_PATTERN: /^[A-Za-z0-9_-]+$/, LONG_ID_SUFFIX: 200 });
const GOLDEN_FILE = path.join(__dirname, "fixtures/forwardEnvelope/golden-rewrite.json");
const RAW_VALUES = [TEXT.RAW_SIGNATURE, TEXT.RAW_REDACTED, TEXT.RAW_ENCRYPTED];
const RAW_IDS: Record<Family, string[]> = {
  anthropic: [IDS.RAW_ANTHROPIC_1],
  openai_completion: [IDS.RAW_CHAT_1],
  openai_responses: [IDS.RAW_FUNCTION, IDS.RAW_MESSAGE],
};

/** Replace every occurrence of the given JSON string values in a body. */
function substitute(body: Body, from: string[], to: string): Body {
  let json = JSON.stringify(body);
  for (const f of from) json = json.split(JSON.stringify(f)).join(JSON.stringify(to));
  return JSON.parse(json) as Body;
}

// ---------------------------------------------------------------------------
// Unit: stripForwardEnvelopes (public export), ARCH §11.4 table.
// ---------------------------------------------------------------------------

describe("T0-3 every §11.4 slot x every envelope form is stripped/replaced exactly per the table", () => {
  for (const f of FAMILIES) {
    for (const [form, e] of Object.entries(ENVELOPES)) {
      it(`${f}: ${form}`, () => {
        expect(strip(f, echo(f, e))).toEqual(stripped(f));
      });
    }
  }
});

describe("T0-1 / T0-6 envelope-free bodies are returned unchanged (the same object, unmutated)", () => {
  const expectUntouched = (f: Family, body: Body) => {
    const before = clone(body);
    const out = strip(f, body);
    expect(out).toBe(body);
    expect(body).toEqual(before);
  };
  for (const f of FAMILIES) {
    it(`${f}: old-style 2.3.x echo (raw signatures, native ids, plain reasoning)`, () => expectUntouched(f, raw(f)));
    for (const [name, value] of Object.entries(NOT_ENVELOPES)) {
      it(`${f}: near-miss value in every value slot — ${name}`, () => expectUntouched(f, substitute(raw(f), RAW_VALUES, value)));
    }
    for (const id of NOT_RESERVED_IDS) {
      it(`${f}: near-miss id ${JSON.stringify(id)} in every id slot`, () => expectUntouched(f, substitute(raw(f), RAW_IDS[f], id)));
    }
  }
  it("openai_completion: a 2.3.x v1 reasoning_details envelope stays", () => {
    expectUntouched("openai_completion", { messages: [{ role: "assistant", content: "a", reasoning_details: [{ type: TEXT.CHAT_DETAIL_TYPE, data: NOT_ENVELOPES.v1ReasoningEnvelope, index: 0 }] }] });
  });
  it("openai_completion: a detail format that is only similar to hydrogen-v2 stays", () => {
    expectUntouched("openai_completion", { messages: [{ role: "assistant", content: "a", reasoning_details: [{ type: TEXT.CHAT_DETAIL_TYPE, data: "x", format: "hydrogen-v1", index: 0 }] }] });
  });
  it("a body with no conversation at all is untouched", () => {
    for (const f of FAMILIES) expectUntouched(f, { model: "m", max_tokens: 1 });
  });
});

describe("T0-7 reserved tool-id map: deterministic, distinct, paired, within limits", () => {
  const toolIdsOf = (f: Family, body: Body): { calls: string[]; results: string[] } => {
    const msgs = body.messages as Array<Record<string, any>>; // eslint-disable-line @typescript-eslint/no-explicit-any
    if (f === "anthropic") {
      const blocks = msgs.flatMap((m) => (Array.isArray(m.content) ? m.content : []));
      return { calls: blocks.filter((b) => b.type === "tool_use").map((b) => b.id), results: blocks.filter((b) => b.type === "tool_result").map((b) => b.tool_use_id) };
    }
    return { calls: msgs.flatMap((m) => (m.tool_calls ?? []).map((c: { id: string }) => c.id)), results: msgs.filter((m) => m.role === "tool").map((m) => m.tool_call_id) };
  };
  const limit = (f: Family) => (f === "anthropic" ? LIMITS.ANTHROPIC_TOOL_ID : LIMITS.CHAT_TOOL_ID);

  for (const f of ["anthropic", "openai_completion"] as const) {
    it(`${f}: two different hy2_ ids map to the §0.2 short ids, distinct, paired with their results`, () => {
      const { calls, results } = toolIdsOf(f, strip(f, echo(f, ENVELOPE)));
      expect(calls).toEqual([expectedReplacementId(IDS.RESERVED_1), expectedReplacementId(IDS.RESERVED_2)]);
      expect(new Set(calls).size).toBe(2);
      expect(results).toEqual(calls);
      for (const id of calls) {
        expect(id.length).toBeLessThanOrEqual(limit(f));
        expect(id).toMatch(LIMITS.ID_PATTERN);
        expect(id.startsWith(ENVELOPE_MARKERS.ID_PREFIX)).toBe(false);
      }
    });

    it(`${f}: deterministic across independent requests`, () => {
      expect(toolIdsOf(f, strip(f, echo(f, ENVELOPES.end)))).toEqual(toolIdsOf(f, strip(f, echo(f, ENVELOPES.fragment))));
    });

    it(`${f}: one id repeated in the call and in two results maps to one short id everywhere`, () => {
      const id = IDS.RESERVED_1;
      const body: Body = f === "anthropic"
        ? { messages: [
          { role: "assistant", content: [{ type: "tool_use", id, name: TEXT.TOOL, input: {} }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: TEXT.RESULT_1 }] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: TEXT.RESULT_2 }] },
        ] }
        : { messages: [
          { role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name: TEXT.TOOL, arguments: "{}" } }] },
          { role: "tool", tool_call_id: id, content: TEXT.RESULT_1 },
          { role: "tool", tool_call_id: id, content: TEXT.RESULT_2 },
        ] };
      const { calls, results } = toolIdsOf(f, strip(f, body));
      expect(calls).toEqual([expectedReplacementId(id)]);
      expect(results).toEqual([expectedReplacementId(id), expectedReplacementId(id)]);
    });

    it(`${f}: BVA — bare "hy2_" and a very long hy2_ id are replaced within the protocol limit`, () => {
      for (const id of [ENVELOPE_MARKERS.ID_PREFIX, ENVELOPE_MARKERS.ID_PREFIX + "x".repeat(LIMITS.LONG_ID_SUFFIX)]) {
        const body = substitute(raw(f), RAW_IDS[f], id);
        const { calls, results } = toolIdsOf(f, strip(f, body));
        expect(calls[0]).toBe(expectedReplacementId(id));
        expect(results[0]).toBe(calls[0]);
        expect(calls[0].length).toBeLessThanOrEqual(limit(f));
      }
    });
  }
});

describe("§11.4 Responses rows: ids and reasoning items", () => {
  const fc = (id: string | undefined, callId: string) => ({ type: "function_call", ...(id === undefined ? {} : { id }), call_id: callId, name: TEXT.TOOL, arguments: "{}" });
  it("call_id is never an envelope: a hy2_ call_id is untouched, only the item id is deleted", () => {
    const callId = IDS.RESERVED_1;
    const body = { input: [fc(IDS.RESERVED_FUNCTION, callId), { type: "function_call_output", call_id: callId, output: TEXT.RESULT_1 }] };
    expect(strip("openai_responses", body)).toEqual({ input: [fc(undefined, callId), { type: "function_call_output", call_id: callId, output: TEXT.RESULT_1 }] });
  });
  it("BVA: reasoning item whose only summary text is empty is removed with its envelope", () => {
    const body = { input: [{ role: "user", content: TEXT.QUESTION }, { type: "reasoning", id: "rs_x", summary: [{ type: "summary_text", text: "" }], encrypted_content: ENVELOPE }] };
    expect(strip("openai_responses", body)).toEqual({ input: [{ role: "user", content: TEXT.QUESTION }] });
  });
  it("a raw (non-envelope) encrypted_content on an empty reasoning item is untouched", () => {
    const body = { input: [{ type: "reasoning", id: "rs_x", summary: [], encrypted_content: TEXT.RAW_ENCRYPTED }] };
    expect(strip("openai_responses", body)).toBe(body);
  });
});

describe("mixed: raw provider values and envelopes in one request", () => {
  it("anthropic: a raw-signed thinking block keeps its signature next to an envelope-signed one", () => {
    const rawThinking = { type: "thinking", thinking: TEXT.THOUGHT, signature: TEXT.RAW_SIGNATURE };
    const body = { messages: [{ role: "assistant", content: [rawThinking, { type: "thinking", thinking: TEXT.THOUGHT, signature: ENVELOPE }, { type: "text", text: TEXT.ANSWER }] }] };
    expect(strip("anthropic", body)).toEqual({ messages: [{ role: "assistant", content: [rawThinking, { type: "text", text: TEXT.ANSWER }] }] });
  });
  it("chat: a v1 envelope and a raw detail survive while hydrogen-v2 carriers go", () => {
    const keep = [{ type: TEXT.CHAT_DETAIL_TYPE, data: NOT_ENVELOPES.v1ReasoningEnvelope, index: 0 }, { type: TEXT.CHAT_DETAIL_TYPE, data: TEXT.RAW_ENCRYPTED, index: 2 }];
    const body = { messages: [{ role: "assistant", content: TEXT.ANSWER, reasoning_details: [keep[0], { type: TEXT.CHAT_DETAIL_TYPE, data: ENVELOPES.fromGoogleSource, index: 1, format: ENVELOPE_MARKERS.CHAT_DETAIL_FORMAT }, keep[1]] }] };
    expect(strip("openai_completion", body)).toEqual({ messages: [{ role: "assistant", content: TEXT.ANSWER, reasoning_details: keep }] });
  });
  it("values repacked from every source protocol are stripped from every 2.3.x layout", () => {
    for (const f of FAMILIES) for (const e of [ENVELOPES.fromChatSource, ENVELOPES.fromResponsesSource, ENVELOPES.fromGoogleSource]) expect(strip(f, echo(f, e))).toEqual(stripped(f));
  });
});

describe("regression (real Anthropic, 2026-12-13 case 5): no unsigned thinking is ever produced", () => {
  const thought = (signature: string) => ({ type: "thinking", thinking: TEXT.THOUGHT, signature });
  const turn = (content: unknown[]) => ({ messages: [{ role: "user", content: TEXT.QUESTION }, { role: "assistant", content }, { role: "user", content: TEXT.FOLLOW_UP }] });
  it("anthropic: readable thinking whose signature is an envelope is removed whole; the text block stays", () => {
    expect(strip("anthropic", turn([thought(ENVELOPES.block), { type: "text", text: TEXT.ANSWER }]))).toEqual(turn([{ type: "text", text: TEXT.ANSWER }]));
  });
  it("anthropic: an assistant turn left with no content is removed, never sent as an empty content array", () => {
    const body = turn([thought(ENVELOPES.block), { type: "redacted_thinking", data: ENVELOPES.fragment }]);
    expect(strip("anthropic", body)).toEqual({ messages: [{ role: "user", content: TEXT.QUESTION }, { role: "user", content: TEXT.FOLLOW_UP }] });
  });
  it("anthropic: an assistant turn the client already sent empty is not the strip's to remove", () => {
    const body = turn([]);
    expect(strip("anthropic", body)).toBe(body);
  });
  it("responses: a reasoning item with a readable summary and an envelope is removed whole", () => {
    const item = { type: "reasoning", id: "rs_x", summary: [{ type: "summary_text", text: TEXT.THOUGHT }], encrypted_content: ENVELOPE };
    expect(strip("openai_responses", { input: [{ role: "user", content: TEXT.QUESTION }, item] })).toEqual({ input: [{ role: "user", content: TEXT.QUESTION }] });
  });
});

describe("AC4 malformed request shapes never throw", () => {
  const shapes: Body[] = [{}, { messages: "x" }, { messages: [null, 1, "s", { role: "assistant", content: null }, { role: "assistant", content: [null, 3, { type: "thinking" }] }] },
    { input: "plain text" }, { input: [null, { type: "reasoning" }, { type: "reasoning", encrypted_content: 5 }, { type: "function_call", id: 7 }] },
    { messages: [{ role: "assistant", reasoning_details: "x", tool_calls: [null, { id: 3 }] }, { role: "tool", tool_call_id: null }] }];
  for (const f of FAMILIES) it(f, () => { for (const s of shapes) expect(() => strip(f, clone(s))).not.toThrow(); });
});

describe("public parse path: parseRequest removes carriers before parsing (same-family render)", () => {
  const TARGET = { upstreamModel: HARNESS.UPSTREAM_MODEL };
  const render = (f: Family, body: Body) => normalizeUpstream(JSON.stringify(parseRequest(f, { model: "m", ...body }).render(TARGET)));
  for (const f of FAMILIES) {
    it(f, () => {
      const out = render(f, echo(f, ENVELOPE));
      expect(out).toBe(render(f, degraded(f)));
      expect(envelopeLeaks(out)).toEqual([]);
    });
  }
});

// ---------------------------------------------------------------------------
// System: the real app, a real HTTP provider, the OUTBOUND upstream request.
// ---------------------------------------------------------------------------

describe("system: real app -> captured upstream request", () => {
  let h: Harness;
  beforeAll(async () => { h = await startHarness(FAMILIES); });
  afterAll(async () => { await h.close(); });

  const upstreamOf = (s: Sent) => s.upstream.map((u) => normalizeUpstream(u.raw));
  const expectOk = (s: Sent) => {
    expect(s.status, s.payload).toBe(200);
    expect(s.upstream.length).toBeGreaterThan(0);
    for (const u of s.upstream) expect(envelopeLeaks(u.raw), u.raw).toEqual([]);
  };

  it("T0-1 envelope-free 2.3.x requests reach every upstream byte-identical to the reviewed rewrite golden; no raw private value is forwarded", async () => {
    const golden = JSON.parse(fs.readFileSync(GOLDEN_FILE, "utf8")) as Record<string, GoldenEntry>;
    const captured = await captureGolden(h);
    expect(captured).toEqual(golden);
    const sent = JSON.stringify(captured);
    for (const value of [TEXT.RAW_SIGNATURE, TEXT.RAW_REDACTED, TEXT.RAW_ENCRYPTED]) expect(sent).not.toContain(value);
  });

  for (const ingress of FAMILIES) for (const egress of FAMILIES) for (const stream of STREAM_MODES) {
    it(`T0-2/T0-3 ${ingress} client -> ${egress} upstream (${stream ? "stream" : "json"}): 200, carriers removed, visible text and readable reasoning kept`, async () => {
      const withEnvelopes = await h.send(ingress, egress, echo(ingress, ENVELOPE), { stream });
      const control = await h.send(ingress, egress, degraded(ingress), { stream });
      expectOk(withEnvelopes);
      expect(upstreamOf(withEnvelopes)).toEqual(upstreamOf(control));
      const sent = withEnvelopes.upstream.map((u) => u.raw).join("\n");
      expect(sent).toContain(TEXT.QUESTION);
      expect(sent).toContain(TEXT.ANSWER);
      expect(withEnvelopes.payload).toContain(HARNESS.ANSWER);
    });
  }

  for (const ingress of FAMILIES) for (const [form, e] of Object.entries(ENVELOPES)) {
    it(`T0-9 ${ingress}: envelope form "${form}" never fails the request and never reaches the upstream`, async () => {
      const egress = FAMILIES[(FAMILIES.indexOf(ingress) + 1) % FAMILIES.length];
      for (const target of [ingress, egress]) {
        const withEnvelopes = await h.send(ingress, target, echo(ingress, e));
        expectOk(withEnvelopes);
        expect(upstreamOf(withEnvelopes)).toEqual(upstreamOf(await h.send(ingress, target, degraded(ingress))));
      }
    });
  }

  /** Every thinking block sent to an Anthropic upstream is signed, and no turn is empty. */
  const expectValidAnthropicUpstream = (s: Sent) => {
    for (const m of s.upstream[0].body.messages as Array<{ content: unknown }>) {
      expect(m.content).not.toEqual([]);
      for (const b of Array.isArray(m.content) ? m.content : []) if (b.type === "thinking") expect(b).toHaveProperty("signature");
    }
  };
  // Case 5 (real Anthropic rejects unsigned thinking) is decided by D1 in the
  // rewrite (ARCH 4.3, 4.4): a provider whose policy is "drop" (the preset of
  // api.anthropic.com) never receives unsigned thinking; a "carry" provider
  // (every other host, here the loopback mock) receives the readable thinking
  // unsigned, never the unverifiable envelope.
  const case5 = { max_tokens: TEXT.MAX_TOKENS, thinking: { type: "enabled", budget_tokens: TEXT.THINKING_BUDGET }, messages: [
    { role: "user", content: TEXT.QUESTION },
    { role: "assistant", content: [{ type: "thinking", thinking: TEXT.THOUGHT, signature: ENVELOPES.block }, { type: "text", text: TEXT.ANSWER }] },
    { role: "user", content: TEXT.FOLLOW_UP },
  ] };
  const responsesCase5 = { input: [
    { role: "user", content: TEXT.QUESTION },
    { type: "reasoning", id: "rs_x", summary: [{ type: "summary_text", text: TEXT.THOUGHT }], encrypted_content: ENVELOPE },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: TEXT.ANSWER }] },
    { role: "user", content: TEXT.FOLLOW_UP },
  ] };
  const carriedThinking = (s: Sent) => (s.upstream[0].body.messages as Array<{ role: string; content: unknown }>)
    .filter((m) => m.role === "assistant").flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b.type === "thinking");
  it("regression case 5 at the wire: anthropic client echoing readable thinking with an envelope signature -> anthropic upstream with policy drop", async () => {
    const s = await h.sendTo("anthropic", HARNESS.DROP.SERVICE, case5);
    expectOk(s);
    expectValidAnthropicUpstream(s);
    expect(s.upstream[0].raw).not.toContain(TEXT.THOUGHT);
    expect(s.upstream[0].raw).toContain(TEXT.ANSWER);
  });
  it("regression: responses client echoing a readable reasoning item with an envelope -> anthropic upstream with policy drop sends no unsigned thinking", async () => {
    const s = await h.sendTo("openai_responses", HARNESS.DROP.SERVICE, responsesCase5);
    expectOk(s);
    expectValidAnthropicUpstream(s);
    expect(s.upstream[0].raw).not.toContain(TEXT.THOUGHT);
  });
  it("case 5 on a carry provider: the readable thinking arrives unsigned, never with the envelope (O4)", async () => {
    for (const [ingress, body] of [["anthropic", case5], ["openai_responses", responsesCase5]] as const) {
      const s = await h.send(ingress, "anthropic", body);
      expectOk(s);
      expect(carriedThinking(s)).toEqual([{ type: "thinking", thinking: TEXT.THOUGHT }]);
      expect(s.upstream[0].raw).toContain(TEXT.ANSWER);
    }
  });

  it("T0-7 at the wire: anthropic -> anthropic upstream carries the paired short ids", async () => {
    const s = await h.send("anthropic", "anthropic", echo("anthropic", ENVELOPE));
    expectOk(s);
    const sent = s.upstream[0].raw;
    for (const id of [IDS.RESERVED_1, IDS.RESERVED_2]) {
      const short = expectedReplacementId(id);
      expect(sent.split(JSON.stringify(short)).length - 1).toBe(2); // the call and its result
    }
  });

  describe("T0-5 stateful Responses", () => {
    const idOf = (s: Sent): string => (JSON.parse(s.payload) as { id: string }).id;
    const inputOf = (b: Body) => b.input as unknown[];
    /** A continuation may not answer calls the stored turn never made (existing
     * stateful rule), so it echoes the reasoning/message items plus a new user turn. */
    const CALL_ITEMS = new Set(["function_call", "function_call_output"]);
    const continuation = (b: Body) => [...inputOf(b).filter((i) => !CALL_ITEMS.has((i as { type?: string }).type ?? "")), { role: "user", content: TEXT.FOLLOW_UP }];

    for (const egress of FAMILIES) {
      it(`previous_response_id continuation with echoed envelopes -> ${egress}: 200, no leak, same upstream as the degraded echo`, async () => {
        const run = async (input: unknown[]) => {
          const first = await h.send("openai_responses", egress, { input: TEXT.QUESTION });
          expect(first.status, first.payload).toBe(200);
          return h.send("openai_responses", egress, { previous_response_id: idOf(first), input });
        };
        const withEnvelopes = await run(continuation(echo("openai_responses", ENVELOPE)));
        expectOk(withEnvelopes);
        expect(upstreamOf(withEnvelopes)).toEqual(upstreamOf(await run(continuation(degraded("openai_responses")))));
      });

      it(`conversation items echoing envelopes, replayed on a later turn -> ${egress}: 200, no leak`, async () => {
        const run = async (items: unknown[]) => {
          const created = await h.inject("POST", "/v1/conversations", {});
          expect(created.status, created.payload).toBe(200);
          const conversation = idOf(created);
          const appended = await h.inject("POST", `/v1/conversations/${conversation}/items`, { items });
          expect(appended.status, appended.payload).toBe(200);
          return h.send("openai_responses", egress, { conversation, input: TEXT.FOLLOW_UP });
        };
        const withEnvelopes = await run(inputOf(echo("openai_responses", ENVELOPE)));
        expectOk(withEnvelopes);
        expect(upstreamOf(withEnvelopes)).toEqual(upstreamOf(await run(inputOf(degraded("openai_responses")))));
      });
    }
  });

  for (const ingress of FAMILIES) {
    it(`T0-8 ${ingress}: an unauthenticated request carrying envelopes is rejected by auth exactly as today`, async () => {
      const plain = await h.send(ingress, ingress, raw(ingress), { authorized: false });
      const withEnvelopes = await h.send(ingress, ingress, echo(ingress, ENVELOPE), { authorized: false });
      expect(plain.status).toBe(401);
      expect(withEnvelopes.status).toBe(plain.status);
      expect(withEnvelopes.payload).toBe(plain.payload);
      expect(withEnvelopes.upstream).toEqual([]);
    });
  }

  it("T0-4 no envelope byte, HYr2 blob, hy2_ id or hydrogen-v2 entry in ANY captured upstream body", () => {
    expect(h.all.length).toBeGreaterThan(0);
    const leaks = h.all.flatMap((u) => envelopeLeaks(u.raw).map((l) => `${u.url}: ${l}`));
    expect(leaks).toEqual([]);
  });
});
