/**
 * T8 — Producer same, client protocol changed (ARCH O8, §6, §12.2, AC 13-16).
 *
 * The 4x4 client matrix runs for each of the four upstream protocols: every
 * cell is the three-turn path X→Y→X against ONE fixed producer, compared with
 * the diagonal (no-switch) control of the same upstream. The upstream bodies of
 * turns two AND three are captured and inspected, not just decrypted values.
 * Plus: identity changes (D2), D1 presets, legacy v1/raw input (D3), envelope
 * security, stripping SDKs and recovery with the raw list.
 *
 * Techniques: equivalence partitioning over client x upstream protocol and
 * delivery mode; decision table for D2 (protocol x provider x model) and D1
 * (carry/drop x owned/foreign); state transition A→B→A for switch-back.
 * Cells whose codec card is not merged yet are tagged "[pending Cn]".
 */
import { describe, expect } from "vitest";
import { FAMILIES, type Family } from "../src/core/ir/params";
import { presetReplayPolicy, resolveReplayPolicy } from "../src/core/context/policy";
import { CLIENTS, type HistoryItem } from "./fixtures/rewrite/clients";
import { CODEC_CARD, KEYS, LETTER, MARKERS, MODELS, PROVIDERS, RAW, SERVICE, TEXT } from "./fixtures/rewrite/constants";
import { DELIVERIES, hydrogenSyntax, leaks, legacyReasoning, legacyRedacted, NATIVE_IDS, privateValues, ReplayHarness, type Delivery, type Target } from "./fixtures/rewrite/harness";
import { cardIt } from "./fixtures/rewrite/pending";
import { TURNS, UPSTREAMS } from "./fixtures/rewrite/upstreams";
import { pathCards, pathLabel, resultsFor, runPath, type PathRun, type PathSpec } from "./fixtures/clientReplay/paths";

/** Delivery of turns one and two: each mode appears on both turns (ARCH §12.2). */
const DELIVERY_PAIRS: ReadonlyArray<readonly [Delivery, Delivery]> = [["json", "json"], ["relay", "fabricate"], ["fabricate", "relay"]];

/** Native view of the generations each upstream body carries (turn 2: [g1], turn 3: [g1, g2]). */
function nativeGenerations(run: PathRun, upstream: Family) {
  const wire = UPSTREAMS[upstream];
  return { second: wire.generations(run.turns[1].body), third: wire.generations(run.turns[2].body) };
}

/** Invariants every intact path must hold, independent of the client switch. */
function expectIntactPath(h: ReplayHarness, run: PathRun, upstream: Family): void {
  const wire = UPSTREAMS[upstream];
  const native = nativeGenerations(run, upstream);
  expect(native.second).toEqual([wire.expected(TURNS.FIRST)]);
  expect(native.third).toEqual([wire.expected(TURNS.FIRST), wire.expected(TURNS.SECOND)]);
  for (const t of run.turns) {
    expect(hydrogenSyntax(t.body), "Hydrogen syntax upstream").toEqual([]);
    expect(leaks(t.wire, privateValues(h)), "private values downstream").toEqual([]);
    expect(t.restore.rejected).toBe(0);
    expect(t.report.foreign).toBe(0);
    expect(t.report.degraded).toEqual({});
  }
}

const runnableCells = (upstream: Family) => FAMILIES.flatMap(first => FAMILIES.map(second => ({ upstream, first, second })));

describe("T8 16-way client matrix per upstream protocol (O8, AC 13)", () => {
  for (const upstream of FAMILIES) {
    describe(`upstream ${upstream}`, () => {
      for (const cell of runnableCells(upstream)) {
        for (const delivery of DELIVERY_PAIRS) {
          const spec: PathSpec = { ...cell, delivery };
          cardIt(pathCards(spec), `${pathLabel(spec)} [${delivery.join("/")}] restores the producer's native blocks on turns 2 and 3, equal to the diagonal control`, async () => {
            const h = new ReplayHarness();
            const run = await runPath(h, spec);
            expectIntactPath(h, run, upstream);
            const control = await runPath(h, { upstream, first: cell.first, second: cell.first, delivery });
            expect(nativeGenerations(run, upstream)).toEqual(nativeGenerations(control, upstream));
          });
        }
      }
    });
  }
});

describe("T8 companion-only repacking and direct slots (ARCH §6.2)", () => {
  for (const upstream of FAMILIES) for (const client of FAMILIES) {
    const spec: PathSpec = { upstream, first: client, second: client, delivery: ["json", "relay"], repack: "companions" };
    cardIt(pathCards(spec), `${LETTER[client]} diagonal with every value moved to companions still restores ${upstream}`, async () => {
      const h = new ReplayHarness();
      expectIntactPath(h, await runPath(h, spec), upstream);
    });
  }
});

describe("T8 service alias change resolving to the same producer", () => {
  for (const [first, second] of [["anthropic", "openai_completion"], ["openai_completion", "anthropic"]] as const) {
    const spec: PathSpec = { upstream: first, first, second, delivery: ["json", "json"], secondModel: SERVICE.ALIAS };
    cardIt(pathCards(spec), `${pathLabel(spec)} with the turn-2 model field set to an alias keeps native replay`, async () => {
      const h = new ReplayHarness();
      expectIntactPath(h, await runPath(h, spec), first);
    });
  }
});

/** Identity changes of exactly one producer field for the second attempt (D2). */
interface IdentityChange { name: string; upstream: Family; second: (h: ReplayHarness) => Target; cards: string[] }

const IDENTITY_CHANGES: readonly IdentityChange[] = [
  { name: "Anthropic model (Claude-to-Claude switch)", upstream: "anthropic", cards: ["C5"],
    second: h => h.target("anthropic", PROVIDERS.ANTHROPIC, MODELS.ANTHROPIC_OTHER) },
  { name: "Anthropic provider row (same model)", upstream: "anthropic", cards: ["C5"],
    second: h => h.target("anthropic", PROVIDERS.ANTHROPIC_OTHER, MODELS.ANTHROPIC) },
  { name: "Anthropic base URL of the same row id", upstream: "anthropic", cards: ["C5"],
    second: h => h.target("anthropic", { ...PROVIDERS.ANTHROPIC, baseUrl: PROVIDERS.ANTHROPIC_OTHER.baseUrl }, MODELS.ANTHROPIC) },
  { name: "Chat model", upstream: "openai_completion", cards: ["C6"],
    second: h => h.target("openai_completion", PROVIDERS.CHAT, MODELS.CHAT_OTHER) },
  { name: "Chat provider row", upstream: "openai_completion", cards: ["C6"],
    second: h => h.target("openai_completion", PROVIDERS.CHAT_OTHER, MODELS.CHAT) },
  { name: "protocol Chat -> Anthropic at the same row and model", upstream: "openai_completion", cards: ["C5", "C6"],
    second: h => h.target("anthropic", PROVIDERS.CHAT, MODELS.CHAT) },
  { name: "protocol Chat -> Responses at the same row and model", upstream: "openai_completion", cards: ["C6", "C7"],
    second: h => h.target("openai_responses", PROVIDERS.CHAT, MODELS.CHAT) },
];

/** No private value of the first producer appears in a body sent to another producer.
 * Native call ids are checked separately (public-handle test) so one cause fails once. */
function expectNoNative(body: unknown, upstream: Family): void {
  const text = JSON.stringify(body);
  const privates = Object.values(RAW).filter(v => v && !NATIVE_IDS.includes(v) && text.includes(v));
  const first = JSON.stringify(UPSTREAMS[upstream].response(TURNS.FIRST));
  expect(privates.filter(v => first.includes(v)), `native bytes of ${upstream} reached a foreign producer`).toEqual([]);
}

describe("T8 one identity field changes -> D1 instead of native replay (D2, AC 11)", () => {
  for (const change of IDENTITY_CHANGES) {
    for (const second of [change.upstream, change.upstream === "anthropic" ? "openai_completion" : "anthropic"] as Family[]) {
      const first = change.upstream;
      const cards = [...change.cards, CODEC_CARD[first], CODEC_CARD[second]];
      cardIt(cards, `${change.name}: client ${LETTER[first]}→${LETTER[second]}→${LETTER[first]} carries text only, then native again on switch-back`, async () => {
        const h = new ReplayHarness();
        const original = h.target(change.upstream);
        const foreign = change.second(h);
        const run = await runPath(h, { upstream: change.upstream, first, second, delivery: ["json", "json"] }, [original, foreign, original]);
        const turn2 = run.turns[1];
        expectNoNative(turn2.body, change.upstream);
        expect(turn2.report.owned).toBe(0);
        expect(JSON.stringify(turn2.body)).toContain(TEXT.THINKING_1.slice(0, 10));
        expect(JSON.stringify(turn2.body)).not.toContain(RAW.ANTHROPIC_REDACTED);
        expect(hydrogenSyntax(turn2.body)).toEqual([]);
        // Switch back: the original producer's own generation is native again.
        const back = UPSTREAMS[change.upstream].generations(run.turns[2].body);
        expect(back[0]).toEqual(UPSTREAMS[change.upstream].expected(TURNS.FIRST));
      });
    }
  }
});

/** A provider row on a D1 preset host, resolved like the catalog does (§4.4). */
function presetTarget(h: ReplayHarness, family: Family, baseUrl: string, model: string): Target {
  const row = { id: 900, baseUrl, name: "preset-row" };
  return h.target(family, row, model, resolveReplayPolicy(presetReplayPolicy([baseUrl])));
}

describe("T8 D1 presets on the official hosts", () => {
  cardIt(["C5"], "foreign thinking is absent (not unsigned) when the target is on api.anthropic.com; carried elsewhere", async () => {
    const h = new ReplayHarness();
    const official = presetTarget(h, "anthropic", "https://api.anthropic.com/v1", MODELS.ANTHROPIC_OTHER);
    const gateway = presetTarget(h, "anthropic", "https://anthropic.gateway.example/v1", MODELS.ANTHROPIC_OTHER);
    expect(official.policy.foreignThinking).toBe("drop");
    expect(gateway.policy.foreignThinking).toBe("carry");
    for (const [target, carried] of [[official, false], [gateway, true]] as const) {
      const run = await runPath(h, { upstream: "anthropic", first: "anthropic", second: "openai_completion", delivery: ["json", "json"] },
        [h.target("anthropic"), target, h.target("anthropic")]);
      const body = run.turns[1].body;
      const thinking = UPSTREAMS.anthropic.generations(body).flat().filter((b: any) => b.type === "thinking" || b.type === "redacted_thinking");
      expect(thinking.length > 0).toBe(carried);
      for (const block of thinking) expect(block).not.toHaveProperty("signature");
      expect(run.turns[1].report.carried > 0).toBe(carried);
    }
  });

  cardIt(["C6"], "owned plain (unsigned) thinking is still replayed to its owner on api.openai.com under drop", async () => {
    const h = new ReplayHarness();
    const owner = presetTarget(h, "openai_completion", "https://api.openai.com/v1", MODELS.CHAT);
    expect(owner.policy.foreignThinking).toBe("drop");
    const run = await runPath(h, { upstream: "openai_completion", first: "openai_completion", second: "anthropic", delivery: ["json", "json"] },
      [owner, owner, owner]);
    const gens = UPSTREAMS.openai_completion.generations(run.turns[2].body) as Array<{ reasoning: string | null }>;
    expect(gens[0]!.reasoning).toBe(TEXT.THINKING_1);
    expect(gens[1]!.reasoning).toBe(TEXT.THINKING_2);
  });
});

describe("T8 legacy v1 and raw client values become text once (D3, §9.3)", () => {
  const legacyHistory = (raw: boolean): HistoryItem[] => [
    { kind: "user", text: TEXT.PROMPT },
    { kind: "assistant", repack: "native", received: { family: "anthropic", body: { content: [
      { type: "thinking", thinking: TEXT.THINKING_1, signature: raw ? RAW.ANTHROPIC_SIG_1 : legacyReasoning(TEXT.THINKING_1, RAW.ANTHROPIC_SIG_1) },
      { type: "text", text: TEXT.ANSWER_1 },
    ] } } },
    { kind: "user", text: TEXT.FOLLOW_UP },
  ];

  for (const raw of [false, true]) {
    cardIt(["C4", "C5"], `${raw ? "raw provider signature" : "v1 hydrogen-reasoning-v1 signature"} is never forwarded; its readable thinking is carried as foreign text`, async () => {
      const h = new ReplayHarness();
      const target = h.target("anthropic");
      const t = await h.turn("anthropic", CLIENTS.anthropic.request(legacyHistory(raw)), target, TURNS.SECOND);
      const text = JSON.stringify(t.body);
      expect(text).not.toContain(RAW.ANTHROPIC_SIG_1);
      expect(hydrogenSyntax(t.body)).toEqual([]);
      const blocks = UPSTREAMS.anthropic.generations(t.body).flat() as any[];
      expect(blocks.filter(b => b.type === "thinking")).toEqual([{ type: "thinking", thinking: TEXT.THINKING_1 }]);
      expect(t.report.owned).toBe(0);
    });
  }

  cardIt(["C4", "C5"], "a v1 redacted value is removed; the first new generation is natively replayable immediately", async () => {
    const h = new ReplayHarness();
    const target = h.target("anthropic");
    const legacy = legacyHistory(false);
    (legacy[1] as any).received.body.content.unshift({ type: "redacted_thinking", data: legacyRedacted(RAW.ANTHROPIC_REDACTED) });
    const t2 = await h.turn("anthropic", CLIENTS.anthropic.request(legacy), target, TURNS.FIRST);
    expect(JSON.stringify(t2.body)).not.toContain(RAW.ANTHROPIC_REDACTED);
    expect((UPSTREAMS.anthropic.generations(t2.body).flat() as any[]).some(b => b.type === "redacted_thinking")).toBe(false);
    const next: HistoryItem[] = [...legacy, { kind: "assistant", received: t2.received }, resultsFor(t2.received)];
    const t3 = await h.turn("openai_completion", CLIENTS.openai_completion.request(next), target, TURNS.SECOND);
    expect(UPSTREAMS.anthropic.generations(t3.body)[1]).toEqual(UPSTREAMS.anthropic.expected(TURNS.FIRST));
  });
});

describe("T8 envelope security across client switches (ARCH §6.4-§6.6, AC 5)", () => {
  /** Turn 1 to a Messages client, turn 2 echoed through Chat with mutated values. */
  async function mutated(mutate: (values: string[]) => string[], h2?: ReplayHarness) {
    const h = new ReplayHarness();
    const t1 = await h.turn("anthropic", CLIENTS.anthropic.request([{ kind: "user", text: TEXT.PROMPT }]), h.target("anthropic"), TURNS.FIRST);
    const view = CLIENTS.anthropic.view(t1.received.body);
    const forged = { family: "openai_completion" as const, body: { choices: [{ message: {
      role: "assistant", content: TEXT.ANSWER_1, reasoning_content: view.parts.flatMap(p => p.kind === "reasoning" ? [p.text] : []).join(""),
      tool_calls: view.parts.flatMap(p => p.kind === "tool" ? [{ id: p.id, type: "function", function: { name: p.name, arguments: p.args } }] : []),
      reasoning_details: mutate(view.carriers).map((data, index) => ({ type: "reasoning.encrypted", data, index, format: "hydrogen-v2" })),
    } }] } };
    const receiver = h2 ?? h;
    const history: HistoryItem[] = [{ kind: "user", text: TEXT.PROMPT }, { kind: "assistant", received: forged }, resultsFor(t1.received)];
    return receiver.turn("openai_completion", CLIENTS.openai_completion.request(history), receiver.target("anthropic"), TURNS.SECOND);
  }

  const flip = (value: string, at: number) => {
    const bytes = Buffer.from(value, "base64");
    bytes[at] ^= 0x01;
    return bytes.toString("base64");
  };

  const CASES: ReadonlyArray<[string, (v: string[]) => string[], (() => ReplayHarness)?]> = [
    ["a tampered ciphertext byte in every value", v => v.map(x => flip(x, 20))],
    ["a tampered tag byte in every value", v => v.map(x => flip(x, Buffer.from(x, "base64").length - 1))],
    ["a forged frame with the magic and random bytes", v => v.map(() => Buffer.concat([Buffer.from("HYr2"), Buffer.from([1]), Buffer.alloc(64, 7)]).toString("base64"))],
    ["values sealed for another client token", v => v, () => new ReplayHarness(KEYS.MASTER, KEYS.OTHER_TOKEN_ID, KEYS.OTHER_KEY_HASH)],
    ["the same token row id with a replaced key", v => v, () => new ReplayHarness(KEYS.MASTER, KEYS.TOKEN_ID, KEYS.REPLACED_KEY_HASH)],
    ["a rotated master key", v => v, () => new ReplayHarness(KEYS.ROTATED_MASTER)],
    ["a missing end record (last value removed)", v => v.slice(0, -1)],
    ["values shuffled between frames keep proofs but reorder the list", v => [...v].reverse()],
  ];

  for (const [name, mutate, other] of CASES) {
    const expectNative = name.startsWith("values shuffled");
    cardIt(["C4", "C5", "C6"], `${name}: ${expectNative ? "still restores (order is authenticated inside)" : "restores nothing, request still succeeds, thinking carried as unknown-origin text"}`, async () => {
      const t = await mutated(mutate, other?.());
      expect(hydrogenSyntax(t.body)).toEqual([]);
      const gen = UPSTREAMS.anthropic.generations(t.body)[0] as any[];
      if (expectNative) {
        expect(gen).toEqual(UPSTREAMS.anthropic.expected(TURNS.FIRST));
        return;
      }
      expect(t.restore.generations).toBe(0);
      expectNoNative(t.body, "anthropic");
      expect(gen.filter(b => b.type === "text").map(b => b.text).join("")).toBe(TEXT.ANSWER_1);
      expect(gen.find(b => b.type === "thinking")).not.toHaveProperty("signature");
      expect(gen.some(b => b.type === "redacted_thinking")).toBe(false);
    });
  }

  cardIt(["C4", "C5", "C6"], "altered public text next to intact values degrades the run instead of granting ownership", async () => {
    const h = new ReplayHarness();
    const t1 = await h.turn("anthropic", CLIENTS.anthropic.request([{ kind: "user", text: TEXT.PROMPT }]), h.target("anthropic"), TURNS.FIRST);
    const body = structuredClone(t1.received.body);
    body.content.find((b: any) => b.type === "text").text = "Injected answer.";
    const history: HistoryItem[] = [{ kind: "user", text: TEXT.PROMPT }, { kind: "assistant", received: { family: "anthropic", body } }, resultsFor(t1.received)];
    const t2 = await h.turn("openai_completion", CLIENTS.openai_completion.request(history), h.target("anthropic"), TURNS.SECOND);
    expectNoNative(t2.body, "anthropic");
    expect(JSON.stringify(t2.body)).toContain("Injected answer.");
  });

  cardIt(["C4", "C5", "C6"], "changed tool arguments under intact values never replay the owner's call binding", async () => {
    const h = new ReplayHarness();
    const t1 = await h.turn("anthropic", CLIENTS.anthropic.request([{ kind: "user", text: TEXT.PROMPT }]), h.target("anthropic"), TURNS.FIRST);
    const body = structuredClone(t1.received.body);
    body.content.find((b: any) => b.type === "tool_use").input = { city: "Paris" };
    const history: HistoryItem[] = [{ kind: "user", text: TEXT.PROMPT }, { kind: "assistant", received: { family: "anthropic", body } }, resultsFor(t1.received)];
    const t2 = await h.turn("anthropic", CLIENTS.anthropic.request(history), h.target("anthropic"), TURNS.SECOND);
    expect(JSON.stringify(t2.body)).not.toContain(RAW.ANTHROPIC_SIG_1);
    expect(JSON.stringify(t2.body)).toContain("Paris");
  });

  cardIt(["C4", "C5", "C6"], "values spliced into another assistant turn are not borrowed by it", async () => {
    const h = new ReplayHarness();
    const target = h.target("anthropic");
    const t1 = await h.turn("anthropic", CLIENTS.anthropic.request([{ kind: "user", text: TEXT.PROMPT }]), target, TURNS.FIRST);
    const carriers = CLIENTS.anthropic.view(t1.received.body).carriers;
    const spliced = { family: "anthropic" as const, body: { content: [{ type: "text", text: TEXT.ANSWER_2 },
      ...carriers.map(signature => ({ type: "thinking", thinking: "", signature }))] } };
    const history: HistoryItem[] = [{ kind: "user", text: TEXT.PROMPT }, { kind: "assistant", received: spliced }, { kind: "user", text: TEXT.FOLLOW_UP }];
    const t2 = await h.turn("anthropic", CLIENTS.anthropic.request(history), target, TURNS.SECOND);
    expectNoNative(t2.body, "anthropic");
    expect(t2.restore.generations).toBe(0);
  });

  cardIt(["C5", "C6"], "client tool-call ids are short public handles, never the producer's native ids (§5.1, §6.5, §6.6)", async () => {
    const h = new ReplayHarness();
    for (const first of ["anthropic", "openai_completion"] as const) for (const upstream of ["anthropic", "openai_completion"] as const) {
      const run = await runPath(h, { upstream, first, second: first, delivery: ["json", "relay"] });
      for (const t of run.turns) {
        expect(leaks(t.wire, NATIVE_IDS)).toEqual([]);
        for (const call of CLIENTS[first].toolCalls(t.received)) expect(call.id.length).toBeLessThanOrEqual(MARKERS.MAX_PUBLIC_ID_CHARS);
      }
    }
  });

  cardIt(["C4", "C5", "C6"], "no client body of any matrix turn reveals provider name, URL, provider key, upstream model or raw bytes", async () => {
    const h = new ReplayHarness();
    for (const first of ["anthropic", "openai_completion"] as const) for (const upstream of ["anthropic", "openai_completion"] as const) {
      const run = await runPath(h, { upstream, first, second: first, delivery: ["relay", "json"] });
      for (const t of run.turns) expect(leaks(t.wire, privateValues(h))).toEqual([]);
    }
  });
});

describe("T8 SDK loss modes: stripped values degrade safely and recover with the raw list (§6.4, §12.2)", () => {
  for (const [first, second] of [["anthropic", "openai_completion"], ["openai_completion", "anthropic"], ["anthropic", "anthropic"]] as const) {
    const label = `${LETTER[first]}→${LETTER[second]}`;
    cardIt([CODEC_CARD[first], CODEC_CARD[second]], `${label}: a client that strips every value sends no native bytes; the original raw list restores them`, async () => {
      const h = new ReplayHarness();
      const target = h.target("anthropic");
      const stripped = await runPath(h, { upstream: "anthropic", first, second, delivery: ["json", "json"], repack: "stripped" });
      expectNoNative(stripped.turns[1].body, "anthropic");
      expect(JSON.stringify(stripped.turns[1].body)).toContain(TEXT.ANSWER_1);
      const recovered = await runPath(h, { upstream: "anthropic", first, second, delivery: ["json", "json"], repack: "companions" }, [target, target, target]);
      expectIntactPath(h, recovered, "anthropic");
    });
  }
});

describe("T8 pending system-level and stateful cases", () => {
  cardIt(["C9"], "the same matrix through the HTTP routes: captured upstream bodies equal the library-level ones", () => { throw new Error("requires C9 wiring"); });
  cardIt(["C9"], "fallback X fails -> Y succeeds and Y fails -> X succeeds: new records name only the winning attempt (AC 14)", () => { throw new Error("requires C9 wiring"); });
  cardIt(["C7", "C12"], "stored Responses continuation without echoed values restores the same blocks once; export to M/C/G and return to R without double insertion", () => { throw new Error("requires C12"); });
  cardIt(["C9"], "client-facing response ids are local ids, never the upstream response id", () => { throw new Error("requires C9"); });
});

export { DELIVERIES };