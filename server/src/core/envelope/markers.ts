/**
 * Wire markers of the protocol-mode rewrite's portable client envelope
 * (docs/design ARCH §6.1, §11.4). FROZEN: released 2.3.x builds strip client
 * values by exactly these markers, so changing one would make a rollback
 * forward the rewrite's sealed values upstream again. Recognition only; no
 * key material lives here.
 */
export const ENVELOPE_MARKERS = Object.freeze({
  /** First bytes of every decoded frame: block, fragment and end record alike. */
  MAGIC: "HYr2",
  /** Reserved id form; only ever stripped, never issued. */
  ID_PREFIX: "hy2_",
  /** Optional Responses item-id prefixes that may precede ID_PREFIX. */
  ID_WRAPPER_PREFIXES: Object.freeze(["fc_", "msg_"] as const),
  /** `reasoning_details[].format` of a Chat carrier entry. */
  CHAT_DETAIL_FORMAT: "hydrogen-v2",
  /** Prefix of the deterministic short id that replaces a reserved tool id. */
  REPLACEMENT_TOOL_ID_PREFIX: "hyr_",
  /** Hex characters of the SHA-256 of the reserved id kept after that prefix. */
  REPLACEMENT_TOOL_ID_HASH_CHARS: 24,
});
