# Fresh historical gate report

Pinned unmodified gate: `native/acceptance/gate.py` at blood
`851b4376a9b6b4bcb0534ed0d648583a0e83f4a1`, against a clean disposable clone
of `48d4e918701ed311fcef13826167c09619fdc4f2`. No gate, expectation or input
file was edited.

- Gate command: `python3 -B native/acceptance/gate.py SOURCE REFERENCE CANDIDATE OUT --suite all --samples 1`
- Source clone: clean checkout of `48d4e918701ed311fcef13826167c09619fdc4f2` (Bun 1.5.0), inventories match.
- Reference: `48d4e9187` `core/dist/lando`, SHA-256 `3adc9e435a889c237c4f6f199034ac590f94f107bde801afbb7e5bf09a2e5a42`, 281,516,560 bytes.
- Candidate: blood head built with `LANDO_CORE_VERSION=4.0.0-dev+48d4e9187`
  and Blood 0.0.26, staged at `native/dist` (5 files, 3,661,455 bytes),
  `lando` SHA-256 `db2c591141b0008477e8df5f58e4839800d713af2fed1cf9965408f273519919`.
- Full report: `/tmp/opencode/acceptance/gate-out/report.json` (sample count 1;
  functional counts; timing not claimed from this run).
- Host: Linux x64; other five platforms remain missing as the gate reports.

## Counts

| Metric | Result |
| --- | --- |
| Functional cases | **398 / 424** pass (11 unimplemented, 8 mismatch, 7 missing-index) |
| Grouped contracts | **289 / 309** pass (20 failed) |
| Marker probes | **668 / 668** pass |
| Raw cases | 1,066 pass / 1,092 |
| Release | blocked (`selected_cases=false`, `platform_coverage=false`, `evidence_complete=false`, `selected_latency_reduced=false`) |
| Integrity checks | `blood_notices=true`, `reference_controls=true`, `harness_unchanged=true`, `assets_unchanged=true` |
| Strict false acceptance | none |
| Legacy 941 subset | 271/273 functional pass (1 unimplemented, 1 mismatch) |

## Every non-passing functional case (26)

### Cache index format (7 `missing-index`, 1 `mismatch`)

`cache/corrupt`, `cache/fresh`, `cache/recompile`, `cache/stale-dependency`,
`cache/stale-layer`, `cache/stale-lock`, `cache/stale-source`, and
`flow/cache`.

Cause for all eight: `app:cache:refresh --format=json` succeeds, but candidate
publishes `cache/apps/<app>-<key-hash>/commands.v1.json` where the reference
publishes `cache/apps/<app>-0bb8132226a4/commands.bin`. The JSON differs in
`appCommandCachePath`; the seven cases that inspect the published tooling index
therefore fail `indexes` as well. `cache/corrupt` also reports step 3
`corruption_applied` false because there is no reference-shaped index to
corrupt. No case passes by translating one private cache format to the other.

### Installed plugin discovery (7 `mismatch`)

`installed/system/list`, `installed/user/list`, `installed/app/list`,
`installed/system/complete`, `installed/user/complete`,
`installed/app/complete`, and `installed/app/unregister` (7 total; app/unregister
also has completion steps).

Cause: candidate help/completion does not discover the installed `@example/fx`
plugin descriptor. `help --all` omits the `fx:dump` row; completion returns only
`lando-completion 1 none` instead of appending `fx:dump\tRun fx:dump.`.
`installed/app/unregister` fails at step 0 and step 1 for the same reason and
since discovery never starts, unregister has no observable effect.

### Installed plugin help (9 `unimplemented`)

`installed/system/direct`, `installed/system/alias`, `installed/system/json`,
`installed/user/direct`, `installed/user/alias`, `installed/user/json`,
`installed/app/direct`, `installed/app/alias`, `installed/app/json`.

Cause: candidate returns `NativeUnsupportedError` (exit 2) for `fx:dump --help`,
`help fx:dump` and JSON help. The reference renders the installed plugin's
command help text and command-help JSON envelope for each scope.

### Invalid version range validation (1 `unimplemented`)

`strict/version/invalid`.

Cause: for `lando: "not a range"` the reference returns exit 1 with
`LandofileParseError` and remediation naming `.lando.yml` and the offending
range. Candidate returns exit 2 `NativeUnsupportedError` instead of the
validation diagnostic.

### Init/edit flow (1 `unimplemented`, plus the init UUID difference)

`flow/edit`.

- Step 0 (`init . --recipe=empty --name=shop --yes --format=json`): values
  match except `result.receipt.id`, a fresh per-run UUID (reference
  `88f9bec8-...`, candidate `0c312133-...`). This is the one non-deterministic
  init UUID difference; no other step 0 field differs.
- Steps 1-8: `app:config`, `app:config set --local`, `app:config unset
  --dry-run`, `app:config get`, `app:config:unset` all return exit 2
  `NativeUnsupportedError`; the reference reads and writes
  `.lando.local.yml`. Tree differences follow from the missing local layer.
