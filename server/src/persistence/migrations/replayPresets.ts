import { eq } from "drizzle-orm";
import type { DB } from "../../db";
import { providers, settings } from "../../db/schema";
import { presetReplayPolicy } from "../../core/context/policy";
import { providerEndpoints } from "../../core/upstream/endpoints";

/** Data class of the one-time D1 preset migration (ARCH §9.2). */
export const REPLAY_PRESETS_MIGRATION = Object.freeze({
  /** Settings key of the run-once marker. */
  MARKER_KEY: "data.replay_presets_version",
  /** Marker value once the presets were applied. */
  MARKER_VALUE: "1",
  APPLIED_MESSAGE: "replay preset applied",
  SUMMARY_MESSAGE: "replay presets migration complete",
});

/** The log sink the migration writes to (pino/Fastify logger compatible). */
export interface ReplayPresetLog {
  info(fields: Record<string, unknown>, message: string): void;
}

/** Counts of one run; all zero when the marker was already set. */
export interface ReplayPresetSummary {
  evaluated: number;
  applied: number;
  unchanged: number;
}

/** The host of the first URL the D1 preset rule matches, using the rule itself
 * so the migration can name it without re-implementing host matching. */
function presetHost(urls: readonly string[]): string | undefined {
  const matched = urls.find(url => Object.keys(presetReplayPolicy([url])).length > 0);
  return matched === undefined ? undefined : new URL(matched).hostname.toLowerCase();
}

/**
 * One-time D1 preset migration (ARCH §9.2), run at startup after the drizzle
 * migrations. For every provider row (any type, enabled or not) whose stored
 * policy is null and whose base URL or any alternate endpoint is on a preset
 * host, store the preset. A non-null policy is a manual choice and is never
 * overwritten. Logs one line per changed provider (id, name, matched host; no
 * URL path, query or credential) and one summary line, then sets the marker so
 * later starts, and later manual edits, are never touched again. Runs in one
 * transaction: either every preset and the marker land, or none.
 */
export function applyReplayPresets(db: DB, log: ReplayPresetLog): ReplayPresetSummary {
  const m = REPLAY_PRESETS_MIGRATION;
  return db.transaction(tx => {
    const summary: ReplayPresetSummary = { evaluated: 0, applied: 0, unchanged: 0 };
    if (tx.select().from(settings).where(eq(settings.key, m.MARKER_KEY)).get()) return summary;
    for (const row of tx.select().from(providers).all()) {
      summary.evaluated++;
      const urls = providerEndpoints(row).map(e => e.baseUrl);
      const preset = presetReplayPolicy(urls);
      const host = presetHost(urls);
      if (row.replayPolicy != null || host === undefined) {
        summary.unchanged++;
        continue;
      }
      tx.update(providers).set({ replayPolicy: preset }).where(eq(providers.id, row.id)).run();
      summary.applied++;
      log.info({ providerId: row.id, providerName: row.name, host, ...preset }, m.APPLIED_MESSAGE);
    }
    tx.insert(settings).values({ key: m.MARKER_KEY, value: m.MARKER_VALUE }).run();
    log.info({ ...summary }, m.SUMMARY_MESSAGE);
    return summary;
  });
}
