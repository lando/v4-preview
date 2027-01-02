---
title: Contributor source map
description: Find Lando's package boundaries, source-build instructions, and validation tools.
---

# Contributor source map

Use this page to find the code and checks for a Lando change. To run an app rather
than work on Lando itself, use the [install guide](../alpha-install-and-bug-reports.md).
Read the root [repository instructions](../../AGENTS.md) and any package-specific
`AGENTS.md` before editing.

## Build from source

You need Git and Bun. Use the version pinned in [`.bun-version`](../../.bun-version). The minimum is `engines.bun` in the root [`package.json`](../../package.json). Node is not a supported host runtime. Use Bun for dependency installation, scripts, and tests.

Don't export `NODE_PRESERVE_SYMLINKS` in your shell profile. With it set, Bun loads each workspace package twice, so error checks fail in confusing ways. Repo commands, tests, the source CLI, and compiled builds refuse to run until you remove it. To clear it for a single command, put `env -u NODE_PRESERVE_SYMLINKS` in front.

`bun run typecheck` uses the type checker built into Bun. `bun install` provides TypeScript 7 as `tsc`, which `bun run typecheck:tsc` and the pre-PR gate run, and the TypeScript 6 compiler API as `@typescript/typescript6`. The [TypeScript 7 toolchain decision](./decisions.md#typescript-7-toolchain-decision) explains the layout.

Follow the [source-build steps](../alpha-install-and-bug-reports.md#option-2-build-from-source)
to clone the repository, install dependencies, and generate sources.

In a fresh checkout or a new `git worktree`, run one command from its root:

```bash
bun run bootstrap
```

It first checks the running Bun: below the `engines.bun` floor it stops and names
the install command for the pinned version, and a version other than the pin gets a
warning because CI and release builds use the pin. It then installs dependencies,
runs `bun run codegen` (including SDK declarations), and restores the container helper from a
per-user cache when any checkout on this machine already built it for the same
sources. It ends with a short report, or a JSON one with
`--json`. A `Ready` line means `bun run typecheck`, `bun test`, and
`cd core && bun run build` will work. When no cached helper matches, it exits
nonzero and names the next command, `bun run bootstrap --build-helper`, which
builds the helper with Lando and caches it for other worktrees. Running bootstrap
again is safe; most of its time goes to codegen.

Before building the container helper, configure a working provider using the
[platform-specific setup instructions](../alpha-install-and-bug-reports.md#choose-setup-for-your-platform).
For source-mode setup, substitute `bun core/bin/lando.ts` for `lando`; keep the
provider flag required by your platform.

The static Go helper in `core/container-helper/` builds inside a Lando container,
so you do not need Go on the host. Linux's full test suite needs the helper, and
CLI compilation needs it on every host. Rebuild it after changing helper sources
or the root `.lando.yml`; compilation rejects a stale helper. The
[helper build instructions](./ci.md#in-container-helper) cover prerequisites and verification.

## Find the owning package

| Path | Responsibility |
| --- | --- |
| `core/` | CLI, library API, bootstrap layer modules, and bundled-plugin wiring |
| `sdk/` | Public Effect Schemas, service contracts, event types, and errors used by plugin authors |
| `engine/` | Orchestration runtime and implementations of app operations |
| `container-runtime/` | Provider-independent container-runtime helpers |
| `plugins/` | Providers, services, proxy, certificates, file sync, renderers, and template engines |
| `recipes/` | Public recipe sources and their executable walkthroughs |
| `docs/` | User guides, generated reference pages, and contributor runbooks |
| `scripts/` | Code generation, validation, build, and release tools |
| `test/` | Cross-package and generated scenario tests |

Other private workspace packages own paths, persisted state, Landofile loading,
redaction, HTTP, managed files, data movement, telemetry, rendering, and MCP.
See [package boundaries](../../AGENTS.md#architecture-boundaries) for the detailed ownership rules.
Import public plugin contracts from `@lando/sdk`, not an internal implementation.
The [SDK instructions](../../sdk/AGENTS.md) describe its compatibility checks.

App operations use Effect and schema-defined contracts. The planner validates
provider capabilities before applying a plan. Provider plugins implement the
same `RuntimeProvider` contract; the runtime selects a provider for the app's plan.
The host-level global app owns shared services such as the proxy. App startup
starts required shared services rather than asking the user to launch them.

Foreground scratch apps have scoped cleanup; detached scratch apps have their
own lifecycle. Do not assume every scratch app disappears when a command exits.
The implementation lives in [`engine/src/scratch-app/`](../../engine/src/scratch-app/).

### Recover a Workspace request

The Workspaces controller lives in [`engine/src/workspaces/`](../../engine/src/workspaces/), with recovery coverage in [`engine/test/workspaces/`](../../engine/test/workspaces/) and public shapes in [`sdk/src/schema/workspace.ts`](../../sdk/src/schema/workspace.ts). Read [Recover a Workspace request](./workspaces.md) before writing a CLI command, SSH peer, or agent tool that carries requests and receipts for it.

### Change how builds record and reuse work

`BuildOrchestrator` and its helpers live in [`engine/src/services/`](../../engine/src/services/), in the `build-*` modules. Three boundaries there are easy to cross by accident:

- **Ownership.** Build results and saved step output belong to a build owner: the owner key of the app's canonical root, or the scratch id. Storage functions take that owner, never an app name, so two folders with the same `name:` can't read or delete each other's output. Derive the owner from a plan or from the root being torn down.
- **Settlement.** One place in each app phase records a step's result and then publishes that step's single terminal task event. The step runner only captures output. Publish a terminal event anywhere else and a result that failed to save can still be announced as complete. The image phase settles its task tree on every exit as well: complete, failed, or interrupted. Neither phase invents an exit code for work that never reported one.
- **Observation.** A `build.app` result is reusable only in the container that ran the step, and only while it is that step's most recent run there. During activation the phase receives the service observations that startup already made. A standalone build inspects each service once per phase. An observation without a container ID is a miss, not a reason to probe again.

The agent-facing rules are in [`core/AGENTS.md`](../../core/AGENTS.md#engine-operations-tier).

### Work on the GitHub Actions package

[`plugins/github-actions/`](../../plugins/github-actions/) is the bundled
`@lando/github-actions` plugin. It ships with Lando, is not published to npm,
and loads its commands lazily: until you run one, it adds only its command
descriptors to startup.
It contributes `github-actions:list` and `github-actions:plan`, and exports the
public operations `listWorkflows` and `planWorkflows` from
`@lando/github-actions/operations`, with their input and report schemas under
`/schema` and their tagged errors under `/errors`.
The command modules resolve the default `--root` and relative paths against
`RuntimeCwd` from `@lando/sdk/services`, never `process.cwd()`: the CLI, an MCP
call's `appPath`, and guide scenarios each supply their own directory.

Inspection and planning are offline and read-only. They read bounded workflow
files under `.github/workflows/`, report source-located facts and diagnostics,
and never execute a workflow, fetch an action or a reusable workflow, read git
or a Landofile, or use a provider or the network. Planning evaluates
expressions only against the event facts the caller supplies. Keep that boundary when changing
the package: reports carry names, identities, positions and declared requirements;
errors carry safe codes and remediation, never scripts, environment/input values
or raw upstream messages. Review essential metadata before sharing it. `assessment` stays
`execution-unassessed`; a clean report is not a compatibility verdict.

After the repository bootstrap, run the package's focused checks from the root:

```sh
bun test plugins/github-actions/test
bun run --filter='@lando/github-actions' typecheck
bun run test:affected --run
```

The last command selects `docs/guides/plugins/github-actions-inspection.mdx` or
`docs/guides/plugins/github-actions-planning.mdx` for changes to the sources
each guide owns, and runs their scenarios after the affected unit tests. The
guide scenarios run `lando github-actions:list` and `lando github-actions:plan`
against fixtures, so they own command flags, rendering, and the JSON envelope;
package tests own the operations and their edge cases.

Running Lando commands inside GitHub-hosted CI is a separate, existing workflow;
follow [Run Lando in GitHub Actions](../guides/install/ci-github-actions.mdx).

## Work on the CLI or compiled binary

Source and compiled entries share one native dispatcher in `core/src/cli/run.ts`.
Command declarations belong in `core/src/cli/command-specs/`, spec machinery in
`core/src/cli/spec/`, and invocation/render helpers in `core/src/cli/commands/`.
The built-in registry records whether each command is implemented or deferred.
Do not introduce a second dispatch path. See [CLI dispatch](../../core/AGENTS.md#cli-dispatch-single-native-engine).

Bootstrap layers are checked-in source under `core/src/runtime/layers/`.
Edit the module for the tier you are changing and update the runtime-service type
union in `core/src/runtime/layer.ts` in the same change. A command's declaration selects its bootstrap tier.

Standalone compilation targets `core/bin/lando.ts`, not the library entry point.
The build uses Bun compilation with bytecode for all six release targets.
Windows release binaries must be compiled on Windows to embed their icon and
version metadata. See the [Bun compiler decision](./decisions.md#bun-floor-decision)
and [release platform requirements](./release.md#platform-scope).

## Choose the checks for your change

Run commands from the repository root after installing dependencies, generating
sources, and building the helper when the selected tests need it.

| Command | Purpose |
| --- | --- |
| `bun run bootstrap` | Install dependencies, run codegen (including SDK declarations), and restore a cached container helper |
| `bun run gate:pr` | Typecheck, lint, generated-output drift, test ownership, boundaries, and guide drift against `origin/main` |
| `bun test` | Full test suite; live tests may have additional prerequisites |
| `bun run test:unit` | Unsharded run of the CI unit file set: every `*.test.ts` outside the dedicated library, recipe, docs and nightly suites |
| `bun run test:affected` | List the unit test files and home-guide scenarios your change selects; add `--run` to run them |
| `bun run test:selection <id>` | Run one named CI selection from `scripts/test-selections.ts`, exactly as its workflow job does |
| `bun run lint` | Report Biome formatting and lint diagnostics without writing |
| `bun run fix` | Apply every fixable Biome diagnostic, including import order |
| `bun run format` | Write Biome formatting changes only |
| `bun run codegen` | Regenerate catalog-owned sources and artifacts |
| `bun run lint:guides` | Validate executable-guide structure and Landofile examples |
| `bun run docs:check` / `bun run docs:test` | Check and test the Astro-owned docs tree |
| `bun run docs:dev` / `bun run docs:build` | Preview or build the documentation site |

The pre-PR gate does not replace tests. Root typechecking covers source,
non-docs test trees, and repository scripts; the docs checks are separate.
Each non-docs workspace test tree has a `test/tsconfig.json` for editor
diagnostics. It extends the root `tsconfig.test.json`; add one when creating a
test tree, but do not add it to the root project references.
Fetch `origin/main` before checking guide drift: the gate compares your
working tree, uncommitted files included, with the point where your branch
left `origin/main`, and it fails if that ref is missing. Use the [CI runbook](./ci.md)
to reproduce a specific job, including focused tests, guide checks, and
provider integration tests.

Executable guides check reader-facing workflows, while integration tests check
behavior against external systems. To write or debug one scenario, follow
[author an executable guide scenario](./guide-authoring.md). Guide fixtures
and `provider: test` can model operations without starting containers. They do
not prove live runtime behavior or produce a real transcript of every displayed
command. Use real-provider e2e scenarios for that evidence.

A test that drives Lando through its CLI or library API belongs in the
feature's home guide, even when it's an edge case or a regression the page
never mentions. Put it in a hidden step or a test-only scenario so readers
don't see it. Tests that call internal modules directly stay in the owning
package's `test/` tree. See
[put a feature's tests in its home guide](./guide-authoring.md#put-a-features-tests-in-its-home-guide).

## Check a proposed npm template offline

From the checkout root, pass a local candidate index, its qualified template name and the original package tarball. For example, if your entry is named `starter`, run:

```bash
bun run scripts/check-reviewed-npm.ts ./candidate.json index:starter ./starter.tgz
```

The check reads the supplied bytes without contacting a registry or installing anything. It verifies the tarball digest, package name and exact version, then checks the files-only template in the selected directory against the runnable digest. Compare the JSON result's locator, template ID and copy or render actions with the proposed change. Each file's `digest` is the SHA-256 of its original bytes inside the verified package. For a file such as `files/page.tmpl`, the report lists the output path `page` and hashes the template text before rendering. Changing only that text changes the file digest even when the runnable manifest stays the same.

If the check reports `index-mismatch`, confirm that you have the original tarball for that release and check the directory and manifest in the candidate. Repacking the same files can change the tarball digest. The check accepts an index up to 1 MiB and a plain or gzip-compressed USTAR archive up to 16 MiB (32 MiB unpacked). Use at most 4,096 regular files and directories under `package/`. Links and extended tar headers fail the check.

If you have a saved npm registry response (a packument), you can compare it with the same archive offline. Supply the expected registry base, the recorded metadata URL and the independently expected tarball URL in that order. Use credential-free HTTPS addresses without query strings or fragments. For a scoped package such as `@team/starter`, use the metadata path `@team%2fstarter`.

```bash
bun run scripts/check-reviewed-npm.ts ./candidate.json index:starter ./starter.tgz \
  --packument ./metadata.json https://registry.example.test/team/ \
  https://registry.example.test/team/@team%2fstarter https://archives.example.test/starter.tgz
```

The checker accepts up to 4 MiB of registry JSON. It checks the package name, the exact version row, the tarball address, a single SHA-256, SHA-384 or SHA-512 integrity value and any supplied SHA-1 shasum. `checkedPackument: true` means the supplied records agree. This comparison cannot establish who served the files or whether a redirect occurred.

The check does not render the files, authorize publication or approve a create plan. The installed CLI still uses Git entries only. Keep the shared index metadata-free.

## Measure Lando 3 conversion on public apps

Run this from the repository root to count conversions and group blockers in a
pinned sample of public Lando 3 apps:

```bash
bun run scripts/report-lando3-apps.ts --public --lint
```

The report caches only the pinned Landofiles outside the checkout. It counts
unavailable apps separately and never runs project code. Planning lint checks
the converted Landofiles without the rest of the project. Add `--show-paths`
to see the pinned GitHub locations.

To compare a change, use the same manifest on both branches. Run the command
with `--format=json` on each branch and compare the outcomes and blocker counts.
Check that both runs scanned the same sample before comparing rates.

## Format and lint

`biome.jsonc` holds the formatting and lint configuration. Biome parses a file
named `biome.json` as strict JSON and rejects comments, so the rationale
comments in this repository require the `.jsonc` name.

Run `bun run fix` to apply every fixable diagnostic. Use `bun run format` when
you want formatting without lint changes, and `bun run lint` to report without
writing. `bun run lint` also runs Bun's built-in `bun lint` with one rule Biome
lacks, `bun:test/valid-expect`: a `.resolves` or `.rejects` assertion that isn't
awaited can never fail its test.

Biome 2's `recommended` preset stopped reporting rules that Biome 1 raised as
errors. Every demoted rule this repository relied on is pinned back to `error`
in `biome.jsonc`, and `core/test/build/biome-config-pins.test.ts` fails when a
pin is removed or weakened. When Biome promotes one of those rules back into the
preset, that test names the pin to delete.

To upgrade Biome across a major version, install the last minor of the previous
major, run `biome migrate --write`, then install the target version and migrate
again. Skipping that bridge loses the rule severities the intermediate major
still carries.

The Biome 2 reformat commit is listed in `.git-blame-ignore-revs`. Set
`git config blame.ignoreRevsFile .git-blame-ignore-revs` once to skip it in
`git blame`; GitHub's blame view applies the file automatically.

Markdown and YAML stay outside Biome's scope. Edit workflow YAML directly in
`.github/workflows/` and local actions in `.github/actions/`.

## Keep development and release artifacts distinct

The checked-in `@lando/core` and `@lando/sdk` packages are private at version
`4.0.0-dev`. Package preparation rewrites versions and workspace dependency ranges
for publication. Do not treat those working-tree versions as published versions.
See [`scripts/prepare-npm-dev-packages.ts`](../../scripts/prepare-npm-dev-packages.ts)
and the [release runbook](./release.md).

The default managed-runtime manifest pins published assets. To test an unpublished
runtime bundle, build it with `scripts/build-runtime-bundle.ts` and use
`LANDO_RUNTIME_BUNDLE_MANIFEST` to select that manifest. This override is a
development tool, not a prerequisite for ordinary setup.

The `dev` channel ships unsigned `4.0.0-dev.N` artifacts. The manual signed
pipeline in the [release runbook](./release.md) is a separate release path.

Compiling six binaries is not release acceptance: the
[platform criteria](./ci.md#platform-acceptance) currently require live setup, doctor,
and canonical Drupal and Rails journeys on Linux x64 and Linux arm64 only.
macOS and Windows self-hosted runner coverage is deferred until those runners exist.

The public Rails recipe uses an executable `README.mdx` in `recipes/rails/`.
Extend its existing built-in implementation rather than adding a duplicate recipe.

TypeScript currently uses `skipLibCheck` because the Bun and Node declaration
packages conflict on globals such as `stream/web`. The reason is recorded beside
the setting in [`tsconfig.base.json`](../../tsconfig.base.json).
