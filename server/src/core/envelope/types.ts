import type { ContentPart, Message } from "../ir/content";
import type { AssistantSource, BlockBinding } from "../ir/producer";

/**
 * Boundary types of the portable client envelope (ARCH §6, frozen by card C1,
 * implemented by card C4). No client family, wire slot, service alias, selected
 * target or wire index appears here: the same opaque values travel in any of
 * the four client carrier layouts.
 */

/** The authenticated client binding sealed values are scoped to. Derived from
 * the authenticated token at ingress; never transmitted. */
export interface EnvelopeBinding {
  /** Row id of the authenticated client token. */
  tokenId: number;
  /** Domain-separated server HMAC of the authenticated token's `keyHash`. */
  keyBinding: Uint8Array;
}

/**
 * One opaque carrier value a client parser extracted from an assistant/model
 * run, before normalization. The associations are provisional public positions,
 * not trusted indexes; only the envelope reader decides what a value belongs to.
 */
export interface CarrierRef {
  /** Index of the assistant/model run the value was found in. */
  run: number;
  /** Index of the part the value was directly attached to within that run;
   * absent for a companion (carrier-only wrapper with no public content). */
  directPart?: number;
  /** The carrier string exactly as received (base64 frame on JSON wires). */
  value: string;
}

/** Writer of sealed carrier values for ONE upstream generation. Codecs place
 * the returned values in their own carrier slots and never open them. */
export interface ClientReplaySealer {
  /** Seal the record of one finalized block. Returns zero or more carrier values
   * (several when a record is fragmented). */
  closeBlock(part: ContentPart, binding: BlockBinding): readonly string[];
  /** Seal the end record over the retained blocks, by canonical ordinal. Called
   * only after successful completion; never for a failed attempt. */
  finish(retainedOrdinals: readonly number[]): readonly string[];
}

/** The deterministic public spelling in which a lossy presentation inlined one
 * block of authenticated readable reasoning into the answer text (ARCH §6.4,
 * `think_tags`). The reader reconstructs exactly this spelling from the sealed
 * text; it never parses or trusts the client's copy. */
export type InlinedReasoning = (text: string) => string;

/** Creates the generation-scoped sealer (one per generation). */
export type CreateSealer = (binding: EnvelopeBinding, source: AssistantSource, turn: string) => ClientReplaySealer;

/** Verifies carrier values and re-attaches authenticated producers and bindings
 * to parsed messages. A null binding never restores anything; unverifiable
 * values degrade per ARCH §6.4 and never fail the request by themselves. */
export type RestoreProvenance = (messages: Message[], refs: CarrierRef[], binding: EnvelopeBinding | null) => Message[];
