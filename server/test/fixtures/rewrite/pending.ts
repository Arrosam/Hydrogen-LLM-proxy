/**
 * Pending tags for tests whose behaviour belongs to a card that is not merged
 * yet (ARCH §11.2). A test declares the cards it needs; when one is missing it
 * is registered as skipped with a "[pending Cn]" prefix naming the blocking
 * card(s). Flip a card into CARDS.IMPLEMENTED once it lands and its tests run.
 */
import { it } from "vitest";
import { CARDS } from "./constants";

type Body = () => unknown | Promise<unknown>;

/** Cards of `needed` that are not implemented at the tested commit. */
export function missingCards(needed: readonly string[]): string[] {
  return [...new Set(needed)].filter(card => !CARDS.IMPLEMENTED.includes(card)).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
}

/** The title prefix of a test blocked by `missing`. */
export function pendingTag(missing: readonly string[]): string {
  return `[pending ${missing.join("+")}: ${missing.map(card => CARDS.PROVIDES[card] ?? card).join("; ")}]`;
}

/** `it` when every needed card is implemented, otherwise a tagged skip. */
export function cardIt(needed: readonly string[], title: string, body: Body, timeoutMs?: number): void {
  const missing = missingCards(needed);
  if (missing.length === 0) it(title, body, timeoutMs);
  else it.skip(`${pendingTag(missing)} ${title}`, body);
}

/** A pending case with no runnable body yet (needs an interface the card defines). */
export function cardTodo(needed: readonly string[], title: string): void {
  const missing = missingCards(needed);
  it.todo(`${pendingTag(missing.length ? missing : [...needed])} ${title}`);
}
