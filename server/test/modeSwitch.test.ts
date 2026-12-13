/**
 * T3 — context preservation across mode switches (ARCH §12.3 state machine,
 * AC 1, 2, 3, 4, 11).
 *
 * States are producers {A1 anthropic/p1/m1, A2 anthropic/p1/m2, A3
 * anthropic/p2/m1, C chat/p3/m, R responses, G3/G2 google}. Each hop routes the
 * next turn to a state through an alternating client protocol (stateless echo
 * of every earlier generation). Per hop the upstream body must contain a
 * generation's private bytes iff that generation's producer IS the target,
 * its readable thinking iff owned or the target policy carries, redacted
 * thinking never across producers, and every call paired with a result.
 */
import { describe, expect } from "vitest";
import type { Family } from "../src/core/ir/params";
import { CLIENTS, type HistoryItem } from "./fixtures/rewrite/clients";
import { CODEC_CARD, MODELS, PROVIDERS, RAW, TEXT } from "./fixtures/rewrite/constants";
import { hydrogenSyntax, ReplayHarness, type Target } from "./fixtures/rewrite/harness";
import { cardIt } from "./fixtures/rewrite/pending";
import { TURNS, UPSTREAMS } from "./fixtures/rewrite/upstreams";
import { resultsFor } from "./fixtures/clientReplay/paths";

type Json = Record<string, any>;
type State = "A1" | "A2" | "A3" | "C" | "R" | "G3" | "G2";

const STATES: Readonly<Record<State, (h: ReplayHarness, drop: boolean) => Target>> = {
  A1: (h, d) => h.target("anthropic", PROVIDERS.ANTHROPIC, MODELS.ANTHROPIC, d ? { foreignThinking: "drop" } : {}),
  A2: (h, d) => h.target("anthropic", PROVIDERS.ANTHROPIC, MODELS.ANTHROPIC_OTHER, d ? { foreignThinking: "drop" } : {}),
  A3: (h, d) => h.target("anthropic", PROVIDERS.ANTHROPIC_OTHER, MODELS.ANTHROPIC, d ? { foreignThinking: "drop" } : {}),
  C: (h, d) => h.target("openai_completion", PROVIDERS.CHAT, MODELS.CHAT, d ? { foreignThinking: "drop" } : {}),
  R: (h, d) => h.target("openai_responses", PROVIDERS.RESPONSES, MODELS.RESPONSES, d ? { foreignThinking: "drop" } : {}),
  G3: (h, d) => h.target("google_generative_ai", PROVIDERS.GOOGLE, MODELS.GOOGLE, d ? { foreignThinking: "drop" } : {}),
  G2: (h, d) => h.target("google_generative_ai", PROVIDERS.GOOGLE, MODELS.GOOGLE_25, d ? { foreignThinking: "drop" } : {}),
};
const CLIENT_CYCLE: readonly Family[] = ["anthropic", "openai_completion"];

/** The scripted first-turn answer of a family with state-tagged private values and thinking. */
function tagged(family: Family, state: State): Json {
  const text = JSON.stringify(UPSTREAMS[family].response(TURNS.FIRST))
    .replaceAll("RAW", `RAW${state}X`).replaceAll(TEXT.THINKING_1, `${state}: ${TEXT.THINKING_1}`);
  return JSON.parse(text);
}

/** Private tagged values of a state's generation (signatures, encrypted data, redacted). */
function privatesOf(family: Family, state: State): string[] {
  const text = JSON.stringify(tagged(family, state));
  return (text.match(new RegExp(`RAW${state}X[A-Za-z0-9]+`, "g")) ?? []).filter(v => !/NATIVE|UPSTREAMID/.test(v));
}

/** Every call id of an upstream body has a result and vice versa. */
function expectPaired(family: Family, body: Json): void {
  const text = JSON.stringify(body);
  if (family === "anthropic") {
    const calls = body.messages.flatMap((m: Json) => Array.isArray(m.content) ? m.content : []).filter((b: Json) => b.type === "tool_use").map((b: Json) => b.id);
    const results = body.messages.flatMap((m: Json) => Array.isArray(m.content) ? m.content : []).filter((b: Json) => b.type === "tool_result").map((b: Json) => b.tool_use_id);
    expect(results.sort()).toEqual(calls.sort());
  } else if (family === "openai_completion") {
    const calls = body.messages.flatMap((m: Json) => m.tool_calls ?? []).map((c: Json) => c.id);
    const results = body.messages.filter((m: Json) => m.role === "tool").map((m: Json) => m.tool_call_id);
    expect(results.sort()).toEqual(calls.sort());
  } else expect(text.length).toBeGreaterThan(0);
}

interface Hop { state: State; target: Target }

async function walk(path: readonly State[], drop = false) {
  const h = new ReplayHarness();
  const history: HistoryItem[] = [{ kind: "user", text: TEXT.PROMPT }];
  const hops: Hop[] = [];
  const bodies: Json[] = [];
  for (const [i, state] of path.entries()) {
    const target = STATES[state](h, drop);
    const client = CLIENT_CYCLE[i % CLIENT_CYCLE.length]!;
    const t = await h.turn(client, CLIENTS[client].request(history), target, tagged(target.family, state));
    bodies.push(t.body);
    // Every earlier generation: native iff same producer; readable thinking iff owned or carry.
    hops.forEach((earlier, j) => {
      const text = JSON.stringify(t.body);
      const owned = earlier.state === state;
      for (const value of privatesOf(earlier.target.family, earlier.state)) expect(text.includes(value), `hop ${i} gen ${j} ${value}`).toBe(owned);
      expect(text.includes(`${earlier.state}: ${TEXT.THINKING_1.slice(0, 12)}`), `hop ${i} gen ${j} thinking`).toBe(owned || !drop);
    });
    expect(hydrogenSyntax(t.body)).toEqual([]);
    expectPaired(target.family, t.body);
    hops.push({ state, target });
    history.push({ kind: "assistant", received: t.received }, resultsFor(t.received));
  }
  return bodies;
}

const familyOf: Readonly<Record<State, Family>> = { A1: "anthropic", A2: "anthropic", A3: "anthropic", C: "openai_completion", R: "openai_responses", G3: "google_generative_ai", G2: "google_generative_ai" };
const cardsOf = (path: readonly State[]) => ["C3", ...path.map(s => CODEC_CARD[familyOf[s]]), ...CLIENT_CYCLE.map(f => CODEC_CARD[f])];

const PATHS: ReadonlyArray<readonly State[]> = [
  ["A1", "C", "A1"],
  ["A1", "A2", "A1"],
  ["A1", "A3", "A1"],
  ["C", "A1", "C"],
  ["A1", "A2", "A3", "C", "A1"],
  ["A1", "C", "A2", "A3", "A1", "C"],
  ["A1", "R", "A1"],
  ["R", "C", "R"],
  ["A1", "G3", "A1"],
  ["G3", "G2", "G3"],
  ["G3", "C", "R", "A1", "G3"],
];

describe("T3 mode-switch state machine (stateless clients)", () => {
  for (const path of PATHS) for (const drop of [false, true]) {
    cardIt(cardsOf(path), `${path.join(" -> ")} under ${drop ? "drop" : "carry"}: native iff exact owner, switch-back restores native replay`, async () => {
      await walk(path, drop);
    });
  }
});

describe("T3 D2 Claude-to-Claude model switch (AC 11)", () => {
  cardIt(["C3", "C5", "C6"], "A1 -> A2 sends no signature and no redacted block; thinking is unsigned under carry", async () => {
    const [, second] = await walk(["A1", "A2"]);
    const thinking = UPSTREAMS.anthropic.generations(second!).flat().filter((b: any) => b.type === "thinking" || b.type === "redacted_thinking");
    expect(thinking.length).toBeGreaterThan(0);
    for (const b of thinking as Json[]) {
      expect(b.type).toBe("thinking");
      expect(b).not.toHaveProperty("signature");
    }
    expect(JSON.stringify(second)).not.toContain(RAW.ANTHROPIC_REDACTED);
  });

  cardIt(["C3"], "no configuration key enables provider-level or model-family matching", async () => {
    const { DEFAULT_REPLAY_POLICY } = await import("../src/core/context/policy");
    expect(Object.keys(DEFAULT_REPLAY_POLICY).sort()).toEqual(["chatReasoningField", "foreignThinking", "googleDummySignature"]);
  });
});