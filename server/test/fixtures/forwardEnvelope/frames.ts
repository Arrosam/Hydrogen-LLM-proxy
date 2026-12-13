import crypto from "node:crypto";
import { ENVELOPE_MARKERS } from "../../../src/core/envelope/markers";

/**
 * Sealed forward-format client envelopes (ARCH §6.1) built with a SYNTHETIC test
 * key, plus the T0-6 negatives and the T0-4 leak scanner. Nothing here reads the
 * implementation: frames are produced from the ARCH description only
 * (`"HYr2" ‖ keyVersion ‖ IV(12) ‖ ciphertext ‖ tag(16)`, AES-256-GCM, key
 * version 1 = HKDF-SHA256(master, salt "hydrogen", info
 * "hydrogen-replay-envelope-v2"), standard padded base64 on JSON wires).
 */
export const SEAL = Object.freeze({
  MASTER_KEY: Buffer.alloc(32, 0x5a),
  HKDF_DIGEST: "sha256",
  HKDF_SALT: "hydrogen",
  HKDF_INFO: "hydrogen-replay-envelope-v2",
  AAD_LABEL: "hydrogen-replay-v2",
  KEY_BYTES: 32,
  KEY_VERSION: 1,
  UNKNOWN_KEY_VERSION: 0xff,
  IV_BYTES: 12,
  CIPHER: "aes-256-gcm",
  /** Synthetic authenticated client binding (token row id + HMAC of keyHash). */
  TOKEN_ID: 7,
  BINDING: Buffer.alloc(32, 0x33),
  /** §6.5 proposed common carrier maximum, encoded bytes per value. */
  MAX_CARRIER_BYTES: 64 * 1024,
  /** Characters cut off the end of an encoded frame to make a truncated tail. */
  TRUNCATE_CHARS: 3,
  SCHEMA_VERSION: 2,
  TURN: "0123456789abcdef0123456789abcdef",
});

const PRODUCER = (protocol: string) => ({ protocol, provider: "pk_synthetic_provider_key", model: "synthetic-model" });

function lengthDelimited(parts: Buffer[]): Buffer {
  return Buffer.concat(parts.flatMap((p) => { const n = Buffer.alloc(4); n.writeUInt32BE(p.length); return [n, p]; }));
}

const magic = (): Buffer => Buffer.from(ENVELOPE_MARKERS.MAGIC, "latin1");

/** Seal one record into a binary frame B. The IV is derived from the record so
 * fixtures are reproducible; real writers use a fresh random IV per frame. */
export function sealFrame(record: Record<string, unknown>, keyVersion: number = SEAL.KEY_VERSION): Buffer {
  const key = Buffer.from(crypto.hkdfSync(SEAL.HKDF_DIGEST, SEAL.MASTER_KEY, SEAL.HKDF_SALT, SEAL.HKDF_INFO, SEAL.KEY_BYTES));
  const plain = Buffer.from(JSON.stringify(record), "utf8");
  const iv = crypto.createHash("sha256").update(plain).digest().subarray(0, SEAL.IV_BYTES);
  const version = Buffer.from([keyVersion]);
  const tokenId = Buffer.alloc(4); tokenId.writeUInt32BE(SEAL.TOKEN_ID);
  const cipher = crypto.createCipheriv(SEAL.CIPHER, key, iv);
  cipher.setAAD(lengthDelimited([Buffer.from(SEAL.AAD_LABEL), magic(), version, tokenId, SEAL.BINDING]));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([magic(), version, iv, body, cipher.getAuthTag()]);
}

const b64 = (b: Buffer): string => b.toString("base64");
const common = (type: string, protocol = "anthropic") => ({ v: SEAL.SCHEMA_VERSION, type, turn: SEAL.TURN, producer: PRODUCER(protocol) });
const sha = (s: string): string => crypto.createHash("sha256").update(s).digest("hex");
const block = (protocol: string, ordinal: number, kind: string, text: string) => ({
  ...common("block", protocol), ordinal, kind, sameKindOrdinal: 0, publicLength: Buffer.byteLength(text), publicSha256: sha(text), reasoningText: text,
});

function corruptTail(frame: Buffer): Buffer {
  const out = Buffer.from(frame);
  for (let i = out.length - 8; i < out.length; i++) out[i] ^= 0xff;
  return out;
}

function oversizeFrame(): Buffer {
  return sealFrame({ ...block("anthropic", 0, "reasoning", "x"), padding: "p".repeat(SEAL.MAX_CARRIER_BYTES) });
}

const blockFrame = sealFrame(block("anthropic", 0, "reasoning", "Let me check the weather."));

/**
 * Every envelope FORM a 2.3.2 build must recognise (ARCH §11.4 "freeze the
 * entire recognition surface"): EP over record kinds + source protocols, BVA
 * over length (magic only, magic + 1 byte, over the field limit) and integrity
 * (unknown key version, corrupted tail, truncated tail).
 */
export const ENVELOPES: Readonly<Record<string, string>> = Object.freeze({
  block: b64(blockFrame),
  end: b64(sealFrame({ ...common("end"), count: 1, blocks: [{ ordinal: 0, kind: "reasoning", publicLength: 0, recordSha256: sha("r") }] })),
  fragment: b64(sealFrame({ ...common("fragment"), record: 0, recordSha256: sha("r"), totalLength: 10, fragment: 1, fragmentCount: 2, slice: "abcde" })),
  fromChatSource: b64(sealFrame(block("openai_completion", 1, "text", "Checking now."))),
  fromResponsesSource: b64(sealFrame(block("openai_responses", 2, "call", "call_1"))),
  fromGoogleSource: b64(sealFrame(block("google_generative_ai", 0, "reasoning", "thought"))),
  magicOnly: b64(magic()),
  magicPlusKeyVersion: b64(Buffer.concat([magic(), Buffer.from([SEAL.KEY_VERSION])])),
  unknownKeyVersion: b64(sealFrame(block("anthropic", 0, "reasoning", "x"), SEAL.UNKNOWN_KEY_VERSION)),
  corruptedTail: b64(corruptTail(blockFrame)),
  truncatedTail: b64(blockFrame).slice(0, -SEAL.TRUNCATE_CHARS),
  oversize: b64(oversizeFrame()),
});

/** The canonical envelope used where one representative value is enough. */
export const ENVELOPE = ENVELOPES.block;

/**
 * T0-6 negatives: values that are NOT envelopes and must stay untouched
 * (current main behaviour). Each is a near miss on one recognition rule.
 */
export const NOT_ENVELOPES: Readonly<Record<string, string>> = Object.freeze({
  threeByteMagic: b64(Buffer.from("HYr", "latin1")),
  wrongVersionMagic: b64(Buffer.concat([Buffer.from("HYr3", "latin1"), Buffer.alloc(32, 1)])),
  caseChangedMagic: b64(Buffer.concat([Buffer.from("hYr2", "latin1"), Buffer.alloc(32, 1)])),
  magicAtOffsetOne: b64(Buffer.concat([Buffer.from([0]), magic(), Buffer.alloc(32, 1)])),
  emptyString: "",
  literalMagicNotBase64: "HYr2 is not base64 text!",
  rawAnthropicSignature: "EqQBCkgIBRABGAIiQPb4Synthetic0RawProviderSignatureBytesAAAA==",
  rawOpenAIEncrypted: "gAAAAABnSyntheticRawOpenAIEncryptedContentValue0123456789==",
  v1ReasoningEnvelope: "hydrogen-reasoning-v1:" + Buffer.from(JSON.stringify({ type: "reasoning", text: "old", origin: "anthropic", signature: "native-sig" })).toString("base64"),
  v1RedactedEnvelope: "hydrogen-redacted-thinking-v1:" + Buffer.from(JSON.stringify({ d: "native-redacted" })).toString("base64"),
});

/** T0-6 id negatives: none is a reserved `hy2_` id. */
export const NOT_RESERVED_IDS: readonly string[] = Object.freeze(["hy2abc", "HY2_abc", "hy2-abc", "xhy2_abc", "toolu_hy2_abc", "call_hy2_abc", "Hy2_abc"]);

/** Expected deterministic replacement of a reserved tool id (ARCH §0.2 / §11.4). */
export function expectedReplacementId(id: string): string {
  return ENVELOPE_MARKERS.REPLACEMENT_TOOL_ID_PREFIX + sha(id).slice(0, ENVELOPE_MARKERS.REPLACEMENT_TOOL_ID_HASH_CHARS);
}

/** Leading base64 characters fully determined by the 4 magic bytes. */
const MAGIC_B64_PREFIX = b64(magic()).slice(0, Math.floor((ENVELOPE_MARKERS.MAGIC.length * 8) / 6));
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => strings(v, out));
  else if (value && typeof value === "object") Object.entries(value).forEach(([k, v]) => { out.push(k); strings(v, out); });
  return out;
}

/** T0-4: every envelope trace found anywhere in a captured upstream body. */
export function envelopeLeaks(body: unknown): string[] {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  const found: string[] = [];
  const markers = [ENVELOPE_MARKERS.ID_PREFIX, ENVELOPE_MARKERS.CHAT_DETAIL_FORMAT, ENVELOPE_MARKERS.MAGIC, MAGIC_B64_PREFIX];
  for (const m of markers) if (raw.includes(m)) found.push(`marker:${m}`);
  for (const s of strings(typeof body === "string" ? safeParse(body) : body)) {
    if (s.length >= MAGIC_B64_PREFIX.length && BASE64.test(s) && Buffer.from(s, "base64").includes(magic())) found.push(`decoded:${s.slice(0, 16)}`);
  }
  return found;
}

function safeParse(raw: string): unknown {
  try { return JSON.parse(raw); } catch { return raw; }
}
