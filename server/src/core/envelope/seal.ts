import crypto from "node:crypto";
import type { ContentPart } from "../ir/content";
import type { AssistantSource, BlockBinding } from "../ir/producer";
import { REPLAY_KEY_DERIVATION, type ReplayKeyring } from "../../security/replayKeys";
import { ENVELOPE_MARKERS } from "./markers";
import { ENVELOPE_LIMITS, FRAME_LAYOUT, FRAME_OVERHEAD_BYTES, encodedFrameBytes } from "./limits";
import { RECORD_SCHEMA, ReplayCapacityError, buildBlockRecord, buildEndRecord, encodeRecord, framePlaintexts, sameProducer,
  sha256, type BlockDescriptor, type BlockRecord, type EndRecord } from "./records";
import type { ClientReplaySealer, CreateSealer, EnvelopeBinding } from "./types";

/**
 * Per-key framing (ARCH §6.1): B = "HYr2" ‖ keyVersion ‖ IV ‖ ciphertext ‖ tag,
 * AES-256-GCM with a fresh IV per frame, AAD bound to the authenticated client
 * token. On JSON wires a carrier value is base64(B), standard padded alphabet.
 */

export const FRAME_CRYPTO = Object.freeze({
  CIPHER: "aes-256-gcm",
  AAD_DOMAIN: "hydrogen-replay-v2",
  /** Bytes of the big-endian length prefix of each AAD element. */
  AAD_LENGTH_BYTES: 4,
  CARRIER_ENCODING: "base64",
  MAGIC_ENCODING: "latin1",
  CARRIER_PATTERN: /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/,
} as const);

const MAGIC = Buffer.from(ENVELOPE_MARKERS.MAGIC, FRAME_CRYPTO.MAGIC_ENCODING);
const IV_OFFSET = FRAME_LAYOUT.MAGIC_BYTES + FRAME_LAYOUT.KEY_VERSION_BYTES;
const CIPHERTEXT_OFFSET = IV_OFFSET + FRAME_LAYOUT.IV_BYTES;

/** Length-delimited AAD: domain, magic, key version, token id, key binding.
 * No client family, slot, alias, target or wire index (ARCH §6.1). */
function aad(keyVersion: number, binding: EnvelopeBinding): Buffer {
  const elements = [Buffer.from(FRAME_CRYPTO.AAD_DOMAIN), MAGIC, Buffer.from([keyVersion]), Buffer.from(String(binding.tokenId)),
    Buffer.from(binding.keyBinding)];
  return Buffer.concat(elements.flatMap(e => {
    const length = Buffer.alloc(FRAME_CRYPTO.AAD_LENGTH_BYTES);
    length.writeUInt32BE(e.length);
    return [length, e];
  }));
}

/** Seals and opens single frames under one keyring. */
export class EnvelopeCipher {
  constructor(private readonly keyring: ReplayKeyring) {}

  seal(plaintext: Buffer, binding: EnvelopeBinding): string {
    const version = REPLAY_KEY_DERIVATION.CURRENT_ENVELOPE_KEY_VERSION;
    const key = this.keyring.envelopeKey(version);
    if (!key) throw new Error("envelope key version unavailable");
    const iv = crypto.randomBytes(FRAME_LAYOUT.IV_BYTES);
    const cipher = crypto.createCipheriv(FRAME_CRYPTO.CIPHER, key, iv);
    cipher.setAAD(aad(version, binding));
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return Buffer.concat([MAGIC, Buffer.from([version]), iv, ciphertext, cipher.getAuthTag()]).toString(FRAME_CRYPTO.CARRIER_ENCODING);
  }

  /** The authenticated plaintext, or null for anything that is not a valid
   * frame under this binding. Oversize values are rejected before decoding. */
  open(value: string, binding: EnvelopeBinding): Buffer | null {
    if (value.length > ENVELOPE_LIMITS.MAX_CARRIER_BYTES || !FRAME_CRYPTO.CARRIER_PATTERN.test(value)) return null;
    const frame = Buffer.from(value, FRAME_CRYPTO.CARRIER_ENCODING);
    if (frame.length < FRAME_OVERHEAD_BYTES || !frame.subarray(0, FRAME_LAYOUT.MAGIC_BYTES).equals(MAGIC)) return null;
    const version = frame[FRAME_LAYOUT.MAGIC_BYTES]!;
    const key = this.keyring.envelopeKey(version);
    if (!key) return null;
    try {
      const decipher = crypto.createDecipheriv(FRAME_CRYPTO.CIPHER, key, frame.subarray(IV_OFFSET, CIPHERTEXT_OFFSET));
      decipher.setAAD(aad(version, binding));
      decipher.setAuthTag(frame.subarray(frame.length - FRAME_LAYOUT.TAG_BYTES));
      return Buffer.concat([decipher.update(frame.subarray(CIPHERTEXT_OFFSET, frame.length - FRAME_LAYOUT.TAG_BYTES)), decipher.final()]);
    } catch {
      return null;
    }
  }
}

/** Frames reserved for the end record while blocks are sealed. */
const END_RESERVE_FRAMES = 1;

/**
 * Writer of ONE generation's carriers (ARCH §6.3): seals each finalized block
 * as it closes and the end record once the generation completed. Budgets are
 * checked per frame and per generation; exceeding them throws the content-free
 * {@link ReplayCapacityError} instead of truncating or omitting replay.
 */
class GenerationSealer implements ClientReplaySealer {
  private readonly descriptors = new Map<number, BlockDescriptor>();
  private frames = 0;
  private bytes = 0;

  constructor(private readonly cipher: EnvelopeCipher, private readonly binding: EnvelopeBinding,
    private readonly source: AssistantSource, private readonly turn: string) {
    if (!RECORD_SCHEMA.TURN_ID_PATTERN.test(turn)) throw new TypeError("invalid generation turn id");
  }

  closeBlock(part: ContentPart, binding: BlockBinding): readonly string[] {
    if (binding.turn !== this.turn || !sameProducer(binding.source, this.source)) {
      throw new TypeError("block binding does not belong to this generation");
    }
    if (this.descriptors.has(binding.ordinal)) throw new TypeError("block already sealed");
    const record = buildBlockRecord(part, binding, this.source, this.turn);
    const values = this.sealRecord(record, END_RESERVE_FRAMES);
    this.descriptors.set(record.ordinal, { ordinal: record.ordinal, kind: record.kind, length: record.length, hash: sha256(encodeRecord(record)) });
    return values;
  }

  finish(retainedOrdinals: readonly number[]): readonly string[] {
    if (retainedOrdinals.length === 0) return [];
    const blocks = [...new Set(retainedOrdinals)].sort((a, b) => a - b).map(ordinal => {
      const descriptor = this.descriptors.get(ordinal);
      if (!descriptor) throw new TypeError("retained block was never sealed");
      return descriptor;
    });
    return this.sealRecord(buildEndRecord(this.turn, this.source, blocks), 0);
  }

  private sealRecord(record: BlockRecord | EndRecord, reserveFrames: number): string[] {
    const plaintexts = framePlaintexts(record);
    this.frames += plaintexts.length;
    this.bytes += plaintexts.reduce((sum, p) => sum + encodedFrameBytes(p.length), 0);
    if (this.frames + reserveFrames > ENVELOPE_LIMITS.MAX_FRAMES || this.bytes > ENVELOPE_LIMITS.MAX_DECODED_BYTES) {
      throw new ReplayCapacityError();
    }
    return plaintexts.map(p => this.cipher.seal(p, this.binding));
  }
}

/** The generation-scoped sealer factory over one cipher (ARCH §6.7). */
export function sealerFactory(cipher: EnvelopeCipher): CreateSealer {
  return (binding, source, turn) => new GenerationSealer(cipher, binding, source, turn);
}
