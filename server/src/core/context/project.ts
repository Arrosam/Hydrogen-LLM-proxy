import type { RequestData } from "../ir/request";
import { projectForeignParts } from "./foreign";
import { retainOwnedBindings } from "./ownership";
import { bindThinkingToPrefix } from "./prefixDigest";
import { projectToolIds } from "./toolIds";
import { fillDummySignatures, repairTurns, skipFailedTurns } from "./turns";
import type { Project, ProjectionReport, ProjectionResult, ProjectionTarget } from "./types";

/**
 * The per-attempt projection (ARCH §4.2): pure, deterministic, never mutates
 * its input and never throws on history content. Execution calls it once per
 * upstream attempt, always from the unprojected canonical history.
 *
 * Order: skip failed turns (2) -> owner match and replay validation (1, 3) ->
 * foreign parts (5) -> tool ids (6) -> turn repair (7) -> dummy signatures (8)
 * -> prefix binding (4) -> report (9). The prefix check runs last because the
 * digest covers the effective upstream prefix, including restored ids,
 * repaired turns and earlier stale removals.
 */

function emptyReport(): ProjectionReport {
  return { owned: 0, foreign: 0, carried: 0, dropped: 0, degraded: {}, idRemaps: 0, orphansRepaired: 0, dummySignatures: 0 };
}

export const project: Project = (data: RequestData, target: ProjectionTarget): ProjectionResult => {
  const report = emptyReport();
  const source = structuredClone(data.messages);
  const owned = retainOwnedBindings(skipFailedTurns(source), target, report);
  const shaped = projectForeignParts(owned, target, report);
  const repaired = repairTurns(projectToolIds(shaped, target, report), target, report);
  const signed = fillDummySignatures(repaired, target, report);
  const messages = bindThinkingToPrefix({ ...data, messages: signed }, target, report);
  return { data: { ...data, messages }, report };
};
