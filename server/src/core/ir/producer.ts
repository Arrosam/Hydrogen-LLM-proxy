// Adapted from @deepseek-ai/dsh-llm@0.2.2-rc.5 src/message.ts (AssistantProviderMetadata)
// and src/types.ts (ReplayEnvelope), MIT, Copyright (c) 2026 DeepSeek. Modified for
// Hydrogen (replay bound per part instead of an aligned array). See THIRD_PARTY_NOTICES.md.
import type { ContentPart, ReasoningPart } from "./content";
import type { Family } from "./params";

/**
 * Upstream producer identity and per-part replay data (ARCH §2.2–§2.3).
 *
 * A producer is ONE upstream generation's identity: the wire protocol it was
 * called over, the opaque provider key and the exact upstream model. The client
 * protocol of the request that delivered it is presentation only and never part
 * of it. Native replay requires all three fields to match the resolved target
 * exactly (D2); equality is necessary, never proof of provenance.
 *
 * Concept adapted from DSH `dsh-llm/src/message.ts` (`AssistantProviderMetadata`,
 * `ModelMessageSource`).
 */
export interface Producer {
  /** Wire protocol of the upstream call. */
  protocol: Family;
  /** Opaque provider key (ARCH §3); never a provider name, id or URL. */
  provider: string;
  /** Upstream model id exactly as sent upstream. */
  model: string;
}

/** Terminal states of a producing call. Projection skips the non-complete ones. */
export const ASSISTANT_OUTCOMES = ["complete", "error", "aborted"] as const;
export type AssistantOutcome = typeof ASSISTANT_OUTCOMES[number];

export interface AssistantSource extends Producer {
  /** Anthropic only: digest of the projected request prefix this generation was
   * produced under (ARCH §4.2 step 4). Absent = not prefix-bound / unknown. */
  prefixDigest?: string;
  /** Terminal state of the producing call. Only server-side history knows it;
   * projection removes "error"/"aborted" turns (pi-ai `transformMessages`). */
  outcome?: AssistantOutcome;
}

/**
 * Typed private fields of ONE supported native block (e.g. a web-search
 * result's `encrypted_content`), never an unrestricted raw object. `fields`
 * maps an allowlisted dotted field path of `blockType` to its value; the owning
 * protocol's rules hold the allowlist and validate both before any replay.
 */
export interface NativeReplayFields {
  /** Native block type the allowlist applies to, e.g. `web_search_tool_result`. */
  blockType: string;
  /** Allowlisted dotted field path -> value. */
  fields: Record<string, unknown>;
}

/** Responses item kinds one `responses_item` replay group can span. */
export type ResponsesReplayItemKind = "reasoning" | "message" | "function_call";

/**
 * Provider-private bytes needed to replay ONE part to its producer. Opaque to
 * every layer except the owning protocol's codec and `core/context` rules.
 */
export type PartReplay =
  /** Anthropic `thinking.signature`; an empty string is still replay data. */
  | { kind: "anthropic_signature"; signature: string }
  /** Anthropic `redacted_thinking.data`; the part's text is "". */
  | { kind: "anthropic_redacted"; data: string }
  /** One member of a Responses item group. Shared metadata lives on the first
   * member; siblings reference the same `group` (canonical ordinal within the
   * turn, not the client item id). `summary`/`content` are the ordered,
   * validated native reasoning subparts, not a flattened summary. */
  | { kind: "responses_item"; itemKind: ResponsesReplayItemKind; group: number; itemId?: string;
      encryptedContent?: string; summary?: unknown[]; content?: unknown[] }
  /** Gemini `thoughtSignature`; legal on ANY part: thought, text, functionCall. */
  | { kind: "google_signature"; thoughtSignature: string }
  /** Chat `reasoning_details` entries in native order, including opaque ones. */
  | { kind: "chat_details"; details: unknown[] }
  /** Typed private fields of a supported native block. */
  | { kind: "anthropic_native"; fields: NativeReplayFields };

export type PartReplayKind = PartReplay["kind"];

/** The only upstream protocol each replay kind may be bound to and replayed on.
 * Literal-typed so core/envelope/records.ts can check its mirror exactly. */
export const REPLAY_PROTOCOL = Object.freeze({
  anthropic_signature: "anthropic",
  anthropic_redacted: "anthropic",
  anthropic_native: "anthropic",
  responses_item: "openai_responses",
  google_signature: "google_generative_ai",
  chat_details: "openai_completion",
} as const satisfies Record<PartReplayKind, Family>);

/** Call identity of a bound tool call. `publicId` is the short public handle
 * clients see and echo; `nativeId` is the producer's own id, absent when the
 * producer issued none (Gemini calls without an id). `argumentsText` is the
 * producer's exact argument spelling, replayed only to the owner. */
export interface CallBinding {
  publicId: string;
  nativeId?: string;
  argumentsText?: string;
}

/**
 * Indivisible ownership record of ONE assistant part. A transform that removes
 * the part removes its binding; one that changes the part's meaning invalidates
 * it. Repacking into another client wire format is not a semantic change.
 */
export interface BlockBinding {
  /** Producer of the generation this part belongs to; may be shared by
   * reference between parts, never inferred from a neighbouring part. */
  source: AssistantSource;
  /** Random generation id: association only, never part of D2 matching. */
  turn: string;
  /** Canonical block order within the generation. */
  ordinal: number;
  /** Absent even on some owned parts (plain owned thinking or text). */
  replay?: PartReplay;
  call?: CallBinding;
}

/** True when the part is an Anthropic redacted-thinking block (ARCH §2.4). */
export function isRedacted(part: ContentPart): part is ReasoningPart {
  return part.type === "reasoning" && part.binding?.replay?.kind === "anthropic_redacted";
}
