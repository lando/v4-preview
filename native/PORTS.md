# Native parity ledger

Reference tree [48d4e918701ed311fcef13826167c09619fdc4f2](https://github.com/lando/v4-preview/tree/48d4e918701ed311fcef13826167c09619fdc4f2). Paths below start at the repository root.

The integrated CLI covers selected global flags, static text help, version, completion and a separate read-only YAML fold diagnostic. **0 of 119 static command contracts fully verified.** All groups below remain open, including the full version contract with app aliases and machine output. A route, a help entry or a passing prototype case alone earns no command credit. User plugins, scripts, tooling, tasks and app aliases form an open-ended additional surface.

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

Of [six release targets](../scripts/ci-platforms.ts), only Linux x64 is targeted for this development build. Linux arm64, Darwin arm64 and x64, and Windows arm64 and x64 are unsupported. Other targets are outside the reference matrix. Linux x64 still needs portable glibc, installation, offline first launch, update and uninstall checks. Track executable, detached libraries, helper binaries, required data and notices together, with optional assets separate. Report fresh-process timing only for cases with matching behavior. A helper-stub reference or a partial command set cannot establish full release savings.

## Integrated CLI checkpoint

Built on `7702b800f95637a0df5685e336490f63e1ebea25` for Linux x64 with
Blood 0.0.26, Clang 19 and the same helper-stub reference stamp as below.
Only the CLI, support, UI, discovery and config packages are connected.
SDK and platform also participate in workspace tests. The installer verified
one locked dependency, Blood YAML. The generated catalog contains 104 built-in
pages, 12 topics, a root and a full listing. Topic names take precedence over
command aliases in help. The listing includes unimplemented commands.

- The frozen workspace passed 58 tests. Lint reported one advisory on
  `ui.Committer` copy semantics. The compiled temporary handler checked route
  registration, preserved argv and internal dispatch. Its build fixture also
  rejects a different config lock, unexpected staged source and symlinked files.
- The relocated executable passed 156 UI, help, global flag, shell and version
  comparisons and 22 completion comparisons against the compiled reference.
  Both streams and status are exact. Additional checks exercised broken pipes,
  bounded diagnostic tokens, read-only fallback and stale alias isolation.
- Eight synthetic fold checks cover layer omission, malformed inputs, conflicting
  forms, no writes and no user key, path or value disclosure. This diagnostic
  has no reference equivalent. It does not run schema validation. The standalone
  config decoder still omits 33 of 102 checks. No cached command is authorized.
- Synthetic Linux, macOS and Windows labels exercise formatting only. The OS
  comes from Blood's build target. The host CPU query may differ from the
  executable architecture under translation. Five targets lack native runs.

The release build is 1,558,936 executable bytes, 1,589,886 with notices and
649,967 summed gzip-9 bytes. Its only direct shared library is libc. SHA-256
`7a14f9be503cd314f80f92a83319b60d360710e2bb39a98dcf768c080af4146f`.
The platform driver's separate generic size-optimized build is 1,096,088 bytes
and 1,127,038 with notices. Only its relocated-style smoke checks ran.
Both omit most workflows. These figures do not establish release savings.

The earlier 941-case gate at `eebf91b78` ran against a separate install
verified byte-identical after the latest rebuild. It passed 216/273 non-marker
comparisons (4 CLI, 8 completion, 15 discovery, 189 help). The 57 mismatches
were 15 bundled plugin help pages, 28 recipe details, one recipe list, five
config views/errors, six lint cases and two flows. All 668 marker probes
matched. Zero complete guide scenarios ran. Release remains blocked.
The newer acceptance matrix is pending independent evaluation.

Six of nine workloads qualified for timing. Across 20 fresh launches each,
median / p95 in ms was 1.55 / 2.07 for version and 1.68 / 3.23 for help,
against 14.55 / 19.83 and 26.17 / 37.30 for the reference. Recipe list,
config JSON and malformed config failed comparison and earn no timing credit.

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
