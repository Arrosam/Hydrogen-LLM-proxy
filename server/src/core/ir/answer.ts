import type { ContentPart, StopReason } from "./content";
import type { StreamEvent } from "./stream";
import type { Usage } from "./usage";
import { isAnthropicPrewarm } from "../format/anthropicVersion";

function missingAnswer(hasAnswer: boolean, hasThinking: boolean, stop: StopReason): string | undefined {
  if (hasAnswer || stop === "content_filter") return undefined;
  if (stop === "length") return "upstream exhausted the output token limit before producing an answer or tool call";
  return hasThinking
    ? "upstream returned thinking but no answer or tool call"
    : "upstream returned no answer or tool call";
}

/** Native blocks and local/client calls are actionable; thinking alone is not. */
function contentHasAnswer(part: ContentPart): boolean {
  return part.type === "tool_use" || part.type === "server_tool_result" ||
    part.type === "opaque" && part.required === true || part.type === "text" && part.text.trim().length > 0;
}

/** A tool-only response is actionable. Thinking alone is not a final answer. */
export function missingAnswerReason(content: ContentPart[], stop: StopReason): string | undefined {
  return missingAnswer(
    content.some(contentHasAnswer),
    content.some(p => p.type === "reasoning"), stop,
  );
}

/** The single blank-answer rule with its one documented exception: a prewarm is
 * answered with empty `content`, `stop_reason: "max_tokens"` (canonical
 * "length") and zero billed output tokens. Anything else is judged normally. */
export function missingAnswerFor(
  request: Parameters<typeof isAnthropicPrewarm>[0],
  reply: { content: ContentPart[]; stopReason: StopReason; usage: Usage },
): string | undefined {
  const prewarmed = isAnthropicPrewarm(request) && reply.content.length === 0 && reply.stopReason === "length" && reply.usage.completionTokens === 0;
  return prewarmed ? undefined : missingAnswerReason(reply.content, reply.stopReason);
}

/** Validate after client shaping, preserving every upstream usage counter. */
export async function* requireAnswer(events: AsyncGenerator<StreamEvent>): AsyncGenerator<StreamEvent> {
  let hasAnswer = false;
  let hasThinking = false;
  for await (const ev of events) {
    const part = ev.type === "content_part" || ev.type === "text_start" ? ev.part : undefined;
    if (part && contentHasAnswer(part) || ev.type === "tool_start" || ev.type === "server_tool_start" || ev.type === "server_tool_result" || ev.type === "text_delta" && ev.text.trim()) hasAnswer = true;
    if (part?.type === "reasoning" || ev.type === "reasoning_start" || ev.type === "reasoning_delta" || ev.type === "reasoning_stop") hasThinking = true;
    if (ev.type === "finish" && !ev.incomplete && !ev.error) {
      const error = missingAnswer(hasAnswer, hasThinking, ev.stopReason);
      yield error ? { ...ev, error } : ev;
    } else yield ev;
  }
}
