// Adapted from @deepseek-ai/dsh-llm-pi-ai@0.2.2-rc.5 src/prefix-binding.ts, MIT,
// Copyright (c) 2026 DeepSeek. Modified for Hydrogen (canonical IR objects,
// Hydrogen seed, per-part digests). See THIRD_PARTY_NOTICES.md.
import { createHash } from "node:crypto";
import type { ContentPart, Message, Tool } from "../ir/content";
import type { RequestData } from "../ir/request";
import { countDegraded } from "./ownership";
import { TURNS, openToolRoundAssistant } from "./turns";
import type { DegradeReason, ProjectionReport, ProjectionTarget } from "./types";

/**
 * Anthropic request-prefix binding (ARCH §4.2 step 4). A signed or redacted
 * thinking block is valid only under the request prefix it was generated
 * under. Execution records `prefixDigest(projected, projected.messages.length)`
 * on each new Anthropic generation; a later projection keeps that generation's
 * signed thinking only while the projected prefix in front of it still has the
 * same digest.
 *
 * The digest is a SHA-256 chain over a deterministic canonical encoding of the
 * semantic upstream content: the rendered `system` text, the tool
 * declarations and every earlier message, including owned native replay and
 * restored ids. It excludes presentation (cache control, citations, native
 * display records, client item boundaries, `systemBlocks`, Chat names),
 * carrier bytes, local execution metadata and generation ids, so a client
 * protocol switch alone never changes it. Any change of this encoding needs a
 * new seed.
 */

/** Data class of this module's fixed values. */
const PREFIX = Object.freeze({
  /** Seed of every digest chain; bump on any change of the encoding below. */
  seed: "hydrogen/prefix-binding/v1",
  hashAlgorithm: "sha256",
  hashEncoding: "hex" as const,
  /** Separates the previous link from the next value. */
  linkSeparator: "\u0000",
  /** Degrade reason of step 4. */
  reason: "prefix" as DegradeReason,
});

/** JSON with sorted object keys and undefined members omitted. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(item => canonicalJson(item ?? null)).join(",") + "]";
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return "{" + entries.map(([key, item]) => JSON.stringify(key) + ":" + canonicalJson(item)).join(",") + "}";
  }
  return JSON.stringify(value) ?? "null";
}

function chain(previous: string, value: unknown): string {
  return createHash(PREFIX.hashAlgorithm)
    .update(previous).update(PREFIX.linkSeparator).update(canonicalJson(value))
    .digest(PREFIX.hashEncoding);
}

/** The semantic, upstream-relevant fields of one part. */
function partForm(part: ContentPart): unknown {
  const replay = "binding" in part ? part.binding?.replay : undefined;
  switch (part.type) {
    case "text": return { type: part.type, text: part.text, replay };
    case "reasoning": return { type: part.type, text: part.text, replay };
    case "image": return { type: part.type, source: part.source, replay };
    case "file": return { type: part.type, source: part.source, name: part.name, replay };
    case "opaque": return { type: part.type, family: part.family, value: part.value, replay };
    case "tool_use":
      return { type: part.type, id: part.id, name: part.name, input: part.input, argumentsText: part.argumentsText, replay };
    case "tool_result":
      return { type: part.type, toolUseId: part.toolUseId, isError: part.isError === true, content: part.content.map(partForm) };
    case "server_tool_result":
      return { type: part.type, family: part.family, id: part.id, name: part.name, input: part.input,
        blockType: part.blockType, content: part.content, errorCode: part.errorCode, replay };
  }
}

function messageForm(message: Message): unknown {
  return { role: message.role, content: message.content.map(partForm) };
}

function toolForm(tool: Tool): unknown {
  return { name: tool.name, description: tool.description, parameters: tool.parameters, strict: tool.strict, raw: tool.raw };
}

/** Digest of the head of the request: system text and tool declarations. */
function headDigest(data: RequestData): string {
  return chain(PREFIX.seed, { system: data.system ?? null, tools: (data.tools ?? []).map(toolForm) });
}

/**
 * Digest of the request prefix in front of message `upTo`: system, tools and
 * `messages[0..upTo)`. Execution calls it on the PROJECTED request of an
 * Anthropic attempt with `upTo = messages.length` and records the result as
 * the new generation's `source.prefixDigest`. Pure and deterministic.
 */
export function prefixDigest(data: RequestData, upTo: number): string {
  return data.messages.slice(0, Math.max(0, upTo)).reduce((digest, message) => chain(digest, messageForm(message)), headDigest(data));
}

/** Owned thinking that binds to its prefix: redacted, or a non-empty signature
 * (an empty signature is legal replay data but not prefix-bound). */
function isPrefixBound(part: ContentPart): boolean {
  const replay = part.type === "reasoning" ? part.binding?.replay : undefined;
  return replay?.kind === "anthropic_redacted" || (replay?.kind === "anthropic_signature" && replay.signature.length > 0);
}

/**
 * Step 4 on the otherwise projected messages: remove owned signed/redacted
 * thinking whose recorded digest differs from (or lacks) the digest of the
 * effective prefix in front of its message, chaining each message as it is
 * sent. With manual thinking the assistant turn whose tool round the request
 * continues keeps its thinking. Counts `degraded.prefix` per removed block.
 */
export function bindThinkingToPrefix(data: RequestData, target: ProjectionTarget, report: ProjectionReport): Message[] {
  if (!target.rules.prefixBound) return data.messages;
  const kept = target.manualThinking ? openToolRoundAssistant(data.messages) : TURNS.none;
  let digest = headDigest(data);
  const out: Message[] = [];
  data.messages.forEach((original, index) => {
    let message = original;
    if (message.role === "assistant" && index !== kept) {
      const here = digest;
      const content = message.content.filter(part => !isPrefixBound(part) || ("binding" in part && part.binding?.source.prefixDigest === here));
      const removed = message.content.length - content.length;
      if (removed > 0) {
        countDegraded(report, PREFIX.reason, removed);
        message = { ...message, content };
      }
    }
    if (message.content.length === 0 && original.content.length > 0) return;
    out.push(message);
    digest = chain(digest, messageForm(message));
  });
  return out;
}
