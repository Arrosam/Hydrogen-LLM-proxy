/**
 * T2 — single-request conversion, 4 client x 4 upstream protocols x
 * {buffered, relayed stream, fabricated stream} (ARCH §12.2 first paragraph,
 * AC 2, 6, 7).
 *
 * One content set per upstream (reasoning incl. signed/redacted/encrypted,
 * text with multi-byte characters, two parallel tool calls). Assertions:
 * semantic equality of the public content, no provider bytes in any client
 * body, Chat tool_calls[].index = 0..n-1 for every upstream (O7), and the
 * delivery modes agree.
 *
 * Techniques: equivalence partitioning (client x upstream x delivery).
 */
import { describe, expect } from "vitest";
import { FAMILIES, type Family } from "../src/core/ir/params";
import { chatToolIndexes, CLIENTS, type PublicPart } from "./fixtures/rewrite/clients";
import { CODEC_CARD, TEXT, TOOL } from "./fixtures/rewrite/constants";
import { DELIVERIES, leaks, privateValues, ReplayHarness } from "./fixtures/rewrite/harness";
import { cardIt } from "./fixtures/rewrite/pending";
import { TURNS, UPSTREAMS } from "./fixtures/rewrite/upstreams";

/** Public meaning of a client turn: joined reasoning, joined text, calls by name and parsed arguments. */
function semantics(parts: PublicPart[]) {
  return {
    reasoning: parts.flatMap(p => p.kind === "reasoning" ? [p.text] : []).join(""),
    text: parts.flatMap(p => p.kind === "text" ? [p.text] : []).join(""),
    calls: parts.flatMap(p => p.kind === "tool" ? [{ name: p.name, args: JSON.parse(p.args) }] : []),
  };
}

const EXPECTED_CALLS = [{ name: TOOL.NAME, args: TOOL.ARGS_1 }, { name: TOOL.NAME, args: TOOL.ARGS_2 }];

async function convert(client: Family, upstream: Family, delivery: (typeof DELIVERIES)[number]) {
  const h = new ReplayHarness();
  const t = await h.turn(client, CLIENTS[client].request([{ kind: "user", text: TEXT.PROMPT }]), h.target(upstream), TURNS.FIRST, delivery);
  return { h, t, meaning: semantics(CLIENTS[client].view(t.received.body).parts) };
}

describe("T2 4x4 conversion matrix", () => {
  for (const upstream of FAMILIES) for (const client of FAMILIES) for (const delivery of DELIVERIES) {
    const cards = [CODEC_CARD[client], CODEC_CARD[upstream]];
    cardIt(cards, `${upstream} -> ${client} [${delivery}]: same public meaning, no provider bytes in the client body`, async () => {
      const { h, t, meaning } = await convert(client, upstream, delivery);
      expect(meaning.reasoning).toBe(UPSTREAMS[upstream].reasoning(TURNS.FIRST));
      expect(meaning.text).toBe(TEXT.ANSWER_1);
      expect(meaning.calls).toEqual(EXPECTED_CALLS);
      expect(leaks(t.wire, privateValues(h))).toEqual([]);
    });
  }
});

describe("T2 Chat client streams number tool calls 0..n-1 (O7, AC 7)", () => {
  for (const upstream of FAMILIES) for (const delivery of ["relay", "fabricate"] as const) {
    cardIt([CODEC_CARD.openai_completion, CODEC_CARD[upstream]], `${upstream} [${delivery}] -> Chat: [reasoning, text, tool, tool] gives tool_calls indexes [0, 1]`, async () => {
      const { t } = await convert("openai_completion", upstream, delivery);
      expect(chatToolIndexes(t.wire)).toEqual([0, 1]);
    });
  }
});

describe("T2 foreign thinking is never visible answer text (PLAN F2, AC 2)", () => {
  for (const upstream of FAMILIES) for (const target of FAMILIES) {
    if (upstream === target) continue;
    cardIt([CODEC_CARD[upstream], CODEC_CARD[target]], `${upstream} turn replayed to ${target}: readable thinking travels in the reasoning channel, not as text`, async () => {
      const h = new ReplayHarness();
      const t1 = await h.turn(upstream === "anthropic" ? "anthropic" : "openai_completion",
        CLIENTS[upstream === "anthropic" ? "anthropic" : "openai_completion"].request([{ kind: "user", text: TEXT.PROMPT }]), h.target(upstream), TURNS.FIRST);
      const client = t1.received.family;
      const next = CLIENTS[client].request([{ kind: "user", text: TEXT.PROMPT }, { kind: "assistant", received: t1.received },
        { kind: "results", results: CLIENTS[client].toolCalls(t1.received).map(c => ({ id: c.id, name: c.name, output: TEXT.TOOL_RESULT_1 })) }]);
      const { data } = h.ingest(client, next);
      const { projected } = await h.egress(data, h.target(target));
      const assistant = projected.messages.find(m => m.role === "assistant")!;
      const texts = assistant.content.flatMap(p => p.type === "text" ? [p.text] : []).join("");
      expect(texts).toBe(TEXT.ANSWER_1);
      expect(assistant.content.some(p => p.type === "reasoning" && p.text.length > 0)).toBe(true);
    });
  }
});
