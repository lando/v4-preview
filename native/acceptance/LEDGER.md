# First parity ledger

**Release blocked.** Debian 13 Linux x64, Bun 1.5.0, Clang 19 and Blood
0.0.26. Both binaries were compiled in a disposable clone at
`48d4e918701ed311fcef13826167c09619fdc4f2`. The TypeScript CLI reports
`4.0.0-dev+48d4e9187`. The prototype reports `4.0.0-dev+c16b33879`.
No version substitution or index adapter was used.

## Scope

| Family | Exact matches | Differences | What was exercised |
| --- | ---: | ---: | --- |
| General CLI | 0 | 4 | Version, root help, all help, unknown command JSON |
| Command help | 0 | 204 | 119 catalog entries, 203 spellings plus help |
| Recipes | 0 | 29 | List and describe all 28 bundled recipe IDs |
| Completion | 8 | 0 | Four shells, option values and protocol errors |
| Discovery | 15 | 0 | Absent, parent, stop and 12 YAML or TS layer markers |
| Guide marker probes | 668 | 0 | Completion fallback from a child directory |
| Guide lint | 0 | 6 | Six reviewed YAML fixtures, including typed-spelling failure |
| Config | 0 | 5 | Three layered views, malformed YAML and missing app |
| Stateful flows | 0 | 2 | Cache refresh then completion, init through local edits and recovery |

The 668 roots yield ten filename layouts. 582 have only `.lando.yml`, 42
have no marker copied, 17 only `.lando.stop` and 27 roots with other marker
combinations. Repetition dominates the counts. Marker detection does not
validate file contents. Only six roots received CLI lint (662 excluded).
Three nested YAML apps and six recipe fixture overlays have no dedicated
coverage. No guide scenario ran. No recipe was scaffolded beyond `empty`.
Help tests do not exercise command implementations. Live start, stop,
destroy, networking, platform setup, migration of user state, plugin/SDK
behavior and provider integration remain unverified.

The inventory has 301 guides, 1,607 scenario variants, 4,426 test files
(4,014 unit-owned) and 63 named selections. None ran against the native
candidate as complete upstream suites. Of the six CI targets, Darwin x64
and arm64, Linux arm64 and Windows x64 and arm64 were missing, with Windows
arm64 a compile-only reference target. No cross-build was attempted.

## Staged bytes

| Installed path | Bytes |
| --- | ---: |
| Reference lando | 275,954,192 |
| Prototype lando-blood | 1,489,360 |
| licenses/QUICKJS-LICENSE | 1,130 |
| licenses/blood/LICENSE | 1,064 |
| licenses/blood/THIRD-PARTY-NOTICES.md | 27,891 |
| licenses/blood/UNICODE-LICENSE.txt | 1,995 |
| **Prototype total** | **1,521,440** |

Bootstrap installed and generated successfully, then exited 1 for an absent
cached container helper. The reference embeds repository stubs instead.
No setup downloads, live helpers or runtime bundles were installed. These
are complete raw **staged** sizes. Actual production footprint is unknown.

| SHA-256 | Value |
| --- | --- |
| Compiled source digest | `5bf683e5abd7255b3ddf99f22a9fb049af075d9f2c1d6ae1a9d5df525af47d88` |
| Reference | `ab266104cf0c155cf451ac4f566f47e615dbe26fb0cf357c0eccd856f5c845f8` |
| Prototype | `8293220971bd96d1fc6b060cc9438d650ed4b202733b4f1f0d6c5601cc2a768f` |

## Process measurements

The full gate exited 1 with 691 exact matches, 250 differences, no reference
errors and no excluded cases. The final comparator rechecked all 2,242
recorded process observations and both install manifests after cleanup.
Each row shows p50 / p95 across 20 launches per binary. Dashes mean output
or status differed and timing cannot establish an improvement.

| Workload | Reference ms | Reference KiB | Prototype ms | Prototype KiB |
| --- | ---: | ---: | ---: | ---: |
| cli/version | 18.499 / 29.396 | 27,804 / 28,060 | — | — |
| cli/help | 29.964 / 47.470 | 35,996 / 36,256 | — | — |
| cli/unknown | 298.426 / 374.012 | 114,460 / 114,780 | — | — |
| recipes/list | 358.296 / 639.533 | 123,548 / 125,020 | — | — |
| completion/bash | 45.139 / 65.040 | 40,228 / 40,360 | 2.348 / 4.508 | 1,552 / 1,616 |
| discovery/absent | 46.647 / 72.320 | 40,484 / 40,740 | 2.422 / 4.453 | 1,552 / 1,616 |
| discovery/parent | 51.050 / 91.530 | 40,796 / 41,052 | 2.246 / 4.911 | 1,492 / 1,604 |
| config/json | 655.986 / 794.812 | 168,916 / 173,040 | — | — |
| config/malformed | 404.410 / 483.500 | 152,660 / 153,816 | — | — |

## Other checks

- The 23-case selected completion and discovery run exited 0. Four driver
  unit tests passed, including a real subprocess, stream and state mutations,
  selection, percentile checks and stage accounting. Ruff, Biome on the
  inventory adapter and strict C compilation passed.
- In the disposable reference checkout, `bun run typecheck` and
  `bun run lint` exited 0 (eight warnings and ten informational diagnostics).
  Seven CLI test files ran, leaving 4,419 inventory files outside this
  reference test selection. The first run passed 134 of 135. The fresh-index
  completion test hit its five-second timeout during concurrent builds and
  tests. All 135 passed on rerun with the command below.
- Prototype frozen lint, seven Blood tests, the plugin smoke check, 40
  standalone completion cases and the unified validation comparison
  (12 comparisons and four explicit refusals) passed. The original
  fresh-index adapter comparisons were skipped. The differential cache
  workflow used the real index directly and failed. The legacy benchmark
  script and full upstream suite were not run.

```bash
bun test --timeout 30000 core/test/cli/completion-protocol.test.ts \
  core/test/cli/unified-command-catalog.test.ts core/test/cli/plugin-command-catalog.test.ts \
  core/test/cli/command-namespace-parity
```
