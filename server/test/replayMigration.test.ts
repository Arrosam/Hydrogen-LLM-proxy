/**
 * T6 — stored-data migration, retained generations, rollback writes and backup
 * round trip (ARCH §9.1, §9.2, §13.2, AC 8, 16). All cases need card C12 (and
 * C10 for the schema column); they run against a seeded temporary database.
 */
import { describe } from "vitest";
import { cardTodo } from "./fixtures/rewrite/pending";

describe("T6 one-time replay data migration (§9.1, D3)", () => {
  cardTodo(["C12"], "VACUUM INTO pre-replay-v2-<timestamp>.sqlite is created before the first batch");
  cardTodo(["C12"], "history_json and __hydrogenCanonicalMessages: origin/signature/itemId/redacted removed; redacted or empty-text reasoning removed; others become {type:reasoning,text}");
  cardTodo(["C12"], "no source/binding is invented for legacy data; all other fields untouched");
  cardTodo(["C12"], "response_json and response_events (public presentation) are not rewritten");
  cardTodo(["C12"], "counts logged (rows, parts rewritten, parts removed); marker data.replay_version = 2 set");
  cardTodo(["C12"], "idempotent: a second run changes nothing; resumes after an interruption between batches (BVA: MIGRATION_BATCH_ROWS - 1, =, + 1 rows)");
  cardTodo(["C12"], "the pre-migration copy is pruned after the response-retention window, not before");
  cardTodo(["C12"], "a legacy row written during a rollback interval is normalized to text on first load and next write even when the marker predates it");
});

describe("T6 retained generations in stateful history (§9.1 new writes, O8)", () => {
  cardTodo(["C7", "C12"], "history_json keeps the full ordered generation with per-block bindings exactly once, even when public output expands it into several items");
  cardTodo(["C7", "C12"], "previous_response_id continuation hydrates from the snapshot and replays natively without echoed values");
  cardTodo(["C7", "C12"], "an echoed authenticated generation already in the snapshot is not inserted twice");
  cardTodo(["C7", "C12"], "client-supplied private history fields (source, binding) are refused");
  cardTodo(["C7", "C12"], "public reads/events expose only the client rendering, never bindings or native bytes");
});

describe("T6 backup and rollback compatibility (§9.2, §13.2)", () => {
  cardTodo(["C10", "C12"], "backup export/import round-trips providers.replay_policy and the new enum values");
  cardTodo(["C12"], "restoring an older backup re-runs the §9.1 migration (marker restored as absent)");
  cardTodo(["C12"], "backup format version is bumped; an older reader refuses a newer backup explicitly");
  cardTodo(["C12"], "migrated snapshots remain a valid 2.3.2 shape (reasoning text parts; unknown source/binding keys not rendered)");
});
