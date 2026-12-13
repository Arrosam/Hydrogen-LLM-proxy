import { expectedReplacementId } from "./frames";

/**
 * Client request bodies for the three 2.3.x client protocols (ARCH §11.4).
 *
 *  - raw(): an old-style 2.3.x echo with NO envelopes (raw provider signatures,
 *    native ids, plain reasoning, a v1 Chat envelope). T0-1 golden input.
 *  - echo(e): the same conversation echoed from a REWRITE response, with the
 *    envelope value `e` in every slot the ARCH §11.4 table lists, including
 *    companion carriers (§6.2) and reserved `hy2_` ids.
 *  - stripped(): what ARCH §11.4 says echo(e) must become before parsing. It is
 *    the oracle: the strip result and the upstream body must equal what this
 *    body produces. Amended 2026-12-13 (fix/c0-thinking-signature): a thinking
 *    block or reasoning item whose signature/encrypted_content is an envelope
 *    is removed whole, readable text included (unsigned thinking is invalid on
 *    first-party Anthropic).
 *  - degraded(): what the REWRITE must make of echo(e) when e does not verify
 *    (ARCH revision 3, 6.4 step 1-2, 9.3, O4): carrier syntax, reserved ids and
 *    private values are removed, but readable reasoning is not: it stays as
 *    plain, unsigned reasoning and then follows the target's D1 policy like any
 *    foreign thinking. It equals stripped() plus the readable reasoning blocks
 *    without their signature / encrypted_content / item id.
 */
export type Family = "anthropic" | "openai_completion" | "openai_responses";
export const FAMILIES: readonly Family[] = Object.freeze(["anthropic", "openai_completion", "openai_responses"]);

export const TEXT = Object.freeze({
  QUESTION: "What is the weather in Paris?",
  THOUGHT: "Let me check the weather.",
  ANSWER: "Checking now.",
  FOLLOW_UP: "Thanks, and tomorrow?",
  TOOL: "get_weather",
  RESULT_1: "20C",
  RESULT_2: "18C",
  RAW_SIGNATURE: "EqQBCkgIBRABGAIiQPb4RawProviderSignatureForOldStyleClientAAAA",
  RAW_REDACTED: "EmwKRawRedactedThinkingProviderBytesForOldStyleClientAAAA",
  RAW_ENCRYPTED: "gAAAAABnRawOpenAIEncryptedReasoningForOldStyleClientAAAA",
  OTHER_DETAIL_FORMAT: "openrouter-encrypted",
  CHAT_DETAIL_TYPE: "reasoning.encrypted",
  NON_ENVELOPE_DETAIL_DATA: "opaque-non-envelope-detail",
  MAX_TOKENS: 1024,
  THINKING_BUDGET: 512,
});

export const IDS = Object.freeze({
  RESERVED_1: "hy2_t0call1",
  RESERVED_2: "hy2_t0call2",
  RAW_ANTHROPIC_1: "toolu_01RawCallOne",
  RAW_ANTHROPIC_2: "toolu_01RawCallTwo",
  RAW_CHAT_1: "call_raw_1",
  RAW_CHAT_2: "call_raw_2",
  CALL_1: "call_1",
  CALL_2: "call_2",
  RESERVED_MESSAGE: "msg_hy2_m1",
  RESERVED_FUNCTION: "fc_hy2_f1",
  RESERVED_BARE: "hy2_f2",
  RAW_MESSAGE: "msg_raw_1",
  RAW_FUNCTION: "fc_raw_1",
  RAW_FUNCTION_2: "fc_raw_2",
});

const ARGS_1 = { city: "Paris" };
const ARGS_2 = { city: "Lyon" };
type Body = Record<string, unknown>;
type Variant = { kind: "raw" } | { kind: "echo"; e: string } | { kind: "stripped" } | { kind: "degraded" };
const isEcho = (v: Variant): v is { kind: "echo"; e: string } => v.kind === "echo";
/** `item` except in the stripped variant (an envelope-signed block the strip removes whole). */
const signed = <T>(v: Variant, item: T): T[] => (v.kind === "stripped" ? [] : [item]);
/** `item` only in the echo variant (a carrier the strip must remove). */
const carrier = <T>(v: Variant, item: (e: string) => T): T[] => (isEcho(v) ? [item(v.e)] : []);
const toolIds = (v: Variant, raw: readonly [string, string]): [string, string] =>
  v.kind === "raw" ? [raw[0], raw[1]]
    : v.kind === "echo" ? [IDS.RESERVED_1, IDS.RESERVED_2]
      : [expectedReplacementId(IDS.RESERVED_1), expectedReplacementId(IDS.RESERVED_2)];

function anthropic(v: Variant): Body {
  const [id1, id2] = toolIds(v, [IDS.RAW_ANTHROPIC_1, IDS.RAW_ANTHROPIC_2]);
  const signature = v.kind === "raw" ? TEXT.RAW_SIGNATURE : isEcho(v) ? v.e : "";
  const companion = carrier(v, (e) => ({ type: "thinking", thinking: "", signature: e }));
  const thinking = v.kind === "degraded" ? { type: "thinking", thinking: TEXT.THOUGHT } : { type: "thinking", thinking: TEXT.THOUGHT, signature };
  return {
    max_tokens: TEXT.MAX_TOKENS,
    thinking: { type: "enabled", budget_tokens: TEXT.THINKING_BUDGET },
    messages: [
      { role: "user", content: TEXT.QUESTION },
      { role: "assistant", content: [
        ...signed(v, thinking),
        ...(v.kind === "raw" ? [{ type: "redacted_thinking", data: TEXT.RAW_REDACTED }] : carrier(v, (e) => ({ type: "redacted_thinking", data: e }))),
        { type: "text", text: TEXT.ANSWER },
        ...companion,
        { type: "tool_use", id: id1, name: TEXT.TOOL, input: ARGS_1 },
        { type: "tool_use", id: id2, name: TEXT.TOOL, input: ARGS_2 },
        ...companion,
      ] },
      { role: "user", content: [
        { type: "tool_result", tool_use_id: id1, content: TEXT.RESULT_1 },
        { type: "tool_result", tool_use_id: id2, content: TEXT.RESULT_2 },
      ] },
    ],
  };
}

const detail = (data: string, index: number, format?: string) => ({ type: TEXT.CHAT_DETAIL_TYPE, data, index, ...(format ? { format } : {}) });

function chat(v: Variant): Body {
  const [id1, id2] = toolIds(v, [IDS.RAW_CHAT_1, IDS.RAW_CHAT_2]);
  const plain = { type: "reasoning.text", text: TEXT.THOUGHT, index: 1 };
  const details = v.kind === "raw"
    ? [detail(TEXT.RAW_ENCRYPTED, 0, TEXT.OTHER_DETAIL_FORMAT), plain]
    : [
      ...carrier(v, (e) => detail(e, 0, "hydrogen-v2")),
      plain,
      // format alone marks a carrier; data alone marks a carrier.
      ...carrier(v, () => detail(TEXT.NON_ENVELOPE_DETAIL_DATA, 2, "hydrogen-v2")),
      ...carrier(v, (e) => detail(e, 3, TEXT.OTHER_DETAIL_FORMAT)),
      ...carrier(v, (e) => detail(e, 4)),
    ];
  const call = (id: string, args: object) => ({ id, type: "function", function: { name: TEXT.TOOL, arguments: JSON.stringify(args) } });
  const onlyCarriers = carrier(v, (e) => [detail(e, 0, "hydrogen-v2")]);
  return {
    messages: [
      { role: "user", content: TEXT.QUESTION },
      { role: "assistant", content: TEXT.ANSWER, reasoning_details: details, tool_calls: [call(id1, ARGS_1), call(id2, ARGS_2)] },
      { role: "tool", tool_call_id: id1, content: TEXT.RESULT_1 },
      { role: "tool", tool_call_id: id2, content: TEXT.RESULT_2 },
      // A tool-only/closure assistant whose details are ALL carriers: the array goes.
      { role: "assistant", content: TEXT.ANSWER, ...(onlyCarriers.length ? { reasoning_details: onlyCarriers[0] } : {}) },
      { role: "user", content: TEXT.FOLLOW_UP },
    ],
  };
}

function responses(v: Variant): Body {
  const reasoning = (id: string, readable: boolean, inContent = false) => {
    const text = readable ? [{ [inContent ? "content" : "summary"]: [{ type: inContent ? "reasoning_text" : "summary_text", text: TEXT.THOUGHT }] }] : [];
    return { type: "reasoning", ...(v.kind === "degraded" ? {} : { id }), summary: [], ...Object.assign({}, ...text), ...(v.kind === "raw" ? { encrypted_content: TEXT.RAW_ENCRYPTED } : isEcho(v) ? { encrypted_content: v.e } : {}) };
  };
  const companion = (id: string) => (isEcho(v) ? [reasoning(id, false)] : []);
  const id = (raw: string, reserved: string) => (v.kind === "raw" ? { id: raw } : isEcho(v) ? { id: reserved } : {});
  const fc = (callId: string, args: object, ids: object) => ({ type: "function_call", ...ids, call_id: callId, name: TEXT.TOOL, arguments: JSON.stringify(args) });
  return {
    input: [
      { role: "user", content: TEXT.QUESTION },
      ...signed(v, reasoning("rs_1", true)),
      ...companion("rs_2"),
      ...signed(v, reasoning("rs_3", true, true)),
      { type: "message", ...id(IDS.RAW_MESSAGE, IDS.RESERVED_MESSAGE), role: "assistant", content: [{ type: "output_text", text: TEXT.ANSWER }] },
      ...companion("rs_4"),
      fc(IDS.CALL_1, ARGS_1, id(IDS.RAW_FUNCTION, IDS.RESERVED_FUNCTION)),
      fc(IDS.CALL_2, ARGS_2, id(IDS.RAW_FUNCTION_2, IDS.RESERVED_BARE)),
      ...companion("rs_5"),
      { type: "function_call_output", call_id: IDS.CALL_1, output: TEXT.RESULT_1 },
      { type: "function_call_output", call_id: IDS.CALL_2, output: TEXT.RESULT_2 },
    ],
  };
}

const BUILDERS: Readonly<Record<Family, (v: Variant) => Body>> = Object.freeze({ anthropic, openai_completion: chat, openai_responses: responses });

export const raw = (f: Family): Body => BUILDERS[f]({ kind: "raw" });
export const echo = (f: Family, e: string): Body => BUILDERS[f]({ kind: "echo", e });
export const stripped = (f: Family): Body => BUILDERS[f]({ kind: "stripped" });
export const degraded = (f: Family): Body => BUILDERS[f]({ kind: "degraded" });
export { ARGS_1, ARGS_2 };
