// Adapted from @deepseek-ai/dsh-llm@0.2.2-rc.5 src/index.ts (forAdapter) and
// @deepseek-ai/dsh-llm-pi-ai@0.2.2-rc.5 src/replay.ts (validate and degrade), MIT,
// Copyright (c) 2026 DeepSeek; and @earendil-works/pi-ai@1.5.2
// dist/api/transform-messages.js (isSameModel), MIT, Copyright (c) 2025 Mario
// Zechner / Copyright (c) 2026 Earendil Inc. Modified for Hydrogen. See
// THIRD_PARTY_NOTICES.md.
import type { ContentPart, Message } from "../ir/content";
import { REPLAY_PROTOCOL, type BlockBinding, type Producer } from "../ir/producer";
import type { DegradeReason, ProjectionReport, ProjectionTarget } from "./types";

/**
 * Projection steps 1 and 3 (ARCH §4.2): decide per assistant part whether it is
 * owned by the target of this attempt, and validate the owned replay.
 *
 * Contract of the output: an assistant part is OWNED exactly when it still has
 * a `binding`. Every later step relies on that, so a part that is not owned
 * (unbound, another producer, or degraded) loses its whole binding here.
 */

/** Data class of this module's fixed values. */
const OWNERSHIP = Object.freeze({
  /** Producer fields compared by D2; all must match exactly. */
  producerFields: Object.freeze(["protocol", "provider", "model"] as const),
  /** Degrade reason of step 3. */
  invalidReplay: "invalid_replay" as DegradeReason,
  /** Separator of a group key; never part of a turn id. */
  groupKeySeparator: "\u0000",
});

/** D2: exact protocol, provider key and model (step 1). */
export function isExactOwner(source: Producer, target: Producer): boolean {
  return OWNERSHIP.producerFields.every(field => source[field] === target[field]);
}

/** Increment one degrade counter of the report. */
export function countDegraded(report: ProjectionReport, reason: DegradeReason, by = 1): void {
  report.degraded[reason] = (report.degraded[reason] ?? 0) + by;
}

/** Copy of a part without its binding (the binding is indivisible). */
export function withoutBinding<P extends ContentPart>(part: P): P {
  if (!("binding" in part)) return part;
  const { binding: _dropped, ...rest } = part as P & { binding?: BlockBinding };
  return rest as P;
}

/** Step 3 for one part in isolation: the replay kind belongs to the bound
 * protocol and the target's rules accept it on this part. No replay is valid. */
function isValidOwnedReplay(part: ContentPart, binding: BlockBinding, target: ProjectionTarget): boolean {
  const replay = binding.replay;
  if (replay === undefined) return true;
  return REPLAY_PROTOCOL[replay.kind] === binding.source.protocol && target.rules.isValidReplay(part, replay);
}

/** Key of a Responses item group: one generation, one group ordinal. */
function groupKey(binding: BlockBinding): string | undefined {
  const replay = binding.replay;
  if (replay?.kind !== "responses_item") return undefined;
  return binding.turn + OWNERSHIP.groupKeySeparator + replay.group;
}

/** Item kind shared by every member of a valid group. */
function itemKindOf(binding: BlockBinding): string | undefined {
  return binding.replay?.kind === "responses_item" ? binding.replay.itemKind : undefined;
}

/**
 * Groups with at least one invalid member, or members that disagree on the
 * producer or item kind. Every member of such a group is degraded together:
 * a group is replayed whole or not at all.
 */
function brokenGroups(candidates: readonly { part: ContentPart; binding: BlockBinding; valid: boolean }[]): Set<string> {
  const broken = new Set<string>();
  const first = new Map<string, BlockBinding>();
  for (const { binding, valid } of candidates) {
    const key = groupKey(binding);
    if (key === undefined) continue;
    const head = first.get(key);
    if (head === undefined) first.set(key, binding);
    const consistent = head === undefined
      || (isExactOwner(binding.source, head.source) && itemKindOf(binding) === itemKindOf(head));
    if (!valid || !consistent) broken.add(key);
  }
  return broken;
}

/**
 * Steps 1 and 3 on a fresh copy of the messages. Owned parts keep their
 * binding; every other part loses it. Bindings on non-assistant messages are
 * never trusted and are removed without counting. Counts `owned`, `foreign`
 * and `degraded.invalid_replay` (one per degraded part).
 */
export function retainOwnedBindings(messages: readonly Message[], target: ProjectionTarget, report: ProjectionReport): Message[] {
  const candidates: { part: ContentPart; binding: BlockBinding; valid: boolean }[] = [];
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const part of message.content) {
      const binding = "binding" in part ? part.binding : undefined;
      if (binding !== undefined && isExactOwner(binding.source, target.producer)) {
        candidates.push({ part, binding, valid: isValidOwnedReplay(part, binding, target) });
      }
    }
  }
  const broken = brokenGroups(candidates);
  const owned = new Set<ContentPart>();
  for (const { part, binding, valid } of candidates) {
    const key = groupKey(binding);
    if (valid && (key === undefined || !broken.has(key))) owned.add(part);
    else countDegraded(report, OWNERSHIP.invalidReplay);
  }
  return messages.map(message => {
    const assistant = message.role === "assistant";
    const content = message.content.map(part => {
      if (assistant && owned.has(part)) { report.owned++; return part; }
      if (assistant) report.foreign++;
      return withoutBinding(part);
    });
    const { source, ...rest } = message;
    const keepSource = assistant && source !== undefined && isExactOwner(source, target.producer);
    return { ...rest, ...(keepSource ? { source } : {}), content };
  });
}
