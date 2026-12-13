// Adapted from @earendil-works/pi-ai@1.5.2 dist/api/transform-messages.js
// (tool call id map), MIT, Copyright (c) 2025 Mario Zechner / Copyright (c) 2026
// Earendil Inc. Modified for Hydrogen. See THIRD_PARTY_NOTICES.md.
import { createHash } from "node:crypto";
import type { ContentPart, Message, ToolUsePart } from "../ir/content";
import { isOwned } from "./foreign";
import type { ProjectionReport, ProjectionTarget } from "./types";

/**
 * Projection step 6 (ARCH §4.2): tool call ids for the target.
 *
 * - An owned call gets its producer's native id back (reserved first, never
 *   changed) and its exact argument spelling. Without a native id (Gemini
 *   calls the producer issued none for) it keeps its binding, so the target
 *   codec omits the id, and its public handle is allocated like a foreign one.
 * - Every other call uses its public handle normalized by the target's rules.
 * - Collisions (normalization merging two handles, a handle equal to a
 *   reserved native id, or a handle reused by an earlier turn) are resolved
 *   deterministically with a short SHA-256 suffix within the target's length.
 * - Results are rewritten with the map of the assistant turn they follow
 *   (calls are matched within their turn, never through a result).
 */

/** Data class of this module's fixed values. */
const TOOL_IDS = Object.freeze({
  hashAlgorithm: "sha256",
  hashEncoding: "hex" as const,
  /** Hex characters of a collision suffix. */
  suffixLength: 6,
  /** Joins the shortened handle and its suffix; legal in every target id rule. */
  suffixSeparator: "_",
  /** Separates the hashed handle from the attempt counter. */
  attemptSeparator: "\u0000",
});

/** Deterministic suffixed variant of a handle for one attempt. */
function suffixed(base: string, original: string, attempt: number, maxLength: number): string {
  const suffix = createHash(TOOL_IDS.hashAlgorithm)
    .update(original + TOOL_IDS.attemptSeparator + attempt)
    .digest(TOOL_IDS.hashEncoding)
    .slice(0, TOOL_IDS.suffixLength);
  const room = Math.max(0, maxLength - TOOL_IDS.suffixLength - TOOL_IDS.suffixSeparator.length);
  return base.slice(0, room) + TOOL_IDS.suffixSeparator + suffix;
}

/** Allocates target ids, unique across the whole projected request. */
class ToolIdAllocator {
  private readonly used = new Set<string>();

  constructor(private readonly target: ProjectionTarget) {}

  /** Reserve a native id the producer issued; it is never rewritten. */
  reserve(id: string): void {
    this.used.add(id);
  }

  /** A fresh target id for a public handle. */
  allocate(handle: string): string {
    const rules = this.target.rules;
    const base = rules.normalizeToolId(handle);
    let candidate = base;
    for (let attempt = 0; this.used.has(candidate); attempt++) {
      candidate = suffixed(base, handle, attempt, rules.maxToolIdLength);
    }
    this.used.add(candidate);
    return candidate;
  }
}

/** The native id of an owned call, when the producer issued one. */
function nativeIdOf(part: ToolUsePart): string | undefined {
  return isOwned(part) ? part.binding?.call?.nativeId : undefined;
}

/** An owned call with the producer's exact argument spelling restored. */
function withOwnedArguments(part: ToolUsePart, protocol: ToolUsePart["argumentsOrigin"]): ToolUsePart {
  const text = part.binding?.call?.argumentsText;
  const { argumentsText: _text, argumentsOrigin: _origin, ...rest } = part;
  return text === undefined ? rest : { ...rest, argumentsText: text, argumentsOrigin: protocol };
}

/** Rewrite one turn's calls; returns the public handle -> target id map. */
function projectCalls(content: ContentPart[], allocator: ToolIdAllocator, target: ProjectionTarget, report: ProjectionReport): {
  content: ContentPart[]; map: Map<string, string>;
} {
  const map = new Map<string, string>();
  const projected = content.map(part => {
    if (part.type !== "tool_use") return part;
    const id = nativeIdOf(part) ?? allocator.allocate(part.id);
    if (id !== part.id) report.idRemaps++;
    if (!map.has(part.id)) map.set(part.id, id);
    const call = isOwned(part) ? withOwnedArguments(part, target.producer.protocol) : part;
    return { ...call, id };
  });
  return { content: projected, map };
}

/** A user message with its results rewritten by the preceding turn's map. */
function projectResults(message: Message, map: ReadonlyMap<string, string>): Message {
  if (map.size === 0) return message;
  const content = message.content.map(part => {
    const id = part.type === "tool_result" ? map.get(part.toolUseId) : undefined;
    return id === undefined || part.type !== "tool_result" ? part : { ...part, toolUseId: id };
  });
  return { ...message, content };
}

/** Step 6 on a fresh message list; returns a new array. */
export function projectToolIds(messages: readonly Message[], target: ProjectionTarget, report: ProjectionReport): Message[] {
  const allocator = new ToolIdAllocator(target);
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const part of message.content) {
      const native = part.type === "tool_use" ? nativeIdOf(part) : undefined;
      if (native !== undefined) allocator.reserve(native);
    }
  }
  let map: ReadonlyMap<string, string> = new Map();
  return messages.map(message => {
    if (message.role === "assistant") {
      const turn = projectCalls(message.content, allocator, target, report);
      map = turn.map;
      return { ...message, content: turn.content };
    }
    return message.role === "user" ? projectResults(message, map) : message;
  });
}
