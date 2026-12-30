# Parity ladder report

Run on 2026-12-30 against branch heads built from clean `git archive` trees:
- document binary: `blood-ws/config` at `38917a9b6d` -> `landofile` SHA-256 `5319777f3a79e77ae7a44ca087917ed805eaef2cb43fa81ee06f7d1dd328a296`.
- plan binary: `blood-ws/planner` at `9fc7b9c2f9` via `native/planner/build-tool.sh` -> SHA-256 `250abd08c165488c4fb8252082c8cc68746f8c772a42bc012b98a5dbad9b9390`.
- requests/lifecycle binaries were supplied but those stages were not run: no reference request captures/nor engine home, so every app is explicitly `absent` for those stages.

Corpus: 28 recipes + 55 extended apps = 83 apps; reference oracle `ok: true` for 83/83.

## Document and plan counts

| Stage | wrong-exit-0 | refused-by-name | equal | error-nonzero |
| --- | ---: | ---: | ---: | ---: |
| document | 0 | 0 | 82 | 1 |
| plan | 1 | 71 | 11 | 0 |

**Wrong with exit 0 (must reach zero): document 0, plan 1.**

- `ext/file-sync-excludes--git-any-user` (plan): planner exits 0 but omits `services.app.home.user` (`"0"` in the reference plan).
- Document non-match (`error-nonzero`, exit 1): `ext/config-lint--config-lint-command-input`, `ConfigExpressionError` "Missing value item": native load evaluates an event template `{{ item }}` that the reference document leaves literal.

Plan refusals by name (71) are structured `Unsupported` issues naming the unported service type, setting or event (for example `services.appserver.webroot`, `services.web.framework`, `postgres`/`mongodb` service types, `events.post-start`). Document has no refusals by name.

## Full ladder table

```
corpus: 83 apps (28 recipes, 55 extended)
stage        equal different  absent  error skipped
document        82         0       0      1       0
plan            11        72       0      0       0
requests         0         0      83      0       0
lifecycle        0         0      83      0       0
  document   wrong-exit-0=0 refused-by-name=0 equal=82 error-nonzero=1
  plan       wrong-exit-0=1 refused-by-name=71 equal=11
  requests   wrong-exit-0=0 refused-by-name=0 equal=0 absent=83
  lifecycle  wrong-exit-0=0 refused-by-name=0 equal=0 absent=83
furthest: none=1 document=71 plan=11 requests=0 lifecycle=0
```

Adapters: `native/acceptance/ladder.d/{document,plan,requests,lifecycle}.json` call `native/acceptance/ladder_adapters/<stage>.py`; each takes `--binary PATH`. Result schema and normalizer are in [LADDER.md](LADDER.md); 17 tests in `test_ladder.py` pass.
