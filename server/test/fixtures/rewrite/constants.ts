/**
 * Test data class of the protocol-mode rewrite suites (T1-T8). Every literal
 * the black-box tests share lives here: synthetic keys, token rows, provider
 * rows, models and the RAW provider-private values whose leaks the suites scan
 * for. All secrets are synthetic; nothing here reaches a live provider.
 */
import type { Family } from "../../../src/core/ir/params";

/** Card status of the rewrite (ARCH §11.2) on the integration branch under test. */
export const CARDS = Object.freeze({
  /** Cards merged into feat/dsh-mode-rewrite at the tested commit. */
  IMPLEMENTED: Object.freeze(["C0", "C1", "C2", "C3", "C4", "C5", "C6", "C9", "C10", "C11", "C12"]),
  /** What each not-yet-merged card provides, for the pending tags. */
  PROVIDES: Object.freeze({
    C7: "Responses codec + rules",
    C8: "Google codec + rules",
    C9: "pipeline wiring (restore, project per attempt, stamping)",
    C10: "provider policy / presets / catalog",
    C11: "Google ingress routes",
    C12: "stateful history + migration + backup",
    C13: "removal and closure",
  } as Record<string, string>),
});

/** Client token rows and master keys (ARCH §3, §6.1). Synthetic only. */
export const KEYS = Object.freeze({
  MASTER: Buffer.alloc(32, 0x5a),
  ROTATED_MASTER: Buffer.alloc(32, 0x3c),
  TOKEN_ID: 7,
  KEY_HASH: "synthetic-key-hash-A",
  OTHER_TOKEN_ID: 8,
  OTHER_KEY_HASH: "synthetic-key-hash-B",
  /** Same row id, replaced key (key replacement / row-id recycling). */
  REPLACED_KEY_HASH: "synthetic-key-hash-A-replaced",
});

/** One provider row: id plus base URL; never visible to clients. */
export interface ProviderRow { id: number; baseUrl: string; name: string }

export const PROVIDERS = Object.freeze({
  ANTHROPIC: { id: 101, baseUrl: "https://anthropic-gw.internal.example/v1", name: "secret-anthropic-row" },
  ANTHROPIC_OTHER: { id: 102, baseUrl: "https://second-anthropic.internal.example/v1", name: "secret-anthropic-row-2" },
  CHAT: { id: 201, baseUrl: "https://chat-gw.internal.example/v1", name: "secret-chat-row" },
  CHAT_OTHER: { id: 202, baseUrl: "https://second-chat.internal.example/v1", name: "secret-chat-row-2" },
  RESPONSES: { id: 301, baseUrl: "https://responses-gw.internal.example/v1", name: "secret-responses-row" },
  GOOGLE: { id: 401, baseUrl: "https://google-gw.internal.example/v1beta", name: "secret-google-row" },
} satisfies Record<string, ProviderRow>);

/** Upstream model ids exactly as sent upstream (never shown to clients). */
export const MODELS = Object.freeze({
  ANTHROPIC: "claude-upstream-model-m1",
  ANTHROPIC_OTHER: "claude-upstream-model-m2",
  CHAT: "chat-upstream-model-c1",
  CHAT_OTHER: "chat-upstream-model-c2",
  RESPONSES: "responses-upstream-model-r1",
  GOOGLE: "gemini-3-pro-upstream",
  GOOGLE_25: "gemini-2.5-pro",
});

/** The Model Service name clients address and see echoed. */
export const SERVICE = Object.freeze({ NAME: "svc-public", ALIAS: "svc-public-alias" });

/** Raw provider-private values. They may appear in captured UPSTREAM bodies of
 * the exact owner only; a client body containing any of them is a leak. */
export const RAW = Object.freeze({
  ANTHROPIC_SIG_1: "RAWSIGANTHROPICaaaa1111",
  ANTHROPIC_SIG_1B: "RAWSIGANTHROPICbbbb2222",
  ANTHROPIC_SIG_1C: "RAWSIGANTHROPICcccc2233",
  ANTHROPIC_REDACTED: "RAWREDACTEDANTHROPICcccc3333",
  ANTHROPIC_TOOL_1: "toolu_RAWNATIVE01",
  ANTHROPIC_TOOL_2: "toolu_RAWNATIVE02",
  CHAT_ENCRYPTED: "RAWCHATENCRYPTEDdddd4444",
  CHAT_DETAIL_SIG: "RAWCHATDETAILSIGeeee5555",
  CHAT_TOOL_1: "call_RAWNATIVE01",
  CHAT_TOOL_2: "call_RAWNATIVE02",
  RESPONSES_ENCRYPTED: "RAWRESPONSESENCffff6666",
  RESPONSES_RS: "rs_RAWNATIVE01",
  RESPONSES_MSG: "msg_RAWNATIVE01",
  RESPONSES_RS_2: "rs_RAWNATIVE02",
  RESPONSES_ENCRYPTED_2: "RAWRESPONSESENCgggg7777",
  RESPONSES_MSG_2: "msg_RAWNATIVE02",
  RESPONSES_FC_1: "fc_RAWNATIVE01",
  RESPONSES_FC_2: "fc_RAWNATIVE02",
  RESPONSES_CALL_1: "call_RAWRESPCALL01",
  RESPONSES_CALL_2: "call_RAWRESPCALL02",
  /** Gemini signatures must be valid padded base64 (ARCH §4.2 step 3). */
  GOOGLE_SIG_THOUGHT: "R09PR0xFVEhPVUdIVFNJRzE=",
  GOOGLE_SIG_TEXT: "R09PR0xFVEVYVFNJRzI=",
  GOOGLE_SIG_TEXT_B: "R09PR0xFVEVYVFNJR0JC",
  GOOGLE_SIG_CALL: "R09PR0xFQ0FMTFNJRzM=",
  GOOGLE_CALL_1: "gcall_RAWNATIVE01",
  GOOGLE_CALL_2: "gcall_RAWNATIVE02",
  /** Raw upstream response ids (never shown to clients). */
  RESPONSE_ID: "resp_RAWUPSTREAMID",
});

/** Readable conversation content shared by every path. */
export const TEXT = Object.freeze({
  SYSTEM: "You are a careful assistant.",
  PROMPT: "What is the weather in Zürich and Kyoto?",
  THINKING_1: "Plan: look up both cities ☕ in parallel.",
  THINKING_REPEAT: "Check units.",
  ANSWER_1: "Calling the weather tool for café ☕ 天気.",
  THINKING_2: "Both results arrived.",
  ANSWER_2: "Zürich 12°C, Kyoto 18°C.",
  FOLLOW_UP: "Thanks!",
  ANSWER_3: "You are welcome.",
  TOOL_RESULT_1: "12C",
  TOOL_RESULT_2: "18C",
  ORPHAN_RESULT: "No result provided",
  GOOGLE_DUMMY_SIGNATURE: "skip_thought_signature_validator",
});

/** The single client tool of every path. */
export const TOOL = Object.freeze({
  NAME: "get_weather",
  DESCRIPTION: "Weather for a city",
  PARAMETERS: Object.freeze({ type: "object", properties: { city: { type: "string" } }, required: ["city"] }),
  ARGS_1: Object.freeze({ city: "Zürich" }),
  ARGS_2: Object.freeze({ city: "Kyoto" }),
  /** Raw argument spelling an upstream emitted (spacing is significant). */
  ARGS_TEXT_1: '{"city": "Zürich"}',
  ARGS_TEXT_2: '{"city":"Kyoto"}',
});

/** Wire markers of the envelope (ARCH §6.1, §11.4) used by leak scans. */
export const MARKERS = Object.freeze({
  MAGIC: "HYr2",
  ID_PREFIX: "hy2_",
  CHAT_DETAIL_FORMAT: "hydrogen-v2",
  CHAT_DETAIL_TYPE: "reasoning.encrypted",
  LEGACY_REASONING_PREFIX: "hydrogen-reasoning-v1:",
  LEGACY_REDACTED_PREFIX: "hydrogen-redacted-thinking-v1:",
  /** Encoded bytes of one carrier value (ARCH §6.5). */
  MAX_CARRIER_BYTES: 65536,
  /** Plaintext bytes that exactly fill MAX_CARRIER_BYTES (ARCH §6.5). */
  MAX_FRAME_PLAINTEXT: 49119,
  FRAME_OVERHEAD: 33,
  KEY_VERSION: 1,
  HEADER_BYTES: 5,
  IV_BYTES: 12,
  TAG_BYTES: 16,
  MAX_PUBLIC_ID_CHARS: 40,
});

/** Tool-id limits per target protocol (ARCH §5, §12.1). */
export const ID_LIMITS = Object.freeze({
  anthropic: 64, openai_completion: 40, google_generative_ai: 64,
} as Partial<Record<Family, number>>);

/** Short protocol letters of the T8 matrix (ARCH §12.2). */
export const LETTER: Readonly<Record<Family, string>> = Object.freeze({
  anthropic: "M", openai_completion: "C", openai_responses: "R", google_generative_ai: "G",
});

/** The card that implements each protocol's codec and rules. */
export const CODEC_CARD: Readonly<Record<Family, string>> = Object.freeze({
  anthropic: "C5", openai_completion: "C6", openai_responses: "C7", google_generative_ai: "C8",
});

/** Module (under src/core/context/protocols) holding each protocol's rules. */
export const RULES_MODULE: Readonly<Record<Family, string>> = Object.freeze({
  anthropic: "anthropic", openai_completion: "completion", openai_responses: "responses", google_generative_ai: "google",
});
