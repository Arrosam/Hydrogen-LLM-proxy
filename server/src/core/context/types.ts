import type { RequestData } from "../ir/request";
import type { ContentPart } from "../ir/content";
import type { Family } from "../ir/params";
import type { PartReplay, Producer } from "../ir/producer";
import type { UpstreamUrls } from "../upstream/transport";
import type { ReplayPolicy } from "./policy";

/**
 * Boundary types of the per-attempt projection stage (ARCH §4.2), frozen by
 * card C1. `core/context` is pure: these types carry no I/O handle.
 */

/** Per-protocol replay rules, one implementation per upstream protocol
 * (`core/context/protocols/*`, cards C5–C8). */
export interface ProtocolReplayRules {
  /** The upstream protocol these rules describe. */
  readonly protocol: Family;
  /** Step 3: the owned replay is natively valid on this part for this protocol
   * (kind/part compatibility, encodings, group completeness is checked by the
   * engine). False degrades the part to foreign with reason `invalid_replay`. */
  isValidReplay(part: ContentPart, replay: PartReplay): boolean;
  /** Step 4: signed/redacted thinking is bound to the request prefix digest. */
  readonly prefixBound: boolean;
  /** Step 6: a public tool handle normalized to this protocol's id rules
   * (charset and length), before collision resolution. */
  normalizeToolId(id: string): string;
  /** Step 6: maximum tool id length; collision suffixes must stay within it. */
  readonly maxToolIdLength: number;
  /** Step 7: foreign assistant messages get their reasoning moved first. */
  readonly foreignReasoningFirst: boolean;
  /** Step 8: this upstream model needs the dummy signature on unsigned
   * function calls of the active tool loop (Google, Gemini >= 3). */
  needsDummySignature(model: string): boolean;
  /** An upstream rejection of replayed thinking/signatures/item ids. Sets
   * `ProviderFailure.replayRejected` only; never triggers a retry. */
  isReplayRejection(status: number, message: string): boolean;
}

/** What one upstream attempt is projected for. */
export interface ProjectionTarget {
  /** The resolved upstream of THIS attempt (D2 compares bindings to it). */
  producer: Producer;
  /** The target provider's resolved policy (stored value over the defaults). */
  policy: ReplayPolicy;
  rules: ProtocolReplayRules;
  /** Manual (non-adaptive) thinking is on for this attempt: the open tool round
   * keeps its signed thinking under the prefix exception (step 4). */
  manualThinking: boolean;
}

/** Reasons a part or group lost native replay during projection. */
export const DEGRADE_REASONS = ["invalid_replay", "prefix"] as const;
export type DegradeReason = typeof DEGRADE_REASONS[number];

/** Step 9: counts only, never content or ids. */
export interface ProjectionReport {
  owned: number;
  foreign: number;
  carried: number;
  dropped: number;
  degraded: Partial<Record<DegradeReason, number>>;
  idRemaps: number;
  orphansRepaired: number;
  dummySignatures: number;
}

export interface ProjectionResult {
  data: RequestData;
  report: ProjectionReport;
}

/** The pure projection entry point (card C3 implements it). Never mutates its
 * input and never throws on history content. */
export type Project = (data: RequestData, target: ProjectionTarget) => ProjectionResult;

/**
 * Replay-related fields the catalog adds to a resolved upstream target
 * (ARCH §1.1, §3, §4.4). `ResolvedTarget` in `catalog/catalog.ts` (card C10)
 * extends this; the values are computed there.
 */
export interface ResolvedReplayTarget {
  producer: Producer;
  policy: ReplayPolicy;
  urls: UpstreamUrls;
}
