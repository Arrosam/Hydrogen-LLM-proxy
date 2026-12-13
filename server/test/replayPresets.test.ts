/**
 * T6 — D1 foreign-thinking presets (ARCH §0.1 D1, §0.2, §4.4, §9.2, AC 10).
 *
 * The pure helpers frozen by C1 run now (decision table + BVA on the host);
 * the one-time migration, the admin API and the UI need card C10.
 */
import { afterAll, beforeAll, describe, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { openDatabase, type OpenedDatabase } from "../src/db";
import { ProviderRepo } from "../src/persistence/providerRepo";
import { applyReplayPresets, REPLAY_PRESETS_MIGRATION } from "../src/persistence/migrations/replayPresets";
import {
  DEFAULT_REPLAY_POLICY, FOREIGN_THINKING_DROP_HOSTS, presetReplayPolicy, resolveReplayPolicy, type ReplayPolicy,
} from "../src/core/context/policy";
import { cardIt } from "./fixtures/rewrite/pending";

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

/** Data class of the C10 cases: synthetic secrets and hosts only. */
const T6 = Object.freeze({
  MASTER: Buffer.alloc(32, 0x6d),
  TMP_PREFIX: "hydrogen-t6-",
  ADMIN_PASSWORD: "t6-synthetic-admin-password",
  SESSION_SECRET: "t6-synthetic-session-secret-0123456789",
  API_KEY: "t6-synthetic-provider-key",
  URL_SECRET: "T6URLSECRETQUERY",
  URL_PASSWORD: "t6pw",
  ANTHROPIC: "https://api.anthropic.com/v1",
  OPENAI: "https://api.openai.com/v1",
  GOOGLE: "https://generativelanguage.googleapis.com/v1beta",
  PROVIDERS_URL: "/admin/api/providers",
  LOGIN_URL: "/admin/api/login",
  SESSION_COOKIE: "hydrogen_session",
  /** Words that would reveal the policy on a client surface (ARCH 4.4 "Never"). */
  POLICY_WORDS: Object.freeze(["replayPolicy", "replay_policy", "foreignThinking"]),
});
const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), T6.TMP_PREFIX));
const removeTemp = (dir: string) => { if (path.basename(dir).startsWith(T6.TMP_PREFIX)) fs.rmSync(dir, { recursive: true, force: true }); };

/** A migration log that records every line. */
function recordingLog() {
  const lines: Array<{ fields: Record<string, unknown>; message: string }> = [];
  return { lines, info: (fields: Record<string, unknown>, message: string) => { lines.push({ fields, message }); } };
}

/** A temporary database with provider rows, migrated except for the presets. */
function seeded() {
  const dir = tempDir();
  const db: OpenedDatabase = openDatabase(dir);
  const repo = new ProviderRepo(db.db, T6.MASTER);
  const create = (name: string, type: string, baseUrl: string, extra: Record<string, unknown> = {}) =>
    repo.create({ name, type, baseUrl, apiKey: T6.API_KEY, ...extra } as Parameters<ProviderRepo["create"]>[0]);
  const rows = {
    anthropicBase: create("anthropic-official", "anthropic", T6.ANTHROPIC),
    openaiDisabled: create("openai-disabled", "openai_responses", `https://user:${T6.URL_PASSWORD}@api.openai.com/v1?token=${T6.URL_SECRET}`, { enabled: false }),
    altOnly: create("gateway-with-official-alt", "openai_completion", GATEWAY, { altEndpoints: [{ type: "anthropic", baseUrl: T6.ANTHROPIC }] }),
    googleOther: create("google", "google_generative_ai", T6.GOOGLE),
    gateway: create("gateway", "anthropic", GATEWAY),
    manualCarry: create("official-manual-carry", "anthropic", T6.ANTHROPIC, { replayPolicy: { foreignThinking: "carry" } }),
    manualField: create("official-manual-field", "openai_completion", T6.OPENAI, { replayPolicy: { chatReasoningField: "reasoning" } }),
  };
  const policy = (row: { id: number }) => repo.get(row.id)!.replayPolicy ?? null;
  return { db, repo, rows, policy, close: () => { db.sqlite.close(); removeTemp(dir); } };
}

describe("T6 one-time preset migration (§9.2)", () => {
  cardIt(["C10"], "seeded providers: every row (all types, enabled or not) whose base URL or any alternate endpoint is on a preset host and has null replay_policy gets {foreignThinking:drop}", () => {
    const s = seeded();
    try {
      applyReplayPresets(s.db.db, recordingLog());
      for (const row of [s.rows.anthropicBase, s.rows.openaiDisabled, s.rows.altOnly]) expect(s.policy(row)).toEqual(DROP);
    } finally { s.close(); }
  });

  cardIt(["C10"], "rows with a non-null replay_policy are untouched; non-preset rows stay null (= carry)", () => {
    const s = seeded();
    try {
      applyReplayPresets(s.db.db, recordingLog());
      expect(s.policy(s.rows.manualCarry)).toEqual({ foreignThinking: "carry" });
      expect(s.policy(s.rows.manualField)).toEqual({ chatReasoningField: "reasoning" });
      for (const row of [s.rows.googleOther, s.rows.gateway]) expect(s.policy(row)).toBeNull();
      expect(resolveReplayPolicy(s.policy(s.rows.gateway)).foreignThinking).toBe("carry");
    } finally { s.close(); }
  });

  cardIt(["C10"], "one info log 'replay preset applied' per changed provider with id, name, matched host and foreignThinking drop; no URL path, query or credential; then one summary line", () => {
    const s = seeded();
    try {
      const log = recordingLog();
      applyReplayPresets(s.db.db, log);
      const applied = log.lines.filter(l => l.message === REPLAY_PRESETS_MIGRATION.APPLIED_MESSAGE);
      expect(applied.map(l => l.fields)).toEqual([
        { providerId: s.rows.anthropicBase.id, providerName: s.rows.anthropicBase.name, host: "api.anthropic.com", foreignThinking: "drop" },
        { providerId: s.rows.openaiDisabled.id, providerName: s.rows.openaiDisabled.name, host: "api.openai.com", foreignThinking: "drop" },
        { providerId: s.rows.altOnly.id, providerName: s.rows.altOnly.name, host: "api.anthropic.com", foreignThinking: "drop" },
      ]);
      expect(log.lines.at(-1)).toEqual({ fields: { evaluated: 7, applied: 3, unchanged: 4 }, message: REPLAY_PRESETS_MIGRATION.SUMMARY_MESSAGE });
      expect(log.lines).toHaveLength(applied.length + 1);
      const text = JSON.stringify(log.lines);
      for (const secret of ["/v1", T6.URL_SECRET, T6.URL_PASSWORD, T6.API_KEY, "https://"]) expect(text).not.toContain(secret);
    } finally { s.close(); }
  });

  cardIt(["C10"], "second startup changes nothing (settings data.replay_presets_version = 1 marker)", () => {
    const s = seeded();
    try {
      applyReplayPresets(s.db.db, recordingLog());
      const marker = s.db.sqlite.prepare("select value from settings where key = ?").get(REPLAY_PRESETS_MIGRATION.MARKER_KEY) as { value: string };
      expect(marker.value).toBe(REPLAY_PRESETS_MIGRATION.MARKER_VALUE);
      const before = s.repo.list().map(p => [p.id, p.replayPolicy]);
      // A preset-host row created after the marker is the creation path's business, not the migration's.
      const late = s.repo.create({ name: "late-official", type: "anthropic", baseUrl: T6.ANTHROPIC } as Parameters<ProviderRepo["create"]>[0]);
      const log = recordingLog();
      expect(applyReplayPresets(s.db.db, log)).toEqual({ evaluated: 0, applied: 0, unchanged: 0 });
      expect(log.lines).toEqual([]);
      expect(s.repo.list().filter(p => p.id !== late.id).map(p => [p.id, p.replayPolicy])).toEqual(before);
      expect(s.policy(late)).toBeNull();
    } finally { s.close(); }
  });
});

/** The real app over a persistent temporary data dir, restartable (ARCH 9.2 "at startup"). */
class AppUnderTest {
  app!: FastifyInstance;
  c: any;
  cookie = "";
  constructor(readonly dir = tempDir()) {}

  async start(): Promise<this> {
    Object.assign(process.env, { NODE_ENV: "test", DATA_DIR: this.dir, ADMIN_PASSWORD: T6.ADMIN_PASSWORD, SESSION_SECRET: T6.SESSION_SECRET });
    const { boot } = await import("../src/composition/container");
    const { buildApp } = await import("../src/app");
    this.c = await boot();
    this.app = await buildApp(this.c);
    const login = await this.app.inject({ method: "POST", url: T6.LOGIN_URL, payload: { username: "admin", password: T6.ADMIN_PASSWORD } });
    const session = login.cookies.find(cookie => cookie.name === T6.SESSION_COOKIE)!;
    this.cookie = session.name + "=" + session.value;
    return this;
  }

  async stop(): Promise<void> { await this.app.close(); this.c.sqlite.close(); }
  async restart(): Promise<this> { await this.stop(); return this.start(); }

  admin(method: "POST" | "PATCH", url: string, payload: unknown) {
    return this.app.inject({ method, url, headers: { cookie: this.cookie }, payload: payload as never });
  }

  patch(id: number, payload: unknown) { return this.admin("PATCH", T6.PROVIDERS_URL + "/" + id, payload); }

  async createProvider(body: Record<string, unknown>) {
    const r = await this.admin("POST", T6.PROVIDERS_URL, { apiKey: T6.API_KEY, ...body });
    expect(r.statusCode, r.payload).toBe(201);
    return r.json().provider as { id: number; replayPolicy: Partial<ReplayPolicy> | null };
  }

  stored(id: number): Partial<ReplayPolicy> | null { return this.c.providers.get(id)?.replayPolicy ?? null; }
}

describe("T6 one-time preset migration across real restarts (§9.2)", () => {
  cardIt(["C10"], "a manual change after the migration is never overwritten on restart", async () => {
    const t = await new AppUnderTest().start();
    try {
      // An official-host row from before the upgrade: no policy, no marker yet.
      const id = t.c.providers.create({ name: "restart-official", type: "anthropic", baseUrl: T6.ANTHROPIC }).id;
      t.c.sqlite.prepare("delete from settings where key = ?").run(REPLAY_PRESETS_MIGRATION.MARKER_KEY);
      await t.restart();
      expect(t.stored(id)).toEqual(DROP);
      const patched = await t.patch(id, { replayPolicy: { foreignThinking: "carry" } });
      expect(patched.statusCode, patched.payload).toBe(200);
      await t.restart();
      await t.restart();
      expect(t.stored(id)).toEqual({ foreignThinking: "carry" });
    } finally { await t.stop(); removeTemp(t.dir); }
  });
});

describe("T6 admin API and client surfaces (§4.4)", () => {
  let t: AppUnderTest;
  beforeAll(async () => { t = await new AppUnderTest().start(); });
  afterAll(async () => { await t.stop(); removeTemp(t.dir); });

  cardIt(["C10"], "POST a provider on a preset host without replayPolicy stores drop; on another host stores nothing (carry)", async () => {
    const official = await t.createProvider({ name: "post-official", type: "anthropic", baseUrl: T6.ANTHROPIC });
    expect(official.replayPolicy).toEqual(DROP);
    expect(t.stored(official.id)).toEqual(DROP);
    const other = await t.createProvider({ name: "post-gateway", type: "anthropic", baseUrl: GATEWAY });
    expect(other.replayPolicy).toBeNull();
    expect(t.stored(other.id)).toBeNull();
  });

  cardIt(["C10"], "POST with explicit replayPolicy.foreignThinking carry on a preset host stores carry (explicit wins)", async () => {
    const p = await t.createProvider({ name: "post-explicit-carry", type: "openai_responses", baseUrl: T6.OPENAI, replayPolicy: { foreignThinking: "carry" } });
    expect(t.stored(p.id)).toEqual({ foreignThinking: "carry" });
  });

  cardIt(["C10"], "PATCH to carry persists and survives restart; PATCH validation rejects unknown values (zod)", async () => {
    const p = await t.createProvider({ name: "patch-official", type: "anthropic", baseUrl: T6.ANTHROPIC });
    const patched = await t.patch(p.id, { replayPolicy: { foreignThinking: "carry" } });
    expect(patched.statusCode, patched.payload).toBe(200);
    for (const invalid of [{ foreignThinking: "keep" }, { chatReasoningField: "thoughts" }, { googleDummySignature: "yes" }, { matchProvider: true }]) {
      expect((await t.patch(p.id, { replayPolicy: invalid })).statusCode, JSON.stringify(invalid)).toBe(400);
    }
    await t.restart();
    expect(t.stored(p.id)).toEqual({ foreignThinking: "carry" });
  });

  cardIt(["C10"], "editing the base URL to a preset host never re-applies the preset", async () => {
    const p = await t.createProvider({ name: "edit-to-official", type: "anthropic", baseUrl: GATEWAY });
    const patched = await t.patch(p.id, { baseUrl: T6.ANTHROPIC });
    expect(patched.statusCode, patched.payload).toBe(200);
    expect(t.stored(p.id)).toBeNull();
    await t.restart();
    expect(t.stored(p.id)).toBeNull();
  });

  cardIt(["C10"], "replayPolicy never appears on client-facing endpoints (model lists, capabilities, error bodies)", async () => {
    const p = await t.createProvider({ name: "surface-official", type: "anthropic", baseUrl: T6.ANTHROPIC, replayPolicy: { chatReasoningField: "reasoning_text" } });
    const model = t.c.models.create({ name: "t6-surface-model" });
    t.c.mappings.create({ modelId: model.id, providerId: p.id, upstreamModel: "claude-t6" });
    t.c.services.create({ name: "t6-surface", definition: { timeoutMs: 1000, steps: [{ model: "t6-surface-model", provider: "surface-official" }] } });
    const auth = { authorization: "Bearer " + t.c.tokens.create({ name: "t6-client" }).secret };
    const surfaces = [
      await t.app.inject({ method: "GET", url: "/v1/models", headers: auth }),
      await t.app.inject({ method: "GET", url: "/v1beta/models", headers: auth }),
      await t.app.inject({ method: "GET", url: "/v1beta/models/t6-surface", headers: auth }),
      await t.app.inject({ method: "POST", url: "/v1/chat/completions", headers: auth, payload: { model: "t6-missing", messages: [{ role: "user", content: "hi" }] } }),
      await t.app.inject({ method: "POST", url: "/v1/messages", headers: auth, payload: { model: "t6-surface", max_tokens: -1, messages: [{ role: "user", content: "hi" }] } }),
    ];
    expect(surfaces[0]!.statusCode).toBe(200);
    expect(surfaces[0]!.payload).toContain("t6-surface");
    for (const r of surfaces) for (const word of T6.POLICY_WORDS) expect(r.payload, r.payload).not.toContain(word);
  });

  cardIt(["C10"], "catalog ResolvedTarget.policy = resolveReplayPolicy(provider.replay_policy); producer key from producerKey(id, baseUrl)", async () => {
    const stored = { foreignThinking: "drop" as const, googleDummySignature: false };
    const rows: ReadonlyArray<readonly [string, string, typeof stored | null]> = [["catalog-official", T6.ANTHROPIC, null], ["catalog-stored", GATEWAY, stored], ["catalog-null", GATEWAY + "/", null]];
    for (const [name, baseUrl, policy] of rows) {
      const p = await t.createProvider({ name, type: "anthropic", baseUrl, ...(policy ? { replayPolicy: policy } : {}) });
      const model = t.c.models.create({ name: name + "-model" });
      t.c.mappings.create({ modelId: model.id, providerId: p.id, upstreamModel: name + "-upstream" });
      const resolved = t.c.catalog.resolve(name + "-model", name);
      expect(resolved.ok).toBe(true);
      expect(resolved.target.policy).toEqual(resolveReplayPolicy(t.stored(p.id)));
      expect(resolved.target.producer).toEqual({ protocol: "anthropic", provider: t.c.replay.keyring.producerKey(p.id, baseUrl), model: name + "-upstream" });
      expect(resolved.target.producer.provider).toMatch(/^p1_/);
    }
  });
});
