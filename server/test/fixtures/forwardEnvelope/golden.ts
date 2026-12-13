import { FAMILIES, raw } from "./bodies";
import type { Harness } from "./harness";

/**
 * T0-1 golden capture: every old-style (envelope-free) client body, for every
 * ingress x egress pair, buffered and streamed. `golden-main.json` was written
 * by running this exact function against `main` (cc12834) before C0; it is
 * the 2.3.2 contract. `golden-rewrite.json` was captured on
 * `test/rewrite-tests` (from 5ad5065) and reviewed entry by entry against
 * ARCH revision 3 (TEST-CHANGES.md, unit T0): the rewrite intentionally changes
 * old-style bodies (raw values ignored, one Chat field, id-less carried
 * reasoning, thinking never as text, Responses include).
 *
 * Regenerate (on a main checkout, with these fixture files copied in):
 *   T0_GOLDEN_OUT=<file> npx vitest run test/forwardEnvelopeGolden.gen.test.ts
 */
export const STREAM_MODES = Object.freeze([false, true]);
export type GoldenEntry = { status: number; upstream: { url: string; raw: string }[] };

/** Cross-protocol Responses egress mints a random reasoning item id per request
 * (`rs-` + 32 hex); it is the only nondeterministic byte run in these bodies. */
const RANDOM_REASONING_ID = /"rs-[0-9a-f]{32}"/g;
const RANDOM_REASONING_ID_PLACEHOLDER = '"rs-<random>"';
export const normalizeUpstream = (raw: string): string => raw.replace(RANDOM_REASONING_ID, RANDOM_REASONING_ID_PLACEHOLDER);

export const goldenKey = (ingress: string, egress: string, stream: boolean): string => `${ingress}->${egress}:${stream ? "stream" : "json"}`;

export async function captureGolden(h: Harness): Promise<Record<string, GoldenEntry>> {
  const out: Record<string, GoldenEntry> = {};
  for (const ingress of FAMILIES) for (const egress of FAMILIES) for (const stream of STREAM_MODES) {
    const r = await h.send(ingress, egress, raw(ingress), { stream });
    out[goldenKey(ingress, egress, stream)] = { status: r.status, upstream: r.upstream.map((u) => ({ url: u.url, raw: normalizeUpstream(u.raw) })) };
  }
  return out;
}
