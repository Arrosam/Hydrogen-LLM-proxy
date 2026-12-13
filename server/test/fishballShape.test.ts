/**
 * T7 — Fishball-shaped black-box conversation (ARCH §9.3, §12.5, AC 4, 16).
 *
 * An Anthropic Messages client that echoes opaque non-text blocks, runs a tool
 * loop and switches models flash -> pro -> flash on DIFFERENT providers, with
 * and without legacy v1 / raw signatures in its first request. A second client
 * variant drops empty signed blocks (companions) to prove safe degradation.
 * Fishball itself is not used or edited; only its observed wire shape.
 */
import { describe, expect } from "vitest";
import { CLIENTS, type HistoryItem, type Received } from "./fixtures/rewrite/clients";
import { PROVIDERS, RAW, TEXT } from "./fixtures/rewrite/constants";
import { hydrogenSyntax, legacyReasoning, ReplayHarness, type Target } from "./fixtures/rewrite/harness";
import { cardIt, cardTodo } from "./fixtures/rewrite/pending";
import { TURNS, UPSTREAMS } from "./fixtures/rewrite/upstreams";
import { resultsFor } from "./fixtures/clientReplay/paths";

type Json = Record<string, any>;

const FISHBALL = Object.freeze({ FLASH: "fishball-flash-model", PRO: "fishball-pro-model", LEGACY_THINKING: "Legacy reasoning text.", LEGACY_SIGNATURE: "RAWFISHBALLLEGACYSIGNATURE" });

/** Fishball's observed echo: every block, or every block except empty signed thinking. */
function echoed(received: Received, keepEmptySigned: boolean): Received {
  if (keepEmptySigned) return received;
  return { ...received, body: { ...received.body, content: received.body.content.filter((b: Json) => !(b.type === "thinking" && b.thinking === "")) } };
}

function legacyTurn(raw: boolean): HistoryItem[] {
  return [{ kind: "user", text: TEXT.PROMPT }, { kind: "assistant", received: { family: "anthropic", body: { content: [
    { type: "thinking", thinking: FISHBALL.LEGACY_THINKING, signature: raw ? FISHBALL.LEGACY_SIGNATURE : legacyReasoning(FISHBALL.LEGACY_THINKING, FISHBALL.LEGACY_SIGNATURE) },
    { type: "text", text: TEXT.ANSWER_3 }] } } }];
}

/** flash(P1) -> pro(P2) -> flash(P1), each answer a tool-calling first-turn script. */
async function conversation(keepEmptySigned: boolean, legacy?: "v1" | "raw") {
  const h = new ReplayHarness();
  const flash: Target = h.target("anthropic", PROVIDERS.ANTHROPIC, FISHBALL.FLASH);
  const pro: Target = h.target("anthropic", PROVIDERS.ANTHROPIC_OTHER, FISHBALL.PRO);
  const history: HistoryItem[] = legacy ? [...legacyTurn(legacy === "raw"), { kind: "user", text: TEXT.FOLLOW_UP }] : [{ kind: "user", text: TEXT.PROMPT }];
  const bodies: Json[] = [];
  for (const target of [flash, pro, flash]) {
    const t = await h.turn("anthropic", CLIENTS.anthropic.request(history), target, TURNS.FIRST);
    bodies.push(t.body);
    history.push({ kind: "assistant", received: echoed(t.received, keepEmptySigned) }, resultsFor(t.received));
  }
  return bodies;
}

const blocks = (body: Json) => UPSTREAMS.anthropic.generations(body) as Json[][];

describe("T7 Fishball-shaped conversation", () => {
  cardIt(["C3", "C4", "C5"], "flash -> pro -> flash: pro gets flash's thinking unsigned; flash gets its own turn natively back", async () => {
    const [, toPro, backToFlash] = await conversation(true);
    const proView = blocks(toPro!)[0]!;
    expect(JSON.stringify(toPro)).not.toContain(RAW.ANTHROPIC_SIG_1);
    expect(JSON.stringify(toPro)).not.toContain(RAW.ANTHROPIC_REDACTED);
    expect(proView.filter(b => b.type === "thinking").every(b => !("signature" in b))).toBe(true);
    expect(proView.some(b => b.type === "thinking" && b.thinking === TEXT.THINKING_1)).toBe(true);
    const flashView = blocks(backToFlash!);
    expect(flashView[0]).toEqual(UPSTREAMS.anthropic.expected(TURNS.FIRST));
    expect(flashView[1]!.some(b => b.type === "redacted_thinking")).toBe(false);
    for (const body of [toPro, backToFlash]) expect(hydrogenSyntax(body)).toEqual([]);
  });

  cardIt(["C3", "C4", "C5"], "tool calls and results stay paired on every hop", async () => {
    for (const body of await conversation(true)) {
      const all = (body.messages as Json[]).flatMap(m => Array.isArray(m.content) ? m.content : []);
      const calls = all.filter(b => b.type === "tool_use").map(b => b.id).sort();
      const results = all.filter(b => b.type === "tool_result").map(b => b.tool_use_id).sort();
      expect(results).toEqual(calls);
    }
  });

  cardIt(["C3", "C4", "C5"], "a client that drops empty signed blocks degrades safely: no native bytes, visible text and tools kept", async () => {
    const [, , backToFlash] = await conversation(false);
    const text = JSON.stringify(backToFlash);
    expect(text).not.toContain(RAW.ANTHROPIC_REDACTED);
    expect(text).toContain(TEXT.ANSWER_1);
    expect(hydrogenSyntax(backToFlash)).toEqual([]);
  });

  for (const legacy of ["v1", "raw"] as const) {
    cardIt(["C3", "C4", "C5"], `first request with ${legacy} signatures: they are never forwarded, the text is carried once, new turns replay natively`, async () => {
      const [first, , backToFlash] = await conversation(true, legacy);
      expect(JSON.stringify(first)).not.toContain(FISHBALL.LEGACY_SIGNATURE);
      expect(hydrogenSyntax(first)).toEqual([]);
      expect(blocks(first!)[0]!.filter(b => b.type === "thinking")).toEqual([{ type: "thinking", thinking: FISHBALL.LEGACY_THINKING }]);
      expect(blocks(backToFlash!)[1]).toEqual(UPSTREAMS.anthropic.expected(TURNS.FIRST));
      expect(JSON.stringify(backToFlash)).not.toContain(FISHBALL.LEGACY_SIGNATURE);
    });
  }

  cardTodo(["C9"], "the same conversation over HTTP with x-api-key on some turns and Authorization: Bearer on others opens the same values");
  cardTodo(["C9"], "Fishball's request headers and SSE consumption against /v1/messages (stream:true) with a fake Anthropic upstream");
});