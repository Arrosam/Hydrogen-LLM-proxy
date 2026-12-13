/**
 * T1 — golden fixtures per protocol (ARCH §12.1, §5, AC 6, 9).
 *
 * Each case directory under fixtures/protocols/<protocol>/<case>/ holds the
 * hand-written client request, the expected upstream request (subset), the
 * upstream response, the expected client response (subset; sealed values are
 * masked as "<carrier>" and companions removed) and, for replay cases, the
 * native blocks the SAME producer must get back when the client echoes the
 * response. Sealed values are never compared as strings: they are opened by
 * echoing them through the public restore path.
 *
 * Techniques: equivalence partitioning over part types (text, tools, thinking
 * variants, images, stops, usage); BVA on tool-id lengths and empty values.
 */
import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect } from "vitest";
import { FAMILIES, type Family } from "../src/core/ir/params";
import { CLIENTS, type HistoryItem } from "./fixtures/rewrite/clients";
import { CODEC_CARD, ID_LIMITS, TEXT } from "./fixtures/rewrite/constants";
import { DELIVERIES, isFrame, hydrogenSyntax, ReplayHarness, rulesFor } from "./fixtures/rewrite/harness";
import { cardIt } from "./fixtures/rewrite/pending";
import { UPSTREAMS } from "./fixtures/rewrite/upstreams";
import { resultsFor } from "./fixtures/clientReplay/paths";

type Json = Record<string, any>;

const ROOT = join(__dirname, "fixtures", "protocols");
const FILES = Object.freeze({
  CLIENT_REQUEST: "client-request.json", UPSTREAM_REQUEST: "upstream-request.json",
  UPSTREAM_RESPONSE: "upstream-response.json", CLIENT_RESPONSE: "client-response.json",
  NATIVE: "native-replay.json", EXPECT: "expect.json",
});
const CARRIER = "<carrier>";

function load(dir: string, file: string): Json | undefined {
  const path = join(dir, file);
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
}

/** A sealed value replaced by the mask after checking it is a Hydrogen frame. */
function mask(value: unknown): unknown {
  expect(typeof value === "string" && isFrame(value), `not a sealed frame: ${String(value)}`).toBe(true);
  return CARRIER;
}

/** Client body with companions removed and direct sealed values masked (ARCH §6.2). */
const MASKERS: Readonly<Record<Family, (body: Json) => Json>> = {
  anthropic: body => ({ ...body, content: (body.content ?? [])
    .filter((b: Json) => !(b.type === "thinking" && b.thinking === "" && typeof b.signature === "string"))
    .map((b: Json) => b.type === "thinking" && b.signature !== undefined ? { ...b, signature: mask(b.signature) }
      : b.type === "redacted_thinking" ? { ...b, data: mask(b.data) } : b) }),
  openai_completion: body => {
    const out = structuredClone(body);
    for (const choice of out.choices ?? []) {
      for (const d of choice.message?.reasoning_details ?? []) mask(d.data);
      delete choice.message?.reasoning_details;
    }
    return out;
  },
  openai_responses: body => ({ ...body, output: (body.output ?? [])
    .filter((i: Json) => !(i.type === "reasoning" && !i.summary?.length && !i.content?.length))
    .map((i: Json) => i.encrypted_content !== undefined ? { ...i, encrypted_content: mask(i.encrypted_content) } : i) }),
  google_generative_ai: body => {
    const out = structuredClone(body);
    for (const c of out.candidates ?? []) c.content.parts = (c.content?.parts ?? [])
      .filter((p: Json) => !(p.text === "" && !p.thought && !p.functionCall && p.thoughtSignature !== undefined))
      .map((p: Json) => p.thoughtSignature !== undefined ? { ...p, thoughtSignature: mask(p.thoughtSignature) } : p);
    return out;
  },
};

function cases(family: Family): string[] {
  const dir = join(ROOT, family);
  return existsSync(dir) ? readdirSync(dir).filter(d => existsSync(join(dir, d, FILES.CLIENT_REQUEST))).sort() : [];
}

/** The Responses goldens record only the replay fields of each native item
 * (id, summary, encrypted_content); the upstream view of an item adds derived
 * fields (text, call_id, arguments). Every recorded field must match exactly,
 * item for item; the count must match too. */
const PARTIAL_GOLDEN: Family = "openai_responses";
function onGoldenFields(actual: Json[] | undefined, golden: Json[]): Json[] | undefined {
  if (!actual || actual.length !== golden.length) return actual;
  return actual.map((item, i) => Object.fromEntries(Object.keys(golden[i]!).map(key => [key, item[key]])));
}

describe("T1 golden fixtures per protocol", () => {
  for (const family of FAMILIES) describe(family, () => {
    for (const name of cases(family)) {
      const dir = join(ROOT, family, name);
      const cards = [CODEC_CARD[family]];

      cardIt(cards, `${name}: client request renders the expected upstream request`, async () => {
        const h = new ReplayHarness();
        const { data } = h.ingest(family, load(dir, FILES.CLIENT_REQUEST)!);
        const { body } = await h.egress(data, h.target(family));
        expect(body).toMatchObject(load(dir, FILES.UPSTREAM_REQUEST)!);
        expect(hydrogenSyntax(body)).toEqual([]);
      });

      cardIt(cards, `${name}: upstream response renders the expected client response with sealed values only`, async () => {
        const h = new ReplayHarness();
        const { data } = h.ingest(family, load(dir, FILES.CLIENT_REQUEST)!);
        const { projected } = await h.egress(data, h.target(family));
        const { received, wire } = await h.deliver(h.target(family), projected, load(dir, FILES.UPSTREAM_RESPONSE)!, family, "json");
        expect(MASKERS[family](received.body)).toMatchObject(load(dir, FILES.CLIENT_RESPONSE)!);
        for (const raw of JSON.stringify(load(dir, FILES.NATIVE) ?? {}).match(/RAW[A-Z0-9]+/g) ?? []) expect(wire).not.toContain(raw);
        if (load(dir, FILES.EXPECT)?.noToolCalls) expect(CLIENTS[family].toolCalls(received)).toEqual([]);
      });

      cardIt(cards, `${name}: relayed and fabricated streams present the same public content as JSON`, async () => {
        const h = new ReplayHarness();
        const { data } = h.ingest(family, load(dir, FILES.CLIENT_REQUEST)!);
        const { projected } = await h.egress(data, h.target(family));
        const views = [];
        for (const delivery of DELIVERIES) {
          const { received } = await h.deliver(h.target(family), projected, load(dir, FILES.UPSTREAM_RESPONSE)!, family, delivery);
          views.push(CLIENTS[family].view(received.body).parts);
        }
        // A live relay cannot retract a truncated call it already streamed (§6.3:
        // only its seal is withheld); fabricated delivery replays the pruned result.
        if (!load(dir, FILES.EXPECT)?.noToolCalls) expect(views[1]).toEqual(views[0]);
        expect(views[2]).toEqual(views[0]);
      });

      const native = load(dir, FILES.NATIVE);
      if (native) cardIt(cards, `${name}: the echoed response opens to the exact native blocks for the same producer`, async () => {
        const h = new ReplayHarness();
        const request = load(dir, FILES.CLIENT_REQUEST)!;
        const { data } = h.ingest(family, request);
        const { projected } = await h.egress(data, h.target(family));
        const { received } = await h.deliver(h.target(family), projected, load(dir, FILES.UPSTREAM_RESPONSE)!, family, "json");
        const echo = CLIENTS[family].assistant(received);
        const calls = CLIENTS[family].toolCalls(received);
        const tail: HistoryItem = calls.length ? resultsFor(received) : { kind: "user", text: TEXT.FOLLOW_UP };
        const tailWire = CLIENTS[family].request([tail]);
        const listKey = family === "openai_responses" ? "input" : family === "google_generative_ai" ? "contents" : "messages";
        const next = { ...request, [listKey]: [...request[listKey], ...echo, ...tailWire[listKey].filter((m: Json) => m.role !== "system")] };
        const { body } = await h.egress(h.ingest(family, next).data, h.target(family));
        const replayed = UPSTREAMS[family].generations(body).at(-1) as Json[] | undefined;
        expect(family === PARTIAL_GOLDEN ? onGoldenFields(replayed, native as Json[]) : replayed).toEqual(native);
        expect(hydrogenSyntax(body)).toEqual([]);
      });
    }
  });
});

describe("T1 BVA: tool-id normalization limits per target protocol (§5, §12.1)", () => {
  const CHARSET = /^[a-zA-Z0-9_-]+$/;
  for (const family of ["anthropic", "openai_completion", "google_generative_ai"] as const) {
    const limit = ID_LIMITS[family]!;
    for (const length of [1, limit - 1, limit, limit + 1, limit * 2]) {
      cardIt([CODEC_CARD[family]], `${family}: an id of ${length} chars normalizes within ${limit} chars and the shared charset`, async () => {
        const rules = await rulesFor(family);
        expect(rules.maxToolIdLength).toBe(limit);
        const id = "a".repeat(length);
        const normalized = rules.normalizeToolId(id);
        expect(normalized.length).toBeLessThanOrEqual(limit);
        expect(normalized).toMatch(CHARSET);
        if (length <= limit) expect(normalized).toBe(id);
      });
    }
    cardIt([CODEC_CARD[family]], `${family}: characters outside the target charset are replaced, never kept`, async () => {
      const rules = await rulesFor(family);
      expect(rules.normalizeToolId("call.with:odd/chars é")).toMatch(CHARSET);
    });
  }
});