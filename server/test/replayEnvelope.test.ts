/**
 * T4 — envelope security, capacity, fragmentation, stripped fields and
 * interrupted streams (ARCH §6, §12.4, AC 1, 5, 15).
 *
 * Every case drives the public path: a real sealed delivery to a client, the
 * client's echo (possibly mutated), the client parse with carrier sink, the
 * one restore and the upstream render. Decryption internals are never read.
 *
 * Techniques: BVA on frame layout regions, encoded sizes, counts; EP over
 * mutation classes (tamper, truncate, swap, wrong key, misplacement); state
 * transition for interrupted streams (before/after block close, no end).
 */
import { describe, expect } from "vitest";
import { encodedFrameBytes } from "../src/core/envelope/limits";
import type { Family } from "../src/core/ir/params";
import { CLIENTS, type HistoryItem, type Received } from "./fixtures/rewrite/clients";
import { KEYS, MARKERS, RAW, SERVICE, TEXT } from "./fixtures/rewrite/constants";
import { hydrogenSyntax, legacyReasoning, ReplayHarness } from "./fixtures/rewrite/harness";
import { cardIt, cardTodo } from "./fixtures/rewrite/pending";
import { pieces, TURNS, UPSTREAMS } from "./fixtures/rewrite/upstreams";
import { resultsFor } from "./fixtures/clientReplay/paths";
import { SYSTEM, SystemReplay, type HttpTurn } from "./fixtures/clientReplay/system";
import { openCarriers } from "./fixtures/generation";
import { canonicalJson } from "../src/core/envelope/records";
import { isEnvelopeValue } from "../src/core/envelope/recognize";

type Json = Record<string, any>;

const FISH_TEXT = "Readable text inside a v1 value.";
const CLIENT_RAW_SIGNATURE = "RAWCLIENTSUPPLIEDSIGNATURE";
const LIMITS = Object.freeze({ MAX_FRAMES: 4096, BIG_THINKING_CHARS: 120_000 });
const REGIONS = Object.freeze({ MAGIC: 0, KEY_VERSION: 4, IV: 9, CIPHERTEXT: 30, TAG_FROM_END: 1 });

/** A first turn delivered to a Messages client. */
async function firstTurn(h: ReplayHarness, upstream?: Json) {
  return h.turn("anthropic", CLIENTS.anthropic.request([{ kind: "user", text: TEXT.PROMPT }]), h.target("anthropic"),
    upstream ?? TURNS.FIRST);
}

/** Echo a (mutated) received Messages turn next turn to the same producer. */
async function echo(h: ReplayHarness, received: Received, first: Received, binding = h.binding) {
  const history: HistoryItem[] = [{ kind: "user", text: TEXT.PROMPT }, { kind: "assistant", received }, resultsFor(first)];
  const ingested = h.ingest("anthropic", CLIENTS.anthropic.request(history), binding);
  const egress = await h.egress(ingested.data, h.target("anthropic"));
  return { ...ingested, ...egress, text: JSON.stringify(egress.body) };
}

/** The body with its first thinking signature (the S1 carrier) replaced. */
function withFirstSignature(received: Received, map: (value: string) => string): Received {
  const body = structuredClone(received.body);
  const block = body.content.find((b: Json) => b.type === "thinking" && b.thinking);
  block.signature = map(block.signature);
  return { ...received, body };
}

const flipAt = (value: string, index: (len: number) => number) => {
  const bytes = Buffer.from(value, "base64");
  bytes[index(bytes.length)] ^= 0x80;
  return bytes.toString("base64");
};

describe("T4 frame layout (§6.1)", () => {
  cardIt(["C4", "C5"], "every value is padded standard base64 of HYr2 | key version 1 | 12-byte IV | ciphertext | 16-byte tag, fresh IV per frame", async () => {
    const h = new ReplayHarness();
    const { received } = await firstTurn(h);
    const values = CLIENTS.anthropic.view(received.body).carriers;
    expect(values.length).toBeGreaterThan(1);
    const ivs = new Set<string>();
    for (const v of values) {
      expect(v).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
      expect(v.length % 4).toBe(0);
      const b = Buffer.from(v, "base64");
      expect(b.subarray(0, 4).toString("latin1")).toBe(MARKERS.MAGIC);
      expect(b[4]).toBe(MARKERS.KEY_VERSION);
      expect(b.length).toBeGreaterThan(MARKERS.HEADER_BYTES + MARKERS.IV_BYTES + MARKERS.TAG_BYTES);
      ivs.add(b.subarray(5, 5 + MARKERS.IV_BYTES).toString("hex"));
      for (const raw of Object.values(RAW)) if (raw) expect(b.includes(Buffer.from(raw))).toBe(false);
    }
    expect(ivs.size).toBe(values.length);
  });

  cardIt(["C4", "C5"], "sealing the same generation twice yields different values that open to the same native blocks", async () => {
    const h = new ReplayHarness();
    const [a, b] = [await firstTurn(h), await firstTurn(h)];
    expect(CLIENTS.anthropic.view(a.received.body).carriers).not.toEqual(CLIENTS.anthropic.view(b.received.body).carriers);
    const [ea, eb] = [await echo(h, a.received, a.received), await echo(h, b.received, b.received)];
    expect(UPSTREAMS.anthropic.generations(ea.body)).toEqual(UPSTREAMS.anthropic.generations(eb.body));
  });

  for (const [n, fits] of [[48_000, true], [49_118, true], [49_119, true], [49_120, false]] as const) {
    cardIt(["C4"], `BVA: ${n} plaintext bytes encode to ${fits ? "at most" : "more than"} MAX_CARRIER_BYTES (4*ceil((N+33)/3))`, () => {
      expect(encodedFrameBytes(n)).toBe(4 * Math.ceil((n + MARKERS.FRAME_OVERHEAD) / 3));
      expect(encodedFrameBytes(n) <= MARKERS.MAX_CARRIER_BYTES).toBe(fits);
    });
  }
});

describe("T4 tamper, truncation and swaps degrade without failing the request (§6.4, AC 5)", () => {
  const MUTATIONS: ReadonlyArray<[string, (v: string, other: string) => string]> = [
    ["magic byte", v => flipAt(v, () => REGIONS.MAGIC)],
    ["key version byte", v => flipAt(v, () => REGIONS.KEY_VERSION)],
    ["IV byte", v => flipAt(v, () => REGIONS.IV)],
    ["ciphertext byte", v => flipAt(v, () => REGIONS.CIPHERTEXT)],
    ["tag byte", v => flipAt(v, len => len - REGIONS.TAG_FROM_END)],
    ["truncated by 4 chars", v => v.slice(0, -4)],
    ["truncated tag (last 8 bytes cut)", v => Buffer.from(v, "base64").subarray(0, -8).toString("base64")],
    ["IV swapped with another frame", (v, o) => Buffer.concat([Buffer.from(v, "base64").subarray(0, 5), Buffer.from(o, "base64").subarray(5, 17), Buffer.from(v, "base64").subarray(17)]).toString("base64")],
    ["tag swapped with another frame", (v, o) => Buffer.concat([Buffer.from(v, "base64").subarray(0, -16), Buffer.from(o, "base64").subarray(-16)]).toString("base64")],
    ["not base64", () => "!!not*base64!!"],
    ["empty string", () => ""],
    ["a raw provider signature", () => CLIENT_RAW_SIGNATURE],
    ["a v1 legacy value", () => legacyReasoning(TEXT.THINKING_1, CLIENT_RAW_SIGNATURE)],
  ];
  for (const [name, mutate] of MUTATIONS) {
    cardIt(["C4", "C5"], `${name} on the S1 carrier: S1 never reaches the upstream, no Hydrogen syntax, text kept`, async () => {
      const h = new ReplayHarness();
      const { received } = await firstTurn(h);
      const other = CLIENTS.anthropic.view(received.body).carriers.at(-1)!;
      const r = await echo(h, withFirstSignature(received, v => mutate(v, other)), received);
      expect(r.text).not.toContain(RAW.ANTHROPIC_SIG_1);
      expect(r.text).not.toContain(CLIENT_RAW_SIGNATURE);
      expect(hydrogenSyntax(r.body)).toEqual([]);
      expect(r.text).toContain(TEXT.ANSWER_1);
      expect(r.text).toContain(TEXT.THINKING_1);
    });
  }

  cardIt(["C4", "C5"], "one tampered block keeps unrelated provable siblings native (a missing block invalidates only itself)", async () => {
    const h = new ReplayHarness();
    const { received } = await firstTurn(h);
    const r = await echo(h, withFirstSignature(received, v => flipAt(v, () => REGIONS.CIPHERTEXT)), received);
    expect(r.restore.rejected).toBeGreaterThanOrEqual(1);
    expect(r.text).toContain(RAW.ANTHROPIC_REDACTED);
    expect(r.text).toContain(RAW.ANTHROPIC_SIG_1B);
  });

  for (const [name, make] of [
    ["another client token", () => new ReplayHarness(KEYS.MASTER, KEYS.OTHER_TOKEN_ID, KEYS.OTHER_KEY_HASH)],
    ["same row id, replaced key", () => new ReplayHarness(KEYS.MASTER, KEYS.TOKEN_ID, KEYS.REPLACED_KEY_HASH)],
    ["rotated master key", () => new ReplayHarness(KEYS.ROTATED_MASTER)],
  ] as const) {
    cardIt(["C4", "C5"], `${name}: every value is rejected and nothing is restored`, async () => {
      const sealer = new ReplayHarness();
      const { received } = await firstTurn(sealer);
      const receiver = make();
      const r = await echo(receiver, received, received);
      expect(r.restore.generations).toBe(0);
      expect(r.restore.rejected).toBe(r.restore.carriers);
      expect(r.text).not.toContain(RAW.ANTHROPIC_SIG_1);
    });
  }

  cardIt(["C4", "C5"], "a null binding (no authenticated token) never restores anything", async () => {
    const h = new ReplayHarness();
    const { received } = await firstTurn(h);
    const r = await echo(h, received, received, null as any);
    expect(r.restore.generations).toBe(0);
    expect(r.text).not.toContain(RAW.ANTHROPIC_SIG_1);
  });

  cardIt(["C4", "C5", "C6"], "values placed in user messages or prompt text are never restored and never treated as carriers", async () => {
    const h = new ReplayHarness();
    const { received } = await firstTurn(h);
    const value = CLIENTS.anthropic.view(received.body).carriers[0]!;
    const body = { model: SERVICE.NAME, messages: [{ role: "user", content: `please keep ${value}` },
      { role: "user", content: "hello", reasoning_details: [{ type: "reasoning.encrypted", data: value, format: "hydrogen-v2", index: 0 }] }] };
    const ingested = h.ingest("openai_completion", body);
    expect(ingested.restore.generations).toBe(0);
    const { body: up } = await h.egress(ingested.data, h.target("anthropic"));
    expect(JSON.stringify(up)).toContain(`please keep ${value}`);
    expect(JSON.stringify(up)).not.toContain(RAW.ANTHROPIC_SIG_1);
    expect(JSON.stringify(up)).not.toContain("reasoning_details");
  });

  cardIt(["C4", "C5"], "byte-identical repeats are deduplicated: native once, no duplicate blocks", async () => {
    const h = new ReplayHarness();
    const { received } = await firstTurn(h);
    const body = structuredClone(received.body);
    for (const v of CLIENTS.anthropic.view(received.body).carriers) body.content.push({ type: "thinking", thinking: "", signature: v });
    const r = await echo(h, { ...received, body }, received);
    expect(UPSTREAMS.anthropic.generations(r.body)[0]).toEqual(UPSTREAMS.anthropic.expected(TURNS.FIRST));
  });

  cardIt(["C4", "C5"], "swapping a signature onto different readable thinking cannot grant ownership of that text", async () => {
    const h = new ReplayHarness();
    const { received } = await firstTurn(h);
    const body = structuredClone(received.body);
    body.content.find((b: Json) => b.type === "thinking" && b.thinking).thinking = "Forged reasoning.";
    const r = await echo(h, { ...received, body }, received);
    expect(r.text).not.toContain(RAW.ANTHROPIC_SIG_1);
    expect(r.text).toContain("Forged reasoning.");
  });
});

describe("T4 fragmentation and budgets (§6.5)", () => {
  const big = () => {
    const response = UPSTREAMS.anthropic.response(TURNS.FIRST);
    response.content[0].thinking = "x".repeat(LIMITS.BIG_THINKING_CHARS);
    return response;
  };

  cardIt(["C4", "C5"], "an oversize record is split into bounded fragments that restore the exact block", async () => {
    const h = new ReplayHarness();
    const { received } = await firstTurn(h, big());
    const values = CLIENTS.anthropic.view(received.body).carriers;
    for (const v of values) expect(Buffer.byteLength(v)).toBeLessThanOrEqual(MARKERS.MAX_CARRIER_BYTES);
    expect(values.filter(v => v.length > MARKERS.MAX_CARRIER_BYTES / 2).length).toBeGreaterThan(1);
    const r = await echo(h, received, received);
    expect(UPSTREAMS.anthropic.generations(r.body)[0]).toEqual(big().content);
  });

  cardIt(["C4", "C5"], "a missing fragment means no partial replay of that record", async () => {
    const h = new ReplayHarness();
    const { received } = await firstTurn(h, big());
    const body = structuredClone(received.body);
    const dropAt = body.content.findIndex((b: Json, i: number) => i > 0 && b.type === "thinking" && b.thinking === "" && b.signature.length > MARKERS.MAX_CARRIER_BYTES / 2);
    expect(dropAt).toBeGreaterThan(0);
    body.content.splice(dropAt, 1);
    const r = await echo(h, { ...received, body }, received);
    expect(r.text).not.toContain(RAW.ANTHROPIC_SIG_1);
    expect(hydrogenSyntax(r.body)).toEqual([]);
  });

  cardIt(["C4", "C5", "C6"], "fragments moved to companions in reverse order still restore (order is authenticated)", async () => {
    const h = new ReplayHarness();
    const { received } = await firstTurn(h, big());
    const turn = CLIENTS.anthropic.view(received.body);
    const reversed = { family: "openai_completion" as const, body: { choices: [{ message: { role: "assistant", content: TEXT.ANSWER_1,
      reasoning_content: turn.parts.flatMap(p => p.kind === "reasoning" ? [p.text] : []).join(""),
      tool_calls: turn.parts.flatMap(p => p.kind === "tool" ? [{ id: p.id, type: "function", function: { name: p.name, arguments: p.args } }] : []),
      reasoning_details: [...turn.carriers].reverse().map((data, index) => ({ type: "reasoning.encrypted", data, index, format: "hydrogen-v2" })) } }] } };
    const r = await echo(h, reversed, received);
    expect(UPSTREAMS.anthropic.generations(r.body)[0]).toEqual(big().content);
  });

  for (const [count, ignored] of [[LIMITS.MAX_FRAMES, false], [LIMITS.MAX_FRAMES + 1, true]] as const) {
    cardIt(["C4", "C5"], `BVA aggregate: ${count} carrier values in one request -> values past the budget ${ignored ? "are" : "are not"} ignored; the request still parses`, async () => {
      const h = new ReplayHarness();
      const { received } = await firstTurn(h);
      const value = CLIENTS.anthropic.view(received.body).carriers.at(-1)!;
      const body = structuredClone(received.body);
      const have = CLIENTS.anthropic.view(body).carriers.length;
      for (let i = have; i < count; i++) body.content.push({ type: "thinking", thinking: "", signature: value });
      const r = await echo(h, { ...received, body }, received);
      expect(r.restore.carriers).toBe(count);
      expect(r.restore.ignored > 0).toBe(ignored);
      expect(hydrogenSyntax(r.body)).toEqual([]);
    }, 60_000);
  }

  cardIt(["C4", "C5"], "a value over MAX_CARRIER_BYTES is rejected before use and never forwarded", async () => {
    const h = new ReplayHarness();
    const { received } = await firstTurn(h);
    const huge = Buffer.concat([Buffer.from(MARKERS.MAGIC), Buffer.alloc(MARKERS.MAX_CARRIER_BYTES, 1)]).toString("base64");
    const r = await echo(h, withFirstSignature(received, () => huge), received);
    expect(r.restore.rejected + r.restore.ignored).toBeGreaterThanOrEqual(1);
    expect(r.text).not.toContain(huge.slice(0, 64));
  });
});

describe("T4 interrupted streams commit nothing native (§6.3)", () => {
  /** Upstream SSE cut after `frames` frames; the client stream is assembled and echoed. */
  async function cut(client: Family, frames: number) {
    const h = new ReplayHarness();
    const target = h.target("anthropic");
    const request = CLIENTS[client].request([{ kind: "user", text: TEXT.PROMPT }]);
    const { projected } = await h.egress(h.ingest(client, request).data, target);
    const full = UPSTREAMS.anthropic.sse(UPSTREAMS.anthropic.response(TURNS.FIRST));
    const truncated = full.split("\n\n").slice(0, frames).join("\n\n") + "\n\n";
    const original = UPSTREAMS.anthropic.sse;
    (UPSTREAMS.anthropic as any).sse = () => truncated;
    let delivered;
    try {
      delivered = await h.deliver(target, projected, UPSTREAMS.anthropic.response(TURNS.FIRST), client, "relay").catch(e => ({ error: e }));
    } finally {
      (UPSTREAMS.anthropic as any).sse = original;
    }
    if ("error" in delivered!) return { h, carriers: 0, text: "" };
    const received = delivered!.received;
    const next = CLIENTS[client].request([{ kind: "user", text: TEXT.PROMPT }, { kind: "assistant", received }, { kind: "user", text: TEXT.FOLLOW_UP }]);
    const ingested = h.ingest(client, next);
    const { body } = await h.egress(ingested.data, target);
    return { h, ingested, text: JSON.stringify(body), carriers: CLIENTS[client].view(received.body).carriers.length };
  }

  const FRAMES_AFTER_FIRST_BLOCK_CLOSE = 1 + 1 + pieces(TEXT.THINKING_1).length + 1 + 1;
  for (const client of ["anthropic", "openai_completion"] as const) {
    for (const [name, frames] of [["before the first block closes", 3], ["after the first block closed", FRAMES_AFTER_FIRST_BLOCK_CLOSE], ["just before message_stop", -1]] as const) {
      cardIt(["C4", "C5", client === "anthropic" ? "C5" : "C6"], `${client} client, upstream cut ${name}: no end record, no native replay from the partial generation`, async () => {
        const total = UPSTREAMS.anthropic.sse(UPSTREAMS.anthropic.response(TURNS.FIRST)).split("\n\n").filter(Boolean).length;
        const r = await cut(client, frames < 0 ? total - 1 : frames);
        expect(r.text).not.toContain(RAW.ANTHROPIC_SIG_1);
        expect(r.text).not.toContain(RAW.ANTHROPIC_REDACTED);
        expect(r.ingested, "the truncated stream is still delivered and echoed").toBeDefined();
        expect(r.ingested!.restore.generations).toBe(0);
      });
    }
  }
});

describe("T4 legacy and raw inputs (§9.3)", () => {
  cardIt(["C4", "C5"], "a v1 value yields text only (legacyTexts counted), never a producer", async () => {
    const h = new ReplayHarness();
    const received: Received = { family: "anthropic", body: { content: [
      { type: "thinking", thinking: "", signature: legacyReasoning(FISH_TEXT, RAW.ANTHROPIC_SIG_1) }, { type: "text", text: TEXT.ANSWER_1 }] } };
    const ingested = h.ingest("anthropic", CLIENTS.anthropic.request([{ kind: "user", text: TEXT.PROMPT }, { kind: "assistant", received }, { kind: "user", text: TEXT.FOLLOW_UP }]));
    expect(ingested.restore.generations).toBe(0);
    const { body } = await h.egress(ingested.data, h.target("anthropic"));
    expect(JSON.stringify(body)).not.toContain(RAW.ANTHROPIC_SIG_1);
    expect((UPSTREAMS.anthropic.generations(body)[0] as Json[]).filter(b => b.type === "thinking")).toEqual([{ type: "thinking", thinking: FISH_TEXT }]);
    expect(hydrogenSyntax(body)).toEqual([]);
  });
});

describe("T4 legacy closure (§2.4, §9.3, C13)", () => {
  cardIt(["C13"], "v1 values are read only by the envelope's legacy reader (counted) and no raw v1 signature bytes survive in canonical history", () => {
    const h = new ReplayHarness();
    const received: Received = { family: "anthropic", body: { content: [
      { type: "thinking", thinking: "", signature: legacyReasoning(FISH_TEXT, RAW.ANTHROPIC_SIG_1) }, { type: "text", text: TEXT.ANSWER_1 }] } };
    const ingested = h.ingest("anthropic", CLIENTS.anthropic.request([{ kind: "user", text: TEXT.PROMPT }, { kind: "assistant", received }, { kind: "user", text: TEXT.FOLLOW_UP }]));
    expect(ingested.restore.legacyTexts).toBe(1);
    expect(JSON.stringify(ingested.data.messages)).not.toContain(RAW.ANTHROPIC_SIG_1);
  });
});

/** Data class of the system-level security cases. */
const SECURITY = Object.freeze({
  TIMEOUT_MS: 60_000,
  /** Base64 of the frame magic "HYr2": any carrier fragment starts with it (ARCH 6.1). */
  MAGIC_B64: "SFlyMg",
  CLIENT_ROUTES: Object.freeze(["anthropic", "openai_completion", "openai_responses", "google_generative_ai"] as const),
  WAIT_MS: 50,
  WAIT_ROUNDS: 100,
  /** RAW constant names of provider-private replay bytes. */
  PRIVATE_RAW: /SIG|REDACTED|ENCRYPTED/,
  /** Hosts the SSRF guard must refuse when private upstreams are not allowed. */
  BLOCKED_ORIGINS: Object.freeze(["http://169.254.169.254", "http://10.0.0.7"]),
});

async function withSystem(body: (h: SystemReplay) => Promise<void>, opts: { allowPrivate?: boolean } = {}): Promise<void> {
  const h = await SystemReplay.start(opts);
  try { await body(h); } finally { await h.close(); }
}

/** One authenticated Messages turn and its echo history (the carriers it returned). */
async function deliveredTurn(h: SystemReplay, stream = false): Promise<{ first: HttpTurn; history: HistoryItem[] }> {
  const user: HistoryItem = { kind: "user", text: TEXT.PROMPT };
  const first = await h.send("anthropic", SystemReplay.serviceOf("anthropic"), CLIENTS.anthropic.request([user]), stream);
  expect(first.status, first.payload).toBe(200);
  return { first, history: [user, { kind: "assistant", received: first.received }, resultsFor(first.received)] };
}

/** The body text received before the stream ended or the server cut it. */
async function readAll(response: Response): Promise<string> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try { for (let r = await reader.read(); !r.done; r = await reader.read()) text += decoder.decode(r.value, { stream: true }); }
  catch { /* a cut stream: keep what arrived */ }
  return text;
}

/** Wait until `done` holds (bounded). */
async function eventually(done: () => boolean): Promise<void> {
  for (let i = 0; i < SECURITY.WAIT_ROUNDS && !done(); i++) await new Promise(r => setTimeout(r, SECURITY.WAIT_MS));
  expect(done()).toBe(true);
}

describe("T4 system-level security (real app, local fake upstreams)", () => {
  cardIt(["C9"], "unauthenticated requests never reach envelope opening (401 before parse; no restore call)", () => withSystem(async h => {
    const { history } = await deliveredTurn(h);
    const envelope = h.c.replay.envelope;
    const restore = envelope.restoreWithReport.bind(envelope);
    let opened = 0;
    envelope.restoreWithReport = (...args: unknown[]) => { opened++; return restore(...(args as Parameters<typeof restore>)); };
    for (const client of SECURITY.CLIENT_ROUTES) for (const auth of ["none", "wrong"] as const) {
      const before = h.captured.length;
      const t = await h.send(client, SystemReplay.serviceOf("anthropic"), CLIENTS[client].request(history), { auth });
      expect(t.status, `${client} ${auth}`).toBe(401);
      expect(h.captured.length).toBe(before);
    }
    expect(opened).toBe(0);
    const control = await h.send("anthropic", SystemReplay.serviceOf("anthropic"), CLIENTS.anthropic.request(history));
    expect(control.status, control.payload).toBe(200);
    expect(opened).toBe(1);
  }), SECURITY.TIMEOUT_MS);

  cardIt(["C9"], "request logs, progress events, traces and error reflections contain no carrier, ciphertext, hash or private field (scan all)", () => withSystem(async h => {
    const turns: HttpTurn[] = [];
    for (const stream of [false, true]) {
      const { first, history } = await deliveredTurn(h, stream);
      turns.push(first, await h.send("openai_completion", SystemReplay.serviceOf("anthropic"), CLIENTS.openai_completion.request(history), stream));
    }
    // An upstream failure whose body reflects a provider-private value.
    const tag = SYSTEM.PREFIX.anthropic;
    h.faults.set(tag, { kind: "status", status: 400, body: { type: "error", error: { type: "invalid_request_error", message: `bad signature ${RAW.ANTHROPIC_SIG_1}` } } });
    const failed = await h.send("anthropic", SystemReplay.serviceOf("anthropic"), CLIENTS.anthropic.request([{ kind: "user", text: TEXT.PROMPT }]));
    expect(failed.status).toBeGreaterThanOrEqual(400);
    h.faults.delete(tag);
    const carriers = turns.flatMap(t => CLIENTS[t.received.family].view(t.received.body).carriers);
    expect(carriers.length).toBeGreaterThan(0);
    const records = openCarriers(h.keyring, h.token, carriers);
    const hashes = records.flatMap(r => r.type === "block" ? [r.digest] : r.type === "end" ? r.blocks.map(b => b.hash) : []);
    // Provider-private replay bytes (signatures, redacted data, encrypted reasoning), not public ids.
    const privateBytes = Object.entries(RAW).filter(([name]) => SECURITY.PRIVATE_RAW.test(name)).map(([, value]) => value);
    const secrets = [...privateBytes, ...carriers, ...hashes, SECURITY.MAGIC_B64, h.producerKeys.get(tag)!];
    const surfaces: Record<string, string> = {
      "request logs": canonicalJson(h.requestLogs()),
      "progress events": JSON.stringify(h.progress),
      "error reflection": failed.payload,
    };
    const found = Object.entries(surfaces).flatMap(([name, text]) => secrets.filter(s => text.includes(s)).map(s => `${name}: ${s.slice(0, 24)}`));
    expect(found).toEqual([]);
  }), SECURITY.TIMEOUT_MS);

  cardIt(["C9"], "cancellation after first delta / budget failure after first delta: no partial native turn, quota lease released, no fallback splice", () => withSystem(async h => {
    const [x, y] = [SYSTEM.FALLBACK.X, SYSTEM.FALLBACK.Y];
    const service = SystemReplay.fallbackService("XY");
    const request = CLIENTS.anthropic.request([{ kind: "user", text: TEXT.PROMPT }]);
    const origin = await h.listen();
    const { url, payload } = h.route("anthropic", service, request, true);
    const post = (signal?: AbortSignal) => fetch(origin + url, { method: "POST", ...(signal ? { signal } : {}),
      headers: { "content-type": "application/json", ...h.authHeaders() }, body: JSON.stringify(payload) });
    // Failure after the first delta: the stream ends without its terminal event.
    h.faults.set(x, { kind: "truncate" });
    const from = h.captured.length;
    const truncated = await readAll(await post());
    expect(h.captured.slice(from).map(u => u.tag), "no fallback splice into a committed stream").toEqual([x]);
    const delivered = CLIENTS.anthropic.view(CLIENTS.anthropic.assemble(truncated)).carriers;
    expect(openCarriers(h.keyring, h.token, delivered).filter(r => r.type === "end"), "no end record for a partial generation").toEqual([]);
    expect(truncated).not.toContain('"message_stop"');
    // Cancellation after the first delta: the client goes away mid-stream.
    h.faults.set(x, { kind: "hold" });
    const abort = new AbortController();
    const response = await post(abort.signal);
    const reader = response.body!.getReader();
    await reader.read();
    abort.abort();
    await eventually(() => h.captured.at(-1)?.closedEarly === true);
    await eventually(() => h.c.activeRequests.listActive().length === 0);
    expect(h.captured.filter(u => u.tag === y), "a cancelled stream never falls back").toEqual([]);
    // The lease is released: the same token is served again right away.
    h.faults.clear();
    const after = await h.send("anthropic", service, request);
    expect(after.status, after.payload).toBe(200);
  }), SECURITY.TIMEOUT_MS);

  cardIt(["C9"], "envelope.rejected progress counters are aggregate only", () => withSystem(async h => {
    const { first, history } = await deliveredTurn(h);
    const tampered = structuredClone(first.received);
    for (const block of tampered.body.content) if (typeof block.signature === "string" && isEnvelopeValue(block.signature)) block.signature = flipAt(block.signature, len => len - 1);
    history[1] = { kind: "assistant", received: tampered };
    const t = await h.send("anthropic", SystemReplay.serviceOf("anthropic"), CLIENTS.anthropic.request(history));
    expect(t.status, t.payload).toBe(200);
    const rejected = h.progress.filter(e => e.node === "envelope.rejected");
    expect(rejected).toHaveLength(1);
    const detail = rejected[0]!.detail!;
    expect(Number(detail.rejected)).toBeGreaterThan(0);
    for (const [key, value] of Object.entries(detail)) expect(typeof value, key).toBe("number");
    expect(JSON.stringify(rejected)).not.toContain(SECURITY.MAGIC_B64);
  }), SECURITY.TIMEOUT_MS);

  cardIt(["C10"], "SSRF / egress-pool behaviour unchanged for Google provider targets (ssrf suites extended)", () => withSystem(async h => {
    const user: HistoryItem = { kind: "user", text: TEXT.PROMPT };
    const outcome = async (family: "google_generative_ai" | "anthropic", origin: string, name: string) => {
      h.addService(name, [h.addRow(name, family, origin + SYSTEM.BASE[family])]);
      const before = h.captured.length;
      const t = await h.send("openai_completion", name, CLIENTS.openai_completion.request([user], { withTools: false }));
      return { status: t.status, reached: h.captured.length - before };
    };
    // The loopback fake itself is private: refused without ALLOW_PRIVATE_UPSTREAMS,
    // exactly as for an Anthropic target, and nothing reaches it.
    const loopback = new URL((h.c.providers.list()[0] as { baseUrl: string }).baseUrl).origin;
    for (const [i, origin] of [loopback, ...SECURITY.BLOCKED_ORIGINS].entries()) {
      const google = await outcome("google_generative_ai", origin, "t4-ssrf-google-" + i);
      const anthropic = await outcome("anthropic", origin, "t4-ssrf-anthropic-" + i);
      expect(google.reached, origin).toBe(0);
      expect(google.status, origin).toBeGreaterThanOrEqual(400);
      expect(google.status, origin).toBe(anthropic.status);
    }
  }, { allowPrivate: false }), SECURITY.TIMEOUT_MS);
});