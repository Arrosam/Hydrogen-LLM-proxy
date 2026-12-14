/**
 * Library-level replay pipeline used by the rewrite suites. It follows ARCH
 * §4.1 exactly through the PUBLIC entry points only: the client codec's parse
 * with a carrier sink, ReplayEnvelope.restoreWithReport, project() for the
 * resolved attempt, the upstream codec's render, Response.withSource() at
 * capture (with the Anthropic prefix digest of the projected request) and a
 * generation-scoped sealer/BlockAccumulator on delivery. Until card C9 wires the
 * same steps into execution, this is the stand-in for that wiring; it never
 * reads implementation internals.
 */
import "../../../src/core/format/index";
import { buildRequest, parseResponse, parseStream, serializeStream, type RequestClass } from "../../../src/core/format/registry";
import { createReplayEnvelope, type ReplayEnvelope, type RestoreReport } from "../../../src/core/envelope/restore";
import { ReplayKeyring } from "../../../src/security/replayKeys";
import { project } from "../../../src/core/context/project";
import { prefixDigest } from "../../../src/core/context/prefixDigest";
import { DEFAULT_REPLAY_POLICY, type ReplayPolicy } from "../../../src/core/context/policy";
import type { ProjectionReport, ProtocolReplayRules } from "../../../src/core/context/types";
import type { CarrierRef, EnvelopeBinding } from "../../../src/core/envelope/types";
import type { RequestData } from "../../../src/core/ir/request";
import type { Family } from "../../../src/core/ir/params";
import type { AssistantSource, Producer } from "../../../src/core/ir/producer";
import { BlockAccumulator, generationBinder, type StreamContext } from "../../../src/core/ir/stream";
import { newGenerationTurn, normalizeMessages } from "../../../src/core/ir/content";
import { encodeReasoning, encodeRedacted } from "../../../src/core/format/reasoningBridge";
import { CLIENTS, type Received } from "./clients";
import { KEYS, MARKERS, MODELS, PROVIDERS, RAW, RULES_MODULE, SERVICE, type ProviderRow } from "./constants";
import { byteChunks, UPSTREAMS, type TurnNo } from "./upstreams";

type Json = Record<string, any>;

/** How one generation reaches the client (ARCH §6.3, §12.2). */
export const DELIVERIES = ["json", "relay", "fabricate"] as const;
export type Delivery = typeof DELIVERIES[number];

/** One resolved upstream attempt. */
export interface Target { family: Family; producer: Producer; policy: ReplayPolicy; row: ProviderRow }

export interface Ingested { data: RequestData; refs: CarrierRef[]; restore: RestoreReport }
export interface Egress { body: Json; projected: RequestData; report: ProjectionReport }
export interface Delivered { received: Received; wire: string; source: AssistantSource; turn: string }
export interface TurnResult extends Ingested, Egress, Delivered {}

/** Default provider row of each upstream protocol. */
export const DEFAULT_ROWS: Readonly<Record<Family, ProviderRow>> = Object.freeze({
  anthropic: PROVIDERS.ANTHROPIC, openai_completion: PROVIDERS.CHAT,
  openai_responses: PROVIDERS.RESPONSES, google_generative_ai: PROVIDERS.GOOGLE,
});

const EMPTY_REQUEST: RequestData = Object.freeze({ requestedService: SERVICE.NAME, messages: [], params: {}, stream: false }) as RequestData;
const rulesCache = new Map<Family, ProtocolReplayRules>();

/** A protocol's ProtocolReplayRules, found by its declared protocol in its rules module (C5-C8). */
export async function rulesFor(family: Family): Promise<ProtocolReplayRules> {
  const cached = rulesCache.get(family);
  if (cached) return cached;
  const mod: Record<string, unknown> = await import(`../../../src/core/context/protocols/${RULES_MODULE[family]}.ts`);
  const rules = Object.values(mod).find((v): v is ProtocolReplayRules =>
    typeof v === "object" && v !== null && (v as ProtocolReplayRules).protocol === family &&
    typeof (v as ProtocolReplayRules).isValidReplay === "function");
  if (!rules) throw new Error(`no ProtocolReplayRules exported for ${family}`);
  rulesCache.set(family, rules);
  return rules;
}

/** The registered client request class of a protocol (static parse with carriers). */
export function requestClassOf(family: Family): RequestClass {
  return buildRequest(family, EMPTY_REQUEST).constructor as unknown as RequestClass;
}

async function drain(stream: AsyncIterable<string>): Promise<string> {
  let out = "";
  for await (const chunk of stream) out += chunk;
  return out;
}

export class ReplayHarness {
  readonly keyring: ReplayKeyring;
  readonly envelope: ReplayEnvelope;
  readonly binding: EnvelopeBinding;

  constructor(master: Buffer = KEYS.MASTER, tokenId: number = KEYS.TOKEN_ID, keyHash: string = KEYS.KEY_HASH) {
    this.keyring = new ReplayKeyring(master);
    this.envelope = createReplayEnvelope(this.keyring);
    this.binding = this.keyring.clientBinding(tokenId, keyHash);
  }

  /** A resolved upstream attempt; defaults to the protocol's scripted row and model. */
  target(family: Family, row: ProviderRow = DEFAULT_ROWS[family], model: string = UPSTREAMS[family].model,
    policy: Partial<ReplayPolicy> = {}): Target {
    return { family, row, producer: { protocol: family, provider: this.keyring.producerKey(row.id, row.baseUrl), model },
      policy: { ...DEFAULT_REPLAY_POLICY, ...policy } };
  }

  /** ARCH §4.1 steps 1-2, §2.6: client parse with carrier extraction on the RAW
   * wire messages (each CarrierRef.run counts raw assistant messages), the one
   * restore on those raw messages, then normalization. */
  ingest(clientFamily: Family, body: Json, binding: EnvelopeBinding | null = this.binding): Ingested {
    const refs: CarrierRef[] = [];
    const parsed = requestClassOf(clientFamily).parse(structuredClone(body), undefined, { carriers: refs, raw: true });
    const { messages, report } = this.envelope.restoreWithReport(parsed.messages, refs, binding);
    return { data: { ...parsed.data(), messages: normalizeMessages(messages) }, refs, restore: report };
  }

  /** ARCH §4.1 step 3: project for the attempt and render with its codec. */
  async egress(data: RequestData, target: Target, manualThinking = false): Promise<Egress> {
    const rules = await rulesFor(target.family);
    const { data: projected, report } = project(data, { producer: target.producer, policy: target.policy, rules, manualThinking });
    const body = buildRequest(target.family, projected).render({ upstreamModel: target.producer.model, replayPolicy: target.policy });
    return { body, projected, report };
  }

  /** ARCH §4.1 step 4: the generation context of the attempt (prefix digest when prefix-bound). */
  async capture(target: Target, projected: RequestData): Promise<AssistantSource> {
    const rules = await rulesFor(target.family);
    return { ...target.producer, ...(rules.prefixBound ? { prefixDigest: prefixDigest(projected, projected.messages.length) } : {}) };
  }

  /** ARCH §4.1 step 5: deliver one upstream generation to the client protocol. */
  async deliver(target: Target, projected: RequestData, upstream: Json, clientFamily: Family, delivery: Delivery,
    binding: EnvelopeBinding | null = this.binding): Promise<Delivered> {
    const source = await this.capture(target, projected);
    const turn = newGenerationTurn();
    const sealer = binding ? this.envelope.createSealer(binding, source, turn) : undefined;
    const ctx: StreamContext = { model: SERVICE.NAME, ...(sealer ? { sealer, blocks: new BlockAccumulator(generationBinder(source, turn)) } : {}) };
    let wire: string;
    let body: Json;
    if (delivery === "json") {
      body = parseResponse(target.family, structuredClone(upstream)).withSource(source, turn).render(clientFamily, SERVICE.NAME, sealer ? { sealer } : {});
      wire = JSON.stringify(body);
    } else {
      wire = delivery === "relay"
        ? await drain(serializeStream(clientFamily, parseStream(target.family, byteChunks(UPSTREAMS[target.family].sse(upstream))), ctx))
        : await drain(parseResponse(target.family, structuredClone(upstream)).withSource(source, turn).fabricate(clientFamily, ctx));
      body = CLIENTS[clientFamily].assemble(wire);
    }
    return { received: { family: clientFamily, body }, wire, source, turn };
  }

  /** One full request: ingest, egress and delivery of a scripted (or given) upstream answer. */
  async turn(clientFamily: Family, request: Json, target: Target, answer: TurnNo | Json, delivery: Delivery = "json",
    manualThinking = false): Promise<TurnResult> {
    const ingested = this.ingest(clientFamily, request);
    const egress = await this.egress(ingested.data, target, manualThinking);
    const upstream = typeof answer === "number" ? UPSTREAMS[target.family].response(answer) : answer;
    const delivered = await this.deliver(target, egress.projected, upstream, clientFamily, delivery);
    return { ...ingested, ...egress, ...delivered };
  }
}

// --- legacy 2.3.x values (ARCH §9.3, D3) ----------------------------------

/** A 2.3.x `hydrogen-reasoning-v1:` value as old clients echo it (text + signature inside). */
export function legacyReasoning(text: string, signature: string): string {
  return encodeReasoning({ type: "reasoning", text, signature, origin: "anthropic" });
}

/** A 2.3.x `hydrogen-redacted-thinking-v1:` value (no readable text). */
export function legacyRedacted(data: string): string {
  return encodeRedacted({ type: "reasoning", text: "", signature: data, redacted: true, origin: "anthropic" });
}

// --- leak scans ------------------------------------------------------------

/** Every string leaf of a JSON value. */
export function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (value && typeof value === "object") return Object.values(value).flatMap(strings);
  return [];
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** True when a string is (or embeds as a base64 token) a Hydrogen frame. */
export function isFrame(value: string): boolean {
  const candidates = value.match(/[A-Za-z0-9+/]{8,}={0,2}/g) ?? [];
  return candidates.some(c => BASE64.test(c) && Buffer.from(c, "base64").subarray(0, MARKERS.MAGIC.length).toString("latin1") === MARKERS.MAGIC);
}

/** Hydrogen syntax that must never reach an upstream (ARCH §6.4 step 1, AC 15). */
export function hydrogenSyntax(body: unknown): string[] {
  return strings(body).filter(s => isFrame(s) || s.includes(MARKERS.CHAT_DETAIL_FORMAT) ||
    /(^|_)hy2_/.test(s) || s.startsWith(MARKERS.LEGACY_REASONING_PREFIX) || s.startsWith(MARKERS.LEGACY_REDACTED_PREFIX));
}

/** Provider configuration and private bytes that a client body must never contain (ARCH §6.6, AC 5). */
export function privateValues(h: ReplayHarness): string[] {
  const rows = Object.values(PROVIDERS);
  return [
    ...Object.entries(RAW).filter(([k, v]) => v && !/_TOOL_|_CALL_|_FC_|_RS|_MSG|RESPONSE_ID/.test(k)).map(([, v]) => v),
    ...rows.flatMap(r => [r.baseUrl, r.name, h.keyring.producerKey(r.id, r.baseUrl)]),
    ...Object.values(MODELS),
  ];
}

/** Native item / call ids, which clients may only see as short public handles (ARCH §5, §6.5). */
export const NATIVE_IDS: readonly string[] = Object.freeze(Object.entries(RAW)
  .filter(([k]) => /_TOOL_|_CALL_|_FC_|_RS|_MSG/.test(k)).map(([, v]) => v));

/** The private values found in a client wire text. */
export function leaks(wire: string, secrets: readonly string[]): string[] {
  return secrets.filter(s => wire.includes(s));
}