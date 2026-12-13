# Integration baseline: `feat/dsh-mode-rewrite`

- Integration branch `feat/dsh-mode-rewrite` was cut from `main` = `14d7c5a254e786f9f422cadb8a15a95449efdeb1` (`2.3.2-preview.1` code, C0 merged, including the C0 thinking-signature fix). `origin/main` pointed at the same commit when the branch was cut (2026-12-13).
- Design reference: `docs/design/dsh-mode-rewrite/ARCH.md` on branch `design/dsh-mode-rewrite`, commit `e61c040d2` (revision 3, O8). It is not merged into this branch; cards read it from that branch.
- `core/envelope/markers.ts` (`ENVELOPE_MARKERS`) is frozen and read-only for the rewrite (ARCH §11.1).
- C0 lesson carried into the rewrite: first-party Anthropic (`api.anthropic.com`) rejects a thinking block without a signature. This is why the D1 preset is `foreignThinking = "drop"` there (ARCH §4.3, §4.4).
- Card work happens in one worktree per card and merges into this branch only. Main receives the whole rewrite once, on owner authorization, after `2.3.2-preview.1` is published.
- Baseline test counts at `14d7c5a` (Node 22): see the C1 report (server 2974, web 124).
