import crypto from "node:crypto";
import type { ContentPart, GENERATION_TURN_BYTES } from "../ir/content";
import type { Family } from "../ir/params";
import type { AssistantSource, BlockBinding, CallBinding, PartReplay, PartReplayKind, REPLAY_PROTOCOL,
  ResponsesReplayItemKind } from "../ir/producer";
import { ENVELOPE_LIMITS, FRAGMENT_SLICE_BYTES, MAX_FRAME_PLAINTEXT_BYTES } from "./limits";
import { LEGACY_V1 } from "./legacy";

/**
 * Compile-checked mirrors of core/ir constants the record validator needs at
 * runtime. ARCH §1.1 lets core/envelope import core/ir TYPES only, so the
 * values are restated here; each is typed against its source constant
 * (`FAMILIES` via `Family` in core/ir/params.ts, `REPLAY_PROTOCOL` in
 * core/ir/producer.ts, `GENERATION_TURN_BYTES` in core/ir/content.ts) and tsc
 * rejects any missing, extra or different value.
 */
export const ENVELOPE_IR_MIRROR = Object.freeze({
  FAMILIES: Object.freeze(Object.keys({
    openai_completion: true, anthropic: true, openai_responses: true, google_generative_ai: true,
  } satisfies Record<Family, true>) as Family[]),
  REPLAY_PROTOCOL: Object.freeze({
    anthropic_signature: "anthropic",
    anthropic_redacted: "anthropic",
    anthropic_native: "anthropic",
    responses_item: "openai_responses",
    google_signature: "google_generative_ai",
    chat_details: "openai_completion",
  } as const satisfies typeof REPLAY_PROTOCOL),
  GENERATION_TURN_BYTES: 16 satisfies typeof GENERATION_TURN_BYTES,
});
const { FAMILIES, REPLAY_PROTOCOL: REPLAY_PROTOCOL_MIRROR } = ENVELOPE_IR_MIRROR;

/**
 * The neutral v2 record schema of the portable envelope (ARCH §6.1): block,
 * end and fragment records, their canonical encoding, hashes, validation and
 * fragmentation. No client family, wire slot or wire index appears in a
 * record; semantic kind and content are authenticated inside the seal.
 */

export const RECORD_SCHEMA = Object.freeze({
  VERSION: 2,
  TYPE: Object.freeze({ BLOCK: "block", END: "end", FRAGMENT: "fragment" } as const),
  /** A generation id from newGenerationTurn() (core/ir/content.ts): lowercase hex. */
  TURN_ID_PATTERN: new RegExp(`^[0-9a-f]{${ENVELOPE_IR_MIRROR.GENERATION_TURN_BYTES * 2}}$`),
  HASH: "sha256",
  HASH_ENCODING: "hex",
  HASH_PATTERN: /^[0-9a-f]{64}$/,
  SLICE_ENCODING: "base64",
  TEXT_ENCODING: "utf8",
} as const);

/** Assistant part kinds a block record can describe. */
export const BLOCK_KINDS = ["text", "reasoning", "tool_use", "image", "file", "opaque", "server_tool_result"] as const;
export type BlockKind = typeof BLOCK_KINDS[number];

/** Part kinds whose public value is a string that a client may concatenate
 * (Chat) and the reader splits back by authenticated byte length. */
export const STRING_KINDS: readonly BlockKind[] = ["text", "reasoning"];

/** Legal part kinds per replay kind (ARCH §2.3). */
const REPLAY_PART_KINDS: Readonly<Record<PartReplayKind, readonly BlockKind[]>> = Object.freeze({
  anthropic_signature: ["reasoning"],
  anthropic_redacted: ["reasoning"],
  anthropic_native: BLOCK_KINDS,
  responses_item: ["reasoning", "text", "tool_use"],
  google_signature: ["reasoning", "text", "tool_use"],
  chat_details: ["reasoning"],
});

/** The part kind each Responses item kind binds. */
const RESPONSES_ITEM_PART_KIND: Readonly<Record<ResponsesReplayItemKind, BlockKind>> = Object.freeze({
  reasoning: "reasoning",
  message: "text",
  function_call: "tool_use",
});

/** Fields never part of a part's public value: ownership, local provenance,
 * presentation hints and the pre-rewrite replay fields. */
const NON_PUBLIC_PART_FIELDS: readonly string[] = ["binding", "hydrogenTool", "cacheControl", "anthropic", ...LEGACY_V1.PART_FIELDS];

export interface SealedProducer {
  protocol: Family;
  provider: string;
  model: string;
  prefixDigest?: string;
}

interface RecordCommon {
  v: typeof RECORD_SCHEMA.VERSION;
  turn: string;
}

export interface BlockRecord extends RecordCommon {
  type: typeof RECORD_SCHEMA.TYPE.BLOCK;
  producer: SealedProducer;
  ordinal: number;
  kind: BlockKind;
  /** UTF-8 byte length of the public value. */
  length: number;
  /** SHA-256 of the public value. */
  digest: string;
  replay?: PartReplay;
  call?: CallBinding;
  /** Reasoning only: the readable text, so a hidden channel can be rebuilt. */
  text?: string;
}

export interface BlockDescriptor {
  ordinal: number;
  kind: BlockKind;
  length: number;
  /** SHA-256 of the complete encoded block record. */
  hash: string;
}

export interface EndRecord extends RecordCommon {
  type: typeof RECORD_SCHEMA.TYPE.END;
  producer: SealedProducer;
  count: number;
  /** Ascending by ordinal. */
  blocks: BlockDescriptor[];
}

export interface FragmentRecord extends RecordCommon {
  type: typeof RECORD_SCHEMA.TYPE.FRAGMENT;
  /** SHA-256 of the full encoded record: its identity and integrity check. */
  record: string;
  total: number;
  index: number;
  count: number;
  slice: string;
}

export type EnvelopeRecord = BlockRecord | EndRecord | FragmentRecord;

/** Content-free failure: a generation's replay cannot fit the carrier budgets. */
export class ReplayCapacityError extends Error {
  static readonly MESSAGE = "replay capacity exceeded";
  constructor() {
    super(ReplayCapacityError.MESSAGE);
    this.name = "ReplayCapacityError";
  }
}

// --- encoding ---------------------------------------------------------------

/** Deterministic JSON: sorted object keys, preserved array order, undefined omitted. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return "{" + Object.keys(obj).filter(k => obj[k] !== undefined).sort()
      .map(k => JSON.stringify(k) + ":" + canonicalJson(obj[k])).join(",") + "}";
  }
  return JSON.stringify(value) ?? JSON.stringify(null);
}

export function sha256(data: string | Buffer): string {
  return crypto.createHash(RECORD_SCHEMA.HASH).update(data).digest(RECORD_SCHEMA.HASH_ENCODING);
}

export function utf8Length(text: string): number {
  return Buffer.byteLength(text, RECORD_SCHEMA.TEXT_ENCODING);
}

export function encodeRecord(record: EnvelopeRecord): Buffer {
  return Buffer.from(canonicalJson(record), RECORD_SCHEMA.TEXT_ENCODING);
}

/** The typed public value of an assistant part that the block digest covers
 * (ARCH §6.4 step 3). A call hashes its public handle, name and canonical
 * arguments; other non-string kinds hash their canonical public fields. */
export function publicValue(part: ContentPart, publicId?: string): string {
  switch (part.type) {
    case "text":
    case "reasoning":
      return part.text;
    case "tool_use":
      return canonicalJson({ id: publicId ?? part.id, name: part.name, input: part.input ?? {} });
    default:
      return canonicalJson(Object.fromEntries(Object.entries(part).filter(([k]) => !NON_PUBLIC_PART_FIELDS.includes(k))));
  }
}

function sealedProducer(source: AssistantSource): SealedProducer {
  const { protocol, provider, model, prefixDigest } = source;
  return { protocol, provider, model, ...(prefixDigest !== undefined ? { prefixDigest } : {}) };
}

/** The AssistantSource an authenticated record attests (no outcome: only
 * server-side history knows it). */
export function sourceOf(producer: SealedProducer): AssistantSource {
  return { ...producer };
}

// --- builders ---------------------------------------------------------------

export function buildBlockRecord(part: ContentPart, binding: BlockBinding, source: AssistantSource, turn: string): BlockRecord {
  const value = publicValue(part, binding.call?.publicId);
  const record: BlockRecord = {
    v: RECORD_SCHEMA.VERSION, type: RECORD_SCHEMA.TYPE.BLOCK, turn, producer: sealedProducer(source),
    ordinal: binding.ordinal, kind: part.type as BlockKind, length: utf8Length(value), digest: sha256(value),
    ...(binding.replay ? { replay: binding.replay } : {}),
    ...(binding.call ? { call: binding.call } : {}),
    ...(part.type === "reasoning" ? { text: part.text } : {}),
  };
  if (!isBlockRecord(record)) throw new TypeError("unsealable block: " + part.type);
  return record;
}

export function buildEndRecord(turn: string, source: AssistantSource, blocks: BlockDescriptor[]): EndRecord {
  return { v: RECORD_SCHEMA.VERSION, type: RECORD_SCHEMA.TYPE.END, turn, producer: sealedProducer(source), count: blocks.length, blocks };
}

/** One frame plaintext per record, or authenticated fragments when the record
 * exceeds one frame (ARCH §6.5: split before sealing). */
export function framePlaintexts(record: BlockRecord | EndRecord): Buffer[] {
  const bytes = encodeRecord(record);
  if (bytes.length <= MAX_FRAME_PLAINTEXT_BYTES) return [bytes];
  const count = Math.ceil(bytes.length / FRAGMENT_SLICE_BYTES);
  if (count > ENVELOPE_LIMITS.MAX_FRAGMENTS_PER_RECORD) throw new ReplayCapacityError();
  const hash = sha256(bytes);
  return Array.from({ length: count }, (_, index) => {
    const slice = bytes.subarray(index * FRAGMENT_SLICE_BYTES, (index + 1) * FRAGMENT_SLICE_BYTES);
    const fragment = encodeRecord({
      v: RECORD_SCHEMA.VERSION, type: RECORD_SCHEMA.TYPE.FRAGMENT, turn: record.turn, record: hash, total: bytes.length,
      index, count, slice: slice.toString(RECORD_SCHEMA.SLICE_ENCODING),
    });
    if (fragment.length > MAX_FRAME_PLAINTEXT_BYTES) throw new ReplayCapacityError();
    return fragment;
  });
}

/** The full record bytes of a complete, consistent fragment set, or null on a
 * gap, overlap, mixed header, conflicting duplicate or hash mismatch. */
export function joinFragments(fragments: readonly FragmentRecord[]): Buffer | null {
  const [first] = fragments;
  if (!first) return null;
  const slices = new Map<number, string>();
  for (const f of fragments) {
    if (f.record !== first.record || f.total !== first.total || f.count !== first.count || f.turn !== first.turn) return null;
    const seen = slices.get(f.index);
    if (seen !== undefined && seen !== f.slice) return null;
    slices.set(f.index, f.slice);
  }
  if (slices.size !== first.count) return null;
  const bytes = Buffer.concat(Array.from({ length: first.count }, (_, i) =>
    Buffer.from(slices.get(i) ?? "", RECORD_SCHEMA.SLICE_ENCODING)));
  return bytes.length === first.total && sha256(bytes) === first.record ? bytes : null;
}

// --- validation -------------------------------------------------------------

type Check = (v: unknown) => boolean;
const isString: Check = v => typeof v === "string";
const isNonEmptyString: Check = v => typeof v === "string" && v.length > 0;
const isCount: Check = v => Number.isSafeInteger(v) && (v as number) >= 0;
const isArray: Check = v => Array.isArray(v);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const oneOf = (values: readonly unknown[]): Check => v => values.includes(v);
const isHash: Check = v => typeof v === "string" && RECORD_SCHEMA.HASH_PATTERN.test(v);
const isBase64: Check = v => typeof v === "string" && Buffer.from(v, RECORD_SCHEMA.SLICE_ENCODING).toString(RECORD_SCHEMA.SLICE_ENCODING) === v;

/** Exactly the allowed own fields, each passing its check. */
function hasShape(value: unknown, required: Record<string, Check>, optional: Record<string, Check> = {}): value is Record<string, unknown> {
  if (!isObject(value)) return false;
  if (Object.keys(value).some(k => !Object.hasOwn(required, k) && !Object.hasOwn(optional, k))) return false;
  return Object.entries(required).every(([k, check]) => Object.hasOwn(value, k) && check(value[k]))
    && Object.entries(optional).every(([k, check]) => value[k] === undefined || check(value[k]));
}

const REPLAY_SHAPES: Readonly<Record<PartReplayKind, { required: Record<string, Check>; optional?: Record<string, Check> }>> = {
  anthropic_signature: { required: { kind: isString, signature: isString } },
  anthropic_redacted: { required: { kind: isString, data: isString } },
  anthropic_native: { required: { kind: isString, fields: v => hasShape(v, { blockType: isNonEmptyString, fields: isObject }) } },
  responses_item: {
    required: { kind: isString, itemKind: oneOf(Object.keys(RESPONSES_ITEM_PART_KIND)), group: isCount },
    optional: { itemId: isString, encryptedContent: isString, summary: isArray, content: isArray },
  },
  google_signature: { required: { kind: isString, thoughtSignature: isString } },
  chat_details: { required: { kind: isString, details: isArray } },
};

const isProducer: Check = v => hasShape(v, { protocol: oneOf(FAMILIES), provider: isNonEmptyString, model: isNonEmptyString },
  { prefixDigest: isString });
const isTurn: Check = v => typeof v === "string" && RECORD_SCHEMA.TURN_ID_PATTERN.test(v);
const isVersion: Check = v => v === RECORD_SCHEMA.VERSION;
const isCall: Check = v => hasShape(v, { publicId: isNonEmptyString }, { nativeId: isString, argumentsText: isString });

/** Replay kind compatible with the bound protocol, the part kind and its own shape. */
function isLegalReplay(replay: unknown, kind: BlockKind, protocol: Family, text: string | undefined): boolean {
  if (!isObject(replay) || !Object.hasOwn(REPLAY_SHAPES, replay.kind as string)) return false;
  const replayKind = replay.kind as PartReplayKind;
  const shape = REPLAY_SHAPES[replayKind];
  if (!hasShape(replay, shape.required, shape.optional)) return false;
  if (REPLAY_PROTOCOL_MIRROR[replayKind] !== protocol || !REPLAY_PART_KINDS[replayKind].includes(kind)) return false;
  if (replayKind === "responses_item" && RESPONSES_ITEM_PART_KIND[replay.itemKind as ResponsesReplayItemKind] !== kind) return false;
  return replayKind !== "anthropic_redacted" || text === "";
}

export function isBlockRecord(value: unknown): value is BlockRecord {
  if (!hasShape(value, { v: isVersion, type: oneOf([RECORD_SCHEMA.TYPE.BLOCK]), turn: isTurn, producer: isProducer,
    ordinal: isCount, kind: oneOf(BLOCK_KINDS), length: isCount, digest: isHash },
  { replay: isObject, call: isCall, text: isString })) return false;
  const kind = value.kind as BlockKind;
  const text = value.text as string | undefined;
  if ((kind === "reasoning") !== (text !== undefined)) return false;
  if (text !== undefined && (utf8Length(text) !== value.length || sha256(text) !== value.digest)) return false;
  if (value.call !== undefined && kind !== "tool_use") return false;
  return value.replay === undefined || isLegalReplay(value.replay, kind, (value.producer as SealedProducer).protocol, text);
}

const isDescriptor: Check = v => hasShape(v, { ordinal: isCount, kind: oneOf(BLOCK_KINDS), length: isCount, hash: isHash });

export function isEndRecord(value: unknown): value is EndRecord {
  if (!hasShape(value, { v: isVersion, type: oneOf([RECORD_SCHEMA.TYPE.END]), turn: isTurn, producer: isProducer,
    count: isCount, blocks: isArray })) return false;
  const blocks = value.blocks as unknown[];
  return blocks.length === value.count && blocks.length <= ENVELOPE_LIMITS.MAX_FRAMES && blocks.every(isDescriptor)
    && (blocks as BlockDescriptor[]).every((b, i, all) => i === 0 || b.ordinal > all[i - 1]!.ordinal);
}

export function isFragmentRecord(value: unknown): value is FragmentRecord {
  if (!hasShape(value, { v: isVersion, type: oneOf([RECORD_SCHEMA.TYPE.FRAGMENT]), turn: isTurn, record: isHash,
    total: isCount, index: isCount, count: isCount, slice: isBase64 })) return false;
  const { total, index, count } = value as unknown as FragmentRecord;
  return count > 1 && count <= ENVELOPE_LIMITS.MAX_FRAGMENTS_PER_RECORD && index < count && total <= ENVELOPE_LIMITS.MAX_DECODED_BYTES;
}

/** Parse and validate one decrypted record; null for anything malformed. */
export function parseRecord(bytes: Buffer, allowFragment = true): EnvelopeRecord | null {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString(RECORD_SCHEMA.TEXT_ENCODING));
  } catch {
    return null;
  }
  if (isBlockRecord(value) || isEndRecord(value)) return value;
  return allowFragment && isFragmentRecord(value) ? value : null;
}

/** Same generation attestation: identical producer and prefix digest. */
export function sameProducer(a: SealedProducer, b: SealedProducer): boolean {
  return a.protocol === b.protocol && a.provider === b.provider && a.model === b.model && a.prefixDigest === b.prefixDigest;
}
