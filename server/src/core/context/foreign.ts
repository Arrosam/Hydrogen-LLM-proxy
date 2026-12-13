// Adapted from @earendil-works/pi-ai@1.5.2 dist/api/transform-messages.js
// (thinking handling of other models), MIT, Copyright (c) 2025 Mario Zechner /
// Copyright (c) 2026 Earendil Inc. Modified for Hydrogen (foreign thinking is
// carried as unsigned thinking instead of dropped, O4). See THIRD_PARTY_NOTICES.md.
import type { ContentPart, Message, ReasoningPart, ToolUsePart } from "../ir/content";
import type { ProjectionReport, ProjectionTarget } from "./types";

/**
 * Projection step 5 (ARCH §4.2, §4.3): sanitize every assistant part that is
 * not owned (it has no binding after {@link retainOwnedBindings}).
 *
 * - Reasoning: `carry` keeps exactly `{ type: "reasoning", text }` (never visible
 *   text); `drop` removes it; reasoning with no readable text (redacted,
 *   encrypted-only, whitespace) is always removed.
 * - Tool calls lose their original argument spelling; `input` is re-encoded by
 *   the target codec. Ids are normalized in step 6.
 * - Assistant messages left without content are removed.
 * The policy is the TARGET provider's (D1); owned parts are untouched.
 */

/** Data class of this module's fixed values. */
const FOREIGN = Object.freeze({
  /** Policy value that removes readable foreign thinking. */
  dropMode: "drop",
});

/** True when the part is owned by the target (it kept its binding). */
export function isOwned(part: ContentPart): boolean {
  return "binding" in part && part.binding !== undefined;
}

/** Reasoning with nothing readable to carry. */
function unreadable(part: ReasoningPart): boolean {
  return part.text.trim().length === 0;
}

/** A foreign tool call without the producer's private argument spelling. */
function publicCall(part: ToolUsePart): ToolUsePart {
  const { argumentsText: _text, argumentsOrigin: _origin, ...rest } = part;
  return rest;
}

/** The projected form of one foreign assistant part, or undefined to remove it. */
function foreignPart(part: ContentPart, target: ProjectionTarget, report: ProjectionReport): ContentPart | undefined {
  if (part.type === "tool_use") return publicCall(part);
  if (part.type !== "reasoning") return part;
  if (target.policy.foreignThinking === FOREIGN.dropMode || unreadable(part)) {
    report.dropped++;
    return undefined;
  }
  report.carried++;
  return { type: "reasoning", text: part.text };
}

/** Step 5 on already-classified messages; returns a new array. */
export function projectForeignParts(messages: readonly Message[], target: ProjectionTarget, report: ProjectionReport): Message[] {
  const out: Message[] = [];
  for (const message of messages) {
    if (message.role !== "assistant") { out.push(message); continue; }
    const content: ContentPart[] = [];
    for (const part of message.content) {
      const projected = isOwned(part) ? part : foreignPart(part, target, report);
      if (projected !== undefined) content.push(projected);
    }
    if (content.length > 0) out.push({ ...message, content });
  }
  return out;
}
