// Adapted from @earendil-works/pi-ai@1.5.2 dist/api/transform-messages.js
// (skipped error/aborted turns, orphaned tool calls, held system messages), MIT,
// Copyright (c) 2025 Mario Zechner / Copyright (c) 2026 Earendil Inc.; and
// @deepseek-ai/dsh-llm-pi-ai@0.2.2-rc.5 src/prefix-binding.ts (open tool round),
// MIT, Copyright (c) 2026 DeepSeek. Modified for Hydrogen. See THIRD_PARTY_NOTICES.md.
import type { ContentPart, Message, ToolResultPart, ToolUsePart } from "../ir/content";
import type { AssistantOutcome, AssistantSource } from "../ir/producer";
import { isOwned } from "./foreign";
import type { ProjectionReport, ProjectionTarget } from "./types";

/**
 * Turn-level projection steps (ARCH §4.2): step 2 (skip failed generations),
 * step 7 (orphan repair, held system messages, foreign reasoning first) and
 * step 8 (Gemini dummy signature), plus the turn helpers the prefix binding
 * uses. Tool results live in user messages as `tool_result` parts.
 */

/** Data class of this module's fixed values. */
export const TURNS = Object.freeze({
  /** Text of the synthetic result of an orphaned tool call (pi-ai). */
  orphanResultText: "No result provided",
  /** Producer outcomes whose generation is never replayed. */
  skippedOutcomes: Object.freeze(["error", "aborted"] as readonly AssistantOutcome[]),
  /** Google's documented validator-skip thought signature. */
  googleDummySignature: "skip_thought_signature_validator",
  /** Generation id of a dummy-signature binding; it is never sealed or stored. */
  dummyTurn: "",
  /** Not found. */
  none: -1,
});

/** True when the generation ended in error or was aborted. */
function failed(source: AssistantSource | undefined): boolean {
  return source?.outcome !== undefined && TURNS.skippedOutcomes.includes(source.outcome);
}

/** A user message made only of tool results: a continuation, not new input. */
function isResultsOnly(message: Message): boolean {
  return message.role === "user" && message.content.length > 0 && message.content.every(part => part.type === "tool_result");
}

/** A user message carrying real input (anything besides tool results). */
function isRealInput(message: Message): boolean {
  return message.role === "user" && message.content.some(part => part.type !== "tool_result");
}

/**
 * Step 2: remove assistant generations that ended in error or were aborted
 * (whole messages by `source`, single parts by their binding's source), the
 * results of the calls removed with them, and messages left empty.
 */
export function skipFailedTurns(messages: readonly Message[]): Message[] {
  const removedCalls = new Set<string>();
  const kept: Message[] = [];
  for (const message of messages) {
    if (message.role === "assistant") {
      const skipAll = failed(message.source);
      const content = message.content.filter(part => {
        const skip = skipAll || failed("binding" in part ? part.binding?.source : undefined);
        if (skip && part.type === "tool_use") removedCalls.add(part.id);
        return !skip;
      });
      if (content.length > 0 || message.content.length === 0) kept.push({ ...message, content });
      continue;
    }
    const content = message.content.filter(part => part.type !== "tool_result" || !removedCalls.has(part.toolUseId));
    if (content.length > 0 || message.content.length === 0) kept.push({ ...message, content });
  }
  return kept;
}

/** Index of the assistant message whose tool round the request continues with
 * tool results (only results-only user messages after it), or -1. */
export function openToolRoundAssistant(messages: readonly Message[]): number {
  let results = 0;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === "assistant") return results > 0 ? index : TURNS.none;
    if (!isResultsOnly(message)) return TURNS.none;
    results++;
  }
  return TURNS.none;
}

/** First message after the last user message with real input (the active tool loop). */
function activeLoopStart(messages: readonly Message[]): number {
  for (let index = messages.length - 1; index >= 0; index--) {
    if (isRealInput(messages[index])) return index + 1;
  }
  return 0;
}

/** Synthetic error result for an orphaned call. */
function orphanResult(call: ToolUsePart): ToolResultPart {
  return { type: "tool_result", toolUseId: call.id, isError: true, content: [{ type: "text", text: TURNS.orphanResultText }] };
}

/** Foreign message rendered for a reasoning-first target: stable partition. */
function reasoningFirst(message: Message): Message {
  if (message.content.some(isOwned) || !message.content.some(part => part.type === "reasoning")) return message;
  return {
    ...message,
    content: [
      ...message.content.filter(part => part.type === "reasoning"),
      ...message.content.filter(part => part.type !== "reasoning"),
    ],
  };
}

/**
 * Step 7 state machine. Pending calls of the last assistant turn are closed
 * (missing results synthesized) before the next assistant message, before a
 * user message with real input, or at the end. Synthetic results join the
 * turn's last results message, else the interrupting user message (first),
 * else a new user message. System messages seen while calls are pending are
 * held and emitted after the closure. Provider-executed calls (`serverTool`)
 * are resumed by the provider, never answered here.
 */
class TurnRepair {
  readonly out: Message[] = [];
  private pending: ToolUsePart[] = [];
  private answered = new Set<string>();
  private resultsMessage: Message | undefined;
  private readonly held: Message[] = [];

  constructor(private readonly report: ProjectionReport) {}

  assistant(message: Message): void {
    this.close(undefined);
    this.pending = message.content.filter((part): part is ToolUsePart => part.type === "tool_use" && !part.serverTool);
    this.out.push(message);
  }

  user(message: Message): void {
    const copy = { ...message, content: [...message.content] };
    for (const part of copy.content) if (part.type === "tool_result") this.answered.add(part.toolUseId);
    if (isRealInput(copy)) this.close(copy);
    else if (this.pending.length > 0) this.resultsMessage = copy;
    this.out.push(copy);
  }

  system(message: Message): void {
    if (this.pending.length > 0) this.held.push(message);
    else this.out.push(message);
  }

  /** Close the pending turn; `interrupting` is the user message about to be pushed. */
  close(interrupting: Message | undefined): void {
    const missing = this.pending.filter(call => !this.answered.has(call.id)).map(orphanResult);
    this.report.orphansRepaired += missing.length;
    if (missing.length > 0) this.place(missing, interrupting);
    this.pending = [];
    this.answered = new Set();
    this.resultsMessage = undefined;
    this.out.push(...this.held.splice(0));
  }

  private place(results: ContentPart[], interrupting: Message | undefined): void {
    if (this.resultsMessage !== undefined) this.resultsMessage.content.push(...results);
    else if (interrupting !== undefined) interrupting.content.unshift(...results);
    else this.out.push({ role: "user", content: results });
  }
}

/** Step 7: orphan repair, held system messages and, when the target asks for
 * it, reasoning first in foreign assistant messages (owned ones never move). */
export function repairTurns(messages: readonly Message[], target: ProjectionTarget, report: ProjectionReport): Message[] {
  const repair = new TurnRepair(report);
  for (const message of messages) {
    if (message.role === "assistant") repair.assistant(target.rules.foreignReasoningFirst ? reasoningFirst(message) : message);
    else if (message.role === "user") repair.user(message);
    else repair.system(message);
  }
  repair.close(undefined);
  return repair.out;
}

/** True when the call carries a validated owned Gemini signature. */
function hasOwnedSignature(part: ToolUsePart): boolean {
  return isOwned(part) && part.binding?.replay?.kind === "google_signature";
}

/** The call with the dummy signature: an owned call keeps its binding; a
 * foreign one gets a projection-only binding to the target (never sealed). */
function withDummySignature(part: ToolUsePart, target: ProjectionTarget, ordinal: number): ToolUsePart {
  const replay = { kind: "google_signature" as const, thoughtSignature: TURNS.googleDummySignature };
  const binding = part.binding ?? { source: { ...target.producer }, turn: TURNS.dummyTurn, ordinal };
  return { ...part, binding: { ...binding, replay } };
}

/**
 * Step 8: on a Google target whose model needs it and with
 * `policy.googleDummySignature`, the first function call of every model turn
 * in the active tool loop gets the documented skip value when it has no valid
 * owned signature (Gemini requires a signature on the first call of a step).
 */
export function fillDummySignatures(messages: readonly Message[], target: ProjectionTarget, report: ProjectionReport): Message[] {
  if (!target.policy.googleDummySignature || !target.rules.needsDummySignature(target.producer.model)) return [...messages];
  const start = activeLoopStart(messages);
  return messages.map((message, index) => {
    if (index < start || message.role !== "assistant") return message;
    const first = message.content.findIndex(part => part.type === "tool_use");
    const call = message.content[first];
    if (call?.type !== "tool_use" || hasOwnedSignature(call)) return message;
    report.dummySignatures++;
    const content = [...message.content];
    content[first] = withDummySignature(call, target, first);
    return { ...message, content };
  });
}
