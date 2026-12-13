// Adapted from @earendil-works/pi-ai@1.5.2 dist/api/google-shared.js (usesGoogleThinkingLevel,
// toGoogleThinkingLevel) and dist/api/google-generative-ai.js (getGoogleBudget)
// (MIT, Copyright (c) 2025 Mario Zechner; Copyright (c) 2026 Earendil Inc.). Modified for Hydrogen.
// See THIRD_PARTY_NOTICES.md.
import type { EffortLevel, ThinkingLevel } from "../../ir/params";
import { FormatConversionError } from "../errors";

/** Gemini `thinkingConfig` tables (ARCH §5.4 "Thinking"). */
export const GOOGLE_THINKING = Object.freeze({
  /** Models on the discrete `thinkingLevel` control (pi-ai `usesGoogleThinkingLevel`). */
  LEVEL_MODELS: Object.freeze([/gemini-3(?:\.\d+)?-(?:pro|flash)/, /gemini-(?:[4-9]|[1-9]\d)/, /^gemini-flash-latest$/,
    /^gemini-flash-lite-latest$/, /gemma-?4/]),
  /** Wire levels per canonical effort; `xhigh`/`max` fold onto HIGH. */
  LEVELS: Object.freeze({ minimal: "MINIMAL", low: "LOW", medium: "MEDIUM", high: "HIGH", xhigh: "HIGH", max: "HIGH" }) as
    Readonly<Record<EffortLevel, string>>,
  /** Gemini 3 Pro has no MINIMAL level: its lowest supported level is LOW. */
  LOWEST_LEVEL_EXCEPTIONS: Object.freeze([{ model: /gemini-3(?:\.\d+)?-pro/, level: "LOW" }]),
  LOWEST_LEVEL: "MINIMAL",
  /** Thinking off on the budget control. */
  DISABLED_BUDGET: 0,
  /** Dynamic thinking: the model decides (also pi-ai's fallback budget). */
  DYNAMIC_BUDGET: -1,
  /** pi-ai `getGoogleBudget` tables, first matching model fragment wins. */
  BUDGETS: Object.freeze([
    { model: "2.5-pro", budgets: { minimal: 128, low: 2048, medium: 8192, high: 32768 } },
    { model: "2.5-flash-lite", budgets: { minimal: 512, low: 2048, medium: 8192, high: 24576 } },
    { model: "2.5-flash", budgets: { minimal: 128, low: 2048, medium: 8192, high: 24576 } },
  ]),
  /** Efforts above the table's top rung use its `high` entry. */
  BUDGET_FOLD: Object.freeze({ xhigh: "high", max: "high" }) as Readonly<Partial<Record<EffortLevel, "high">>>,
  /** Canonical levels that turn thinking on without naming an amount. */
  DYNAMIC_LEVELS: Object.freeze(["auto", "enabled"]),
  UNSUPPORTED_LEVEL: "between_tools",
});

/** The wire `thinkingConfig` keys. */
export interface GoogleThinkingConfig {
  includeThoughts?: boolean;
  thinkingBudget?: number;
  thinkingLevel?: string;
}

/** Thoughts requested: while thinking is on their signatures are replay data. */
const THOUGHTS_ON: Readonly<GoogleThinkingConfig> = Object.freeze({ includeThoughts: true });

/** pi-ai `usesGoogleThinkingLevel`. */
export function usesThinkingLevel(model: string): boolean {
  const id = model.toLowerCase();
  return GOOGLE_THINKING.LEVEL_MODELS.some(pattern => pattern.test(id));
}

function lowestLevel(model: string): string {
  const id = model.toLowerCase();
  return GOOGLE_THINKING.LOWEST_LEVEL_EXCEPTIONS.find(e => e.model.test(id))?.level ?? GOOGLE_THINKING.LOWEST_LEVEL;
}

function effortBudget(model: string, effort: EffortLevel): number {
  const table = GOOGLE_THINKING.BUDGETS.find(entry => model.includes(entry.model));
  const rung = (GOOGLE_THINKING.BUDGET_FOLD[effort] ?? effort) as keyof typeof GOOGLE_THINKING.BUDGETS[number]["budgets"];
  return table?.budgets[rung] ?? GOOGLE_THINKING.DYNAMIC_BUDGET;
}

/** The upstream `thinkingConfig` for a canonical thinking level. Thoughts are
 * always requested while thinking is on: their signatures are replay data. */
export function googleThinkingConfig(thinking: ThinkingLevel, model: string): GoogleThinkingConfig {
  const levels = usesThinkingLevel(model);
  if (thinking === "disabled") {
    return levels ? { thinkingLevel: lowestLevel(model) } : { thinkingBudget: GOOGLE_THINKING.DISABLED_BUDGET };
  }
  if (thinking === GOOGLE_THINKING.UNSUPPORTED_LEVEL) throw new FormatConversionError("between_tools cannot be represented by Gemini thinking");
  const on = { ...THOUGHTS_ON };
  if (typeof thinking === "object") return { ...on, thinkingBudget: thinking.budget };
  if ((GOOGLE_THINKING.DYNAMIC_LEVELS as readonly string[]).includes(thinking)) {
    return levels ? on : { ...on, thinkingBudget: GOOGLE_THINKING.DYNAMIC_BUDGET };
  }
  const effort = thinking as EffortLevel;
  return levels ? { ...on, thinkingLevel: GOOGLE_THINKING.LEVELS[effort] } : { ...on, thinkingBudget: effortBudget(model, effort) };
}

/** The upstream `thinkingConfig` of a request without a canonical thinking level:
 * a Google client that asked only for its thoughts (`includeThoughts:true`, the
 * model's default thinking) still has them requested (ARCH §5.4); otherwise none. */
export function defaultThinkingConfig(includeThoughts: boolean | undefined): GoogleThinkingConfig | undefined {
  return includeThoughts ? { ...THOUGHTS_ON } : undefined;
}

/** A client `thinkingConfig` as a canonical thinking level (Google ingress). */
export function parseThinkingConfig(config: Record<string, unknown>): ThinkingLevel | undefined {
  const level = typeof config.thinkingLevel === "string" ? config.thinkingLevel.toUpperCase() : undefined;
  const effort = (Object.keys(GOOGLE_THINKING.LEVELS) as EffortLevel[]).find(e => GOOGLE_THINKING.LEVELS[e] === level);
  if (effort) return effort;
  const budget = config.thinkingBudget;
  if (typeof budget !== "number" || !Number.isFinite(budget)) return undefined;
  if (budget === GOOGLE_THINKING.DISABLED_BUDGET) return "disabled";
  return budget > GOOGLE_THINKING.DISABLED_BUDGET ? { budget } : "auto";
}
