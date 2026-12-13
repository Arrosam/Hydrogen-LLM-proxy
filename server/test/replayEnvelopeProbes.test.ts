import { describe, expect, it } from "vitest";
import crypto from "node:crypto";
import type { ContentPart, Message } from "../src/core/ir/content";
import type { AssistantSource, BlockBinding } from "../src/core/ir/producer";
import type { CarrierRef, EnvelopeBinding } from "../src/core/envelope/types";
import { ReplayKeyring, canonicalBaseUrl } from "../src/security/replayKeys";
import { createReplayEnvelope } from "../src/core/envelope/restore";
import { EnvelopeCipher } from "../src/core/envelope/seal";
import { ENVELOPE_LIMITS, MAX_FRAME_PLAINTEXT_BYTES, encodedFrameBytes } from "../src/core/envelope/limits";
import { ReplayCapacityError } from "../src/core/envelope/records";
import { newGenerationTurn as newTurnId } from "../src/core/ir/content";
import { isEnvelopeValue } from "../src/core/envelope/recognize";
import { LEGACY_V1, legacyReasoningText } from "../src/core/envelope/legacy";

// C4 dev-card probes, written by the card agent in the same context (no
// separate-context subagent was available). Synthetic keys only.

const MASTER = Buffer.alloc(32, 7);
const keyring = new ReplayKeyring(MASTER);
const env = createReplayEnvelope(keyring);
const BINDING: EnvelopeBinding = keyring.clientBinding(1, "a".repeat(64));
const SOURCE: AssistantSource = { protocol: "anthropic", provider: keyring.producerKey(3, "https://api.example.com/v1"), model: "m-1" };

interface Block { part: ContentPart; binding: Omit<BlockBinding, "source" | "turn"> }

/** Seal one generation; returns per-ordinal block values and the end values. */
function seal(blocks: Block[], source = SOURCE, turn = newTurnId()) {
  const sealer = env.createSealer(BINDING, source, turn);
  const values = blocks.map(b => sealer.closeBlock(b.part, { ...b.binding, source, turn }));
  const end = sealer.finish(blocks.map(b => b.binding.ordinal));
  return { values, end, turn, all: [...values.flat(), ...end] };
}

const companions = (run: number, values: readonly string[]): CarrierRef[] => values.map(value => ({ run, value }));
const assistant = (content: ContentPart[]): Message => ({ role: "assistant", content });
const user = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] });

const thinking: Block = { part: { type: "reasoning", text: "think 🤔" }, binding: { ordinal: 0, replay: { kind: "anthropic_signature", signature: "sig-A" } } };
const answer1: Block = { part: { type: "text", text: "Hello " }, binding: { ordinal: 1 } };
const call: Block = { part: { type: "tool_use", id: "call_1", name: "lookup", input: { b: 1, a: [2, 3] } },
  binding: { ordinal: 2, call: { publicId: "call_1", nativeId: "toolu_native", argumentsText: "{\"b\":1,\"a\":[2,3]}" } } };
const answer2: Block = { part: { type: "text", text: "wörld" }, binding: { ordinal: 3 } };
const GEN = [thinking, answer1, call, answer2];

describe("replay keyring", () => {
  it("producer key is p1_ + 22 base64url chars, stable over URL spelling", () => {
    const k = keyring.producerKey(3, "https://API.example.com/v1/");
    expect(k).toMatch(/^p1_[A-Za-z0-9_-]{22}$/);
    expect(keyring.producerKey(3, "https://api.example.com/v1?x=1")).toBe(k);
    expect(canonicalBaseUrl("https://api.example.com/v1///")).toBe("https://api.example.com/v1");
  });
  it("producer key changes with provider id, base path and master key", () => {
    const k = keyring.producerKey(3, "https://api.example.com/v1");
    expect(keyring.producerKey(4, "https://api.example.com/v1")).not.toBe(k);
    expect(keyring.producerKey(3, "https://api.example.com/v2")).not.toBe(k);
    expect(new ReplayKeyring(Buffer.alloc(32, 8)).producerKey(3, "https://api.example.com/v1")).not.toBe(k);
  });
  it("client binding is deterministic per keyHash and differs across tokens", () => {
    expect(keyring.clientBinding(1, "x").keyBinding).toEqual(keyring.clientBinding(1, "x").keyBinding);
    expect(keyring.clientBinding(1, "x").keyBinding).not.toEqual(keyring.clientBinding(1, "y").keyBinding);
  });
});

describe("frames", () => {
  const cipher = new EnvelopeCipher(keyring);
  const plain = Buffer.from("payload");
  it("round-trips and is recognized by the shared recognizer", () => {
    const v = cipher.seal(plain, BINDING);
    expect(isEnvelopeValue(v)).toBe(true);
    expect(cipher.open(v, BINDING)).toEqual(plain);
    expect(cipher.seal(plain, BINDING)).not.toBe(v); // fresh IV per frame
  });
  it.each([
    ["other token id", { ...BINDING, tokenId: 2 }],
    ["other key binding", keyring.clientBinding(1, "b".repeat(64))],
  ])("fails closed under %s", (_, other) => {
    expect(cipher.open(cipher.seal(plain, BINDING), other)).toBeNull();
  });
  it("fails closed on another master key, tampering, junk and oversize", () => {
    const v = cipher.seal(plain, BINDING);
    expect(new EnvelopeCipher(new ReplayKeyring(Buffer.alloc(32, 9))).open(v, BINDING)).toBeNull();
    const bytes = Buffer.from(v, "base64");
    bytes[bytes.length - 20]! ^= 1;
    expect(cipher.open(bytes.toString("base64"), BINDING)).toBeNull();
    expect(cipher.open("not base64!", BINDING)).toBeNull();
    expect(cipher.open("A".repeat(ENVELOPE_LIMITS.MAX_CARRIER_BYTES + 4), BINDING)).toBeNull();
  });
  it("frame budget boundary: max plaintext fits 64 KiB exactly, one more byte does not", () => {
    expect(MAX_FRAME_PLAINTEXT_BYTES).toBe(49119);
    expect(encodedFrameBytes(MAX_FRAME_PLAINTEXT_BYTES)).toBe(ENVELOPE_LIMITS.MAX_CARRIER_BYTES);
    expect(encodedFrameBytes(MAX_FRAME_PLAINTEXT_BYTES + 1)).toBeGreaterThan(ENVELOPE_LIMITS.MAX_CARRIER_BYTES);
  });
});

describe("sealer contract", () => {
  it("rejects a foreign turn, a duplicate ordinal, an unsealed retained ordinal and an illegal replay", () => {
    const turn = newTurnId();
    const s = env.createSealer(BINDING, SOURCE, turn);
    expect(() => s.closeBlock(answer1.part, { ...answer1.binding, source: SOURCE, turn: newTurnId() })).toThrow();
    s.closeBlock(answer1.part, { ...answer1.binding, source: SOURCE, turn });
    expect(() => s.closeBlock(answer1.part, { ...answer1.binding, source: SOURCE, turn })).toThrow();
    expect(() => s.finish([1, 9])).toThrow();
    expect(() => s.closeBlock({ type: "reasoning", text: "x" },
      { ordinal: 5, source: SOURCE, turn, replay: { kind: "google_signature", thoughtSignature: "g" } })).toThrow();
    expect(() => env.createSealer(BINDING, SOURCE, "not-a-turn")).toThrow();
  });
  it("empty generation needs no carrier", () => {
    expect(env.createSealer(BINDING, SOURCE, newTurnId()).finish([])).toEqual([]);
  });
  it("throws a content-free capacity error past the frame budget", () => {
    const turn = newTurnId();
    const s = env.createSealer(BINDING, SOURCE, turn);
    expect(() => {
      for (let i = 0; i < ENVELOPE_LIMITS.MAX_FRAMES; i++) s.closeBlock({ type: "text", text: "" }, { ordinal: i, source: SOURCE, turn });
    }).toThrow(ReplayCapacityError);
  });
});

describe("restoreProvenance", () => {
  it("native layout (Messages-like): restores bindings, replay, call and source", () => {
    const g = seal(GEN);
    const msgs = [user("q"), assistant(GEN.map(b => b.part)), user("next")];
    const refs: CarrierRef[] = [{ run: 0, directPart: 0, value: g.values[0]![0]! }, ...companions(0, [...g.values.slice(1).flat(), ...g.end])];
    const out = env.restoreProvenance(msgs, refs, BINDING);
    expect(out).toHaveLength(3);
    const parts = out[1]!.content;
    expect(parts.map(p => p.binding?.ordinal)).toEqual([0, 1, 2, 3]);
    expect(parts[0]!.binding?.replay).toEqual({ kind: "anthropic_signature", signature: "sig-A" });
    expect(parts[2]!.binding?.call?.nativeId).toBe("toolu_native");
    expect(out[1]!.source).toEqual(SOURCE);
    expect(msgs[1]!.content[0]!.binding).toBeUndefined(); // input not mutated
  });

  it("flattened Chat layout with companions only: splits by bytes and re-interleaves by ordinal", () => {
    const g = seal(GEN);
    const chat = assistant([{ type: "text", text: "Hello wörld" }, { type: "reasoning", text: "think 🤔" }, call.part]);
    const out = env.restoreProvenance([user("q"), chat], companions(0, g.all), BINDING);
    expect(out[1]!.content.map(p => [p.type, p.binding?.ordinal])).toEqual([["reasoning", 0], ["text", 1], ["tool_use", 2], ["text", 3]]);
    expect(out[1]!.content.map(p => (p as { text?: string }).text)).toEqual(["think 🤔", "Hello ", undefined, "wörld"]);
  });

  it("hidden reasoning is rebuilt from the seal; redacted thinking too", () => {
    const redacted: Block = { part: { type: "reasoning", text: "" }, binding: { ordinal: 1, replay: { kind: "anthropic_redacted", data: "opaque" } } };
    const text: Block = { part: { type: "text", text: "ok" }, binding: { ordinal: 2 } };
    const g = seal([thinking, redacted, text]);
    const out = env.restoreProvenance([assistant([text.part])], companions(0, g.all), BINDING);
    expect(out[0]!.content.map(p => [p.type, (p as { text: string }).text, p.binding?.replay?.kind]))
      .toEqual([["reasoning", "think 🤔", "anthropic_signature"], ["reasoning", "", "anthropic_redacted"], ["text", "ok", undefined]]);
  });

  it.each([
    ["missing end record", (g: ReturnType<typeof seal>) => g.values.flat()],
    ["end only", (g: ReturnType<typeof seal>) => [...g.end]],
  ])("%s: no provenance", (_, pick) => {
    const g = seal(GEN);
    const out = env.restoreProvenance([assistant(GEN.map(b => b.part))], companions(0, pick(g)), BINDING);
    expect(out[0]!.content.every(p => !p.binding)).toBe(true);
    expect(out[0]!.source).toBeUndefined();
  });

  it("edited public text fails closed and keeps client content", () => {
    const g = seal(GEN);
    const edited = GEN.map(b => b === answer1 ? { type: "text", text: "Hellp " } as ContentPart : b.part);
    const res = env.restoreWithReport([assistant(edited)], companions(0, g.all), BINDING);
    expect(res.messages[0]!.content).toEqual(edited);
    expect(res.report.degradedRuns).toBe(1);
  });

  it("unattested extra content in the run fails closed", () => {
    const g = seal(GEN);
    const out = env.restoreProvenance([assistant([...GEN.map(b => b.part), { type: "text", text: "extra" }])], companions(0, g.all), BINDING);
    expect(out[0]!.content.every(p => !p.binding)).toBe(true);
  });

  it("null binding and another token restore nothing", () => {
    const g = seal(GEN);
    const msgs = [assistant(GEN.map(b => b.part))];
    expect(env.restoreProvenance(msgs, companions(0, g.all), null)[0]!.content.every(p => !p.binding)).toBe(true);
    expect(env.restoreProvenance(msgs, companions(0, g.all), keyring.clientBinding(2, "z"))[0]!.content.every(p => !p.binding)).toBe(true);
  });

  it("direct value on a part of another kind fails closed", () => {
    const g = seal(GEN);
    const refs: CarrierRef[] = [{ run: 0, directPart: 1, value: g.values[0]![0]! }, ...companions(0, [...g.values.slice(1).flat(), ...g.end])];
    expect(env.restoreProvenance([assistant(GEN.map(b => b.part))], refs, BINDING)[0]!.content.every(p => !p.binding)).toBe(true);
  });

  it("two generations in one run stay two messages; a turn claimed by two runs is trusted in neither", () => {
    const a = seal([answer1]);
    const b = seal([{ part: { type: "text", text: "second" }, binding: { ordinal: 0 } }]);
    const run = assistant([answer1.part, { type: "text", text: "second" }]);
    const out = env.restoreProvenance([run], companions(0, [...a.all, ...b.all]), BINDING);
    expect(out).toHaveLength(2);
    expect(out.map(m => m.content[0]!.binding?.turn)).toEqual([a.turn, b.turn]);
    const twice = env.restoreProvenance([assistant([answer1.part]), user("u"), assistant([answer1.part])],
      [...companions(0, a.all), ...companions(1, a.all)], BINDING);
    expect(twice.flatMap(m => m.content).every(p => !p.binding)).toBe(true);
  });

  it("byte-identical repeats are deduplicated", () => {
    const g = seal(GEN);
    const out = env.restoreProvenance([assistant(GEN.map(b => b.part))], companions(0, [...g.all, ...g.all]), BINDING);
    expect(out[0]!.content.every(p => p.binding)).toBe(true);
  });

  it("oversize record is fragmented within budget and restored; a lost fragment unbinds only that block", () => {
    const big: Block = { part: { type: "reasoning", text: "x".repeat(120_000) }, binding: { ordinal: 0, replay: { kind: "anthropic_signature", signature: "s" } } };
    const g = seal([big, { ...answer1, binding: { ordinal: 1 } }]);
    expect(g.values[0]!.length).toBeGreaterThan(1);
    expect(g.all.every(v => v.length <= ENVELOPE_LIMITS.MAX_CARRIER_BYTES)).toBe(true);
    const msgs = [assistant([big.part, answer1.part])];
    expect(env.restoreProvenance(msgs, companions(0, g.all), BINDING)[0]!.content.every(p => p.binding)).toBe(true);
    const lossy = env.restoreProvenance(msgs, companions(0, [...g.values[0]!.slice(1), ...g.values[1]!, ...g.end]), BINDING)[0]!;
    expect(lossy.content.map(p => !!p.binding)).toEqual([false, true]);
    expect(lossy.source).toBeUndefined();
  });

  it("a Responses group member loses its binding when the group head is not attested", () => {
    const src: AssistantSource = { ...SOURCE, protocol: "openai_responses" };
    const head: Block = { part: { type: "reasoning", text: "r" }, binding: { ordinal: 0, replay: { kind: "responses_item", itemKind: "reasoning", group: 0, itemId: "rs_1" } } };
    const member: Block = { part: { type: "text", text: "t" }, binding: { ordinal: 1, replay: { kind: "responses_item", itemKind: "message", group: 0 } } };
    const g = seal([head, member], src);
    const out = env.restoreProvenance([assistant([head.part, member.part])], companions(0, [...g.values[1]!, ...g.end]), BINDING)[0]!;
    expect(out.content.map(p => !!p.binding)).toEqual([false, false]);
  });

  it("v1 legacy text fills a run without reasoning only, never as replay", () => {
    const v1 = LEGACY_V1.REASONING_PREFIX + Buffer.from(JSON.stringify({ type: "reasoning", text: "old", signature: "s" })).toString("base64");
    const red = LEGACY_V1.REDACTED_PREFIX + Buffer.from(JSON.stringify({ d: "x" })).toString("base64");
    expect(legacyReasoningText(v1)).toBe("old");
    expect(legacyReasoningText(red)).toBeNull();
    const out = env.restoreProvenance([assistant([{ type: "text", text: "a" }])], companions(0, [v1, red]), null);
    expect(out[0]!.content).toEqual([{ type: "reasoning", text: "old" }, { type: "text", text: "a" }]);
    const kept = env.restoreProvenance([assistant([{ type: "reasoning", text: "now" }])], companions(0, [v1]), BINDING);
    expect(kept[0]!.content).toEqual([{ type: "reasoning", text: "now" }]);
  });

  it("out-of-range run index and junk values are ignored or rejected without failing", () => {
    const res = env.restoreWithReport([assistant([{ type: "text", text: "a" }])],
      [{ run: 5, value: "x" }, { run: 0, value: crypto.randomBytes(40).toString("base64") }], BINDING);
    expect(res.report).toMatchObject({ ignored: 1, rejected: 1, restoredBlocks: 0 });
    expect(res.messages[0]!.content).toEqual([{ type: "text", text: "a" }]);
  });
});
