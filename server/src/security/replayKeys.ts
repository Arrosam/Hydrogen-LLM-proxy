import crypto from "node:crypto";
import type { EnvelopeBinding } from "../core/envelope/types";

/**
 * Key material of the replay rewrite (ARCH §3, §6.1), derived once from
 * PROXY_MASTER_KEY with HKDF-SHA256 in separate domains:
 * - the producer-key HMAC key (opaque provider identity, ARCH §3),
 * - the client-binding HMAC key (binds sealed values to a client token),
 * - one AES-256-GCM envelope key per envelope key version.
 * Nothing here is ever serialized; a different master key yields different
 * keys, so earlier provider keys and envelopes degrade to untrusted (ARCH §6.6).
 */
export const REPLAY_KEY_DERIVATION = Object.freeze({
  HASH: "sha256",
  SALT: "hydrogen",
  KEY_BYTES: 32,
  PRODUCER_INFO: "hydrogen-producer-key-v1",
  CLIENT_BINDING_INFO: "hydrogen-client-binding-v1",
  /** Envelope key version -> HKDF info. Versions evolve independently of the schema. */
  ENVELOPE_INFOS: Object.freeze({ 1: "hydrogen-replay-envelope-v2" } as Readonly<Record<number, string>>),
  CURRENT_ENVELOPE_KEY_VERSION: 1,
});

/** Shape of the opaque provider key: "p1_" + the first 22 base64url chars of the HMAC. */
export const PROVIDER_KEY_FORMAT = Object.freeze({
  PREFIX: "p1_",
  CHARS: 22,
  ENCODING: "base64url",
  /** Separator byte between provider id and canonical base URL in the HMAC input. */
  SEPARATOR: Buffer.from([0x00]),
});

const URL_TRAILING_SLASHES = /\/+$/;

/** Origin + path with trailing slashes removed; no query, no fragment (ARCH §3). */
export function canonicalBaseUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  return (url.origin + url.pathname).replace(URL_TRAILING_SLASHES, "");
}

function hkdf(masterKey: Buffer, info: string): Buffer {
  const d = REPLAY_KEY_DERIVATION;
  return Buffer.from(crypto.hkdfSync(d.HASH, masterKey, d.SALT, info, d.KEY_BYTES));
}

function hmac(key: Buffer, ...parts: Array<string | Buffer>): Buffer {
  const mac = crypto.createHmac(REPLAY_KEY_DERIVATION.HASH, key);
  for (const part of parts) mac.update(part);
  return mac.digest();
}

/** Keys derived from one master key. Construct once at startup and share. */
export class ReplayKeyring {
  private readonly producerHmacKey: Buffer;
  private readonly clientBindingKey: Buffer;
  private readonly envelopeKeys: ReadonlyMap<number, Buffer>;

  constructor(masterKey: Buffer) {
    const d = REPLAY_KEY_DERIVATION;
    this.producerHmacKey = hkdf(masterKey, d.PRODUCER_INFO);
    this.clientBindingKey = hkdf(masterKey, d.CLIENT_BINDING_INFO);
    this.envelopeKeys = new Map(Object.entries(d.ENVELOPE_INFOS).map(([v, info]) => [Number(v), hkdf(masterKey, info)]));
  }

  /** Opaque provider key of ARCH §3: stable per provider row and base URL,
   * not reversible to either. Throws on an unparsable base URL. */
  producerKey(providerId: number | string, baseUrl: string): string {
    const f = PROVIDER_KEY_FORMAT;
    const mac = hmac(this.producerHmacKey, String(providerId), f.SEPARATOR, canonicalBaseUrl(baseUrl));
    return f.PREFIX + mac.toString(f.ENCODING).slice(0, f.CHARS);
  }

  /** The authenticated client binding for a verified token row (ARCH §6.1):
   * its row id plus a domain-separated HMAC of its stored `keyHash`. Call only
   * after authentication succeeded; never from client-supplied values. */
  clientBinding(tokenId: number, keyHash: string): EnvelopeBinding {
    return { tokenId, keyBinding: new Uint8Array(hmac(this.clientBindingKey, keyHash)) };
  }

  /** The AES-256-GCM key of an envelope key version; undefined when unknown. */
  envelopeKey(version: number): Buffer | undefined {
    return this.envelopeKeys.get(version);
  }
}
