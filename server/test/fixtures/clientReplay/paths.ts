/**
 * The T8 three-turn client path (ARCH §12.2): turn 1 in client protocol A,
 * turn 2 in B (echoing turn 1), turn 3 in A again (echoing both generations),
 * all against ONE fixed upstream producer. The client is the black-box client
 * of fixtures/rewrite/clients.ts: it copies opaque values, holds no key.
 */
import type { Family } from "../../../src/core/ir/params";
import { CLIENTS, type HistoryItem, type Received, type Repack } from "../rewrite/clients";
import { CODEC_CARD, LETTER, TEXT } from "../rewrite/constants";
import { type Delivery, type ReplayHarness, type Target, type TurnResult } from "../rewrite/harness";
import { TURNS } from "../rewrite/upstreams";

export interface PathSpec {
  upstream: Family;
  first: Family;
  second: Family;
  /** Delivery of turns 1 and 2 (turn 3 is only captured upstream). */
  delivery: readonly [Delivery, Delivery];
  /** How echoed turns are repacked; "native" uses direct slots on same-protocol echoes. */
  repack?: Repack;
  /** Request model override of turn 2 (service alias resolving to the same producer). */
  secondModel?: string;
}

export interface PathRun { turns: [TurnResult, TurnResult, TurnResult] }

const TOOL_OUTPUTS = [TEXT.TOOL_RESULT_1, TEXT.TOOL_RESULT_2];

/** The path label of the T8 matrix, e.g. "M→C→M". */
export function pathLabel(spec: Pick<PathSpec, "first" | "second">): string {
  return [spec.first, spec.second, spec.first].map(f => LETTER[f]).join("→");
}

/** Cards a path needs: the codecs of both client protocols and of the upstream. */
export function pathCards(spec: Pick<PathSpec, "first" | "second" | "upstream">): string[] {
  return [CODEC_CARD[spec.first], CODEC_CARD[spec.second], CODEC_CARD[spec.upstream]];
}

/** Tool results for every call a received turn asks for, by public handle. */
export function resultsFor(received: Received): HistoryItem {
  const calls = CLIENTS[received.family].toolCalls(received);
  return { kind: "results", results: calls.map((c, i) => ({ id: c.id, name: c.name, output: TOOL_OUTPUTS[i] ?? TEXT.TOOL_RESULT_1 })) };
}

/** Override the request model field (the service alias) of a client body. */
function withModel(body: Record<string, any>, model: string | undefined): Record<string, any> {
  return model && "model" in body ? { ...body, model } : body;
}

/** Run one path; `targets` may differ per turn (identity changes, D2). */
export async function runPath(h: ReplayHarness, spec: PathSpec,
  targets: readonly [Target, Target, Target] = [h.target(spec.upstream), h.target(spec.upstream), h.target(spec.upstream)]): Promise<PathRun> {
  const repack = spec.repack ?? "native";
  const [a, b] = [CLIENTS[spec.first], CLIENTS[spec.second]];
  const user: HistoryItem = { kind: "user", text: TEXT.PROMPT };
  const t1 = await h.turn(spec.first, a.request([user]), targets[0], TURNS.FIRST, spec.delivery[0]);
  const results = resultsFor(t1.received);
  const echo1: HistoryItem = { kind: "assistant", received: t1.received, repack };
  const t2 = await h.turn(spec.second, withModel(b.request([user, echo1, results]), spec.secondModel), targets[1], TURNS.SECOND, spec.delivery[1]);
  const history: HistoryItem[] = [user, echo1, results, { kind: "assistant", received: t2.received, repack }, { kind: "user", text: TEXT.FOLLOW_UP }];
  const t3 = await h.turn(spec.first, a.request(history), targets[2], TURNS.THIRD);
  return { turns: [t1, t2, t3] };
}
