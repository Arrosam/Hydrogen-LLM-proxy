# Code-principles review — 2026-10-16

- Baseline: `05f79da` (main working tree; only `AGENTS.md` is modified). Node 22.22.2, npm 10.9.7.
- Scope: every tracked source file. That is server/src (14k lines), web/src (12.6k), scripts, bench, Docker files and both test suites (24.6k). The work was split into 12 slices. Each slice was read in full by an independent read-only reviewer subagent.
- Criteria: AGENTS.md coding principles (P1 reuse, P2 inheritance for variants, P3 minimal code, P4 no repeated blocks, P5 no hard-coded values) plus SOLID.
- Baseline checks: `npm run typecheck` passes and `npm test` passes (exit 0). No code was changed by this review.
- Self-review note: the reviewers are subagents of the same model, not human reviewers. Items marked **verified** were re-read against the source by the lead; all other items are reviewer findings that have not yet been reproduced.

## 1. Health matrix (1 = poor, 5 = good)

| Slice | P1 | P2 | P3 | P4 | P5 | SRP | OCP | LSP | ISP | DIP |
|---|---|---|---|---|---|---|---|---|---|---|
| core/format | 2 | 2 | 3 | **1** | 2 | 2 | 2 | 5 | 4 | 3 |
| core/ir + proxy | 3 | 3 | 3 | 2 | 3 | 3 | 3 | 5 | 4 | 2 |
| core/upstream | 3 | 3 | 3 | 2 | 3 | 4 | 3 | 5 | 4 | 4 |
| execution A (services/agent) | 3 | 2 | 3 | 2 | 2 | 2 | 2 | 3 | 2 | 4 |
| execution B (tools/catalog) | 3 | 2 | 3 | 2 | 2 | 2 | 2 | 3 | 4 | 4 |
| transport controllers | 2 | 2 | 3 | **1** | 2 | **1** | 2 | 4 | 3 | 3 |
| admin/auth/infra | 3 | 2 | 3 | 2 | 2 | 3 | 2 | 4 | 2 | 3 |
| persistence/db | 3 | 2 | 3 | 2 | 2 | 2 | 2 | 5 | 3 | 3 |
| web big pages | 2 | 2 | 3 | 2 | 2 | 2 | 2 | 5 | 4 | 3 |
| web CRUD pages | 2 | 3 | 3 | **1** | 2 | 3 | 3 | 5 | 4 | 3 |
| web components/lib | 3 | 2 | 3 | 2 | 2 | 2 | 2 | 5 | 4 | 3 |
| scripts/bench/tests | 2 | 3 | 3 | **1** | 2 | 2 | 3 | 4 | 3 | 3 |

The weakest areas across the codebase are **P4 (repetition)**, **P5 (magic values)**, **SRP (god files and functions)** and **OCP (`family`/`kind` switch chains)**. LSP is generally sound. The one exception is the `ModelService` subclasses that pass a fake `steps: []`.

## 2. Correctness and security defects (fix first)

| # | Sev | Location | Defect | Status |
|---|---|---|---|---|
| B1 | High | server/src/core/upstream/ssrf.ts:135-164, 262-273 | If one resolved address matches an IP/CIDR allowlist entry, the block check is skipped for every resolved address, and all of them are pinned (e.g. `[allowlistedIP, 169.254.169.254]`). A hostname allowlist hit also bypasses the always-blocked link-local/metadata tier. | verified by reading |
| B2 | Med | server/src/core/upstream/ssrf.ts:109-113 | `::ffff:0:127.0.0.1` (SIIT form) is not decoded, so it is not blocked. IPv6 CIDR allowlist entries are silently ignored. | reviewer tsx probe |
| B3 | Med | server/src/transport/admin/userRoutes.ts:62-65 | The last-admin delete guard counts disabled admins, so the only enabled admin can be deleted, which locks everyone out. | verified |
| B4 | High | web/src/components/ServiceEditor.tsx:317-318 | Editing a step's retry attempts or interval saves `on: []`, which turns retries off entirely (the server default applies only when the field is absent). | verified |
| B5 | Med | server/src/core/ir/stream.ts:326-335 vs 204,211 | `collectStream` replaces usage instead of merging it, so the buffered path loses cache-token counts. | verified |
| B6 | Med | server/src/core/format/anthropic.ts:482-486 | JSON-mode note overwrites the replayed `systemBlocks` and their `cache_control`. | verified |
| B7 | Med | server/src/persistence/settingsRepo.ts:250 vs config/index.ts:13 | A bare-number duration means seconds in one parser and milliseconds in the other. | verified |
| B8 | Med | web/src/pages/Logs.tsx:89-93, 530-535 | Plain functions call `useI18n()` and are invoked inside `.map` (Rules-of-Hooks violation). | verified |
| B9 | Med | web/src/pages/Tools.tsx:27,98,100 | `btn-secondary` is not defined in CSS, so the buttons render unstyled. | verified |
| B10 | Med | web/src/pages/ActiveRequests.tsx:92-128 | 500 ms polling has no in-flight or generation guard, so stale responses can overwrite fresh data (`useAsync` already handles this). | reviewer |
| B11 | Med | web/src/pages/Proxies.tsx:106 | Testing a saved proxy with a blank password ignores edited host/port. | reviewer |
| B12 | Med | web/src/components/ServiceEditor.tsx:247-266 | A new Micro Agent inherits the previously edited agent's ASR config. | reviewer |
| B13 | Med | web/src/components/StageEditor.tsx:704-714 | The ASR timeout input clamps on every keystroke, so values like 5000 can't be typed. | reviewer |
| B14 | Med | server/src/transport/delivery.ts vs proxyController.ts:100-120 | Media delivery has no guard timeout, so the log row and usage charge stay pending until the socket closes. | reviewer |
| B15 | Med | server/src/core/upstream/egress/pool.ts:179-187; client.ts:37 | `closeAll()` is never called and the upstream `Agent` is never closed on shutdown. | reviewer |
| B16 | Med | server/src/core/upstream/client.ts:66-78 | The proxied path still requires local DNS for the target. Whether that is intended needs a policy decision. | needs decision |
| B17 | Med | server/src/execution/hostedToolLoop.ts:155-156 | A budget-refused call reuses `PAUSED_TOOL_MARKER`, so it is misclassified as `notExecuted`. | reviewer |
| B18 | Low | microAgent.ts:329+334 (double cache touch); steps.ts:158,164 (dead branches); responses.ts:567 (`created` 0 vs now); completion.ts:838 vs 663 (`reasoning_details` mismatch); responsesController.ts:276 (`query: ""` in logs); benchRoutes.ts SSE `connection: keep-alive` and no abort signal; backupRoutes.ts:47 (every error mapped to 413); authRoutes.ts:10,12 (no password `.max()`); multipart.ts:146 (unescaped part headers); Providers.tsx:381 (UI cap 3 vs server cap 4); i18n: 35 keys missing zh | various | reviewer |

## 3. Cross-cutting themes (one fix removes many duplicates)

1. **25 MiB cap.** `25 * 1024 * 1024` and the "exceeds 25 MiB" message are inlined in about 15 places (modelService ×2, hostedToolLoop ×3, responsesController ×2, responseRepo ×3, app.ts). Several error messages hard-code "25 MiB" even where the limit is a parameter. Fix: named caps plus one `assertWithin(bytes, cap, label)` that builds the message from the cap.
2. **Request pipeline.** proxy, media and responses controllers each re-implement gate → resolve service → authorize → keepalive → deliver → log → meter. proxyController alone repeats the log-record literal 10 times and has three failure-reply copies. Fix: an abstract `ClientEndpointController` template method, plus a strategy for each delivery channel.
3. **Wire-format converters.** anthropic/completion/responses each run 900–1100 lines and own six jobs. `send`/`relay`/`construct` are byte-identical in all three; `parse`/`render` share the same skeleton; usage and stop-reason mapping are written once per direction. Fix: template methods on the `Request`/`Response` base classes, plus per-family `request`/`response`/`stream` modules.
4. **Family switch chains (OCP).** `family === "anthropic" ? …` chains appear in core/proxy/errors, upstream/endpoints and roundtrip, execution/serverTools, and web ModelBench. Fix: move these capabilities onto the per-family registry entry.
5. **Execution services.** `ModelService.invoke` and `stream` duplicate an ~85-line step body. `MicroAgent.invoke` is about 330 lines, with an if-chain over stage kinds. `MicroAgent` and `HostedToolService` subclass `ModelService` with a fake `steps: []` (LSP). Fix: an abstract `ServiceExecutor` base, a `StageRunner` hierarchy, and a `PrePass` base for OCR/ASR.
6. **Repositories.** Eight repos hand-roll the same list/get/getByName/delete/patch code. `responseRepo` mixes five responsibilities. Stats counters are listed in about nine places. Fix: a `CrudRepo` base, `pickDefined`, a split `responseRepo`, and a `COUNTER_KEYS`-driven stats fold.
7. **Admin routes.** The id → 400 → get → 404 and parse → 400 sequences repeat about 20 times. `requireAdmin` is pasted into every handler. Update schemas are hand-copied rather than using `.partial()`. Fix: request helpers or a CRUD route factory, and one admin preHandler per module.
8. **Settings and config.** There are two duration parsers (B7). Settings keys are raw strings in five modules, and defaults are copied between config and settingsRepo. `86_400_000`, `"session_epoch"`, `"hydrogen.db"` and the server-tool prefix are each defined twice or more. Fix: a `SETTING_KEYS` object, typed accessors, and `MS_PER_DAY`.
9. **Web CRUD pages.** Five pages repeat the save, delete and confirm flows. The modal footer appears about 8 times, the enabled badge 7 times, edit/delete row actions 5 times, and `e instanceof ApiError ? … : t()` 33 times. Fix: a `useCrudResource` hook plus `<EditorFooter>`, `<EnabledBadge>`, `<RowActions>` and `errorMessage()`.
10. **Web i18n bypass.** Tools.tsx, HostedToolBinding.tsx and Settings `ResponseRetentionCard` use about 100 `zh ? "…" : "…"` ternaries. 35 keys are missing zh, 23 keys are unused, and `t()` is untyped. Fix: move the strings to i18n keys and type the keys as `keyof typeof en`.
11. **Web/server contract copies.** web/src/types.ts hand-copies the zod-inferred types from execution/definition.ts. Limits are also copied: password min 8, tool limits, name max 120, alternate endpoints (3 vs 4), the DEFAULT_OCR_PROMPT text, and the hosted-tool defaults. Fix: a shared contract module or an admin endpoint that serves the defaults.
12. **Tests.** The proxy boot harness is copied in about 20 files. Stream, `readableOf`, `fakeCatalog` and SSE-parse helpers have 5–14 copies each. Tests, scripts and bench are excluded from `npm run typecheck`. Some assertions are weak (`toBeDefined()` on rejections), and some tests use fixed sleeps. Fix: `fixtures/proxyHarness.ts`, `streams.ts` and `stubs.ts`, plus a tsconfig that covers tests.

## 4. Dead code (P3) — safe deletions after a grep check

`Request.normalized`, `Response.fabricate`, `isThinkingFormatActive`, `export { num }` (ir/stream), `SERVER_TOOL_KNOWN_NAMES`, `pendingHostedResults`, `declaredNames`, `context.ts` allowlist get/set, `progressRecorder.nullRecorder`, `userRepo.count`, `providerModelRepo.clearForProvider`, `proxyHost.LOOPBACK_V6` branch, `endpoints` `extra` param, unused format stop-reason exports, `familyForProviderType` identity, steps.ts dead branches.

## 5. Proposed remediation order

Each phase is an independent, behaviour-preserving PR, following docs/development-workflow.md. Tests for each phase are written by a separate subagent using BVA, EP, decision-table and state-transition techniques.

1. **Defects B1–B17.** These need separate authorization, because B1–B3 touch security invariants and B16 needs a policy decision.
2. **Shared constants and helpers.** Size caps, `MS_PER_DAY`, `SETTING_KEYS`, one duration parser, the forward-header allowlist, `isSuccessStatus`, `combineSignals` and the multipart builder. Low risk and high deduplication.
3. **Server structure.** Controller template method → format base templates → `ServiceExecutor`/`StageRunner` → `CrudRepo` → admin route helpers.
4. **Web.** Shared components and `useCrudResource`, the i18n migration, splitting ServiceEditor, ModelBench and Logs, and the shared contract module.
5. **Tests and tooling.** Harness fixtures, typecheck coverage for tests, and stronger assertions.

The detailed per-slice finding tables, with line ranges and fixes (about 290 rows), are in the reviewer reports in this session's transcript.
