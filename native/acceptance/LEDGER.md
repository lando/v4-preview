# Compiled parity ledger

**Release blocked.** Compare like-for-like runs using the original 941
cases. Marker probes measure fallback discovery across ten filename layouts.
They have a separate denominator. Grouped contracts require every spelling
of the same help owner to match. They describe the tested behaviors only.

| Candidate | Original raw cases | Functional cases | Grouped contracts | Marker probes |
| --- | ---: | ---: | ---: | ---: |
| Prototype `48d4e9187` | 691/941 | 23/273 | 23/189 | 668/668 |
| Foundation `cddee42c8` | 12/941 | 12/273 | 6/189 | 0/668 |
| Integrated CLI `ecae88a45` | 884/941 | 216/273 | 132/189 | 668/668 |

The prototype matched completion and discovery. The foundation matched
version, root help, all help, an unknown command error and eight help
spellings. Only two help groups matched all their spellings. Its router had
no registered handlers. The 929 differences all began with an explicit
preview refusal. None of the 1,607 full guide scenarios ran on either build.

## Foundation controls

A clean detached build at `cddee42c8272268fc0feafd6ef601650c0c02d82`
used `LANDO_CORE_VERSION=4.0.0-dev+48d4e9187` and the same compiled reference
identified below. The staged binary was 452,936 bytes, SHA-256
`c7d983200b29b349c213c4ac4d4763b904119d16890969495884cc5634b21266`.
Three Blood notices raised its staged size to 483,886 bytes. All 69
foundation smoke comparisons passed independently of this wider matrix.

Only three of nine repeated workloads matched on every sample. Fresh
process p50 / p95 over 20 samples per binary on Linux x64 follow.

| Workload | Reference ms | Reference KiB | Foundation ms | Foundation KiB |
| --- | ---: | ---: | ---: | ---: |
| cli/version | 25.179 / 38.630 | 27,804 / 28,060 | 2.420 / 4.285 | 824 / 924 |
| cli/help | 31.035 / 56.187 | 35,996 / 36,380 | 1.881 / 3.199 | 952 / 1,060 |
| cli/unknown | 387.865 / 895.620 | 114,140 / 114,844 | 2.696 / 4.324 | 824 / 852 |

## Expanded gate control run

The 108-case slice ran
against the same **standalone foundation** as a control with one sample per
workload. It matched 16 cases, explicitly refused 91 and missed the reference
suggestion for `startt --format=json`. All compiled reference controls passed,
including the corruption miss and subsequent read-only checks. The original
prototype separately passed the 23-case completion and discovery selection.

The final comparator replayed 2,060 saved process observations from the 941
legacy cases and the 52 additions, verifying each stream digest. The two runs
used identical staged manifests and inventory hashes. Across 325 functional
cases the foundation returned 24 matches, 300 refusals and one other mismatch.
That covers 18 of 240 grouped contracts. All 668 marker probes were refused.
This one-sample verification gives no additional timing credit. No native
cache writer, integrated config command or template handler was verified.

## First integrated CLI

The independent Linux x64 build at `ecae88a451c1f7c3c5de5fe564fe590d9259b84b`
used the same version and compiled reference as the foundation. The prior
993-case report SHA-256 was
`ecc399bee51601264f88741d328313b278946ce0001cf8b89f205741f5502201`.
Replaying 2,402 saved process observations with the extended comparator
verified all stream digests and reproduced every comparison. This replay
cannot retroactively verify new snapshot checks.

| Selection | Matches | Explicit refusals | Other differences |
| --- | ---: | ---: | ---: |
| Prior full matrix | 909/993 | 83 | 1 |
| Prior functional | 241/325 | 83 | 1 |
| Prior slice | 52/108 | 55 | 1 |

157 of 240 grouped functional contracts passed. The suggestion for
`startt --format=json` differed. All 668 marker probes matched. No actual
guide scenario ran.

**Size discrepancy.** Two clean builds with Blood 0.0.26 and Clang 19.1.7
produced an identical 1,571,224-byte executable, SHA-256
`1ee7abca525ab5601908c1b4b768e93233ecddc9bf684d9dfc0db9bdef6526f9`.
Three pinned notices added 30,950 bytes, making the stage 1,602,174 bytes.
The summed gzip-9 size was 656,282 bytes. At this revision `native/PORTS.md`
reports 1,558,936 executable and 1,589,886 staged bytes with a different
hash. Both figures undercount these builds by 12,288 bytes. Cause unknown.
The direct dependency was `libc.so.6`, with loader
`/lib64/ld-linux-x86-64.so.2` and GLIBC_2.34 required. These system files
are outside the install.

Six of nine prior workloads qualified for comparison over 20 fresh
processes. Entries show p50 / p95. Recipe listing and both config workloads
failed parity.

| Workload | Reference ms | Reference KiB | Native ms | Native KiB |
| --- | ---: | ---: | ---: | ---: |
| cli/version | 16.058 / 25.775 | 27,808 / 27,936 | 1.714 / 2.646 | 1,396 / 1,532 |
| cli/help | 24.981 / 31.760 | 36,124 / 36,380 | 1.816 / 2.202 | 1,660 / 1,852 |
| cli/unknown | 248.062 / 322.446 | 114,460 / 114,972 | 1.855 / 2.266 | 1,468 / 1,532 |
| completion/bash | 35.985 / 40.098 | 40,232 / 40,484 | 2.631 / 5.824 | 2,044 / 2,172 |
| discovery/absent | 36.566 / 45.895 | 40,612 / 40,868 | 2.386 / 2.924 | 2,044 / 2,172 |
| discovery/parent | 35.743 / 62.746 | 40,924 / 41,052 | 2.555 / 5.408 | 2,044 / 2,172 |

## Next slice controls

The 146-case `next` selection used those same two installs on Linux x64,
including the reference helper stubs. The harness was based on
`9c25d6c689e7b759db83e55ad231531c3e23ae26`. Candidate **ecae88a45**
predates the next product integration. Report SHA-256
`066faf669a074a0568630b6feb9791395ddc9cfee398288e17cadfafd010da09`.
All 298 process observations replayed exactly. Reference checks, source and
stage stability and notice checks passed. One sample gives no timing credit.

| Family | Selected | Matched | Refused | Different |
| --- | ---: | ---: | ---: | ---: |
| Prior authored views, validation and JSON metadata | 47 | 0 | 47 | 0 |
| Selectors | 36 | 0 | 36 | 0 |
| Strict validation | 10 | 0 | 10 | 0 |
| Text metadata | 37 | 0 | 37 | 0 |
| Installed plugin | 16 | 0 | 6 | 10 |

Zero of 115 selected contracts passed. The earlier CLI omitted installed
commands from help and completion and returned an unknown-command JSON
error in each scope. The unregister workflow missed initial discovery.
All ten strict cases were refused, including the five valid inputs.
No invalid input was accepted. The other 278 functional cases and all
668 marker probes were unselected. A separate positive control matched
version, Bash completion and parent discovery. Adding the stale-source
workflow produced the expected cache refresh refusal.

The pinned lifecycle plan verified 14 assertions and cleanup as source.
The pipe fixture at `9c25d6c68` passed 23/23 synthetic tests with Blood
0.0.26. Fixture SHA-256
`04d741639f69b0e272050b199b6024bf325f0bf46ccee772ffc7ea024104e4c6`.
No live engine, container, guide scenario or provider-backed CLI operation
ran. Linux arm64, both macOS and both Windows targets remain missing.

### Workspace and snapshot follow-up

The 146-case report above predates content hashing in read-only snapshots.
Six cases reran with hashing enabled against the same installs. Bash completion
and parent discovery matched. The missing merged text selector, invalid cron
and recipe listing were refused. The app unregister sequence differed. All
reference, notice, stage and harness integrity checks passed.

The provider subtree at public `ff2b1468a5d60133b7e2925a8ac6dccf476f2a6b`
matched the local base. Its three declared members passed frozen checking
and all 23 pipe tests after staging. A separate synthetic five-package
workspace added `disposable` and `schedule`. A minimal fixture depending
on both through a transitive import checked, built and exited 0 offline.
This exercises staging only. The queued provider implementation remains
untested until published.

## Prototype controls

Debian 13 Linux x64, Bun 1.5.0, Clang 19 and Blood
0.0.26. Both binaries were compiled in a disposable clone at
`48d4e918701ed311fcef13826167c09619fdc4f2`. The TypeScript CLI reports
`4.0.0-dev+48d4e9187`. The prototype reports `4.0.0-dev+c16b33879`.
No version substitution or index adapter was used.

### Prototype scope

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

### Prototype staged bytes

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

### Prototype process measurements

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

### Other prototype checks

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
