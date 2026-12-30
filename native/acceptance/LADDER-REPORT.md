# Parity ladder report

Run on 2026-12-30 against the blood head (`851b4376a9b6b4bcb0534ed0d648583a0e83f4a1`).

## Corpus

- Command: `native/acceptance/ladder corpus --out /tmp/opencode/acceptance/corpus --recipes-from ~/projects/core4-worktrees/bl-oracle/recipes/apps`
- 83 apps total: 28 bundled recipes + 55 extended realistic applications from
  `docs/guides/**` fixtures and `starters/static-site`.
- Extended coverage: compose, routes, tooling, events, includes, overrides,
  envfile, multi-service and starter tags; 54 concrete service type strings
  across all service families. A few pinned versions (`php:7.4`, `php:8.0`,
  `mariadb:10.6`, `redis:7`) only occur in guide fixtures whose Landofiles are
  intentionally invalid, so they are not in the corpus.
- Reference oracle: `native/acceptance/oracle/plan.ts` produced `ok: true`
  documents and plans for all 83 apps (`reference_ok` true for 83/83). No input
  files were modified.

## Ladder result (`native/acceptance/ladder run`)

```
corpus: 83 apps (28 recipes, 55 extended)
stage        equal different  absent  error skipped
document         0         0      83      0       0
plan             0         0      83      0       0
requests         0         0      83      0       0
lifecycle        0         0      83      0       0
furthest: none=83 document=0 plan=0 requests=0 lifecycle=0
```

Stage sources were all `absent`: no adapter manifest or result file exists in
`native/acceptance/ladder.d/` yet. The stage counts are truthful zeros; no app
is credited from a passing CLI gate case or a preview. Workstream branches
already have comparison scripts in progress (`config`:
`native/acceptance/oracle/compare-documents.py`; `planner`:
`native/planner/compare.mjs`; `provider`: engineapi branch commits), but they
are not yet wired through the ladder adapter contract in
[LADDER.md](LADDER.md). Each workstream registers
`native/acceptance/ladder.d/<stage>.json` with a command that receives
`--corpus <corpus.json> --out <result.json>`, or drops a result document in
`--results-dir`. The normalizer and result schema are shared in
`native/acceptance/ladder_lib.py` and proven by `native/acceptance/test_ladder.py`.
