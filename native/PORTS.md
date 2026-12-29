# Native parity ledger

Reference tree [48d4e918701ed311fcef13826167c09619fdc4f2](https://github.com/lando/v4-preview/tree/48d4e918701ed311fcef13826167c09619fdc4f2). Paths below start at the repository root.

The integrated CLI covers selected global flags, static text help, selected machine-readable built-in help, version, completion, static metadata, bounded config views, validation and lint. **0 of 119 static command contracts fully verified.** All groups below remain open, including the full version contract with app aliases and machine output. A route, a help entry or a passing prototype case alone earns no command credit. User plugins, scripts, tooling, tasks and app aliases form an open-ended additional surface.

## Canonical validation and authored selectors

The Linux x64 builds on `906a681f` use the published config projection
for single-layer JSON validation and raw/merged selector traversal.
Standard installed size is 2,519,710 bytes. Generic opt-z occupies
1,815,198 bytes with the three notices. No package grants changed.

Both builds matched 362/424 functional cases and 257/309 grouped
contracts. All 668 separate markers matched. Compared with `8e8ffb99`,
38 refusals became matches and no passing case regressed. The 30/36 selector
matches exclude six direct environment value reads. The 9/10 strict matches
exclude an invalid range whose reference error reproduces private input.
The full gate remains blocked by 52 refusals and 10 installed plugin
mismatches. One sample per workload does not qualify latency.

[Supplemental comparison](test-projection.py) matched 76/123 on each
build. These cover 40 projected issues, 17 validated inputs, 13 found
selectors including null and six missing selectors. The CLI refused
21 suppressed and 26 unknown cases. All 14 separate disclosure controls
refused. The matrix provides no execution or provider authorization.

## Stock descriptions on the pure config workspace

On the `ea4cbb5a` base the Linux x64 release grew from 2,476,472 to
2,521,528 executable bytes (2,552,478 installed with notices). All 28
descriptions use pinned declarative preparation data, a conservative
directory check and recomputed name-dependent output descriptors.
[Compiled tests](test-recipes.py) compare JSON and redirected text in
isolated projects and verify no native writes. Runtime inspection still
reports 13 conclusive, 14 preview and one refused by default. Remaining
gaps include ordinary shell profiles, nonempty project layers, runtime
projections, YAML, interactive formatting and initialization.

## Earlier bundled recipe inspection

Linux x64 release on the `c8dd0b42` base, Blood 0.0.26, measured 2,357,688
executable bytes and 2,388,638 installed bytes with notices (+233,472).
[Compiled comparisons](test-recipes.py) cover 28 stock JSON and 28 text
descriptions, all explicitly refused because directory readiness is unknown.
Six schema and projection controls matched the compiled reference exactly.

The native-only `--preview` inspection matched the separate app inspector
for 13 conclusive defaults, 14 deferred graphs and one refusal. Explicit
Node TS observations allow a synthetic preview only. These checks share the
app implementation. They earn no full description, guide or lifecycle credit.
No new platform has been verified.

## What closes a row

Record the candidate commit, reference build and platform. Run both installed executables against equivalent disposable fixtures with private HOME and Lando roots, no inherited credentials and telemetry disabled. Compare exit code, stdout and stderr byte for byte where deterministic. For generated IDs, paths and timing, document each normalization and compare the entire remaining envelope or frame sequence. Exercise failure, cancellation and refusal as well as success. Check file contents, permissions and side effects before and after. Record unsupported inputs and skipped cases alongside results. Keep provider, network and privileged operations confined to test doubles until separately authorized.

Start with `core/test/cli/{argv-walk,lando-flags,format-flags,help-dispatch,common-help,version,aliases,machine-output-conformance,broken-pipe.spawn,command-interruption}.test.ts`. Check command and global flag ownership around `--`, repeated values, unknown tokens, output selection, redirected streams, app-local overrides and diagnostics. Preserve machine tags, remediation, redaction and exactly one terminal result for a live stream.

## Static command inventory

The [registry](../core/src/cli/built-in-command-registry.ts) loads 43 `app`, 13 `apps` and 48 `meta` commands. The [metadata](../core/src/cli/built-in-command-meta.ts) adds 84 distinct aliases including `-v` and `--version`. The [27 topics](../core/src/cli/command-topics.ts) are help groupings. The two MCP-only app config reads and the MCP-specific template validation signature belong to MCP. Group names below refer to modules under `core/src/cli/command-specs/`.

| Open group | IDs | Required examples |
|---|---:|---|
| app-config | 10 | Layer provenance, lint locations, edit/set/unset, migration and translation preview, safe backups |
| app-lifecycle, app-destroy, app-trust | 10 | Refresh cache, check/info/open, plan before provider changes, consent, restore points, interrupted cleanup |
| app-exec | 4 | exec, logs, shell and ssh argument tails, stdin, TTY, exit status and signals |
| app-extensions | 5 | Agent skill install/update/remove, include lock update/verify |
| app-remote, app-share | 11 | Remote selection, setup, test, push/pull, tunnel listing and teardown |
| app-storage | 3 | Volume ownership, list, reset and prune safeguards |
| apps, apps-init, apps:create | 5 | Multi-app discovery, stale records, poweroff, GC, initialization and template creation |
| apps-scratch | 8 | Run/start, identity, status, logs, stop, destroy and GC |
| meta-basic | 11 | Version stamp, shellenv, completion, config, Bun and x command workflows, update/uninstall, snapshot/source GC, deliberate `meta:events:follow` refusal with remediation |
| meta-global | 18 | Global config stack, enablement, reconciliation, lifecycle, consumer boundaries and logs |
| meta-plugin | 9 | Install/remove, trust receipts, link/unlink, build/test/publish against fixtures |
| meta-recipes, templates excluding apps:create, template-trust | 7 | Recipe and template catalogs, validation plans, saved trust and revocation |
| meta-doctor, meta-mcp, meta-setup | 3 | Diagnostic status, MCP tool allowlist and sessions, setup preview and explicit consent |
| sql plugin | 9 | Import/export, snapshots, retention, recovery, reset, credentials and seeding |
| service-lando, schedule, github-actions plugins | 6 | Profile list/show, schedule list/run, workflow list/plan |

Recount built-ins from `BUILT_IN_COMMAND_IDS` and `BUILT_IN_COMMAND_ALIASES` after reference codegen. Count plugin commands from `BUNDLED_COMMAND_DESCRIPTORS` built from [the ship list](../core/build.config.ts) and plugin manifests. Preserve user workflows behind `meta:bun` and `meta:x` as explicit open design work under the no-runtime-Bun constraint. Also test the internal completion protocol with Bash, Zsh, Fish and PowerShell (including `pwsh`), valid and stale caches, discovery without execution, and no cache repair on Tab.

## Package and test inventory

The reference contains **4,354 tracked `*.test.ts` files**, including 148 `*.integration.test.ts` and 69 `*.scenario.test.ts`. These are file counts, with no assumption that a file runs on every platform. None of these suites is credited as ported here. Recount with `git ls-tree -r --name-only 48d4e9187 | grep '\.test\.ts$' | cut -d/ -f1 | sort | uniq -c`. Use [test selections](../scripts/test-selections.ts) to distinguish unit, live and manual gates.

| Open reference packages (test files) | Additional acceptance |
|---|---|
| core (1,341 including 628 CLI), sdk (421), engine (1,078) | Embedding, API 4 extensions, schemas, event and operation ordering, prompts, cancellation, state recovery and provider capabilities |
| landofile (145), paths (13), state-store (34), managed-file (11) | Discovery, layered YAML and TypeScript trust, includes, path handling, locks, atomic writes, persisted artifact interoperability |
| container-runtime (247), data-mover (35) | Provider operations, helper protocol, stream transport, restore and cleanup |
| http-client (25), git (6), source-acquisition (26), scaffold (4) | Egress policy, source provenance, cache invalidation, safe extraction, 28 recipes and 8 template manifests |
| mcp (55), redaction (34), renderer (17), telemetry (6) | Session isolation, sensitive output, terminal and machine renderers, opt-out and tracing |
| plugins (823 across 17 packages) | See breakdown below |
| docs (15), scripts (18) | Guides, distribution, code generation and repository gates |

All 17 bundled plugin contracts remain open. Counts reconcile to the plugin row above.

- Providers and networking include provider-lando (123), provider-docker (53), provider-podman (28), proxy-traefik (97), ca-mkcert (18), file-sync-mutagen (17), ssh-agent (4) and secret-store-1password (5).
- App behavior includes service-lando (220), sql (91), lando3 (61), github-actions (32), schedule (11), lando4 (3) and template-mustache (3).
- Presentation includes renderer-lando (54) and notify-lando (3).

Separately track 72 `core/container-helper/**/*_test.go` files and 50 `*.cases.ts` companions (44 docs, 6 templates). No helper, live provider, guide journey, release, plugin-host or persisted-state interoperability certification is implied by CLI smoke results.

## Platform and distribution gates

Of [six release targets](../scripts/ci-platforms.ts), only Linux x64 is targeted for this development build. Linux arm64, Darwin arm64 and x64, and Windows arm64 are unsupported. The separate Windows x64 workflow [run 52400736182](https://github.com/lando/v4-preview/actions/runs/52400736182) qualified the size-optimized package at `88483a3e` (1.26 MB installed). This candidate has no Windows qualification. Other targets are outside the reference matrix. Linux x64 still needs portable glibc, installation, offline first launch, update and uninstall checks. Track executable, detached libraries, helper binaries, required data and notices together, with optional assets separate. Report fresh-process timing only for cases with matching behavior. A helper-stub reference or a partial command set cannot establish full release savings.

## Effective lint host correction

The correction after `f9ce1d58` requires a complete names-only installation
observation. The reference applies generic and friendly environment overlays
in `paths/src/overlay.ts`, reads disabled plugins in
`engine/src/runtime/cli-options.ts`, and calls the planner in
`engine/src/operations/app-config-lint.ts`. Proxy and CA settings can also
affect planning through `sdk/src/network-trust/index.ts`. An absent config
file alone cannot establish default settings. See [host controls](test-lint.py).

The narrow lint follow-up permits three more environment names.
`paths/src/overlay.ts` has no overlay or root mapping for `TERM`, `PWD`
or `USER`. The terminal and shell consumers in `core/src/cli/help-style.ts`,
`exec-host-io.ts` and `commands/shell.ts` are outside redirected JSON lint.
The tested path uses the real working directory even with an incorrect
`PWD`. Six synthetic profiles matched the reference, including real empty
config and cache directories. Eight controls refused hidden contents,
symlinks, files and disabled plugins. No additional values are read.

With the harness from `2f8a060845607d0e15c5ecddd884a0dff81c5be4` and the
pinned Linux x64 reference, the corrected executable matched 22/68 selected
functional cases, with 46 explicit refusals and zero executed mismatches.
The 36 full guide selector cases remain outside the safe projection and
all ten strict inputs refused, including five valid inputs. The run excluded
356 other functional cases and all 668 marker probes. The selected gate
remains blocked. The corrected executable measured 2,124,216 bytes and the
installation measured 2,155,166 bytes including notices.

## Lint, version help and static config checkpoint

The Linux x64 build from this change used the suite published at
`9b13c008710b195cd71e39698976ff2e11052a60`. Against the pinned compiled
reference it passed **288/325 functional cases** (203/240 grouped), including
all six lint fixtures, five default config cases and the version help envelope.
There were 37 explicit refusals, zero executed mismatches and zero reference
errors. The release gate remains blocked by 28 recipe previews, seven cache
cases and two workflows. Separately, 668 marker probes passed. They exercise
discovery only. None of the 1,607 guide scenarios was executed in this run.
The expanded 424-case functional suite was unavailable in this checkout.
One sample per workload cannot establish a latency result.

The release executable measured 2,115,992 bytes and the installation with
notices measured 2,146,942 bytes. A separate size-optimized Linux x64 build
measured 1,501,592 and 1,532,542 bytes respectively and passed smoke only.
The other five release targets remain unverified for this change.

### Boundaries for differential testing

- Compare exit code and both streams in equivalent private roots. Config
  file diagnostics contain absolute paths. Reuse the fixture path and run
  native first. Check that reads leave the fixture unchanged.
- `app:config get` and `--path` share a bounded selector parser. Test dotted
  names, quoted bracket keys, array indices and missing paths separately.
  Check eligibility of the entire layer before any field projection. Numeric
  keys versus array indices, variants and sensitive or dynamic contexts
  require separate coverage. A successful selector on a reduced fixture
  gives no credit for a refused guide.
- `app:config:validate` requires a decoded root, no diagnostics, and neither
  truncation nor an inconclusive report for success. Only explicitly mapped
  errors produce status 1. Treat unsupported status 2 as uncovered for both
  valid and invalid inputs. Lint has its own static eligibility checks and
  projects a load failure with `ok: true`, `valid: false` and status 1.
  None of these results permit execution.

## Read-only command checkpoint before SDK integration

The Linux x64 candidate passed **72/108** functional cases in the independent
harness's slice suite, with 36 explicit refusals and zero mismatches or
reference errors (71/107 grouped contracts). The selected gate exited 1.
All five authored views, five validation cases, eight template descriptions,
the bundled recipe list and the typo suggestion matched. The remaining cases
require 28 full recipe previews, seven cache workflows and machine-readable
help. This run excluded 217 other functional cases and all 668 marker probes.
One sample per workload provides no latency claim.

The normal release executable measured 2,021,784 bytes, 2,052,734 installed
with notices. The separate Linux x64 size-optimized smoke build measured
1,419,672 bytes, 1,450,622 with notices. The standalone approval fixture,
provider operations and live user data were outside this exercise.
The root workspace has explicit Fs, Env and Stdio only. Config views
require explicit raw or merged source. The stricter validator can reject
even valid inputs outside its domain. No provider authorization follows.

## Published integration checkpoint

The independent Linux x64 gate on `ecae88a451c1f7c3c5de5fe564fe590d9259b84b`
measured **1,602,174 installed bytes** including the three notices. The older
pre-replay build was 12,288 bytes smaller. The published product passed
241/325 functional cases, with 83 refusals and one mismatch (typo suggestion).
It passed 157/240 grouped contracts. All 668 separate marker probes matched.
The combined tally was 909/993. The 108-case slice passed 52 with 55 refusals
and the same mismatch. Reference controls had zero errors. Only six workloads
qualified for timing. No marker is evidence of a complete guide scenario.
Release remains blocked by unsupported behavior, missing native platforms,
partial packaging with a helper-stub reference and unverified workflows.

## Historical foundation checkpoint

Linux x64, Clang 19.1.7, Blood 0.0.26, Bun 1.5.0 reference stamped
`4.0.0-dev+48d4e9187` with compile-only container helper fixtures. The
[reproduction steps](README.md) use empty app and user roots. The release
entry points matched all 69 cases in [smoke.py](smoke.py), covering root help,
12 topic pages, the complete default listing, selected global flag and alias
forms, version projections, output formats and representative failures.
Five Blood tests, the relocated default build, and the compiled disposable
handler registration test passed. The reference typecheck and 138 tests in
seven CLI files passed with the helper fixture. The initial two compiled test
failures without helper notices cleared on that rerun.

Still open within this slice are full command-specific help, machine help,
TTY width and wrapping, typo suggestions, multiword ownership, jq, global
configuration and environment selection, app discovery, redaction equivalence,
interruption, receipts, sudo checks and command-specific passthrough. The
bounded diagnostics here can replace unsafe or long inputs with a placeholder.
Use synthetic fixtures only. Outside those seven reference files, 4,347
TypeScript test files were not run. No Go, live, guide or release gates ran.

[Measured payloads and hashes](baseline.json) cover the installed native files
and the single reference executable. Each timing is median / p95 in ms across
30 fresh processes per build, warm OS cache. The reference omits real helper
bytes and the native slice omits most product functionality.

| Build | Executable bytes | Required bytes | Required gzip-9 bytes | --version | --help |
|---|---:|---:|---:|---:|---:|
| Reference | 275,954,192 | 275,954,192 | 150,425,139 | 15.47 / 23.63 | 23.95 / 42.37 |
| Native foundation | 452,936 | 483,886 | 202,729 | 1.62 / 2.61 | 1.70 / 2.75 |

### Separate static guide sample

The pinned scripting and shell-completion sample includes 31 invocations
across seven scenarios. The Linux x64 parent `b85fb3b36` matched 16 and
completed three scenarios. The standard and size-optimized builds each
matched 30 and completed six. These counts exclude six additional shell
alias comparisons and 18 refusal controls. They add no cases to the 424
functional checks or the 668 marker probes.

| Scenario | Parent exact | Candidate exact |
| --- | ---: | ---: |
| list-version-json-keys | 2/2 | 2/2 |
| reject-unadvertised-formats | 3/3 | 3/3 |
| streaming-commands-offer-ndjson | 2/4 | 4/4 |
| read-flag-placement-from-help | 0/5 | 4/5 |
| help-refuses-table-and-ndjson | 0/3 | 3/3 |
| print-the-script | 9/9 | 9/9 |
| shellenv-registers-completion | 0/5 | 5/5 |

The incomplete scenario includes `help -hh --format=json`. Static descriptors
cannot substantiate the reference's discovered plugin and tooling status.
The [runner](test-static-guides.py) requires an explicit refusal for this call.

The subsequent Linux x64 release build also matched the four invocations
in `reject-json-jq-conflicts`, including the repeated NDJSON assertion.
The expanded sample totals 34/35 exact and 7/8 complete. The original seven
remain at 30/31 and 6/7. Thirteen additional conflict comparisons and
21 refusal or disclosure checks are separate. No filter was evaluated.

### Installed help integration boundary

A disposable root build using the published V1 SDK matched nine text
captures across system, user and app scopes. Three JSON projections differ
from the reference by the implementation status. The normal CLI lacks the
trusted observation provider, so these earn **zero installed-case passes**.
The 16 installed cases include three completions and one mixed unregister
workflow outside the help comparison. The 424 functional denominator and
668 separate marker probes are unchanged. Dynamic discovery, authored
aliases, live implementations and non-Linux hosts remain unverified here.
