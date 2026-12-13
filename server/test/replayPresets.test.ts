/**
 * T6 — D1 foreign-thinking presets (ARCH §0.1 D1, §0.2, §4.4, §9.2, AC 10).
 *
 * The pure helpers frozen by C1 run now (decision table + BVA on the host);
 * the one-time migration, the admin API and the UI need card C10.
 */
import { describe, expect } from "vitest";
import {
  DEFAULT_REPLAY_POLICY, FOREIGN_THINKING_DROP_HOSTS, presetReplayPolicy, resolveReplayPolicy, type ReplayPolicy,
} from "../src/core/context/policy";
import { cardIt, cardTodo } from "./fixtures/rewrite/pending";

const DROP = Object.freeze({ foreignThinking: "drop" });
const GATEWAY = "https://llm-gateway.example.net/v1";

/** [case, urls, preset is drop] — decision table over host match per URL list. */
const PRESET_TABLE: ReadonlyArray<[string, string[], boolean]> = [
  ["base URL on api.anthropic.com", ["https://api.anthropic.com/v1"], true],
  ["base URL on api.openai.com", ["https://api.openai.com/v1"], true],
  ["preset host only on an alternate endpoint", [GATEWAY, "https://api.openai.com/v1"], true],
  ["upper-case host API.Anthropic.com", ["https://API.Anthropic.com/v1"], true],
  ["explicit :443 port", ["https://api.anthropic.com:443/v1"], true],
  ["http scheme, same host", ["http://api.openai.com/v1"], true],
  ["host with credentials in the URL is still matched on host only", ["https://user:pass@api.openai.com/v1"], true],
  ["look-alike suffix api.anthropic.com.example.net", ["https://api.anthropic.com.example.net/v1"], false],
  ["subdomain eu.api.openai.com", ["https://eu.api.openai.com/v1"], false],
  ["parent domain openai.com", ["https://openai.com/v1"], false],
  ["gateway with api.openai.com in its path", ["https://gw.example.net/api.openai.com/v1"], false],
  ["gateway with api.anthropic.com in its query", ["https://gw.example.net/v1?upstream=api.anthropic.com"], false],
  ["unparsable URL without scheme", ["api.openai.com/v1"], false],
  ["empty list", [], false],
  ["other vendor", ["https://generativelanguage.googleapis.com/v1beta"], false],
];

describe("T6 presetReplayPolicy decision table and host BVA (D1, §0.2)", () => {
  for (const [name, urls, drop] of PRESET_TABLE) {
    cardIt(["C1"], `${name} -> ${drop ? "drop" : "no preset (carry)"}`, () => {
      expect(presetReplayPolicy(urls)).toEqual(drop ? DROP : {});
    });
  }

  cardIt(["C1"], "the preset hosts are exactly api.anthropic.com and api.openai.com", () => {
    expect([...FOREIGN_THINKING_DROP_HOSTS].sort()).toEqual(["api.anthropic.com", "api.openai.com"]);
  });

  cardIt(["C1"], "each call returns a fresh object", () => {
    const first = presetReplayPolicy(["https://api.openai.com/v1"]) as Record<string, unknown>;
    first.foreignThinking = "carry";
    expect(presetReplayPolicy(["https://api.openai.com/v1"])).toEqual(DROP);
  });
});

describe("T6 resolveReplayPolicy (§4.4)", () => {
  const CASES: ReadonlyArray<[string, Partial<ReplayPolicy> | null, ReplayPolicy]> = [
    ["null -> defaults (carry)", null, { ...DEFAULT_REPLAY_POLICY }],
    ["drop preset", { foreignThinking: "drop" }, { ...DEFAULT_REPLAY_POLICY, foreignThinking: "drop" }],
    ["manual carry on a preset host wins", { foreignThinking: "carry" }, { ...DEFAULT_REPLAY_POLICY, foreignThinking: "carry" }],
    ["chat field and google flag", { chatReasoningField: "reasoning", googleDummySignature: false }, { ...DEFAULT_REPLAY_POLICY, chatReasoningField: "reasoning", googleDummySignature: false }],
    ["undefined values keep defaults", { foreignThinking: undefined }, { ...DEFAULT_REPLAY_POLICY }],
  ];
  for (const [name, stored, expected] of CASES) {
    cardIt(["C1"], name, () => expect(resolveReplayPolicy(stored)).toEqual(expected));
  }

  cardIt(["C1"], "defaults are carry / reasoning_content / dummy signature on, and frozen", () => {
    expect(DEFAULT_REPLAY_POLICY).toEqual({ foreignThinking: "carry", chatReasoningField: "reasoning_content", googleDummySignature: true });
    expect(Object.isFrozen(DEFAULT_REPLAY_POLICY)).toBe(true);
  });

  cardIt(["C1"], "keys outside ReplayPolicy are ignored (no provider-level matching switch can be smuggled in, D2)", () => {
    const resolved = resolveReplayPolicy({ foreignThinking: "drop", matchProvider: true } as unknown as Partial<ReplayPolicy>);
    expect(Object.keys(resolved).sort()).toEqual(["chatReasoningField", "foreignThinking", "googleDummySignature"]);
  });

  cardIt(["C1"], "returns a fresh object", () => {
    const a = resolveReplayPolicy(null);
    a.foreignThinking = "drop";
    expect(resolveReplayPolicy(null).foreignThinking).toBe("carry");
  });
});

describe("T6 one-time preset migration (§9.2, needs C10)", () => {
  cardTodo(["C10"], "seeded providers: every row (all types, enabled or not) whose base URL or any alternate endpoint is on a preset host and has null replay_policy gets {foreignThinking:drop}");
  cardTodo(["C10"], "rows with a non-null replay_policy are untouched; non-preset rows stay null (= carry)");
  cardTodo(["C10"], "one info log 'replay preset applied' per changed provider with id, name, matched host and foreignThinking drop; no URL path, query or credential; then one summary line");
  cardTodo(["C10"], "second startup changes nothing (settings data.replay_presets_version = 1 marker)");
  cardTodo(["C10"], "a manual change after the migration is never overwritten on restart");
});

describe("T6 admin API and client surfaces (§4.4, needs C10)", () => {
  cardTodo(["C10"], "POST a provider on a preset host without replayPolicy stores drop; on another host stores nothing (carry)");
  cardTodo(["C10"], "POST with explicit replayPolicy.foreignThinking carry on a preset host stores carry (explicit wins)");
  cardTodo(["C10"], "PATCH to carry persists and survives restart; PATCH validation rejects unknown values (zod)");
  cardTodo(["C10"], "editing the base URL to a preset host never re-applies the preset");
  cardTodo(["C10"], "replayPolicy never appears on client-facing endpoints (model lists, capabilities, error bodies)");
  cardTodo(["C10"], "catalog ResolvedTarget.policy = resolveReplayPolicy(provider.replay_policy); producer key from producerKey(id, baseUrl)");
});
