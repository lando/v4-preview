---
title: CI runbook
description: Reproduce CI checks locally and inspect their failure artifacts.
---

# CI runbook

Use this runbook to reproduce a failing CI job and find its diagnostics. Run commands from the repository root with the Bun version pinned in `.bun-version`. A clean checkout or new worktree needs `bun run bootstrap`, which runs `bun install` and `bun run codegen` (including SDK declarations), then restores the container helper when another checkout already built it for the same sources. Tests that compile or run the container helper need that helper; see [In-container helper](#in-container-helper) to build it.

For a pre-PR check, use `bun run gate:pr` as described in the root repository instructions. To investigate a specific failure, go directly to [static checks](#static-checks), [generated schema checks](#generated-schema-and-bundled-codegen-gates), [guide scenarios](#guide-e2e-smoke-subset), or the [docs build](#docs-build). Live provider sections have additional host prerequisites; do not run their setup commands as part of a static-only check.

## Record PR evidence

Attach this checklist and the evidence tables below to every PR description or a linked PR evidence report. This is a human review record. The selected `ci` check must pass, and the broader acceptance requirements below must also be satisfied before merge. A green selected profile establishes only the work that profile executed. This checklist does not override CI selection or authorize a branch-protection bypass.

Record immutable full Git object IDs, not branch names alone:

| Revision field | Value |
| --- | --- |
| PR head commit and tree | |
| Target base commit and tree | |
| Merge-base commit | |
| Tested commit and tree for each run | |
| Combined head-plus-base tested commit and tree | |
| Clean working tree before and after each run | |

Test the combined head and target base in a clean checkout and identify both the resulting commit and tree, even if they equal the head. Record how that combination was produced. If a conflict or unavailable environment prevents testing it, record `blocked` and the reason. Head-only evidence does not establish that the combined result passes. Refresh the record and rerun affected checks whenever the head or base changes; explain any reused evidence against the new combined tree. Dirty-tree results cannot establish acceptance for the recorded commit.

For every command, platform cell, and conditional requirement, add a row. Expand grouped suites into the actual commands executed. Link retained logs, reports, binary artifacts and checksums where produced, and CI run/job URLs when available. Manual or agent executions may supply equivalent evidence when they execute the required scope against the identified tree with the same prerequisites. Identify the executor and environment; do not claim a missing runner, native run, or live-provider run occurred.

| Requirement / command and arguments | Mandatory, conditional, or advisory; applicability reason | Host OS/version and architecture; compile target; provider/runtime | Tested commit and tree | Outcome; exit code; positive test count | Skips and reasons | Evidence artifacts / logs | Blocker and next action |
| --- | --- | --- | --- | --- | --- | --- | --- |
| | | | | not run | | | |

Use only `pass`, `fail`, `not run`, `blocked`, or `not applicable` for outcomes. `pass` requires a successful command and, for test commands, a positive executed test count. Record passed, failed, and skipped counts separately. A zero-test filter, cancellation, unexplained skip, absent row, or missing log is never green. Use `not run` for unexecuted work, `blocked` for a named impediment, and `not applicable` only for a conditional requirement whose trigger is absent, with a reason. For non-test commands, record the test count as `not applicable` and verify the expected output or artifact. A skipped mandatory suite remains unmet even if its wrapper exits successfully.

Keep host OS and architecture separate from the compile target: cross-compiling on Linux proves a target build, not native execution on that target. Portable static checks, builds, relocated-binary smoke, and scenario guides on all six targets do not establish full native unit-suite or live-provider coverage.

Complete these mandatory per-PR review requirements, with a row for each platform where required. These are broader acceptance requirements, not a claim that every selected CI profile executes them. The [CI tier table](#choose-the-ci-tier) describes automation: ordinary PRs run static checks on Linux x64; `guides` and higher profiles add the Linux x64 build and Linux/Windows x64 guide scenarios; `runtime` and higher add unit shards and performance gates; `providers` adds live Linux x64 provider integration. In the merge queue and on PRs changing architecture-sensitive planning paths, `guides` and higher also run Linux arm64 guide scenarios. PRs that change what starting an app on Windows needs also build Windows x64 and [start an app there](#start-an-app-on-windows). Broad CI adds all six builds, static cells, and guide platforms. Record policy-excluded CI jobs as skipped with their selection reason, but supply separate evidence for any broader mandatory requirement they leave untested. Changing the PR template selects `runtime`, even when the rest of the patch is documentation.

- [ ] Selected CI profile, selection reason, selected jobs, and required `ci` result recorded and passing.
- [ ] Portable static gates, compiled builds, relocated-binary smoke, and scenario guides pass for `darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, `windows-x64`, and `windows-arm64`.
- [ ] Scenario and recipe suites pass on all six platforms listed above as broader review evidence. The automated recipe jobs run on Linux x64; guide-scenario platform coverage follows the selected profile.
- [ ] Linux x64 unit tests, e2e smoke, and gating performance suites pass. Performance evidence includes startup and first-output budgets plus compiled renderer whole-process exit duration, piped and under a PTY; the TTY median must not exceed the piped median by more than 150 ms.
- [ ] Separately measured Linux x64 compiled tooling against an actual running app meets the end-to-end budgets of < 600 ms cold and < 250 ms hot, including provider exec. Record the command, app, provider, binary identity, cold/hot timings, and provider request counts. A host-only tooling benchmark pass does not satisfy this row.
- [ ] Tests, TypeScript typecheck, Biome/lint, codegen pure drift, schema/docs generation, and docs build pass. Pure drift success does not establish semantic gate success.
- [ ] Provider, plugin-abstraction, library API, machine-output, deprecation, redaction, managed-file, coexistence, scenario, recipe, and executable-guide contracts pass.
- [ ] Guide lint, coverage, public transcripts, source-mapper, and guide component-schema gates pass.
- [ ] Shared boundary gates and command, service, event, deprecation, export, and package-DAG registry drift checks pass.
- [ ] Setup verification passes against a current-commit local runtime bundle using `LANDO_RUNTIME_BUNDLE_MANIFEST` to select its local manifest. Follow the [setup-driven provider preparation](#provider-integration); checksum verification is always enforced, including for local bundles.

Record each conditional requirement as `pass` or explain why it is `not applicable`; unresolved required work is `fail`, `not run`, or `blocked`:

- [ ] Applicable renderer/OpenTUI contracts pass.
- [ ] Compiled-decoder parity passes when the [decoder target list](../../core/src/cli/compiled-decoder-targets.ts), a schema on that list, `scripts/build-compiled-decoders.ts`, or the Effect version changes. Regenerate with `bun run codegen`, then run `bun test core/test/cli/compiled-decoders.test.ts`. This is a review trigger, not a dedicated CI path filter; the test also runs in the selected Linux unit shards.
- [ ] New CLI or library behavior has passing scenario coverage; new CLI behavior also has passing e2e coverage.
- [ ] New recipes have passing recipe and e2e smoke coverage; new schemas have annotations and passing round-trip coverage.
- [ ] Public `@lando/core` or `@lando/sdk` additions have documentation and passing corresponding library/schema tests.
- [ ] Install/update/uninstall/shellenv changes pass side-by-side coexistence; network-sensitive changes pass offline-after-build coverage.

Record per-PR macOS and Windows performance results as advisory. Treat nightly performance failures as release blockers in review; this checklist does not add a release-workflow dependency. Scheduled nightly and weekly provider/runtime evidence adds live coverage; it does not replace the broader per-PR review requirements above. Compilation and relocated-binary smoke do not establish live setup/doctor readiness.

Finish the report with separate conclusions for **selected CI** and **broader acceptance**, each using the outcome vocabulary above. List every outstanding mandatory or applicable conditional row and its blocker or next action. Broader acceptance is `pass` only when all required evidence is current and passing; absent evidence must remain visible even when selected CI passes.

### Compare local unit shard results

On Linux x64, use a trusted, clean checkout with the pinned Bun, bootstrapped dependencies, generated SDK declarations, and both container helpers. Capture runs repository code. Never use it to run an untrusted PR. Start with the plan to inspect the revision, shard size and input digests without running tests.

```bash
bun scripts/hybrid-ci.ts plan 1/4
evidence=$(mktemp -d)
bun scripts/hybrid-ci.ts capture 1/4 "$evidence/local"
bun scripts/hybrid-ci.ts compare 1/4 "$evidence/local" "$evidence/reference"
```

For the last command, put an existing second capture of the same revision in `$evidence/reference`. Each capture needs a fresh directory outside the checkout. Keep the directory private. The raw `unit.xml` may contain sensitive output. Do not upload it or commit it.

Capture runs `bun run test:unit:shard 1/4` with `LANDO_TEST_RESULTS_DIR`. It measures elapsed time locally and omits the hosted timing collector's `--timings` and `--update-timings` flags. The receipt records the ordered selection, report and case digests, counts, commit, tree, original parents and setup fingerprints. For a GitHub pull request merge ref, compare the synthetic merge commit with its base and head parents in that order. Testing the branch tip alone does not cover that merge. A new merge commit needs fresh evidence.

Linux shards normally include platform-specific skips. Capture keeps a receipt for a successful command with skips and exits nonzero with `captured-with-skips`. This tool cannot distinguish optional skips from required ones.

Comparison recomputes the plan and reads both reports. For valid reports, inspect `local` and `reference` for case and skip counts, case digests and XML digests. Case identity includes skip status. A case mismatch, invalid report or changed input yields `incomparable`.

When cases agree but either report includes skips or the reference has only `unit.xml`, comparison returns `matching-cases-incomplete` and lists the reasons. An XML file alone supplies no authenticated provenance or reference duration. Both incomplete and incomparable results exit nonzero.

`matching-observations` means the recorded inputs and cases agree. Local files and timestamps cannot prove independent execution, installed dependencies, runner identity or hosted success. Every result is advisory and ineligible for reuse. Required checks still run. A future verifier would need authoritative workflow, job, attempt, revision and artifact evidence before counting any saved work.

#### Compare a hosted observation

After a successful Linux unit shard uploads its results, the advisory step tries to print one `hosted-observation` JSON line. It skips the attempt near the job deadline. The step reconstructs the plan from the checkout after the tests finish and summarizes the finished JUnit file. It prints counts and digests without test names or paths. A missing observation provides no evidence.

Check the run, attempt, shard and checkout against GitHub. Save only the JSON object from that step as `observation.json`. In the same trusted checkout used for the local capture, run the comparison with the matching shard number.

```bash
bun scripts/hybrid-ci.ts compare-hosted 1/4 "$evidence/local" observation.json
```

This comparison always exits nonzero. A different revision or file selection prevents comparison. Matching cases remain incomplete, with separate reasons for skips and different job inputs such as a different Linux image. Compare the case digests across runs. The XML digest identifies the reported bytes, including run-specific timing, and cannot be independently checked without the report. Candidate code can forge the entire observation.

### Reproduce the problem first

A fix starts from a failure you've seen on current `main`. Reproduce it in an isolated temp app with the command a user would run, and put the command, its output, and the provider in the PR description or in the issue it closes. Reviewers can then check the fix against the failure, not a description of it.

A PR that has been open for a while needs that proof again before you rework it. Follow [Revalidate an idle PR](#revalidate-an-idle-pr).

A documentation change that works around Lando behavior needs the same proof. Link an open issue that reproduces the failure, and add the hidden tripwire step described in [Pin a known limitation](../guides/authoring/e2e-smoke-scenarios.mdx#pin-a-known-limitation), so the fix fails the scenario and the workaround gets removed. If the failure does not reproduce, drop the workaround.

### Revalidate an idle PR

To see what each open PR is waiting on, sign in to GitHub CLI and run this from the repository root:

```bash
bun run scripts/idle-pr-report.ts
```

The report reads up to 50 open PRs from `lando/v4-preview`, marks PRs idle after three days without a substantive change, and puts blockers first. Set `GH_REPO` to read another repository, `--idle-days <n>` to change the threshold, or `--format=json` for machine output. The `idle-pr-report` workflow publishes the same report in its job summary, weekly or on manual dispatch.

Use this read-only report to choose what to pick up. It does not change PRs, reproduce the problem, or replace [PR evidence](#record-pr-evidence).

| Report field | What it tells you |
| --- | --- |
| Last substantive change | The newest single-parent commit that changed files, human review, or maintainer comment. This sets the idle mark. |
| Other activity | Two-parent merges (possible base syncs) and bot discussion or reviews. Neither they nor CI runs reset the idle mark. |
| Base | How far the head is behind the target branch, the base commit the PR recorded, the target's current tip, and mergeability, which can be unknown. |
| CI on head | The `ci` run for the exact head commit. `Stale` means a run exists for an older head only; `missing` means no applicable run was found. When the same head was observed at least 24 hours ago without a completed run, the report flags it. Runs waiting for approval do not count as completed. Missing CI is expected on drafts. |
| Likely fixed on target | CI failed on the PR head, but a target-branch `ci` run finished successfully afterward. The report compares completion times, not run start times. This is a reason to re-test, not proof that the failure is fixed. |
| Closing issue | GitHub's linked closing issues and their states. `No linked issue` means none were returned. Use `Closes #` in the [PR template](https://github.com/lando/v4-preview/blob/main/.github/pull_request_template.md) when a real issue exists. |
| Stacked base | The PR for the stack's former or current base branch has merged or closed. For a retargeted PR, the report requires evidence that the same head was already present before the retarget and still trails the target. |
| Rewritten paths | Paths changed on both sides of the merge base. Overlap calls for a closer look; it does not prove a conflict or a superseded fix. |
| Rolling PR | An open `<workflow> automation failure` issue for an `automation/*` branch owned by a maintenance workflow in the checkout. That PR is waiting on a fix, not review. |

Treat an unknown value as unknown, not as clean. Then work through the PR you picked up:

1. Reproduce the PR's premise on current `main` before you change the branch. Use an isolated temp app and the command a user would run. `main` may already have fixed the problem or replaced the code the PR patches. If the failure no longer reproduces, close the PR with that evidence, or cut it down to what is still needed.
2. Compare the PR description with the report. A description can still name a blocker that a later merge removed, or cite a run on an older head. If target CI recovered after the PR failed, re-test the head combined with the current target. [GitHub reruns reuse the original event's `GITHUB_SHA` and `GITHUB_REF`](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs), so rerunning a `pull_request` workflow tests its original merge commit. To test against the current target without changing the branch, close and reopen the PR, or mark it draft and then ready again: `ci` runs on `reopened` and `ready_for_review` with a fresh merge commit. A new push does the same, and the merge queue tests against current `main`.
3. Resolve real conflicts with `main`, but don't rebase or merge `main` only to refresh the branch: PR CI and the merge queue already test the head combined with the current target. Revalidate a stack as a unit, starting from the PR at the bottom, because a PR above it inherits whatever went stale below.
4. Run the focused checks from the repository root:

   ```bash
   bun run gate:pr
   bun run test:affected --run
   ```

5. Run a live check when the change needs one. An image or runtime bump needs the [live start described for stock images](#review-stock-image-updates), and a changed guide install needs its [e2e scenario](#guide-e2e-smoke-subset). Green CI on an old head proves neither.
6. Get CI on the current head. Mark the PR ready with `gh pr ready`, or [request live guides](#request-live-guides-before-review) on a draft.
7. Refresh the [PR record](#record-pr-evidence) against the new head and base. Rewrite the description to summarize what changed, why, which issue it closes, and what remains unverified. Link the evidence rather than appending another test log.

If the PR stays a draft, name its owner and what moves it out of draft in the description.

## Choose the CI tier

Draft pull requests allocate no runners for `ci` or `provider-matrix`. Run `bun run gate:pr` and `bun run test:affected --run` from the repository root, then mark the PR ready with `gh pr ready`. That starts `ci` and, if the PR matches its path filters, `provider-matrix`.

A change to CLI dispatch or routing (`core/src/cli/*router*`, `core/src/cli/invocation-owner.ts`, or `core/bin/lando.ts`) also needs `(cd core && bun run build)`, then `LANDO_TEST_COMPILED_CLI="$PWD/core/dist/lando" bun run test:selection compiled-host-execution` and `bun run scripts/test-reporters/run-guide-scenarios.ts --non-live`. Both suites spawn the CLI, so `test:affected` cannot see that they depend on it.

Ready pull requests select the highest profile needed by their changed paths:

| Profile | Changes | Work |
| --- | --- | --- |
| `docs` | Markdown/MDX under `docs/`, except `docs/guides/`; site files under `docs/public/`, `docs/src/`, and `docs/test/` | Linux static checks and the docs build |
| `guides` | Anything under `docs/guides/`, including fixtures, and `landofile/test/fixtures/golden-corpus-digests.json` | Docs work plus Linux and Windows x64 guide scenarios, Linux guide fixture parity tests, live Linux `@smoke` plus changed guides' e2e scenarios, and their build prerequisites |
| `runtime` | Other code, recipes, tests, configuration, lockfiles, and unknown paths | Guide work plus the complete unit shards, isolation regressions, and performance budgets |
| `providers` | Provider and container-runtime paths, service-lando, provider contracts, `.github/workflows/ci.yml`, local actions, or CI selection and runner scripts | Runtime work plus live Linux x64 provider integration, and [PHP extension builds](#update-the-php-extension-pins) if a pin or how they build changed |

Mixed changes select the highest profile: `docs`, `guides`, `runtime`, then `providers`. An empty comparison selects `runtime`; unavailable comparison history selects `providers`. A Git command failure fails selection. Deleted and renamed paths count too. The path rules live in `scripts/ci-selection.ts`. `bun test --changed` is a local convenience, not the merge gate.

The merge queue's `merge_group` event compares the merge group's base and head SHAs using the same path rules as `pull_request`, but caps `providers` at `runtime`, including when comparison history is unavailable. Lower profiles and broad coverage are unchanged. Live Linux x64 provider integration is the longest CI lane, so normal queue runs leave it to pull requests and pushes to `main`. The queue still checks combined changes through unit tests, guides, and schema artifact checks. A live-only interaction between merged pull requests is caught by broad coverage on `main`.

The queue also runs `container-helper-arm64` and `guide-scenarios-linux-arm64` whenever its profile is `guides` or `runtime`, so an arm64-only guide failure removes the entry from the queue instead of reaching `main`. PRs at `guides` or higher run both jobs when changed paths affect architecture-sensitive planning: host-architecture-sensitive service types, planner and provider capability resolution, app cache refresh, related SDK and scenario provider code, or the SQL Server guide and its fixtures. If comparison history is unavailable, CI selects both jobs. The final `ci` check accepts skips only when those jobs are not selected. The other arm64 and macOS guide platforms stay broad-only.

PRs that change what starting an app on Windows needs also run `runtime-bundle-win32-x64`, `build-windows-x64`, and `provider-integration-windows-x64`. Those paths include the container runtime, the managed provider, the router, the host proxy, file sync, certificates, uninstall, the runtime bundle scripts, the container helper, source files named for Windows, and `ci.yml`. `affectsWindowsApp` in `scripts/ci-selection.ts` has the full list. The merge queue never runs these three jobs for this reason, and pushes to `main` always do. See [Start an app on Windows](#start-an-app-on-windows).

Pushes to `main`, manual `ci` dispatches, and pull requests changing the root `.bun-version` or a platform build path run broad hosted coverage, including all six binary artifacts required by the release workflow. Platform build paths include the tests assigned to `build-*` jobs in `scripts/test-selections.ts`, their local support modules and fixtures, the platform build and smoke scripts, the native libc binding module `engine/src/runtime/libc.ts`, the Time Machine exclusion that uses it, `engine/src/scratch-app/backup-exclusion.ts`, the Windows program lookup module `engine/src/runtime/windows-program-lookup.ts`, and `managed-file/src/staged-create.ts`, which moves a new project into place, with its tests. Other unit tests under `core/test/build/` use the normal `runtime` profile. Each POSIX build lane round-trips those bindings natively and checks that the binary hands a shared pipe back in blocking mode; Windows has no such flag, so those checks skip there. The toolchain rule applies even when the PR also changes other paths. Nightly and the scheduled evidence workflows own deep live suites and platform journeys. Use manual `ci` dispatch when another PR needs the broad hosted checks before merge.

First attempts for main pushes share a CI concurrency group. GitHub lets the running check finish and keeps only the newest pending push. Superseded pending commits do not get their own checks or dev prerelease. When CI succeeds on the latest commit of the burst, `.github/workflows/release.yml` publishes the dev prerelease for that commit. The prerelease takes its number from that CI run, so `v4.0.0-dev.N` matches what `lando --version` prints and a later build always has a higher number. A main rerun keeps its own group so it cannot displace a pending push. PRs cancel older runs for the same PR; merge-group and manual runs have separate groups for each run.

For pushes to `main`, the `report-failure` job in `ci.yml` waits for every job the `ci` check validates, plus `ci` and `deploy-docs`. It reports any result other than `success` or `skipped`, including a runner lost before its first step, even though CI reruns that attempt automatically. It comments on the oldest open issue titled exactly `main CI failure` and opens one assigned to `AaronFeledy` only when none is open. When every job passes, it closes the open issue with a link to the green run, so the next failure starts a new one. It leaves the issue open if a newer push to `main` has already failed, and a failed close only logs a warning, so the green run still gets its dev prerelease. A run cancelled as a whole, including a pending push replaced by a newer one, files nothing. Pull request, merge-queue, and manual runs never report.

Only the reporter receives `issues: write` (with `actions: read` to quote job logs). Scheduled workflows share a separate reporter, `.github/workflows/_report-failure.yml`. If you change how failures are reported, check both.

General Linux tests run on Ubuntu 26.04. Portable Linux x64 binaries still build on Ubuntu 24.04 for their older glibc baseline. The focused install/use/uninstall lifecycle also keeps Ubuntu 24.04 coverage without duplicating the broad test suite.

## Request live guides before review

You can run the [live guide shards](#guide-e2e-smoke-subset) early on an open draft from this repository targeting `main`. The draft needs the repository’s `setup-ci` and `setup-linux-provider` actions and `scripts/ci-prepull-images.ts`. If your branch predates them, update it from `main` first. Sign in to GitHub CLI with write access. In a trusted checkout of Lando 4, replace `123` with your draft number and run the command below.

```bash
bun run ci-defer 123
```

The command replaces a standalone `CI-Defer: live-guides` line in the PR description or adds the checklist at the end. Expand **Run optional CI early** for the listed commit. Check **Live guides** to request Linux smoke tests, eligible changed guides, and the changed e2e scenarios PR CI deferred for its timeout or count cap. Scenarios deferred for a nightly-only host setup requirement stay deferred. The optional job passes `--include-deferred` and runs those scenarios across its three shards with a 90-minute job cap. Required CI still runs when you mark the draft ready. The merge queue and CI on `main` stay unchanged.

To prove PR-deferred scenarios before review, including from an agent with write access, turn the PR into a draft and refresh the checklist:

```bash
gh pr ready --undo 123
bun run ci-defer 123
```

Check **Live guides** in the expanded checklist, wait for the **Optional CI** checks to finish, then mark the PR ready:

```bash
gh pr ready 123
```

Follow **View Live guides in PR checks** and open **Check optional CI request** for the run link. Checking the box again links to the original run while its request artifact is retained. To retry a failed or canceled run, keep the box checked and choose **Re-run all jobs** on the original run. Both the original requester and the person retrying need write access.

Unchecking a box leaves an active run alone. To stop it, cancel the optional run in Actions. After a push, run the command again to refresh the commit and clear the box. If you changed the generated text, remove the section including its surrounding HTML comments and run the command again.

## Static checks

CI pins Bun via `.bun-version`. The Bun floor is `engines.bun` in the root and every workspace `package.json`, and it equals `>=` plus that pinned version. Update `.bun-version` first when validating a new Bun release. Workflows read that file rather than embedding a compiler version.

Non-broad pull requests run portable static checks once on Linux x64. Broad runs, including PRs changing the root `.bun-version`, retain the six-platform static matrix. The final `ci` check validates the static and test matrices directly.

Every platform cell runs the fork-safe portable static gates:

```bash
bun run codegen:check
bun run lint
bun run check:test-ownership
bun run check:boundaries
bun run check:telemetry-inventory
bun run check:compose-coverage
bun run check:runtime-bundle-manifest
```

Only the Linux x64 static cell type-checks, including on broad runs. It runs `bun run typecheck`, which is Bun's built-in `bun check`, and then `bun run typecheck:tsc`, which is TypeScript 7's `tsc -b`. Each covers the whole project graph, including the aggregate test project and the `scripts/` project, and both must pass. `tsc` is the authority because it reports errors `bun check` misses, so `gate:pr` runs `typecheck:tsc` too. Its CI step times out after 10 minutes. The other cells still run the portable gates and applicable host checks. The Windows and macOS cells also run the `host-tree-copy-portable`, `staged-create-portable`, and `git-portable` test selections, whose files behave differently on those systems.

The Linux x64 cell also runs `bun run typecheck:guides` on the scenarios generated by `bun run codegen:check`. To check them locally without running the scenarios, run `bun run codegen:guide-scenarios` followed by `bun run typecheck:guides`. This uses the same `bun check` configuration as `dev:guides`.

`bun run lint` runs Biome and then Bun's built-in `bun lint` with a single rule Biome lacks, `bun:test/valid-expect`. It fails on a `.resolves` or `.rejects` assertion that isn't awaited, because such an assertion can never fail its test.

The Linux x64 cell also runs `bun run check:unused-exports`, which `gate:pr` runs too. It uses knip, configured in `knip.jsonc`, to fail on an export or type that nothing in the repository imports. Tests, scripts, docs pages and generated code all count as importers, and an export its own file still uses is allowed. The `@lando/sdk` and `@lando/core` package entries are contracts, so their exports are not checked. Every other package's `exports` entries need an importer.

To fix a finding, delete the export. Remove only the `export` keyword when the file still uses the declaration. If something reads it in a way knip can't follow, such as a computed `import()` path or TypeScript inside a workflow, make the import static or move the code into a script. Tag the declaration `@public`, with a comment naming the reader, only when neither works. The usual case is a type another package's emitted declarations have to name: deleting it fails `bun run typecheck` with TS2883.

`bun run codegen:check` regenerates the catalog outputs and checks them for drift. Edit workflows and local actions directly in `.github/workflows/` and `.github/actions/`. Run `bun test core/test/build/workflow-job-env-contexts.test.ts` to check action pins and local references. Dependency audits run separately and never block pull requests.

`bun run check:boundaries` runs every boundary rule with one file walk and one TypeScript parse per file shared across rules; module edges come from that same parse, while rules may run their own AST visitors. Rule definitions remain in `scripts/boundary/rules/`. Debug one rule with `bun run scripts/check-boundaries.ts <rule-id>`. The per-rule `scripts/check-*.ts` shims remain programmatic test APIs, not package scripts. Replace `<rule-id>` with a rule from the [boundary inventory](../../scripts/boundary/README.md).

The `unit-tests-linux-x64-shard` matrix runs on `ubuntu-26.04`. The selected profile controls whether those shards run; each selected suite still runs in full. The library and recipe suites share one `library-and-recipe-tests` job on Ubuntu 26.04 with separate test steps. Linux guide and provider tests use the same Ubuntu version. Builds stay on `ubuntu-24.04` for the older glibc reference.

`scripts/test-shards.ts` assigns files from longest to shortest using `.bun-test-timings.json`. Each file goes to the shard with the lowest estimated total, and new files use the median measured duration. This keeps one long suite from taking all the files that sort before it, as it can with Bun's contiguous `--shard` split. The runner passes only the selected files as exact paths to `bun --no-orphans test`.

The unit set is every `*.test.ts` file in a workspace `test/` tree or beside `scripts/` that Git tracks or would track, minus the files a dedicated selection keeps for itself: library, recipes, docs and the nightly tier. Ignored local files, such as anything under `.local/`, never enter it.

Name a suite for what it needs. A `*.test.ts` file runs without a live engine and joins the unit shards automatically. A `*.integration.test.ts` file needs an engine socket, a native non-Linux host, a compiled binary or an opt-in variable, so it runs only in a job that provides one. Split a mixed suite and share its fixtures: each provider's fake-client contract lives in `contract.test.ts` and its live cases in `contract.integration.test.ts`. Podman Desktop fake-client cases live in `plugins/provider-podman/test/desktop.test.ts`, and the native desktop contract in `desktop.integration.test.ts`.

Every other test a workflow step runs is a named selection in `scripts/test-selections.ts`. The provider acceptance matrix is the one exception: its checks live in `scripts/provider-matrix-plan.ts`, and its runner executes them from there. A workflow step runs a selection by ID, and the same command works locally:

```bash
bun run test:selection providers-core-live-2
```

The runner starts Bun once with exact paths: listed files, the files a glob matches, and `./dir` for a tree so Bun keeps its own file order. To run a new integration suite in CI, add it to a selection in `scripts/test-selections.ts`. Make sure the declared job runs `bun run test:selection <id>` with that selection's ID, then run `bun run check:test-ownership`.

Inspect ownership without starting tests:

```bash
bun run test:inventory
bun run check:test-ownership
bun run scripts/test-shards.ts --list
```

`bun run test:inventory` prints every test file with the selections that run it and their prerequisites. `bun run check:test-ownership` runs in static CI and `gate:pr`. It parses the committed workflows and reports each problem with a code and the file to edit:

| Code | Meaning |
| --- | --- |
| `UNOWNED` | No selection runs an integration suite, and `MANUAL_TESTS` does not list it |
| `UNBOUND_SELECTION` | A selection's declared job does not run `bun run test:selection <id>`, or the unit shard matrix is incomplete |
| `STALE_SELECTOR` | A selection path or glob matches no test file |
| `RAW_BUN_TEST` | A workflow step runs `bun test` directly |
| `UNKNOWN_LOCATION` | A test file sits outside workspace `test/` trees and `scripts/` |
| `MANUAL_SELECTED`, `MANUAL_STALE` | A `MANUAL_TESTS` entry is also selected, or no longer exists |
| `EXPECTED_SKIPS_STALE` | An `EXPECTED_SKIPS` entry names a test file that no longer exists |
| `RESULTS_NOT_UPLOADED` | A job that runs a selection, a unit shard, or the guide scenario runner has no `Upload test results` step |

`MANUAL_TESTS` in `scripts/test-ownership.ts` lists the suites no CI job runs, with their prerequisites. A selected file can still skip cases when a prerequisite is missing, so read the skip counts before claiming live coverage. The [CI skip report](#find-tests-that-never-run-in-ci) lists the cases no sampled job ran, and each job's [per-test results](#read-per-test-results) show what it skipped.

Bun 1.4 `--parallel --no-isolate` was tried on the shard runtime and rejected because compiled-binary tests race on a shared outfile. The static matrix emits a `static-checks-scope` notice instead of pretending path-sensitive test layers ran on every platform. Full cross-platform static test portability is outside this matrix.

`bun run test` prints the exact shard commands CI runs:

```bash
bun run test:unit:shard 1/4
bun run test:unit:shard 2/4
bun run test:unit:shard 3/4
bun run test:unit:shard 4/4
```

In CI, each successful shard uploads `unit-test-timings-<shard>` with per-file wall-clock times and the tested commit. Failed shards use `unit-test-timings-failed-<shard>` when Bun was able to write timings. A shard warns when a file takes more than 30 seconds and more than twice its baseline. It names a potentially degraded runner when the median is above five times baseline across at least ten files with baselines of 100 ms or more. These warnings and timing upload errors do not fail the shard. Raise a test timeout only when comparable history on healthy runners shows that the test itself has become slower and the extra time is justified. If many comparable files slow down together, rerun the job or investigate runner capacity instead. A single slow file or a timeout alone does not establish the cause.

### Read per-test results

Every CI job that runs a selection, a unit shard, or the guide scenario runner uploads a `test-results-<job>-<index>` artifact. Each Bun run writes one JUnit XML report named for the selection ID, `unit.xml` for a unit shard, or `guide-scenarios.xml` for guides. CI attempts the upload even if tests fail and ignores missing files when there's nothing to upload.

Each test case records its file, line, full name, outcome, and duration. A test that the run's name filter left out is recorded as skipped. Guide reports use generated test paths under `test/scenarios/generated/guides/`. Read their outcomes in the XML: the CI skip report does not flag generated scenarios as missing coverage because they are outside the tracked test inventory. Download a run's reports instead of reading its log:

```bash
gh run download <run id> --pattern 'test-results-*' --dir results
```

Reports from pull request runs are kept for 3 days, and from other runs for 15. To list what one run never ran, such as your pull request's latest CI run:

```bash
GH_REPO=lando/v4-preview bun run scripts/ci-skip-report.ts --run <run id>
```

To write the same reports locally, set `LANDO_TEST_RESULTS_DIR` before running a selection, a shard, or `scripts/test-reporters/run-guide-scenarios.ts`:

```bash
LANDO_TEST_RESULTS_DIR=$PWD/.local/test-results bun run test:selection library
```

On a pull request, the advisory `untested-changes` job reads every report in the run and adds a warning on each test your change added or edited that no job ran. A typical cause is a `test.skipIf` whose prerequisite no job provides. The job never blocks the merge. To run the same check before you push, point it at local reports:

```bash
GH_REPO=lando/v4-preview bun run scripts/ci-skip-report.ts --results .local/test-results --changed-since origin/main
```

It compares the working tree, including untracked files, with its merge base on `origin/main`. It warns only when every selection that owns the file wrote a report, so run the owning selections, or `bun run test:unit` for unit files, first.

`.github/actions/setup-ci` sets the variable in CI, and `.github/actions/upload-test-results` uploads the directory. Add that step after the tests of any new job that uses these runners. If a job runs the guide runner twice, point one invocation's `LANDO_TEST_RESULTS_DIR` at a subdirectory of the upload directory so it doesn't overwrite the other report. `check:test-ownership` reports `RESULTS_NOT_UPLOADED` for a job without the upload step:

```yaml
      - name: Upload test results
        if: ${{ !cancelled() }}
        uses: ./.github/actions/upload-test-results
        with:
          job-index: ${{ strategy.job-index }}
```

### Inspect test history

Use the CI timing report (#3162) to compare job-level queue and execution times. For individual tests, download the failed job's log and recent comparable successful job logs from GitHub Actions. If available, save each job's `unit-test-timings-<shard>` or `unit-test-timings-failed-<shard>` JSON artifact alongside its log.

Put the inputs and a `manifest.json` in one local directory. Each manifest entry identifies one job, including its workflow run ID, attempt, job ID, tested commit and conclusion. For example, with illustrative IDs and SHA:

```json
{
  "version": 1,
  "jobs": [
    {
      "runId": 123,
      "attempt": 1,
      "jobId": 456,
      "jobName": "unit-tests-linux-x64-shard (1, ubuntu-26.04)",
      "sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "runner": "example-runner",
      "conclusion": "failure",
      "log": "job-456.log",
      "timings": "job-456-timings.json"
    }
  ]
}
```

Use the actual IDs and SHA from the run. Add an entry for every job you want to compare, including previous attempts. Use a single job per log, not the combined workflow log. Omit `runner`, `log` or `timings` when that evidence is unavailable. Set `conclusion` to `null` for an unfinished job. Input paths are relative to the manifest directory.

From the repository root, search for a test name (a case-insensitive literal substring) or a repository-relative test file:

```bash
bun run scripts/ci-test-history.ts "regenerates current MVP outputs idempotently" --input /path/to/manifest.json --runs 20 --baseline .bun-test-timings.json
bun run scripts/ci-test-history.ts core/test/scripts/codegen.test.ts --input /path/to/manifest.json --runs 20 --baseline .bun-test-timings.json
```

The report retains run, attempt, job, SHA, job conclusion, test outcome and duration. It parses recognizable top-level Bun result lines from raw logs or timestamped GitHub logs, excluding nested fixture output and failure recaps. A file query also shows measured file wall times from the artifacts. Those wall times include file overhead and cannot be substituted for an individual test's duration or outcome. Missing durations and absent evidence are reported rather than treated as zero or success.

The optional baseline uses the same comparison as the unit shard warning. Use the baseline from the relevant revision and compare like job and runner platforms. A median above five times baseline across at least ten comparable files is evidence of possible runner degradation, not proof. Historical logs without timing artifacts and library or recipe jobs without a file baseline cannot establish that ratio.

The command is read-only and offline. It selects the latest supplied unique run IDs, not all runs in GitHub. It accepts up to 100 jobs, 100 runs, a 1 MiB manifest, 8 MiB per evidence file, 64 MiB total input and 5,000 matching rows; narrow the manifest or query if a limit is exceeded. It does not change CI gates, test timeouts or baseline files.

### Refresh file timings

The daily `test-timings-refresh` workflow replaces the serial nightly timing run. The timing refresh uses successful unit shards from the current `main` commit. A failure in an unrelated job does not discard those measurements. If a required shard or its timing artifact is missing or stale, the refresh skips that run. It uses the newest eligible `ci.yml` push run whose artifacts cover every unit test file exactly once to open or update one PR for `.bun-test-timings.json`. The PR links the source run and records its commit in the timing file.

An existing entry changes only when the difference is at least 250 ms and at least 20% of its baseline. New and removed files always count once coverage is verified. When the workflow opens the PR or pushes a new commit to it, the PR's own CI runs. The workflow does not auto-merge.

To measure the full unit set locally instead, run:

```bash
bun run scripts/update-test-timings.ts
```

`NIGHTLY_TIER_TESTS` stay out of both the PR shards and the timing baseline.

The unsharded local command uses exactly the same collected unit file set as CI shards:

```bash
bun run test:unit
```

For focused work, run explicit test paths or use the affected selector below. `test:unit` and the timings refresh both run the whole unit set.

To list the shard-eligible tests and home-guide scenarios affected by your changes, run:

```bash
bun run test:affected
```

The listing shows why each test or guide was selected and flags unmatched paths and uncertain imports. With no matches, it prints `selected=0` and `guides=0`. Add `--run` to execute the selection. A run that executes nothing, with no unit file and no guide variant, exits nonzero and prints the e2e command. A run that executes units or guide variants exits zero even when some selected variants could not run, and it never starts a `dev:guides` pass that would execute nothing. A partial run always ends with a `not run:` line naming every variant that did not run, and the e2e command when admission is missing.

The listing also adds an advisory source-ownership section to stdout. For each changed path it reports the explicit feature and home guide from the already-loaded home-guide map, or `no explicit home-guide source owner`, even when the path selects unit tests. An unmapped path does not by itself establish a missing test or require a mapping. Guide and fixture selection reasons remain separate. Invalid-map diagnostics still fail selection; the advisory does not change selection or exit-code rules.

By default, the selector compares the files on disk with the merge base of your branch and `origin/main`, including untracked files Git doesn't ignore. If Git fails, the selector prints the failed command and a fix. Use `--base <ref>` to compare against another base or repeat `--file <path>` to inspect specific repository paths:

```bash
bun run test:affected --file sdk/src/schema/landofile.ts --file sdk/src/schema/json-schema.ts --run
```

Even with `--file`, selection walks imports from every shard-eligible test. Its time and memory use depend on the repository graph and the machine.

Whenever the changed set touches `sdk/src/schema/` or `scripts/persisted-stores/`, the listing prints a hint naming the `schema-contracts` preset; see [generated schema and bundled-codegen gates](#generated-schema-and-bundled-codegen-gates).

A tool configuration file inside a guide fixture, recipe fixture, or recipe scaffold counts as project data. For example, changing `docs/guides/node/fixtures/node-vite/package.json` selects the Node guide and tests that read the fixture. An actual workspace manifest still follows the workspace rules.

For workspace changes, the selector compares the current files with the merge base.

- A change confined to `dependencies` and `devDependencies` selects the workspace's tests. Runtime dependency changes also select tests in dependent workspaces. A workspace's development dependencies apply only to that workspace.
- For `bun.lock`, the selector follows the old and new dependency trees. A changed package resolution selects every workspace that uses that copy, including through transitive dependencies. Changes to the lockfile format, overrides, root dependencies, or entries the selector can't attribute select every test.
- A workspace `package.json` change confined to `exports` and metadata (`author`, `bugs`, `contributors`, `description`, `funding`, `homepage`, `keywords`, `license`, `repository`) selects importers of changed, added, or removed subpaths. Changes to wildcard exports or other fields such as `scripts`, `version`, and `landoPlugin` select every test.

The selector also follows readers of changed files, including tests or scripts that scan workspace manifests. A module that imports a manifest and reads only unchanged fields, such as `version`, doesn't count as a reader of a changed field. Changes to the root `package.json`, `bunfig.toml`, or `.bun-version` select every test. Typecheck-only changes to `tsconfig*.json` select configuration readers. Run `bun run typecheck` to check the types.

Guide selection is separate from unit selection and has its own count line:

```text
[test-affected] guides=1 scenario-variants=9 will-run=5 skipped=0 e2e-not-admitted=4
```

A changed source in `scripts/guides/home-guides.ts` selects its home guide. A changed guide selects itself, and a file under `docs/guides/<guide-id>/fixtures/` selects the guide with that id. A change to a guide's `.cases.ts` companion selects that guide, including its MDX scenarios and cases. Paths that select a guide don't appear under unmatched paths. The listing names those paths under each guide, then shows the status of each scenario variant:

| Disposition | Meaning |
| --- | --- |
| `will run` | `--run` executes the variant on this host. |
| `skipped` | The guide compiler skips the variant here. The line gives the kind (`platform`, `variant`, or `authored`) and the reason. A skipped variant is not evidence. |
| `e2e not admitted` | The variant is on the `e2e` layer and `LANDO_GUIDE_E2E` is not `1`. |

The dispositions come from the same rules the scenario generator uses, so the listing matches what the generated tests do. Each e2e variant also shows whether [PR CI's Linux e2e job](#guide-e2e-smoke-subset) will run it, skip it by rule, or defer it to nightly and why. That decision is separate from whether the variant runs locally. If the home-guide map is invalid, or a selected guide cannot be read or parsed, the command prints every diagnostic (naming the guide path) and exits nonzero before it lists or runs any guide, with or without `--run`.

`--run` runs the selected unit files first and stops there if they fail. It then runs every selected guide that has at least one variant that will run, in a single `bun run dev:guides <guide paths> --once` pass, and exits with the first failing child's status. A run that executes nothing exits nonzero and says why. A run that executes something ends with a `not run:` line when any selected variant did not run, for example `[test-affected] not run: 7 e2e variants in docs/guides/tooling/db-creds-apply.mdx (not admitted)`, followed by the e2e command when admission is missing.

Without `LANDO_GUIDE_E2E=1`, the listing prints a `dev:guides` command for the selected e2e variants. It uses your `LANDO_SCENARIO_E2E_BINARY` and `LANDO_TEST_PODMAN_SOCKET` when set. Otherwise, it uses `core/dist/lando` and the placeholder `/path/to/podman.sock`, with instructions if you need to build the binary or replace the socket path. Values and guide paths are single-quoted only when the shell would otherwise split them, so normal paths stay readable. On Windows the command uses PowerShell `$env:` assignments instead: every value and path is single-quoted (an inner quote is doubled), the default binary is `core\dist\lando.exe`, the default socket is the `\\.\pipe\podman-lando` named pipe, and a hint notes that `$env:` assignments last for the rest of the session. Set the same three variables on `bun run test:affected --run` to run e2e variants in the guide pass only. That pass inherits your shell environment, not the unit run's temporary roots, so it can allocate [live test roots](#guide-e2e-smoke-subset). The unit pass strips these variables and the other live-test opt-ins (`LANDO_TEST_DOCKER_SOCKET`, `LANDO_TEST_WINDOWS_DOCKER_SOCKET`, `LANDO_TEST_USE_REAL_ROOTS`), so opting the guide pass into e2e cannot make unit tests live.

The selector treats each test preload configured in `bunfig.toml`, and every module a preload loads while it runs, as a dependency of every eligible test. A change to one of them therefore selects the full set. The bundled plugins are the exception. `scripts/test-preload.ts` loads them the first time a test reads the engine composition global (`__landoEngineCompositionInputs`), so a test that never reads it never evaluates them. The selector verifies that the lazy `require` runs only from that global's value. It then attributes the plugins to the files that name the global or read `globalThis` through a computed key, so a bundled plugin change selects the tests that reach `engine/src/composition.ts` instead of every test. Selection treats each test file as if it ran alone. In a combined run, plugins that one file loads stay loaded for the files after it. If a configured preload cannot be resolved inside the repository, the selector reports the uncertainty and selects the full eligible set.

The selector follows static and statically evaluable imports, re-exports, and `require` calls through workspace exports. A data import, such as a JSON file, selects the tests that import it. A string literal in a test-tree file that names a repository source file, such as `"core/bin/lando.ts"`, `"../../bin/lando.ts"`, the tail of `` `${repo}/core/bin/lando.ts` ``, or the literal segments of `join(repo, "core", "bin", "lando.ts")`, counts as an edge too, because the test may run that file in a child process or read it. It also uses fixture path references as a heuristic, including sibling files in a fixture app directory. Changes to package manifests, TypeScript configuration, Bun configuration, the lockfile, or the Bun version select every shard-eligible test, preserving the shard exclusions. Computed imports, unresolved local modules, runtime file reads, and other generated or configuration effects can leave gaps; import paths through barrels can also select extra tests. Prior import edges are reconstructed only for the changed source paths supplied. If you use `--file` for a deleted module but omit a rewritten importer, that historical edge may be missing. Review the uncertain and unmatched lists before relying on a narrow result. The CI profile still runs its full selected shards.

Heavy meta-suites that re-run other test files (`core/test/build/linux-acceptance-criteria-10-14.test.ts`) run in the nightly `nightly-tier-unit-tests-linux-x64` job instead of per-PR shards; per-PR codegen drift is covered by `bun run codegen:check` in `static-checks-platform`.

### Test root isolation

Every repository runner that starts `bun test` owns the Lando roots of its test child: the unit shards, `test:unit`, `test:selection`, `test:affected --run`, the timings refresh, `dev:guides`, `docs:scenario`, the guide-scenario wrapper, and the provider matrix. Before each child starts, the runner points every unset root key at one `lando-test-roots-*` tree. It removes that tree after the child exits, on every platform, pass or fail. Caller-set roots stay unless they name the platform default location, which `lando shellenv` exports even when you never moved a root; those count as unset. `LANDO_TEST_USE_REAL_ROOTS=1` turns isolation off. Live runs (`LANDO_GUIDE_E2E=1` and selections that declare runner-owned Podman roots) leave the keys unset so the runner can allocate and retire its live roots instead.

Runners that forward `SIGINT` and `SIGTERM` (`test:selection`, `test:affected --run`, `dev:guides`, and the guide-scenario wrapper) still remove the tree after the interrupted child exits. Interrupting the other runners can leave it.

A bare `bun test <path>` has no runner, so the test preload creates the tree, and only a serial run on Linux removes it, after the last file's `afterAll`. `--parallel`, `--isolate`, `--rerun-each`, `--bail`, and hard signals leave it. Other hosts always leave it: Bun hides `--isolate` and `--rerun-each` from `process.argv` there, so the preload cannot tell when removal is safe.

The test preload also sets the umask to `0022`, the CI runners' value, so the file modes a fixture asks for don't depend on your shell. CLI children inherit it. A test about another umask sets it with `process.umask()` and restores it afterwards.

The test preload deletes `LANDO_TEST_PODMAN_SOCKET`, `LANDO_TEST_DOCKER_SOCKET`, `LANDO_TEST_WINDOWS_DOCKER_SOCKET`, `LANDO_GUIDE_E2E`, and `LANDO_SCENARIO_E2E_BINARY` unless `LANDO_TEST_LIVE=1` is set. When it removes one, it also prints one stderr line naming what it ignored and the marker. Repository runners set the marker for selections that declare a live provider and strip it for unit children. A direct `bun test <path>` that needs those live opt-ins must set `LANDO_TEST_LIVE=1`.

`bun scripts/live-test-roots.ts reap --under <dir> [--yes]` removes leftover containers, networks, and named volumes below a disposable test-root directory. It applies the same missing-root and local-engine rules as `lando apps:gc --prune`, plus named volumes, and it needs a `--under` directory the current user owns because a root whose deepest existing ancestor has another owner is treated as unknown.

### Rerun a failing property test

Tests that call `checkProperty` from `test/property.ts` use a fixed seed, so rerunning the file on the same commit generates the same inputs. Set `LANDO_PROPERTY_SEED` to any string to run a different deterministic set:

```bash
bun test ./sdk/test/yaml/scalar-policy.test.ts
LANDO_PROPERTY_SEED=7 bun test ./sdk/test/yaml/scalar-policy.test.ts
```

On failure, the test looks for a simpler input that still fails. Share the commit, the exact command (including any `LANDO_PROPERTY_SEED` value), the `Shrunk input`, and the `Replay` token. The token records the failure and how the input shrank. To reproduce it, rerun the command rather than using the token as the seed.

## Dependency maintenance

Renovate keeps Bun packages, GitHub Actions, the npm packages pinned in guides, the Next.js scaffolder, and the Toolbox image current through the Mend Renovate GitHub App. Its configuration is `.github/renovate.json`, and its Dependency Dashboard issue lists every open, approval-gated, and errored update. Renovate pushes branches as an app, so pull-request CI runs on its PRs like any other.

Renovate proposes updates early on Mondays, Central time, and waits until a release is three days old:

- Minor and patch updates arrive as separate groups: `Bun packages`, `GitHub Actions`, and `Guide npm packages`. Major updates get separate PRs.
- `create-astro`, `sv`, and Prisma major updates wait for approval on the Dependency Dashboard. No scenario runs the first two, so add one to the page before you approve a bump. The Prisma packages move together, and the page's checks name the major version.
- Security fixes for direct Bun dependencies and `overrides` arrive outside the weekly schedule, from the OSV advisory database.
- Bun and Effect upgrades wait until you approve them on the Dependency Dashboard. A Bun PR moves `.bun-version`, `constraints.bun` in the Renovate configuration, every `engines.bun`, and `@types/bun` together. Finish it by updating the [runtime-bundle builder pins](#update-the-builder-pins), `BUN_LICENSE_PIN` in `scripts/compiled-binary-notices.ts`, and the Bun version the contributor docs name. For Effect, follow the [Effect upgrade checks](#effect-upgrade-checks).
- `@opentui/core` stays on 0.8.0 until upstream ships a native build without FFmpeg.

Renovate updates the Toolbox recipe's Debian 12 slim tag and image index digest together in a dedicated PR. PR CI starts a newly scaffolded Toolbox app and runs Bash in it; moving to another Debian family requires a compatibility review.

Every third-party action in `.github/workflows/*.yml` and `.github/actions/*/action.yml` is pinned to a full commit SHA labeled with its release: `owner/repo@<commit> # vX.Y.Z`. `core/test/build/workflow-job-env-contexts.test.ts` fails when a workflow or local composite action uses an unpinned third-party action or a broken local reference. Renovate moves pins directly in the workflows and local composite actions, and also proposes a fix when a pin's commit stops matching its release tag. Renovate never edits runner labels, job containers, or action inputs. To add an action or move a pin yourself, edit the YAML directly.

If a dependency update changes a committed generated file, `codegen:check` fails on the Renovate PR. Run `bun run codegen` on that branch and push the result.

The daily `dependency-audit` workflow runs `bun run scripts/dependency-audit.ts` from the trusted default branch. It can also be dispatched there manually. It is not a pull-request check. It reads the whole lockfile, so it also reports transitive packages that Renovate's security PRs do not cover.

The audit maintains one bot-owned issue titled `Dependency audit findings`. New findings create it, changed findings update it, a clean audit closes it, and recurring findings reopen the same issue. Unchanged findings do not rewrite the issue. Ignore policy comes from the existing `audit` command in `package.json`. Registry errors, malformed output, and inconsistent audit exits fail the scheduled job without marking the issue resolved.

Only the trusted audit reporting job receives `issues: write`. Serialized runs prevent competing issue creation. `bun run audit:fix` remains a local command and is never applied automatically in CI.

### Review stock image updates

The `stock-artifact-age-canary` workflow runs weekly. Dispatch it from the default branch if you need a fresh report, then open the run summary or the bot-owned `Stock artifact freshness report` issue. It reports stock images older than 90 days, images whose age it could not determine, catalog versions or pinned defaults that are end-of-life or within 90 days of end-of-life, and active newer upstream product cycles from `endoflife.date` for mapped stock service catalogs and versioned defaults. Node, Tomcat, Xdebug, and the PHP extensions stay out of the upstream lifecycle list because they have their own bump workflows. For `nginx`, only even-minor stable branches count; for `mssql`, top-level SQL Server engine cycles map to their four-digit year labels; when a catalog key pins a deeper image tag (such as `meilisearch` or `elasticsearch`), the canary checks that pinned tag version as well. When an `endoflife.date` product tracks active LTS cycles at or above the catalog, the canary prefers LTS; otherwise it reports the newest active cycle per major among cycles newer than the catalog. It also inventories third-party container images pinned in executable guide fixtures (excluding stock images and synthetic or legacy fixtures) and reports actionable drift (`newer` same-shape tag, missing tag, stale age, or a manifest/listing conflict) with the guides that pin each image, rows it could not check, and current rows. Guide-image findings are advisory only: a same-shape newer tag is a candidate, not a vetted upgrade, and the canary never edits guide pins. Warnings are grouped to one annotation per category so GitHub's step annotation cap does not hide upstream or guide-image findings. If an upstream cycle lookup fails or guide-image inventory/checking fails, the canary emits one warning, marks the unchecked section in the summary instead of printing `None.`, and still publishes the rest of the report.

Only the serialized default-branch workflow job receives `issues: write` and passes `--reconcile-issue`. It maintains one bot-owned `Stock artifact freshness report` issue, updating it only when the findings fingerprint (actionable findings and incomplete lookups) changes, ignoring day-count drift, reopening it when findings recur, preserving it without overwriting or closing on major upstream, total-registry, or guide-registry lookup outages, and closing it only when every image, upstream check, and guide-image check is clean with no lookup failures. Running `bun run scripts/stock-artifact-age-canary.ts` locally without `--reconcile-issue` is read-only. The report is advisory: age is not a security verdict, and a registry or upstream-feed failure is not evidence that an image is current. The canary does not change pins, pull images into an app, or run on pull requests.

The report covers bundled service defaults and catalog versions, including the stock PHP Apache, FPM, and CLI base images. It does not inspect custom or derived app images. For a digest pin, such as Tomcat, it checks the image at that digest rather than the mutable tag, and it verifies registry config blobs against their SHA-256 digest before reading their creation timestamp.

Toolbox is a recipe image, not a stock service image. WP-CLI is a tool Lando installs on top of a stock PHP image. Neither appears in this report. The [WP-CLI workflow](#update-the-wp-cli-pin) checks its release checksum, tag commit, and PHP compatibility before raising a PR.

For a stock image bump, confirm the new reference exists for each supported container architecture, then start an isolated app and exercise the service over its normal protocol. For a stateful service, write data on the old image, rebuild with the new one, and verify that the same data is readable. Record the versions, provider, and result in the PR. A passing plan test proves the selected reference, not that the image starts or can open existing data.

## Track CI queue and run times

Open the `CI timing report` issue or the latest `ci-timing-report` workflow summary for the last 24 hours and seven days of `ci.yml` runs. Both show per-job queue and run p50/p90, the share of workflow runs retried, runner-job minutes spent on cancelled attempts, and the slowest job executions. Queue time is measured from job creation to start, not necessarily time spent waiting solely for a runner.

The report runs daily on the default branch and can be dispatched there from Actions. It counts previous attempts of rerun workflows and updates the same bot-owned issue body without posting comments. If GitHub's API cannot supply complete data after retries, the workflow fails without replacing the issue with partial numbers.

## Find tests that never run in CI

Open the `CI skip report` issue, or the latest `ci-skip-report` workflow summary, to see the tests that no sampled CI job ran. Test ownership proves a job selects each test file, but it cannot see a case that `test.skipIf`, a platform guard, or a missing opt-in variable skips in every job that reaches it. This report finds those cases from the jobs' [per-test results](#read-per-test-results).

The workflow reads the last 14 days of `main`. For each workflow that runs Bun tests, it takes one run per day, the one that uploaded the most results, and reads every report in it, including reports from jobs that failed. A test is identified by its file and its full printed name, including `describe` blocks.

| Section | Meaning |
| --- | --- |
| Stopped running | Ran earlier in the window, then was skipped on at least two later days. Start here: something changed recently. |
| New and never ran | First reported in the last three days and skipped every time, such as a new test behind a gate no job opens. |
| Never ran | Skipped in every collected report, and every selection that owns the file reported it. The issue counts these per file; the summary lists each one. |
| Unknown | Skipped and never ran, but a selection that owns the file reported no results for it. The table names those selections. |
| Stale allowlist | An `EXPECTED_SKIPS` entry that no longer covers a test skipped more recently than it ran, or whose tests no report included. |

For each finding, make a job run the test: supply the prerequisite, move the file to a selection whose job has it, or delete a case no host can run. If the skip is intended, add an entry to `EXPECTED_SKIPS` in `scripts/test-ownership.ts`:

```ts
export const EXPECTED_SKIPS: readonly ExpectedSkip[] = [
  { file: "<test file>", name: "<describe> > <test>", reason: "<why no CI job runs it>" },
];
```

Omit `name` to cover every skipped test in the file. `check:test-ownership` reports `EXPECTED_SKIPS_STALE` when an entry's file is gone.

The report runs daily on the default branch and can be dispatched there from Actions. It opens the bot-owned issue when there are findings, updates it in place, closes it when a run that read every listed run finds nothing, and reopens it when findings return. A run with unreadable results says so in its notes and leaves the issue open. Each run also uploads the whole report as JSON in the `ci-skip-report` artifact.

To preview the report without touching the issue:

```bash
GH_REPO=lando/v4-preview bun run scripts/ci-skip-report.ts --print
```

The report goes to stdout and a one-line count to stderr. Add `--window-days <n>` to read a different number of days, `--run <run id>` to read one run, `--results <dir>` to read reports on disk, `--changed-since <rev>` to keep only tests on lines changed since that revision, or `--json <path>` to also write the report as JSON.

## Tell a skipped gate from a failed one

Some maintainers run this repository through a workspace-local looper harness whose loop includes a `Drift Audit` step. That step is not a repository gate. It belongs to the harness, is configured per workspace by a gitignored `.local/looper/looper.yaml` (the repository `.gitignore` ignores `.local/`), and is owned by the maintainer running the loop. Nothing in this repository defines, schedules, or can fix it. Do not edit that automation from this repository. The scheduled dependency audit is unrelated to that harness step.

Do not confuse it with the three repository scripts whose names look similar:

| Script | What it checks |
| --- | --- |
| `check:codegen-drift` | Pure drift over the catalog-owned generated outputs; wrapped by `codegen:check`. |
| `check:guide-drift` | Guide gate that fails when a covered source path changed and neither its home guide nor that guide's fixtures did. See [guide drift](#guide-drift). |
| `bun audit` (the `audit` script) | Dependency vulnerability advisories. Nothing to do with drift. |

The harness gate script exits 0 to run the step and exits 1 to skip it because its thresholds were not met. A line reading `[looper] gate skipped Drift Audit: gate: script exited with code 1` is therefore a by-design skip, not a failure. The gate does still fire: a `.drift-gate-US-660` state file holding `3 828 6 0` sits beside a real `US-660 Drift Audit` progress-log entry from 2026-09-20 02:02. The defect is that one exit code carries two meanings, so a false predicate and a failed evaluation look identical in the log. That is what let a skip read as a failure across roughly a dozen stories. When you read loop output, treat `gate skipped` as a skip and treat only a step reported as failed as a failure.

## Generated schema and bundled-codegen gates

The `schema-snapshot` job checks both the generated schema artifacts and bundled codegen. It regenerates the bundled outputs and checks `plugins/file-sync-mutagen/mutagen-versions.json` for drift before running the full catalog, so missing generator dependencies cannot be masked by a previous codegen run. Update all generated outputs with `bun run codegen`:

```bash
bun run codegen
```

After codegen, `bun run test:selection schema-snapshot-artifacts` checks the generated schemas, indexes, manifest fixture, reference output, Git visibility, and regeneration stability once in the `schema-snapshot` job, outside the unit shards. Run it after `bun run codegen` to reproduce that step locally. The job then checks the committed fixture at `sdk/test/fixtures/bundled-plugin-manifests.json` with path-scoped `git status --porcelain`.

A schema change also reaches tests outside the SDK package: the schema snapshot tests and the persisted-store contract suites under `core/test/build/`. A run of the SDK's own tests misses them, and `bun run test:affected` selects most of the suite for a schema change. After any edit under `sdk/src/schema/` or `scripts/persisted-stores/`, run the `schema-contracts` contributor preset, which batches those files and skips integration suites:

```bash
bun run codegen
bun run test:selection schema-contracts
```

The preset is a local aid. It claims no CI ownership; `check:test-ownership` admits only prerequisite-free tests the shards already own, and `bun run test:affected` prints the same command as a hint when its changed set touches those paths.

In `scripts/guides/home-guides.ts`, insert each `HOME_GUIDES` row in `feature` order.

`scripts/persisted-stores/internal-stores.ts` registers each internal StateStore bucket's exact decode schema and version constant. `core/test/build/persisted-store-roundtrip.test.ts` checks that every registered store decodes and round-trips its wire fixture through `encode -> decode`.

`core/test/build/persisted-store-registration.test.ts` keeps that registry complete. It finds every durable bucket spec in shipped source, meaning an object literal with `key`, `schema`, and `version` whose `root` is not `"userCache"`, and fails with `file:line` until the spec is registered through its entry's `source` or listed with a reason in `UNREGISTERED_DURABLE_BUCKETS`. An entry that no longer matches a spec fails too. Each registered store declares `lifecycle` as a `defineTransitions` table, an obligation table, `"observed"`, `"none"`, or a map from enum field paths to those declarations. The test fails when a `status`, `phase`, or `state` enum sits in a `"none"` store or outside the field map, and when a table never names a value the schema can store.

That fixture is the job's only porcelain path; modifying, deleting, or regenerating it as untracked fails the gate. The SDK schema and command-result schema trees, including both indexes, are ignored derived outputs validated by regeneration and semantic comparison rather than by git status. The job regenerates the command reference (`bun run codegen:command-reference`) and verifies `docs/reference/commands.mdx` with `git diff --exit-code`. It then regenerates the Compose key matrix (`bun run codegen:compose-key-matrix`) and applies the same check to `docs/reference/compose-key-matrix.mdx`. Other focused codegen checks run `bun run codegen:bundled-plugins`, `bun run codegen:bundled-recipes`, and `bun run codegen:mutagen-versions`.

## Update the paired Tomcat catalog

Run the explicit network updater from the repository root:

```bash
bun run update:tomcat
```

It resolves the public Docker Hub `9-jre21`, `10-jre21`, and `11-jre21` indexes without a container daemon, verifies manifest/config bytes and both Linux architectures, checks a consistent Tomcat version and distribution environment, and verifies that each exact version tag resolves to the same index. It follows a registry blob redirect to whichever storage host Docker names, without the pull token, and accepts the blob only when its bytes match the registry's digest. A redirect that is not plain HTTPS on the default port, or that carries credentials, fails and names its destination. It resolves the matching Apache release tag to its immutable commit and fetches that commit's `conf/server.xml`, all through the GitHub API. Set `GITHUB_TOKEN` or `GH_TOKEN` to authenticate those requests (for example `GH_TOKEN="$(gh auth token)" bun run update:tomcat`); the workflow passes its job token, because unauthenticated requests share a per-IP rate limit that hosted runners exhaust. All three candidates must validate before any pin or baseline is written. Same-version image rebuilds count as updates. Network or validation failures leave the previous files untouched.

Review `plugins/service-lando/tomcat/pins.json` and all three `server-*.xml` files together. Keep the Apache notices. The report separates upstream baseline changes from Lando's two intentional changes: the HTTP-port substitution and the added forwarded-header `RemoteIpValve`. It marks a same-version image refresh as `image rebuilt` and lists a major whose pin and baseline did not change on one `<version>; unchanged.` line. Comments-only classification requires byte-identical active text; formatting changes still require review. A new active config shape fails closed until the local template contract is reviewed.

Regenerate and run the focused checks:

```bash
bun run codegen:tomcat-catalog
bun run codegen:service-type-reference
bun run test:selection tomcat-bump
LANDO_TEST_LIVE=1 LANDO_TEST_PODMAN_SOCKET=/path/to/podman.sock bun test plugins/service-lando/test/tomcat-config.integration.test.ts
```

Replace `/path/to/podman.sock` with a running Podman-compatible provider socket. The live test starts each major unbuilt at the default and nondefault ports, checks ROOT content and authored startup, and verifies the old port is closed. A skipped live test is not compatibility evidence.

Normal codegen is offline: it checks local hashes and template invariants and derives the ignored embedded TypeScript catalog. Commit the changed pins and matching `server-*.xml` files together. The daily or manually dispatched `tomcat-bump` workflow prepares candidates against current `main` and runs the same test selection before it publishes a changed proposal. The PR's own CI selects the `providers` profile, which runs the service-lando live integration tests, including the Tomcat test, on Linux x64. The workflow does not auto-merge.

## Update the Xdebug pins

Run the network updater from the repository root:

```bash
bun run update:xdebug
```

The updater verifies the committed tarballs against their SHA-256 checksums before looking for updates. It picks the newest compatible stable release it finds for each PHP version, or the newest compatible pre-release if it finds no stable release. It skips a candidate release whose tarball is missing or unreadable and prints a warning, but a committed pin that fails verification fails the run. It writes `plugins/service-lando/src/services/php-xdebug-pins.json` only if a pin changes.

With Docker running, check a changed pin locally. For example, to check PHP 8.6, run:

```bash
bun run scripts/check-xdebug-build.ts 8.6
```

The check runs Lando's install command on the stock PHP CLI image for that version and confirms PHP loads the pinned Xdebug version. Pass each changed PHP version to check them in one run. To build Xdebug on Debian Trixie, use the extension check's `<php>-trixie:all` target below.

The daily `xdebug-bump` workflow builds only changed pins before it opens or updates the PR. It does not auto-merge. If you see an `xdebug-bump automation failure` issue, its quoted log shows which check failed; the linked run has the rest. A URL or checksum failure means a stock PHP image build that uses that pin may fail. Investigate the upstream tarball before accepting a replacement checksum.

## Update the PHP extension pins

`extensions:` on a PHP service installs PHP's own extensions from the PHP source in the stock image, and every other extension from a pinned PECL release. To look for newer PECL releases, run the network updater from the repository root:

```bash
bun run update:php-extensions
```

The updater verifies every committed tarball against its SHA-256 checksum first. For each extension and PHP version it then picks the newest release PECL marks stable whose own PHP range allows that version. It never moves a pin backwards. It writes `plugins/service-lando/src/services/php-extension-pins.json` only if a pin changes.

With Docker running, build what you changed, or name the builds yourself:

```bash
bun run scripts/check-php-extensions-build.ts --changed-since origin/main
bun run scripts/check-php-extensions-build.ts 8.3:redis 8.4:redis,igbinary
bun run scripts/check-php-extensions-build.ts 8.6:all
bun run scripts/check-php-extensions-build.ts 8.3-trixie:imap 8.6-trixie:all
```

Each argument is one image build that runs Lando's own install command, then fails if an extension does not load, loads at another version, calls a function PHP does not have, or makes PHP print a startup warning. `<php>:all` builds every extension that PHP version supports in one image, and Xdebug in another. It also compares the extensions the image loads before that with the table in `php-extension-catalog.ts`.

A target builds on the Debian suite of Lando's stock image for that PHP version. To build on another suite, add it after the version: `<php>-<suite>:<extensions>`, where `<suite>` is `bookworm` or `trixie`. Stock images use Bookworm, so a `-trixie` target is the only build that runs the install command on Debian Trixie.

`--changed-since` builds the pins your branch changed since it left that revision. If the recipes, the install command, Lando's PHP layer, or Xdebug's build step changed, it also builds everything on the oldest, default, and newest PHP versions, each on its stock suite and on Trixie. A recipe change that affects only another version isn't covered by that, so name that build yourself. The `php-extension-builds-linux-x64` CI job runs `--changed-since` on every `providers` pull request, and builds nothing when nothing about PHP extensions changed. On a push to `main` it covers only the last commit, so the nightly job below is what checks merged changes together.

The daily `php-extensions-bump` workflow builds only changed pins, on Linux x64 and Linux arm64 runners, before it opens or updates the PR. It does not auto-merge. If a new release does not build on one PHP version, the workflow fails and files a `php-extensions-bump automation failure` issue. Record that release under `broken` in the pins file, as `"<extension>": { "<php version>": "<release>" }`, in a normal PR. The updater then keeps the current pin for that PHP version until PECL has something newer.

To add an extension, add its recipe to `php-extension-catalog.ts`, run the updater, and build it on every PHP version. Leave out a version it does not build on. For a PECL extension, record the release under `broken`, delete the extension's entry under `extensions`, and run the updater again.

A new PHP version often drops names that PECL releases still use. If PHP kept the same thing under another name, add the pair to `RENAMED_MACROS` in `php-pecl-build.ts`, which fixes every extension at once. If one release needs a real source change that its project has already made, or that PHP's `UPGRADING.INTERNALS` spells out, put a small edit in that recipe's `patch`. It applies only to the release it names, so it stops applying when the pin moves. Otherwise leave that PHP version out.

The nightly `php-extensions` job builds the whole catalog on the oldest, default, and newest PHP versions on both architectures. On every PHP version it also checks that the image loads exactly the extensions the catalog says it does.

## Update the WP-CLI pin

A stock PHP service with `framework: wordpress` installs one pinned WP-CLI release as `wp`. To look for a newer release, run the network updater from the repository root:

```bash
bun run update:wp-cli
```

The updater verifies the committed PHAR against its SHA-256 checksum before looking for updates. It then picks the newest stable release from the WP-CLI GitHub releases and checks that the downloaded PHAR matches the release asset's SHA-256 digest. It resolves the release tag to a commit and reads `composer.json` at that commit to confirm the release allows every supported PHP version. It does not downgrade or fall back when the newest candidate lacks a verified PHAR. If the release search reaches its page limit without seeing a release at least as new as the current pin, it fails. It writes `plugins/service-lando/src/services/php-wp-cli.ts` only if the pin changes.

Set `GITHUB_TOKEN` or `GH_TOKEN` to authenticate the GitHub API requests (for example `GH_TOKEN="$(gh auth token)" bun run update:wp-cli`). The updater never sends the token with the PHAR download. If GitHub rate-limits an unauthenticated run, the error names both variables.

With Docker running, check the pin locally:

```bash
bun run scripts/check-wp-cli-build.ts
```

The check adds the PHP `zip` extension to the stock PHP CLI image for every supported PHP version, runs Lando's WP-CLI install step on it, and confirms `wp --version` reports the pinned release. It then downloads a fresh WordPress, prints its version, verifies the core checksums, and creates a `wp-config.php`. None of that needs a database.

The daily `wp-cli-bump` workflow runs the same check on Linux x64 and Linux arm64 runners before it opens or updates the PR. A failure on either one blocks publication. The workflow does not auto-merge. A failed run changes nothing for apps, which keep installing the committed pin. If you see a `wp-cli-bump automation failure` issue, its quoted log shows which check failed; the linked run has the rest.

## Refresh Mutagen and its bundled agents

Run `bun run update:mutagen` on Linux with Bun and Python 3.8 or newer. The updater reads the [latest stable Mutagen release](https://github.com/mutagen-io/mutagen/releases/latest) and its `SHA256SUMS`. When a newer release is available it downloads the macOS and Linux x64 and arm64 archives and the Windows x64 ZIP. It checks each archive's size and SHA-256 before checking the archive layout for the CLI, the agent bundle and its Linux amd64, arm64 and ARMv7 members. It never executes downloaded programs.

The daily `mutagen-bump` workflow proposes `plugins/file-sync-mutagen/mutagen-pin.json` and its generated `mutagen-versions.json` in one rolling PR for review. Changes to the generated manifest select provider integration and the Windows native app lifecycle check on the PR. An unchanged release skips archive downloads. Use `bun run update:mutagen --verify-current` to recheck all five archives when the pin is current without changing files. Run `bun run codegen:mutagen-versions` to regenerate the manifest offline and `bun run test:selection mutagen-bump` for the updater and provisioning checks.

## Refresh the private Windows Docker CLI

Run `bun run update:docker-cli` with Bun and Info-ZIP's `unzip` on Linux. The updater reads the [Docker Official Images catalog](https://github.com/docker-library/docker/blob/master/versions.json) for stable Docker 29 on Windows x64. A major version change needs separate review. The updater checks the official download URL and archive SHA-256, then reads the single `docker/docker.exe` member and checks its Windows x64 executable header. It records the size and SHA-256 of both files in `plugins/file-sync-mutagen/src/docker-cli-pin.json`. Ordinary `bun run codegen:docker-cli-versions` regenerates the tool manifest offline.

The daily `docker-cli-bump` workflow proposes only the pin and manifest. Run `bun run test:selection docker-cli-bump` to check the updater, provisioning and transport locally. Before merging, check that the Windows x64 native app lifecycle job reports accelerated Mutagen sync and shares files in both directions. The CLI stays in Lando's private `mutagen-docker` directory. System Docker and the Mutagen release pin are independent.

## Extend the internal maintenance workflows

`.github/workflows/_maintenance.yml` and `scripts/ci-maintenance-pr.ts` provide the shared reusable workflow used by `tomcat-bump.yml`, `mutagen-bump.yml`, `docker-cli-bump.yml`, `compose-vendor-bump.yml`, `node-releases-bump.yml`, `xdebug-bump.yml`, `php-extensions-bump.yml`, `wp-cli-bump.yml`, and `test-timings-refresh.yml`. It runs only on `main` and keeps one rolling PR per caller up to date with the caller's owned paths. The `Lando Maintenance` GitHub App, not `GITHUB_TOKEN`, pushes the branch and opens the PR, so each new head starts the PR's own `pull_request` CI without manual run approval, including the required `ci` check. The workflow never force-pushes or auto-merges.

### Know when a run publishes

A run has two jobs, and a third between them for a caller that passes `verify`:

1. `bump` has no write access. It merges `main` into a local copy of the rolling branch and runs the caller's `prepare` hook. If the owned paths then match what the rolling branch already has, and the branch has an open PR, the run ends there: nothing is pushed and the PR's CI does not restart. Otherwise it runs the caller's test selection and `check-and-report` hook and uploads the proposal as data: the PR title, the report, and the owned paths' full content.
2. `verify` runs only for a caller that passes a `verify` hook. It has no write access. It checks out `main`, replaces the owned paths with the proposal, and runs the hook once on a Linux x64 and once on a Linux arm64 runner. If either fails, nothing is published.
3. `publish` runs only when `bump` has a proposal. It checks out `main`, installs Bun but no dependencies, and downloads the proposal. It then mints a one-hour App token, rebuilds the same branch, and replaces the owned paths with the proposal. It refuses a proposal that touches any other path. It commits as `lando-maintenance[bot]`, pushes, and creates or edits the PR. No hook, test selection, dependency, or rolling-branch code runs in this job, so nothing the `bump` job ran can reach the token.

If `publish` fails after it pushed, for example while it creates the PR, rerun the failed job. It finds its own push and creates or edits the PR without pushing again. If someone else pushed to the branch meanwhile, it leaves the branch for the next run.

Because merging `main` alone never pushes, a rolling branch falls behind `main` until its proposal changes. That is safe: the merge queue tests every PR against current `main`. A conflict between `main` and the branch shows up the next time `bump` merges them, and the run files an automation failure issue.

The PR's CI picks its profile from the owned paths. Tomcat, Node, Xdebug, PHP extension, and WP-CLI PRs get the `providers` profile, which runs the service-lando live integration tests on Linux x64. Compose and test-timings PRs get the `runtime` profile. Other platforms run these paths in nightly after the PR merges.

If you close a rolling PR without merging it, the next run opens a new one while the branch still differs from `main`. Delete the branch as well to start the proposal over from `main`.

### Set up the maintenance GitHub App

`Lando Maintenance` is a private GitHub App owned by the `lando` organization and installed only on `lando/v4-preview`. It has **Read & write** access to **Contents** and **Pull requests**, and its webhook is off. The workflow reads its Client ID from the repository variable `LANDO_AUTOMATION_APP_CLIENT_ID` and its private key from the repository secret `LANDO_AUTOMATION_APP_PRIVATE_KEY`.

To rotate the key, open the App under the `lando` organization's **Settings → Developer settings → GitHub Apps**, generate a new private key, and replace the secret with the full contents of the downloaded PEM file. Then delete the old key on the same page.

To recreate the App, register a private App with the permissions above, install it on `lando/v4-preview` only, and set the variable and the secret. The workflow requests only `contents: write` and `pull-requests: write` for each token, scoped to this repository.

Runs with nothing to publish never mint a token. When a run has a proposal and the variable or secret is missing, or the App is not installed on the repository, the **Mint maintenance App token** step fails and `report-failure` files the automation failure issue with that step's log. The workflow does not fall back to `GITHUB_TOKEN`.

### Understand failure reporting and caller hooks

The `report-failure` job runs on `main` after every run that was not cancelled as a whole, and it is the only job with `issues: write`; it also gets `actions: read` to read job logs. It reports every job whose result is not `success` or `skipped`, so a timeout (reported as `cancelled`), a lost runner (`abandoned`), and any result GitHub adds later all count. When nothing failed, it closes the open `<workflow name> automation failure` issue with a link to the green run, unless a newer run of the same workflow on `main` has already failed. A failed close only logs a warning. Otherwise it searches open issues in `GH_REPO` for the title `<workflow name> automation failure`, keeps only exact title matches, comments on the oldest match, and files a new issue only when none is open. The issue or comment links the run and lists the failed jobs, marking them `(timed out or cancelled)` or with their result name, such as `(abandoned)`. For up to five failed jobs it then names the step that failed and quotes the last 30 log lines up to where the first failed step exited (or the last error, for a job that was cut off), with timestamps, colors, group markers, and blank lines removed and long lines cut. GitHub has already masked secrets in those logs. Each request has a 20-second limit and at most eight logs are tried, so the report always has time to file. When the jobs or a log cannot be read, or GitHub rejects the quoted body, the report is filed with just the run link and failed jobs.

The automation owns the PR title and the body text between `<!-- maintenance-report:start -->` and `<!-- maintenance-report:end -->`. A marker counts only when it starts a line, so a sentence can quote one. Text outside the markers survives every run, so put review notes and `Closes #N` lines there. The section ends at the first end marker and starts at the nearest start marker above it. If no start marker comes before the first end marker, the next run replaces the whole body with the marked report.

Each caller supplies its schedule, concurrency group, branch, owned paths, optional `test-selection`, and trusted repository-authored `prepare` and `check-and-report` hooks. `prepare` runs after branch reconciliation and may touch `$MAINT_SKIP_FILE` when discovery finds nothing to do. `check-and-report` runs only when the proposal changed and writes the PR title to `$MAINT_TITLE_FILE` and the report body to `$MAINT_BODY_FILE`. Both run in the `bump` job, which never holds the App token. The optional `verify` hook runs in its own job with the proposal applied and `$BASE_REVISION` set to the `main` commit it was built from. Hook failures stop publication.

Owned-path detection includes staged and untracked outputs. A hook's changes outside the owned paths never reach the PR, because only the owned paths' content leaves the `bump` job.

Tomcat keeps paired candidate validation in `update:tomcat`, captures the `main` baseline, runs codegen and focused candidate checks, and reports baseline changes. Compose keeps stable-tag selection through `selectNewerComposeGoTag`, skips schema fetching when current without a pending bump, reconciles pending bumps even without a newer tag, and reports schema-key differences with a versioned title. Compose also runs `check:compose-coverage`, only to report: the report leads with any key paths that still need a disposition, and a failing gate never blocks the proposal. Classification stays with a person.

To add another internal consumer, create a small caller workflow under `.github/workflows/` that calls `./.github/workflows/_maintenance.yml`. Pass the `LANDO_AUTOMATION_APP_PRIVATE_KEY` secret explicitly, along with only the paths the caller owns and its local hooks. Verify workflow syntax, pinning, and test bindings with:

```bash
bun test core/test/build/workflow-job-env-contexts.test.ts
bun run check:test-ownership
```

### Finish a Compose bump

The rolling Compose PR stays red until someone classifies the new schema keys. From the repository root:

1. Check out the rolling branch and list the unclassified paths. The check fails and prints each one.

   ```bash
   git fetch origin automation/compose-go-bump
   git checkout automation/compose-go-bump
   bun run check:compose-coverage
   ```

2. Classify each listed path in `sdk/src/landofile/compose-dispositions.ts`. Rejecting a key covers everything nested under it, so list only the key itself. The check fails on an entry listed under a rejected key. Nested paths under a normalized or preserved key still need their own entries.

3. Rerun the check. It reads the SDK source, so you don't need to rebuild first. Repeat steps 2 and 3 until it passes.

   ```bash
   bun run check:compose-coverage
   ```

4. Regenerate the reference page.

   ```bash
   bun run codegen:compose-key-matrix
   ```

5. Typecheck. The check reads the SDK source, so you don't need to build the SDK first.

   ```bash
   bun run typecheck
   ```

6. Run the focused tests. All three files must run and pass.

   ```bash
   bun test core/test/scripts/check-compose-coverage.test.ts landofile/test/compose-rejections.test.ts landofile/test/lint-snapshot.test.ts
   ```

7. Commit and push to `automation/compose-go-bump`. Later automation runs merge into the branch and never force-push, so your commits stay.

## Library API and recipe test layers

The `library-and-recipe-tests` job runs these as separate steps after one setup. Reproduce either step from the repository root:

```bash
bun run test:selection library
bun run test:selection recipes
```

## In-container helper

Every compiled `lando` embeds a static Go helper for `linux-x64` and `linux-arm64`. Inside a container it is the host-proxy `lando` client and the reader behind `lando logs --source`. You don't need Go installed: the helper builds with Lando itself, in the pinned `golang` image from `core/container-helper/.lando.yml`.

Run `bun run bootstrap` first. When it reports the helper as `current` or `restored`, you're done: some checkout on this machine already built the helper for these sources. Otherwise configure a working provider with `lando setup` before building. If default setup fails on Linux, use `lando setup --provider=docker` with a working system Docker. No host Go installation is needed.

Build the helper before `bun test` on Linux or compiling `lando` on any host:

```bash
bun run bootstrap --build-helper
```

That runs the bootstrap steps and then `bun run --filter='@lando/core' build:container-helper`, which you can also run on its own.

The helper build starts the `lando-container-helper` builder app with the source-mode CLI, writes `core/container-helper/dist/linux-{x64,arm64}/lando-container-helper` plus the source digest they were built from, and destroys the builder. Every checkout shares that app name, so builds in several git worktrees work one after another, not at the same time. Pass `--test` (`bun run scripts/build-container-helper.ts --test`) to run `go vet` and `go test` first. `bun run build` doesn't run it: compiling embeds the helper already in `dist/` and refuses a missing or stale one, so rerun the helper build after editing `core/container-helper/` sources or `core/container-helper/.lando.yml`. To embed prebuilt binaries instead, set `LANDO_CONTAINER_HELPER_DIR` to a directory laid out the same way. When that directory has a `source-digest` file, as every helper build writes, the compile checks it against the current sources and fails with the rebuild command if they differ.

Every successful helper build also copies its output into a per-user cache at `<userCacheRoot>/dev/container-helper/<source digest>/` (`~/.cache/lando/dev/container-helper/` on Linux by default). `bun run bootstrap` in any other checkout or worktree restores the entry whose digest matches its own sources, so only the first checkout pays for the build. Bootstrap checks each cached file's SHA-256 before copying it and ignores an entry recorded for other sources, and entries are written to a staging directory and renamed into place, so worktrees that bootstrap or build at the same time never see a partial entry. Nothing in shipped Lando reads this cache; delete the directory to reclaim space.

Verify the host-architecture helper on Linux:

```bash
bun test core/test/container-helper/helper.integration.test.ts
```

In CI, the `container-helper` job sets up Lando with the Docker provider and no router, builds both architectures, runs the integration suite on x64, and uploads the `container-helper` artifact. The `container-helper-arm64` job downloads it and runs the same suite on `ubuntu-24.04-arm` without Lando or Docker setup. The arm64 helper check follows the same selection rule as the Linux arm64 guide scenarios (see [the CI tier table](#choose-the-ci-tier)). A selected helper check must succeed; a skip is accepted only when the selection excludes it. Every job that compiles `lando` or runs live provider tests downloads that artifact into `core/container-helper/dist`.

## Platform binary builds

Broad `main` and manual CI runs build and smoke all six binaries. A PR that selects `guides`, `runtime`, or `providers` builds Linux x64, plus Windows x64 when it changes what [starting an app on Windows](#start-an-app-on-windows) needs:

- `build-darwin-arm64` on `macos-15` → `lando-darwin-arm64`
- `build-darwin-x64` on `macos-15-intel` → `lando-darwin-x64`
- `build-linux-arm64` on `ubuntu-24.04-arm` → `lando-linux-arm64`
- `build-linux-x64` on `ubuntu-24.04` → `lando-linux-x64`
- `build-windows-x64` on `windows-2022` → `lando-windows-x64`
- `build-windows-arm64` on `windows-11-arm` → `lando-windows-arm64`

```bash
bun run build
./core/dist/lando --version
./core/dist/lando --help
./core/dist/lando shellenv
```

Each build job uploads its binary artifact with 14-day retention. Each build job emits a `::notice title=ci-timing::...` line and has a timeout cap (30 minutes for Unix targets, 35 minutes for Windows). If a build job fails after producing the binary, inspect it from GitHub Actions at `Actions > ci > build-<platform> > Artifacts > lando-<platform>`; for example, `Actions > ci > build-linux-x64 > Artifacts > lando-linux-x64`.

Release-shaped binary jobs install the locked cross-target optional packages with `bun install --frozen-lockfile --os=* --cpu=*`, regenerate and drift-check them with `bun run codegen:opentui-native-stubs`, then build through the mandatory wrapper:

```bash
bun run scripts/build-compiled-binary.ts --target=bun-${TARGET} --outfile=dist/lando-${TARGET} --minify --sourcemap=external
```

The wrapper keeps the programmatic equivalent of `--bytecode` enabled for every target, including Windows cross-compilation, and attaches the OpenTUI native-root pruning plugin. The pinned Bun version compiles bytecode for every target; do not disable bytecode to work around an older compiler. The wrapper also embeds `--disallow-code-generation-from-strings`, not `=strict`, which would refuse the `.lando.ts`, `recipe.ts`, and plugin files the binary imports from disk ([decision](./decisions.md#bun-floor-decision)). Nightly repeats this build for `linux-x64`, `linux-arm64`, `darwin-x64`, `darwin-arm64`, `windows-x64`, and `windows-arm64`. Each platform job then runs the relocated acceptance with `LANDO_RELEASE_TARGET=<target> LANDO_OPENTUI_ACCEPTANCE_BINARY=<binary> bun test core/test/build/opentui-compiled-acceptance.integration.test.ts`.

The wrapper enables `package.json` loading for author-module resolution and disables autoloading for `.env`, `bunfig.toml`, and `tsconfig.json`. Keep `.env` autoload off: it would make Bun read the working directory's package manifest at startup, even for commands that never load author code.

## Local Bun profiling

Keep these off the default PR gate. Use them locally when hunting cold-start or compile-graph regressions against the `core/test/cli/fast-path.test.ts` budget.

```bash
bun --cpu-prof-md ./core/bin/lando.ts --version
bun --heap-prof-md ./core/bin/lando.ts --version
BUN_CPU_PROFILE=1 bun ./core/bin/lando.ts --version
```

The compiled-binary wrapper can also emit Bun's markdown module graph without changing default compile flags:

```bash
LANDO_COMPILE_METAFILE=1 bun run scripts/build-compiled-binary.ts --target bun-linux-x64 --outfile ./dist/lando --minify --sourcemap=external
bun run scripts/build-compiled-binary.ts --target bun-linux-x64 --outfile ./dist/lando --minify --sourcemap=external --metafile-md ./dist/lando.metafile.md
```

Do not commit profile dumps or `*.metafile.md` artifacts.

## Startup and tooling perf budgets

The `perf-budget-linux-x64` job runs for `runtime` and `providers` PRs and broad CI. It runs `bun run bench:opentui-startup -- --binary <binary>`, the tooling hot-path benchmark, and the command alias routing benchmark against the `build-linux-x64` binary artifact. The tracked budgets live in `scripts/bench-baselines.json`; deliberate changes to that file are reviewed like code. `openTuiStartup` keeps the 50 ms startup and first-output p95 budgets for `lando --version`. `ttyRendererOverhead` runs `lando version --renderer=lando` 20 times piped and 20 times under a Bun PTY, then requires the TTY median to stay within 150 ms of the piped median. The measurement starts before spawn, including PTY allocation, and ends at process exit. The explicit renderer flag bypasses the app-free `version` fast path so every sample constructs the default renderer. This catches renderer work that keeps the process alive after output. The report also includes median time to first output and from last observed output to process exit in both modes, plus the individual samples in JSON. These measurements diagnose where the time went; they do not add a deadline or change the existing gate. The tooling gate checks its warm p95 baseline and regression budget separately.

The command alias routing benchmark (`bun run bench:command-alias-routing -- --binary <binary>`, budgets under `commandAliasRouting`) times alias routing and shell completion on and off the fresh-index path in an app with isolated Lando roots: `lando version --help` with a fresh, stale, and missing command index, `lando help version` with a stale one, `lando stop --help` against `lando app:stop --help` with a stale one, a custom alias that runs a built-in with a stale one, and Tab on an app task with a fresh and a stale one and on a built-in with a stale one. Each sample restores its index state first, fails unless the intended command ran, and fails if the index was rebuilt. Each case's warm p95 gets the same 25% allowance over its baseline.

The tooling hot-path benchmark runs a host-only fixture with no provider exec. The CI gate enforces a 25% allowance over its current 900 ms warm p95 baseline (a 1,125 ms warm p95 ceiling); the listed 150 ms warm target is an optimization target, not the pass threshold. The separate live-tooling review budgets defined in [Record PR evidence](#record-pr-evidence), < 600 ms cold and < 250 ms hot including provider exec, are manual acceptance requirements, not thresholds enforced by this benchmark or the selected `ci` check. Separately measure a compiled tooling command against an actual running app through provider exec. Record same-toolchain cold and hot end-to-end timings, the app and provider, binary identity, provider request counts, timing method, and logs in the PR evidence table. A skipped or missing live measurement leaves broader acceptance unmet even when the selected `ci` check passes.

```bash
bun run build
bun run bench:opentui-startup -- --binary core/dist/lando
bun run bench:tooling-hot-path -- --binary core/dist/lando
bun run bench:command-alias-routing -- --binary core/dist/lando
```

To compare two Linux x64 compiled binaries on the same host, pass the candidate to `--binary` and the reference to `--compare-binary`:

```bash
bun run bench:opentui-startup -- --binary /path/to/candidate/lando --compare-binary /path/to/reference/lando --json
```

Replace both example paths with your compiled binaries. The runner starts fresh processes in adjacent alternating pairs: candidate then reference, followed by reference then candidate. `--runs` counts samples **per binary** (20 by default). JSON reports every timed sample in order, each binary's p95, and signed candidate-minus-reference differences. Only the candidate must pass the existing strict 50 ms startup and first-output budgets. The reference's budget status is diagnostic; a reference that fails to run or produces no output invalidates the comparison. The candidate alone runs the TTY overhead gate after startup passes. A failed startup budget skips that TTY phase but still reports all scheduled startup samples.

The JSON identifies each binary by path, byte size, and SHA-256 after timing finishes. It also records the runner's Bun version, host OS, architecture and kernel, and before/after CPU load and available Linux cgroup or pressure readings. Record the Bun compiler version used to build each binary separately; the runner cannot infer that provenance. Processes use isolated Lando roots without warmups or retries. The OS page cache remains unmanaged, so these are not cold-disk measurements. Inspect load and pressure evidence before attributing a difference to code.

### Compare a change on a noisy host

If a stored baseline fails on your machine, time the base and candidate in alternating order instead. Build `core/dist/lando` in both worktrees. From the candidate worktree, replace `../base` with the path to the base worktree:

```bash
bun run bench:paired --base '["../base/core/dist/lando","shellenv"]' \
  --candidate '["./core/dist/lando","shellenv"]' \
  --expect-stdout LANDO_USER_DATA_ROOT --budget-ms 5 --control
```

Each side gets fresh Lando roots and a new process per run. Commands are JSON argv arrays, so the timing covers the executable and not a shell. A positive delta means the candidate took longer. `pass` (exit 0) means the upper 95% confidence bound on the mean paired delta is within budget; `fail` (1) means even the lower bound exceeds it. Otherwise the result is `inconclusive` (2). The base-against-base control also makes the result inconclusive if its interval extends outside ±half the budget. Rerun with more pairs, for example `--pairs 120` instead of the default 60. This is a local comparison, not a replacement for CI budgets.

## Workflow performance history

The `workflow-performance` workflow times real workflows end to end with the compiled binary on the `linux-x64` and `linux-arm64` managed-runtime readiness cells. Start-class lanes are cold first start, warm stop/start, no-op start (`noop-start`), and unchanged rebuild. Heavy lanes are MySQL and PostgreSQL import and snapshot restore, plus the Drupal and Rails journeys. Every sample gets fresh Lando roots and owned app identities. Its images are pre-pulled and the global services its app needs are started before timing, so cold start measures the app's own startup rather than image downloads or the one-time global service build.

Each no-op start sample starts its Node app before timing, then measures a single `lando start` without stopping the app or changing its configuration. Like the other lanes, the report includes the median and 95th percentile of successful samples. Timings are advisory. A failed command fails its sample, and the job exits nonzero after uploading the report.

The workflow runs nightly at 04:00 UTC. To check a branch, dispatch one sample per lane:

```bash
gh workflow run workflow-performance.yml --ref <branch> -f start_samples=1 -f heavy_samples=1
```

| Input | Default | Effect |
| --- | --- | --- |
| `start_samples` | `5` | Samples per start-class lane, at most 10 |
| `heavy_samples` | `3` | Samples per heavy lane, at most 10 |
| `failing_fixture_lane` | empty | `mysql-import` or `postgres-import` imports an invalid fixture in that lane to prove a correctness failure exits nonzero, with the failed step named in the report and run annotations |

Each cell writes a last-30-run trend table to the job summary and uploads `report.json`, `history-summary.json`, and `history-summary.md` as the `workflow-performance-<cell>` artifact for 90 days.

Samples pull images from Docker Hub anonymously, and each job posts a notice saying so. Add `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` repository secrets to log in and raise the pull limit; no workflow change is needed.

Each job restores the current-commit runtime bundle from the same Actions cache the `ci` workflow fills and assembles it only when bundle inputs changed. Each sample's fresh roots still mean its `lando setup` downloads mkcert from GitHub releases again. When GitHub release downloads fail, samples fail at `prepare:setup` while earlier samples in the run still pass; dispatch again once downloads recover.

## npm dev package publishing

`.github/workflows/release.yml` publishes unsigned `v4.0.0-dev.N` GitHub prerelease binaries, **not** npm packages. `scripts/prepare-npm-dev-packages.ts` rewrites checkout versions to `4.0.0-dev.N` and the `dev` tag. Live npm dev package publishing is the manual `scripts/release.ts` orchestrator. That orchestrator uses npm trusted publishing through GitHub OIDC (`id-token: write`) and does not use a local `NPM_TOKEN` or `NODE_AUTH_TOKEN` path.

The package job builds workspace artifacts first:

```bash
bun run --filter='@lando/sdk' build
bun run --filter='@lando/paths' build
bun run --filter='@lando/container-runtime' build
bun run --filter='@lando/state-store' build
bun run --filter='@lando/landofile' build
bun run --filter='@lando/core' typecheck
```

Packaging plan: `@lando/sdk`, `@lando/container-runtime`, `@lando/state-store`, `@lando/landofile`, `@lando/core`, and each bundled plugin package are published to the npm `dev` tag at the same `4.0.0-dev.N` version. The manual orchestrator rewrites temporary checkout `workspace:*` dependency ranges to that exact dev version before the dry-run and real publish.

Before publishing, the orchestrator runs dry-runs for every release package with the same `--tag dev` / `--access public` arguments. After publishing, it asserts `@lando/core`'s `dev` dist-tag points at the dev version and its `latest` dist-tag is unchanged.

## Provider integration

Provider integration tests intentionally stay serial because they share Docker/Podman sockets, images, ports, and app names. Use `--parallel` and `--isolate` only for focused local experiments.

`provider-integration-linux-x64-runner` prepares the default Lando provider through `lando setup`, never a manually started `podman system service`.

The job's `suite` matrix splits the live suites across seven cells whose test steps take similar time. `providers` runs the fake-engine parity suite, the first part of `core/test/live` (`providers-core-live-1`), and the SQL Server activation checks. `core-live-2` runs the second part (`providers-core-live-2`). `core-live-3` runs the rest of `core/test/live` (`providers-core-live-3`) and checks the private nginx route evidence. `engine` runs the provider, router, file-sync, and SQLite suites. `engine-2` runs the readiness, schedule, and setup-elevation suites. Both engine cells run setup with `--enable-linger --smoke` and require delegated cgroups. `services` runs `services-lando`, and `services-2` runs `services-lando-2` and the package installs. The first two parts of `core/test/live` are fixed file lists in `scripts/test-selections.ts`. Each is a consecutive run of the order the runner's directory walk gives the whole tree, because some live suites still depend on file order. A new `core/test/live` file joins the third part automatically, and a new `plugins/service-lando` integration file joins `services-lando`. Each cell's extra pre-pulled images are listed per suite in `scripts/ci-prepull-images.ts`, which rejects a suite it does not list.

The managed runtime runs containers with the bundle's own `crun` and `conmon`, which its private `containers.conf` names, so a runner's older preinstalled `crun` does not affect container start.

The job additionally provisions the rootless runtime prerequisites the Lando-managed Podman needs (`subuid`/`subgid` ranges, the `uidmap` package for `newuidmap`/`newgidmap`, `fuse-overlayfs` for rootless overlay storage on AppArmor-constrained Linux runners, cgroups v2 delegation, and unprivileged-port binding), downloads the current-commit runtime bundle that `runtime-bundle-linux-x64` assembled into `dist/cache/runtime-bundle/`, builds a `file://` manifest with `scripts/build-runtime-bundle.ts --local`, points `LANDO_RUNTIME_BUNDLE_MANIFEST` at it, sets `CONTAINERS_STORAGE_CONF` so Podman uses the bundled `fuse-overlayfs` helper instead of kernel overlay, and runs `dist/lando setup --yes --provider=lando`.

Setup extracts the bundle and `ensureRuntime` brings up the Lando-managed Podman API socket at `$HOME/.local/share/lando/runtime/run/podman.sock`. In managed mode, live suites such as the scanner require an explicit, answering `LANDO_TEST_PODMAN_SOCKET` that matches the managed socket for their Lando roots. Teardown is `dist/lando poweroff`.

To reproduce the setup-driven provider preparation on a Linux x64 host, build `dist/lando`, then [assemble the current-commit runtime bundle](#build-a-linux-runtime-bundle) and set up the managed provider from its local manifest. Run these from the repository root:

```bash
bun run scripts/assemble-runtime-bundle.ts --platform linux-x64
RUNTIME_VERSION="$(bun -e 'import { readRuntimeBundleSources } from "./scripts/runtime-bundle-sources.ts"; process.stdout.write((await readRuntimeBundleSources()).runtimeVersion)')"
MANIFEST="$(bun run scripts/build-runtime-bundle.ts --local --platform linux-x64 --runtime-version "$RUNTIME_VERSION")"
LANDO_RUNTIME_BUNDLE_MANIFEST="$MANIFEST" dist/lando setup --yes --provider=lando
LANDO_USER_DATA_ROOT="${LANDO_USER_DATA_ROOT:-$HOME/.local/share/lando}"
export XDG_RUNTIME_DIR="$(jq -r .env.XDG_RUNTIME_DIR "$LANDO_USER_DATA_ROOT/runtime/run/podman.pid.launch.json")"
LANDO_PODMAN="$LANDO_USER_DATA_ROOT/runtime/bin/podman"
LANDO_PODMAN_ARGS=(--root "$LANDO_USER_DATA_ROOT/runtime/storage" --runroot "$LANDO_USER_DATA_ROOT/runtime/run" --config "$LANDO_USER_DATA_ROOT/runtime/config")
"$LANDO_PODMAN" "${LANDO_PODMAN_ARGS[@]}" pull node:22-alpine
export LANDO_TEST_PODMAN_SOCKET="$LANDO_USER_DATA_ROOT/runtime/run/podman.sock"
export LANDO_SCENARIO_E2E_BINARY="$PWD/dist/lando"
bun run test:selection providers-core-live-1
bun run test:selection providers-core-live-2
bun run test:selection providers-core-live-3
bun run test:selection providers-lando
bun run test:selection services-lando
bun run test:selection services-lando-2
bun run test:selection services-lando-package-installs
```

Setup needs `/run/user/$(id -u)` or an `XDG_RUNTIME_DIR` as the base for the runtime's private directory: a directory you own that no other user can write to. It does not use that base directly.

Any manual `podman` command against the managed runtime must join the service's private runtime directory. The service records it in `$LANDO_USER_DATA_ROOT/runtime/run/podman.pid.launch.json` under `.env.XDG_RUNTIME_DIR`; read it with `jq` and export it as `XDG_RUNTIME_DIR` before the command, as above and as the CI workflows and `scripts/ci-prepull-images.ts` do. A different `XDG_RUNTIME_DIR` makes Podman start a second rootless user namespace and pause process against the same `--root` storage, which corrupts the running service's view of its containers.

To run the nginx route, compensation failure, and service certificate suites against a Podman bridge, use a compiled CLI and leave Lando root overrides, `LANDO_TEST_USE_REAL_ROOTS`, and `LANDO_TEST_NGINX_PRIVATE` unset. If the bridge runs in another VM or WSL distro, set `TMPDIR` to a directory both sides can access at the same path so Podman can bind-mount the fixtures.

Point `LANDO_TEST_PODMAN_SOCKET` at the answering bridge socket and run `bun run test:selection providers-core-live-1`, `bun run test:selection providers-core-live-2`, and `bun run test:selection providers-core-live-3` from the repository root. The runner selects `podman` and [manages temporary roots](#test-root-isolation). The scanner and other managed-only suites remain disabled.

### Run the database journey spot checks

After setup, retain the prepared runtime's Lando roots and opt in to its managed
socket. Use the same compiled binary that performed setup; the example uses the
integration job's `dist/lando` artifact:

```bash
export LANDO_TEST_PODMAN_SOCKET="$(bun -e 'import { makeLandoPaths } from "@lando/paths"; console.log(makeLandoPaths().providerSocketPath)')"
LANDO_TEST_LIVE=1 \
LANDO_TEST_USE_REAL_ROOTS=1 \
LANDO_SCENARIO_E2E_BINARY="$PWD/dist/lando" \
bun test core/test/live/mssql-transfer-roundtrip-live.integration.test.ts \
  core/test/live/mssql-transfer-failure-live.integration.test.ts \
  core/test/live/postgres-transfer-gzip-live.integration.test.ts \
  core/test/live/dump-stdio-live.integration.test.ts
```

Require seven passing scenarios, not a skipped run. They cover SQL Server 2019
and 2022, projected consumer credentials, gzip roundtrips, immediate warm reads,
creation records, failure receipts, PostgreSQL authentication/export
atomicity, and dumps streamed through stdout and stdin: byte-exact output,
host gzip and zstd compression, the JSON result on stderr, seed refusal before
stdin is read, truncated-stdin refusal for PostgreSQL, MySQL, and a MongoDB
archive cut at a block boundary, early close, and interruption. Each scenario purges only its unique app's volumes and snapshots.
Set `LANDO_TEST_ARTIFACT_ROOT` to an existing caller-owned directory to retain
sanitized per-command evidence after app teardown; remove that directory after
review.

### Run the bounded service journeys

The `service-listeners-linux-x64` nightly job runs four serial journeys against
the current compiled CLI: Mailpit with default and moved listeners, and MinIO
with default and independently moved API/console ports. These tests use the
explicit Podman API socket with isolated app roots; they do not require that
socket to match the managed-CLI gate used by the database suites above.

On Linux amd64, prepare an answering socket, a freshly built CLI, `curl`, and
`tar`. The MinIO fixture builds pinned official source and a checksum-verified
official `mc` inside a pinned Go container. It does not install host Go and is
not a Lando product image or a recommended MinIO distribution.

```bash
export LANDO_TEST_PODMAN_SOCKET="$(bun -e 'import { makeLandoPaths } from "@lando/paths"; console.log(makeLandoPaths().providerSocketPath)')"
export LANDO_SCENARIO_E2E_BINARY="$PWD/core/dist/lando"
export LANDO_TEST_MINIO_IMAGE="localhost/lando-listener-minio:qa-$(date +%s)"
bun scripts/build-service-listener-qa-image.ts "$LANDO_TEST_MINIO_IMAGE"
LANDO_TEST_LIVE=1 \
LANDO_TEST_LISTENERS_STRICT=1 bun test \
  plugins/service-lando/test/service-listener-journeys.integration.test.ts \
  --max-concurrency=1
```

Require four passing cases and the four-of-four completion summary, not just a
successful test-runner exit. The mail journeys send a unique message from a
second container and retrieve it through the inbox API. The object-storage
journeys roundtrip non-text bytes, reach the console, and check that startup
scans use the API health path rather than treating its unauthenticated root `403`
as a failed service.

Missing explicit prerequisites skip ordinary local collection; strict mode fails
them. Once execution is configured, image, startup, protocol, scan, and teardown
failures fail the run rather than becoming skips. Each case removes only its
unique apps, volumes and temporary roots. The image builder leaves the explicit
test tag for reuse; remove that tag, not shared images, when finished:

```bash
IMAGE_PATH="$(bun -e 'console.log(encodeURIComponent(process.env.LANDO_TEST_MINIO_IMAGE ?? ""))')"
test -n "$IMAGE_PATH" && curl --fail --noproxy '*' \
  --unix-socket "$LANDO_TEST_PODMAN_SOCKET" -X DELETE \
  "http://localhost/images/$IMAGE_PATH"
```

### Run the MCP completion spot check

With the same prepared roots and explicit managed socket, exercise the compiled
CLI rather than a synthetic producer:

```bash
LANDO_TEST_LIVE=1 \
LANDO_TEST_USE_REAL_ROOTS=1 \
LANDO_GUIDE_E2E=1 \
LANDO_SCENARIO_E2E_BINARY="$PWD/dist/lando" \
bun test core/test/live/mcp-command-completion-live.integration.test.ts
```

Require a positive passing test count. The tests cover final output with and
without progress subscriptions, exact exec arguments, process failure status,
redaction, bounded output tails, and quiet log followers canceled through the
protocol or SIGTERM, or stopped with their result when stdin closes. Missing
prerequisites fail this explicitly requested run. Tests create and destroy only
their uniquely named app; they do not run setup or reset the host.
`LANDO_TEST_ARTIFACT_ROOT` also retains sanitized protocol and shutdown evidence.

`LANDO_TEST_PODMAN_SOCKET` rehearsal fallback: provider-port suites can target a
different existing answering Podman socket with the override. This does not
enable the managed-CLI suites under `core/test/live`:

```bash
podman system service --time=0 unix:///tmp/podman.sock > /tmp/podman-service.log 2>&1 &
export LANDO_TEST_PODMAN_SOCKET=/tmp/podman.sock
export LANDO_CONFIG__default_provider=lando
export LANDO_TEST_DOCKER_SOCKET=/var/run/docker.sock
LANDO_TEST_LIVE=1 LANDO_TEST_PODMAN_SOCKET=/tmp/podman.sock bun test plugins/service-lando/test/postgres-config.integration.test.ts
```

`plugins/service-lando/test/package-installs.integration.test.ts` bind-mounts
fixture projects from a host temp directory. When the socket belongs to an
engine that cannot see this host's temp tree, such as a Podman service in
another WSL distribution, set `LANDO_TEST_PROJECT_BIND_ROOT` to a directory
both sides share; otherwise the suite fails and names the unreachable path.
Its Node package-manager cases download Yarn and pnpm releases from
`registry.npmjs.org` on the host, not inside the image build, so the host
running the suite needs registry access.

The `providers` PR profile runs Linux x64 provider integration. PRs that change what [starting an app on Windows](#start-an-app-on-windows) needs also run Windows x64 provider integration. Other platform-specific provider jobs remain part of broad CI. Fake-client provider contracts also run in the ordinary PR unit shards, independently of live socket availability.

The Linux x64 `providers` lane also runs SQL Server activation checks for PRs and merge-queue runs that change provider paths, even if another changed path selects broad CI. It runs two compiled-CLI regressions for a retained database on retry and a required gate that refuses to create or start its client. It also runs the existing `mssql-sa-and-database-name` guide scenario, which checks that the waiting client can connect at boot. This is separate from the general guide `@smoke` shards.

To run just these checks, point `LANDO_TEST_PODMAN_SOCKET` at an answering Podman socket and `LANDO_SCENARIO_E2E_BINARY` at your compiled CLI. Run from the repository root with no Lando root overrides to let the runners allocate and retire temporary roots:

```bash
export LANDO_TEST_PODMAN_SOCKET=/path/to/podman.sock
export LANDO_SCENARIO_E2E_BINARY="$PWD/core/dist/lando"
export LANDO_GUIDE_E2E=1
bun run test:selection providers-mssql-activation
bun run scripts/test-reporters/run-guide-scenarios.ts \
  test/scenarios/generated/guides/db-creds-apply/mssql-sa-and-database-name.test.ts
```

Expect two passing tests in the first run and one passing scenario in the second. The nightly guide sweep still includes this scenario on the managed provider; it does not rerun the separate activation selection.

Provider integration also runs as platform-specific jobs (`provider-integration-<platform>`). Every provider job runs the provider contract layer. `provider-integration-linux-x64-runner` also runs the live setup-driven Podman/Docker integration path above, including contract cases that need the managed socket. `provider-integration-windows-x64` also [starts an app](#start-an-app-on-windows). Linux arm64, macOS, and Windows arm64 stop after contract coverage. Each provider job emits a `::notice title=ci-timing::...` line. Linux x64 splits live coverage across the required `suite` matrix cells described in [Provider integration](#provider-integration), each with a 50-minute timeout. The `providers` cell stops its integration test step after 38 minutes so a hung test leaves time to collect diagnostics and upload the last 100 lines of each test log. Linux arm64 and Windows x64 have 25-minute caps; macOS and Windows arm64 have 20-minute caps. If a provider job fails, look for its `provider-integration-diagnostics-<platform>` artifact on the run page. Linux x64 artifacts include the runner and suite in the name: `provider-integration-diagnostics-linux-x64-<runner>-<suite>`.

## Lint guide YAML and negative fixtures

Run `bun run lint:guides` to validate identifiable Landofile fences and fixture files.
It also checks [app install coverage](./guide-authoring.md#exercise-every-app-install-you-teach)
and [same-page container command coverage](./guide-authoring.md#run-every-container-command-you-show).
Full `.lando.yml` documents keep full authoring requirements, including native
`!reset` and `!override` placement checks. `.lando.*.yml` files are fragments.
Unrelated YAML, such as Actions workflows, Kubernetes resources, recipe manifests,
and command envelopes, is not validated as a Landofile. Unknown siblings do not
exclude a document that has a Landofile-specific key such as `services` or `tooling`.

For an intentionally invalid fixture, put `# lando-lint: expect-invalid REASON`
on its first physical line. A UTF-8 BOM before the comment and CRLF line endings
are accepted. Leading blank lines or license comments make the marker misplaced
and produce `guide.fixture.landofile-marker-placement`. A marker asserts a
native authoring failure; its reason never selects another dialect, even when it
starts with `lando3`. A body that validates produces
`guide.fixture.landofile-unexpected-valid`. Keep the negative body invalid rather
than hiding it behind a skip.

A full Landofile that decodes but deliberately fails `lando app:config:lint`
uses `# lando-lint: expect-invalid app:config:lint <rule>@<path> ...` instead,
listing each distinct error rule and field path (`@.` for none). It must still
pass schema checks. The fixture lint/plan parity suite fails when its error
rules or paths change, and `lint:guides` reports
`guide.fixture.landofile-marker-scope` when the marker sits on a fragment. See
[Register a new fixture](./guide-authoring.md#register-a-new-fixture).

`core/test/build/integration-landofiles.test.ts` applies the same schema check and
marker to Landofiles written out as text in `*.integration.test.ts` files and in the `.cases.ts` files
of guides with live (`layer: "e2e"`) cases.

Only a standalone `nolint` fence metadata token opts out. A title such as
`title="nolint-example.yaml"` or a quoted value containing `nolint` does not.

## Guide drift

`bun run check:guide-drift` fails when a change touches a source path that `scripts/guides/home-guides.ts` assigns to a feature, and touches neither that feature's home guide nor a file under the guide's `docs/guides/<guide-id>/fixtures/` directory. A deleted or renamed-away path that several features' patterns still match counts for every one of them, so each of their home guides has to change. [Register coverage](./guide-authoring.md#register-coverage) covers the map and how to satisfy the gate.

In CI the gate is the `Check guide drift` step of the `guide-scenarios-<platform>` jobs. It runs on `pull_request` events only, so a merge-queue run does not execute it. Editing the pull request body does not start a new run: after you add or change a skip line, re-run the job that hosts the step (`guide-scenarios-<platform>`, or `guide-scenarios-linux-x64-runner` on Linux x64). A cell that runs as several legs (see [Guide e2e smoke subset](#guide-e2e-smoke-subset)) runs the step in every leg, so re-run all of its failed legs. The step passes the pull request's base and head SHAs as `GUIDE_DRIFT_BASE_SHA` and `GUIDE_DRIFT_HEAD_SHA`, reads the pull request body with `gh pr view`, and exports it as `GUIDE_DRIFT_PR_BODY`. The step reads these inputs differently:

| Input | Where it comes from |
| --- | --- |
| Changed paths | The diff from the merge base of the two SHAs to the head SHA. Both sides of a rename count. Commits that landed on the base branch after the pull request branched are not part of it. |
| Container-command baseline | The checked-out `scripts/guides/container-command-baseline.json` compared with the file at the merge base of the two SHAs. Entries removed on the base branch after the branch point do not count as additions by this pull request. An allowance may move with its page when that page is removed. A different command is a new entry, even if the total entry count stays the same. |
| Home-guide map, guides, and fixtures | The checked-out tree. The SHAs select changed paths and the historical baseline, not the checked-out content. |
| Skip | Exactly one `Guide-Coverage-Skip: <reason>` line in the pull request body, with a reason of at least 24 characters. More than one line fails the gate as ambiguous. |

The gate fails closed. If only one SHA variable is set, the gate says so and exits 1. If a SHA is not a commit in the checkout, the two commits share no ancestor, or a git command that lists the changes exits nonzero, the gate prints `GitChangeError` with the failed command and a fix, and exits 1. A failed read of the baseline at the merge base stops the gate the same way, with `GitChangeError`, the failed command, and a fix. The checkout needs full history (`fetch-depth: 0`). The body lookup is its own shell line, so a failed `gh pr view` fails the step before the gate runs instead of handing it an empty body.

Map diagnostics and baseline growth are printed first and fail the gate even when a valid skip is present. A skip exempts only features whose home guide was not touched. The output and the step summary name the comparison, each touched feature with its paths and guide, the skip reason, and the features the skip exempted.

A local run takes no SHAs:

```bash
git fetch origin main
bun run check:guide-drift
```

It compares the merge base of `HEAD` and `origin/main` with the files on disk. That is a net difference: staged and unstaged edits count, untracked files that git does not ignore count, and an edit you staged and then restored on disk does not. The baseline uses that same merge base. Choose another base with `--base <ref>` or `GUIDE_DRIFT_BASE_REF`; these select the working-tree comparison, while the two SHA variables are separate and `--base` cannot be combined with them. A base ref that does not resolve fails the gate, so a bare run is never a silent pass. To preview a skip, set `GUIDE_DRIFT_PR_BODY` to the line you plan to put in the pull request body.

## Guide e2e smoke subset

The `guides`, `runtime`, and `providers` PR profiles run generated guide scenarios on Linux x64 and Windows x64. PRs changing architecture-sensitive planning paths and merge-queue runs of those profiles add Linux arm64 (see [the CI tier table](#choose-the-ci-tier)). Broad CI runs them on all six platforms through `guide-scenarios-<platform>` jobs.

Each job uses `.github/actions/setup-ci` with `codegen: 'true'` to run `bun run codegen`, which includes guide scenarios. The job validates guide metadata and transcript artifacts, then runs `test/scenarios/generated/guides/**` through the guide scenario wrapper so failures annotate the MDX source. The Linux x64 job also runs `bun run test:selection guide-fixtures` (golden corpus, provenance invariant, Landofile schema parity, and fixture lint/plan parity), so guide fixture and digest changes are validated without widening the PR to full `runtime` unit shards. Both macOS jobs select `--non-live`, which leaves out files whose scenarios are all e2e and would only be skipped.

Windows x64, macOS Intel, and macOS arm64 run two shards each. Windows arm64 runs three. Each shard passes `--shard=<i>/<n>` to the wrapper. Bun distributes the selected files round-robin in path order, so each file runs in exactly one shard. A failed shard fails the platform job and the `ci` check.

When a platform's p90 exceeds 75% of its 30-minute cap, increase the shard count in `.github/workflows/ci.yml` rather than raising `timeout-minutes`. In that job, extend `strategy.matrix.shard` and set the denominator in `--shard=<i>/<n>` to the new number of entries. Each extra shard uses another runner.

The wrapper runs scenario-layer files in isolated Bun worker processes, using the available CPU count up to eight workers by default. Set `--parallel=N` to choose a worker count. For ordinary (non-live) runs every worker shares one wrapper-owned Lando root tree, removed after the child is reaped (see [test root isolation](#test-root-isolation)). Tests within a worker remain serial by default (`--max-concurrency=1`). Runs with `LANDO_GUIDE_E2E=1` or a test-name pattern containing `[e2e]` force one worker and one test at a time, including when concurrency flags are supplied, because those scenarios share a real Podman socket.

CI sets `LANDO_GUIDE_SCENARIO_LIVE_OUTPUT=1` on both guide-scenario run steps. With it set, the wrapper tees the child's raw stdout and stderr as they arrive, between two banner lines, and still prints the source-mapped document after the child exits. The source-mapped document stays the authoritative output: the mapper is a whole-document transform that rewrites earlier lines from later stack frames, so it cannot be streamed line by line. That is why the live region is raw and unmapped, and why it repeats what the mapped document later shows. Without the variable, a local run keeps the single mapped document it prints today. Reproduce the CI shape locally:

```bash
LANDO_GUIDE_SCENARIO_LIVE_OUTPUT=1 bun run scripts/test-reporters/run-guide-scenarios.ts test/scenarios/generated/guides/**
```

The live region exists so a hung job leaves evidence of where it stopped; see the [windows-arm64 stall record](./guide-scenarios-windows-arm64-stall.md).

`bun run check:public-transcripts` is also a standalone clean-tree gate. When `dist/transcripts/public/guides` is empty after `bun run clean` or on a fresh clone, the command deterministically emits the public transcript corpus before checking its inventory. Existing or partially populated corpora are checked without regeneration, so missing-artifact diagnostics remain actionable. The generated corpus is gitignored and must not be committed.

The e2e `@smoke` scenarios run in `guide-e2e-linux-x64-runner`, so the generated-scenario job above does not wait for the binary or spend its time limit on them. Each of its four shards downloads the Linux x64 compiled binary, provisions the same managed Podman socket that provider integration uses, sets `LANDO_GUIDE_E2E=1`, and runs its assigned scenarios one at a time. The wrapper's `--smoke-e2e` flag selects those files from their generated headers. On `pull_request` and `merge_group` runs, CI also passes `--include-changed` with `CI_BASE_SHA` (`HEAD^1` on `pull_request`, or `merge_group.base_sha`) and `CI_HEAD_SHA`, which adds Linux-eligible non-`@smoke` `[e2e]` scenarios for guides affected by the diff.

To keep PR shards inside the 22-minute test step of the 30-minute job, PR CI defers scenarios to nightly if their authored timeout exceeds 10 minutes (`600000` ms) or they require nightly-only host setup (such as `bun-shell-scripts:smoke-published-url`'s `CURL_CA_BUNDLE`). If more than 6 extra scenarios qualify, PR CI defers all of them and runs only `@smoke` scenarios. The warning and job summary point to [Request live guides before review](#request-live-guides-before-review): optional Live guides passes `--include-deferred`, admits the timeout- and count-deferred scenarios, weights each admitted scenario at its full authored timeout, and raises that job's cap to 90 minutes. Nightly-only host setup deferrals stay deferred. Check `bun run test:affected` before you push. In CI, look for the `guide-e2e-changed` warning and the list of deferred scenarios and reasons in the first shard's job summary. Deferrals do not fail the job. If comparison history cannot be resolved, the wrapper warns and falls back to `@smoke` only. Non-git failures and missing generated files still fail closed.

With `--shard=<i>/<n>`, the wrapper splits scenarios the way the unit shards are split: longest first, by the median Linux x64 duration recorded in `.guide-e2e-timings.json`, each file going to the shard with the lowest estimated total. The same planner and timing file serve PR CI's `--smoke-e2e` shards and [nightly's `--e2e` shards](#nightly-provider-lando-e2e). A scenario with no recording uses the median of the recorded scenarios in its selection. A changed-guide scenario with no recording weighs at least that median: a quarter of its authored timeout in PR CI, or the full authored timeout when admitted with `--include-deferred` in optional Live guides. Once CI has timed it, the recording replaces that estimate. The Laravel testing and Statamic scenarios stay on one shard, because Statamic reuses the Laravel recipe's PHP image and Composer cache and takes about twice as long without them. The wrapper refuses to shard if the timing file names a scenario that is not a generated `[e2e]` scenario; regenerate guides or refresh the file. Nightly runs every `[e2e]` scenario, including those outside the smoke shards, above the timeout ceiling, or above the PR cap.

Refresh `.guide-e2e-timings.json` from the Linux x64 guide e2e job logs, then commit it. `--runs` sets how many recent runs of `ci.yml` and of `nightly.yml` to read (30 of each by default). Nightly is the only regular source for scenarios without `@smoke`:

```bash
bun run scripts/update-guide-e2e-timings.ts --runs=30
```

The script needs an authenticated `gh` CLI. A scenario that no fetched log ran keeps its committed value. A unit test in `scripts/test-reporters/run-guide-scenarios.test.ts` reads the shard count and job limit from each workflow. It estimates each leg from the recorded Linux x64 times, multiplied by 1.4 for nightly because a leg can take that much longer on a slow night. It fails when that estimate plus provider setup (4.5 minutes in `ci.yml`, 6 in `nightly.yml`) leaves less than a tenth of the limit free. For PRs it also checks that the baseline smoke estimate leaves 10% of the test step free and that setup and the full step leave three minutes for diagnostics. Additional changed scenarios can consume the step margin. Add a shard when the baseline exceeds either timing budget.

Before a live selection or e2e guide runner uses your local compiled CLI, it checks the build stamp beside the executable. From the repository root, run `(cd core && bun run build)` on POSIX or `bun --cwd=core run build` on Windows if `core/dist/lando` is missing, is not executable, has no stamp, or was built from different sources. Uncommitted source changes count; changes to tests or contributor docs do not. To test a downloaded artifact or an older release on purpose, point `LANDO_SCENARIO_E2E_BINARY` at it. The runner checks the stamp only for `core/dist/lando`.

With an explicit `LANDO_TEST_PODMAN_SOCKET`, guide runs with `LANDO_GUIDE_E2E=1` and test selections that opt into runner-owned Podman roots use one temporary directory for the data, config, cache, and system-plugin roots. An `[e2e]` name filter alone does not enable guide e2e or allocate roots. The runner allocates roots only if none of the four root variables is set and `LANDO_TEST_USE_REAL_ROOTS` is not `1`. A root variable that names its platform default, as `lando shellenv` exports, counts as unset here too, so the runner and the test preload agree on which roots you chose.

Before the tests run, the runner runs `lando setup` in those roots for the Podman provider and the local CA tooling, so routed scenarios can issue certificates. It skips the router helper, shell integration, the file-sync engine, and trust-store changes, which belong to your installation. If that setup fails, the runner skips the tests and still retires the roots. Selections that need an existing managed installation use the job's or caller's roots instead. The runner never retires those roots. A fixture that supplies its own temporary roots retires them itself.

After reaping the test child, even if it fails, the runner gives the compiled CLI a bounded time to run `lando uninstall --purge --yes --format=json` with the test roots and a private `LANDO_SHELL_PROFILE`. Purge can remove the data, config, and cache roots itself. Before deleting the enclosing temporary directory, the runner checks the same endpoint for containers, networks, and volumes labeled for the original data root and images labeled for its build store. Shared cache volumes without a data-root label are outside this check.

If purge fails or verification cannot confirm cleanup, the runner exits nonzero and preserves the enclosing directory and anything purge did not remove. Its error reports the original test exit status, the directory, the socket, and what it kept or could not verify. After you resolve the cause, run this from the repository root, using the socket and runner-owned directory from the report:

```bash
LANDO_TEST_PODMAN_SOCKET=<socket> bun scripts/live-test-roots.ts retire <directory>
```

Use the same `LANDO_SCENARIO_E2E_BINARY` if the original run did not use `core/dist/lando`. `retire` exits 2 without touching the directory if the CLI is missing or not executable; it does not check the build stamp, so you can still clean up after editing sources. The runner marks each directory it allocates, and `retire` fails closed for an empty argument, a filesystem or home directory, the current directory or an ancestor, a Git repository or worktree, a directory without a recognized Lando root or valid marker, or a directory containing unexpected entries beside the roots. On `SIGINT` or `SIGTERM`, the runner forwards the signal, reaps the child, and attempts retirement before exiting with status 130 or 143, respectively. `SIGKILL` cannot be handled and can prevent cleanup.

Run the whole subset locally, or add `--shard=1/4` to run the first CI shard:

```bash
LANDO_GUIDE_E2E=1 \
LANDO_SCENARIO_E2E_BINARY="$PWD/dist/lando" \
LANDO_TEST_PODMAN_SOCKET=/tmp/podman.sock \
bun run scripts/test-reporters/run-guide-scenarios.ts --smoke-e2e
```

A failing shard uploads its guide internal transcripts and `guide-e2e-provider-diagnostics-<run-id>-<runner>-shard<n>` with `doctor.json` and recent journal output.

## Nightly provider-lando e2e

Nightly runs every generated `[e2e]` guide scenario and the live integration suites on Linux x64 (`ubuntu-26.04`) and Linux arm64 (`ubuntu-24.04-arm`). Pull requests run only [part of the guide scenarios](#guide-e2e-smoke-subset). Two matrix jobs in `nightly.yml` cover the full set:

| Job | Cells | Runs | Limit per cell |
| --- | --- | --- | --- |
| `guide-e2e` | Each platform, five shards | `run-guide-scenarios.ts --e2e --shard=<n>/5` | 60 minutes |
| `provider-lando-e2e` | Each platform | `test:selection nightly-provider-e2e`, plus `test:selection ca-mkcert-homebrew-trust-live` on Linux x64 | 90 minutes |

One failing cell does not cancel the others, and a failed runtime bundle build fails only that platform's cells. Every cell downloads the container helper and the runtime bundle built for its commit, compiles `dist/lando` for its platform, prepares the managed `lando` provider with `lando setup`, requires a passing `lando doctor`, and pre-pulls images.

`--e2e` selects every generated file on the e2e layer, with or without `@smoke`, and requires `LANDO_GUIDE_E2E=1`. A scenario that declares other platforms still skips itself. On arm64, scenarios and live suites that need an image published only for x86-64 skip with a reason; today that is SQL Server. Both platforms use the same shard plan, which is balanced on Linux x64 timings. Linux arm64 takes about as long as x64 to run the same scenarios. ARM64 images can differ from their x86-64 builds (`cypress/included` ships no Edge there), and Apple Silicon hosts pull them, so a scenario can fail on arm64 alone.

CI setup passes `--skip-install-ca`, so host `curl` does not trust Lando's certificates. The guide job sets `CURL_CA_BUNDLE` to a file that joins the system certificates with Lando's root, because `bun-shell-scripts:smoke-published-url` calls host `curl` on a local HTTPS route.

To reproduce a cell, build `dist/lando`, then prepare the managed provider and export `LANDO_TEST_PODMAN_SOCKET` as shown in [Provider integration](#provider-integration). On an arm64 host, use `--platform linux-arm64` there. That setup installs Lando's root in your trust stores, so you don't need `CURL_CA_BUNDLE`. Replace `1` with the failing shard:

```bash
export LANDO_SCENARIO_E2E_BINARY="$PWD/dist/lando"
LANDO_GUIDE_E2E=1 bun run scripts/test-reporters/run-guide-scenarios.ts --e2e --shard=1/5
bun run test:selection nightly-provider-e2e
```

A failed cell uploads `guide-e2e-diagnostics-<platform>-shard<n>` or `provider-lando-e2e-diagnostics-<platform>` with the `lando doctor` report, the Podman service log, Lando's logs, and recent journal output. Diagnostics are collected before teardown, so `lando doctor` reports on the running provider. Guide cells also include the internal transcripts, where a failed scenario [records its service logs](./guide-authoring.md#where-a-scenario-ends-up).

Every scheduled workflow reports its failures through `.github/workflows/_report-failure.yml`, in an issue titled `<workflow> automation failure`. `core/test/build/workflow-job-env-contexts.test.ts` fails when a scheduled workflow has a job the reporter doesn't cover.

On scheduled runs on `main`, the `report-failure` job in `nightly.yml` waits for every other job and reports any result other than `success` or `skipped`, even when other dependencies were skipped. It lists a timeout as `(timed out or cancelled)` and a lost runner as `(abandoned)`. It files nothing if no job failed, the whole run was cancelled, the run was dispatched manually, or it ran on another branch.

The reporter searches open issues for the exact title `nightly automation failure`, comments on the oldest match, and creates an issue assigned to `AaronFeledy` only when none is open. A scheduled run where every job passes closes the open issue, unless a newer scheduled run has already failed. The issue or comment names the failed jobs, links the workflow run, and quotes the failing step's last log lines for up to five failed jobs. Only the reporter receives `issues: write` (with `actions: read` to read those logs); the workflow keeps `contents: read`.

## Nightly source-store acceptance

The nightly workflow runs compiled source-store acceptance on `linux-x64`, `darwin-arm64`, and `windows-x64`. Each `source-store-acceptance-<platform>` job downloads the current run's container helper, compiles that platform's CLI the same way `build-<platform>` does in `ci`, points `LANDO_TEST_COMPILED_CLI` at the binary (including the Windows `.exe`), and runs `core/test/build/source-store-acceptance.integration.test.ts`. Every job checks `git --version`; the Windows job also requires `git-http-backend` under `git --exec-path` because the suite serves bare repos through Git's CGI backend. The ownership inventory assigns this suite to the nightly source-store jobs, so PR unit shards exclude it.

## Start an app on Windows

`provider-integration-windows-x64` starts a real app on a `windows-2025` runner. It installs the runtime bundle built from the same commit, runs `lando setup` with the compiled binary, and then runs the `native-app-lifecycle` selection. That test starts an nginx app and requests its page over HTTPS, runs `lando exec`, checks that `/app` holds the project files, writes a file from the container and reads it on the host, stops and restarts the app, and destroys it. It fails if any container, volume, or network of the app is left. The job then runs `lando uninstall --yes --purge` and fails if the `podman-lando` machine still exists.

The job skips nothing: a setup or start that fails turns it red. When it does, open the `provider-integration-diagnostics-windows-x64` artifact for the machine state and container logs.

It does not prove five things. It doesn't run `lando poweroff`, which would add about two minutes. The runner image starts IIS on port 80, and the job stops it first ([#4182](https://github.com/lando/v4-preview/issues/4182)), so sharing a computer with IIS is untested. Setup runs with `--skip-install-ca`, because nobody can answer the Windows trust prompt on a runner, so the test trusts Lando's root itself. The runner is Windows Server, not Windows 11, and it already has WSL, so installing WSL is untested. Windows arm64 runners cannot start a WSL2 machine.

To run the test on your own computer, run `lando setup` first, then point the selection at your compiled binary:

```bash
LANDO_TEST_APP_LIFECYCLE=lando LANDO_SCENARIO_E2E_BINARY=/path/to/lando bun run test:selection native-app-lifecycle
```

Use `LANDO_TEST_APP_LIFECYCLE=docker` after `lando setup --provider=docker`.

## Provider matrix

The `provider-matrix` workflow runs weekly, on manual dispatch, on pull request when provider-matrix or Docker exec paths change, and automatically after the runtime-bundle publisher successfully repins the committed runtime-bundle manifest on `main`. The publisher dispatch uses the GitHub Actions API (`gh workflow run provider-matrix.yml --ref main`) because its manifest-repin push uses `github.token` and does not trigger another `push:` workflow.

Pull requests build the container helper and run `provider-contracts-docker-latest`, not the full matrix. Changes to `.github/actions/setup-ci/action.yml` also trigger these jobs because both use that action. The Docker job selects the `docker-engine-linux-latest` cell to test exec file permissions against the current Docker Engine. The job-level `if` filters by event name, not `matrix.cell`, because GitHub evaluates it before expanding the matrix.

Cells cover Docker Desktop, Docker Engine, Podman Desktop, Podman, Lima, and OrbStack, plus the Lando-managed Podman 6 runtime. Machine lifecycle cells separately cover managed Lando and system Podman machines on macOS and Windows. Each cell that runs writes a JSON report with a `passed`, `failed`, or `skipped` outcome, and its job fails unless the outcome is `passed`. That includes advisory cells. Only release-blocking cells decide whether a published runtime bundle is accepted. A check whose tests all skipped counts as failed.

The Linux cells share one matrix job. Each macOS and Windows cell is its own job, so a cell with no runner shows as skipped in the run, not as passed. A skipped cell is not evidence.

| Cell | Default runner | Repository variable |
| --- | --- | --- |
| `lima-macos` | `macos-15-intel` | `PROVIDER_MATRIX_RUNNER_LIMA_MACOS` |
| `lando-machine-windows` | `windows-2025` | `PROVIDER_MATRIX_RUNNER_LANDO_MACHINE_WINDOWS` |
| `podman-machine-windows` | `windows-2025` | `PROVIDER_MATRIX_RUNNER_PODMAN_MACHINE_WINDOWS` |
| `docker-desktop-macos` | none | `PROVIDER_MATRIX_RUNNER_DOCKER_DESKTOP_MACOS` |
| `orbstack-macos` | none | `PROVIDER_MATRIX_RUNNER_ORBSTACK_MACOS` |
| `podman-desktop-macos` | none | `PROVIDER_MATRIX_RUNNER_PODMAN_DESKTOP_MACOS` |
| `lando-machine-macos` | none | `PROVIDER_MATRIX_RUNNER_LANDO_MACHINE_MACOS` |
| `podman-machine-macos` | none | `PROVIDER_MATRIX_RUNNER_PODMAN_MACHINE_MACOS` |

To run a cell on a prepared machine, register the machine as a self-hosted runner and set the cell's variable to its label. The variable wins over the default runner. GitHub's Apple silicon runners cannot start a Linux VM, so the macOS machine cells need your own Mac.

`docker-desktop-macos`, `orbstack-macos`, and `lima-macos` set up Lando on the runner's Docker engine and run the same app test as [the Windows job](#start-an-app-on-windows). On a self-hosted runner, that engine must already be running. Setup and the final `lando uninstall --purge` use the job's own Lando roots, but don't use a Mac that has a Lando app you care about. Lima doesn't reliably tell containers that a file changed on the Mac, so the hosted `lima-macos` job sends those events itself ([#4183](https://github.com/lando/v4-preview/issues/4183)). The cell doesn't prove that new routes load on Lima without that help.

The machine cells create, start, stop, restart, and remove a Podman machine. On Windows they expect a file mounted with mode `444` to show up as `555`, which is a known bug ([#1827](https://github.com/lando/v4-preview/issues/1827)). When that check fails because the mode is right, remove the exception in `container-runtime/test/support/inline-mount.ts`. The repository variable `LANDO_TEST_PODMAN_COMMAND` can name the Podman binary to use.

`podman-desktop-macos` runs the provider contract in `plugins/provider-podman/test/desktop.integration.test.ts`. Set the repository variable `LANDO_TEST_PODMAN_DESKTOP_SOCKET` to the socket path on that runner. To run the cell by hand on a Mac with Podman Desktop running:

```bash
LANDO_TEST_PODMAN_DESKTOP_SOCKET="$(podman machine inspect --format '{{.ConnectionInfo.PodmanSocket.Path}}')" bun run scripts/provider-matrix-acceptance.ts --cell podman-desktop-macos
```

Read the outcome in `provider-matrix-reports/podman-desktop-macos.json`.

`check:test-ownership` reports `STALE_SELECTOR` when a check in the plan names a test file or a test name that no longer exists.

Every cell regenerates derived sources before acceptance so plugin tests can import generated bundled modules. The system Podman 6 Linux cell installs Podman from the Homebrew `podman` formula (Podman >= 6.0.0 with Netavark v2, Aardvark-dns v2, `passt`/pasta, `crun`, and `conmon`) because Ubuntu 24.04 apt ships Podman 4.9.x. The install and `podman --version` floor assertion steps live in `.github/workflows/provider-matrix.yml`. The cell starts the API service with an `oom_score_adj` floor of 100, matching the systemd user manager that runs `podman.socket`. This makes CI catch exec regressions that only appear under that floor, such as crun 1.31 with Podman before 6.2.1. The `docker-engine-linux-latest` cell runs on `ubuntu-26.04` and installs unpinned `docker-ce` from Docker's apt repository. It then asserts that its feature checks `exec-umask-mode` and `health-start-interval` passed: a missing check fails the job too. Keep this cell out of required status checks until it has a record of passing on `main`.

Release-blocking installable cells run the relevant provider contract suite plus live acceptance checks for setup readiness, app bring-up/bring-down, exec, logs, inspect/health, image resolution, and volume cleanup:

```bash
bun run test:selection provider-contract-lando
bun run test:selection provider-contract-docker
bun run test:selection provider-contract-podman
```

Failures upload `provider-matrix-report-<cell>` JSON and `provider-matrix-diagnostics-<cell>` artifacts when logs are available. The matrix is release-blocking for published runtime-bundle manifest acceptance even though it is not listed as a per-PR branch-protection check.

## Build a Linux runtime bundle

Linux runtime bundles compile inside a container, so your host needs no Go, Rust, or APT build packages. You need `.bun-version`'s Bun and one native build engine:

- Docker Engine with the Buildx plugin.
- The Lando runtime, after `lando setup`. The build runs through the managed Podman API, so Docker is not needed.

From the repository root, assemble the bundle for your host's architecture and check that the archive reads:

```bash
bun install --frozen-lockfile
bun run scripts/assemble-runtime-bundle.ts --platform linux-x64
tar -tzf dist/cache/runtime-bundle/lando-runtime-linux-x64.tar.gz >/dev/null
```

On an arm64 host, use `--platform linux-arm64` and `lando-runtime-linux-arm64.tar.gz`. The assembler uses Docker Buildx when it answers and the Lando runtime otherwise, and prints which engine it chose. Pass `--engine docker` or `--engine lando` to choose yourself. The engine must build natively for the requested platform; the assembler never emulates, so it refuses an engine that runs on another architecture. When no engine can build, the error says why each one was rejected and how to fix it. If the Lando runtime is stopped, start it with `lando global:start`.

The `tar` check confirms the archive is readable. Provider acceptance and release publication run separately, and no builder image is published. A failed build or pack leaves an existing archive at the destination intact.

If assembly reports a Bun pin mismatch, install and run the Bun version committed in `.bun-version`. Package index updates and downloads from the pinned Ubuntu snapshot each make six attempts over about eight minutes (10, 30, 60, 120, and 240 seconds apart), then fail with a `runtime-bundle-apt-snapshot` annotation that names the failed phase. A sustained `snapshot.ubuntu.com` outage outlasts that window; CI jobs whose cache key matches are unaffected because they reuse the cached archive. If that happens, check the build engine's DNS and HTTPS access and retry after fixing the cause. Do not disable signature or SHA-256 checks, change a pin only to pass a job, or downgrade host packages.

### Update the builder pins

Each toolchain version is an `ARG` at the top of `scripts/runtime-bundle-builder/Dockerfile`: `GO_VERSION`, `RUST_VERSION`, and `BUN_VERSION`. Change a version together with its image digest on the matching `FROM` line; the Rust toolchain path and the in-build version checks read the same `ARG`. `BUN_VERSION` must equal `.bun-version`, and the assembler refuses to build when they differ, so change both in one reviewed toolchain update. The signed snapshot is `UBUNTU_SNAPSHOT` in `scripts/runtime-bundle-builder/prerequisites.sh`, and the Noble base image must predate it; `core/test/build/runtime-bundle-supply-chain.test.ts` checks that ordering. Verify component and license SHA-256 values before updating `plugins/provider-lando/runtime-bundle-sources.json`. Then run `bun run codegen:check` and the focused bundle tests.

### Change a carried source patch

Source-built components list their patches in `sourcePatches` in `plugins/provider-lando/runtime-bundle-sources.json`. Each entry pins the patch file under `scripts/patches/`, its SHA-256, and the SHA-256 of every file it touches before and after patching; a created file has no before value. The assembler checks all of them and applies each patch with zero fuzz, so a patch that no longer matches its source fails the build instead of drifting. Every patch has a note next to it that explains the change and when to drop it.

A published runtime never changes, so any patch change needs a new `runtimeVersion` and a new entry in `scripts/patches/runtime-patch-sets.json`. `core/test/scripts/runtime-bundle-patch-sets.test.ts` fails when the patch set differs from the one recorded for the current version, and its message gives the digest to record. Edit an existing entry only while that version is unpublished.

### Bundle builds in CI

`runtime-bundle-linux-x64` runs whenever CI tests guide scenarios or providers, and `runtime-bundle-linux-arm64` runs on a native arm64 runner for every pull request that changes code. Both run on pushes to `main`, which saves the caches pull requests reuse. Each job reuses a cached archive when its cache key matches and assembles only on a miss. The key is a SHA-256 of the exact build context (Dockerfile, prerequisites script, bundled assembly script, bundle source pins, and every source patch the pins list) plus the target platform and repository build arguments. The bundled assembly script contains only bundle-assembly code, so unrelated changes keep the key and the cached archive. Print the key a build would use:

```bash
bun run scripts/assemble-runtime-bundle.ts --platform linux-x64 --cache-key
```

Assembly is reproducible: the same inputs produce a byte-identical archive on either engine. Rust helpers build with `--remap-path-prefix`, so their random work directory never reaches the binaries. Nightly's `runtime-bundle-reproducibility-linux-x64` and `runtime-bundle-reproducibility-linux-arm64` jobs rebuild each archive on a fresh native runner, which has no shared build cache, and compare it with the archive CI cached for the same commit. On a mismatch it fails and names every member that differs. Compare any two archives the same way:

```bash
bun run scripts/check-runtime-bundle-reproducibility.ts <reference.tar.gz> <rebuild.tar.gz>
```

CI downloads the x64 archive into provider integration and guide scenarios. Nightly's `mysql-arm-client-linux-arm64` job installs the arm64 archive and runs the socket, `ldd`, and MySQL client checks. A change to builder inputs changes the key, so the pull request's bundle jobs assemble both architectures from scratch; read the `Assemble` step in each job's log to confirm.

## Platform readiness

Compile smoke and relocated-binary smoke do not satisfy live `lando setup` or `lando doctor`. Live host readiness is a separate gate.

The workflow is `.github/workflows/platform-readiness.yml`.

`platform-readiness` runs on a schedule from `main`, never on pull requests. Maintainers can manually dispatch it from any branch in this repository to check readiness before merging. Live readiness currently runs on Linux x64 and Linux arm64 only. Linux x64 uses Ubuntu 26.04; Linux arm64 uses `ubuntu-24.04-arm`. Both use the default provider `lando`. macOS and Windows self-hosted runner coverage is deferred until those runners exist.

Linux current-commit assemble uses the containerized [source-build prerequisites](#build-a-linux-runtime-bundle) described above.

Current-commit assembly (`scripts/assemble-runtime-bundle.ts`) downloads each pinned component through `fetchOverHttps` in `scripts/runtime-bundle-fetch.ts`. A network failure, a body-read failure, or an HTTP 429/5xx gets four attempts with 250, 500, and 1000 ms delays between them. Any other HTTP failure (404, 403, and so on) fails on the first attempt. After the final transport or body-read failure, the error includes the pinned URL and underlying error message. A SHA-256 mismatch fails closed and is not retried.

This is separate from the product setup downloader that `lando setup` uses against the published manifest; that has its own cache, offline, and retry behavior. When assembly fails after exhausting retries, inspect the named component artifact upstream and the runner's connectivity. Do not change a pin just to make the job pass.

The doctor gate is `scripts/platform-readiness-doctor.ts`, not jq. Isolate `LANDO_USER_CONF_ROOT`, `LANDO_USER_DATA_ROOT`, and `LANDO_USER_CACHE_ROOT` for that run.

`provider-integration-*` jobs on darwin, linux-arm64, and windows-arm64 remain contract-only. They are not this live setup/doctor path.

CI/release platform id `windows-x64` is not the runtime host key `win32-x64`. Keep both names in their existing domains.

## Drupal journey

The live Drupal recipe path is a separate gate from compile smoke and from linux-x64 guide e2e `@smoke`.

The workflow is `.github/workflows/drupal-journey.yml`. The gate script is `scripts/drupal-journey.ts`.

The live path is `lando init --recipe drupal`, `lando start` (first start scaffolds Drupal and Drush), and `lando info`. It checks `lando drush --version` and `lando dr --version`, installs a site with `lando drush site:install` against MariaDB, checks that `lando drush status --field=uri` is one of the app URLs `lando info` lists, runs `lando dr cache:rebuild` on the installed site, then runs `lando destroy -y`. Live journey checks currently run on Linux x64 and Linux arm64 only. macOS and Windows self-hosted runner coverage is deferred until those runners exist.

The journey runs on its schedule and manual dispatch, not on pull requests. Linux x64 uses Ubuntu 26.04; Linux arm64 uses `ubuntu-24.04-arm`. Both use the default provider `lando`.

Isolate `LANDO_USER_CONF_ROOT`, `LANDO_USER_DATA_ROOT`, and `LANDO_USER_CACHE_ROOT` for that run. Timeout is 90 minutes. The path is Composer-heavy.

## Rails journey

The live Rails recipe path is a separate gate from compile smoke and from linux-x64 guide e2e `@smoke`.

The workflow is `.github/workflows/rails-journey.yml`. The gate script is `scripts/rails-journey.ts`.

The live path is `lando init --recipe rails`, `lando start`, `lando info`, README tooling (`lando rails` / `lando bundle`), then `lando destroy -y`. Live journey checks currently run on Linux x64 and Linux arm64 only. macOS and Windows self-hosted runner coverage is deferred until those runners exist.

The journey runs on its schedule and manual dispatch, not on pull requests. Linux x64 uses Ubuntu 26.04; Linux arm64 uses `ubuntu-24.04-arm`. Both use the default provider `lando`.

Isolate `LANDO_USER_CONF_ROOT`, `LANDO_USER_DATA_ROOT`, and `LANDO_USER_CACHE_ROOT` for that run. Timeout is 90 minutes. The path is not Composer-heavy.

## Install, use, and uninstall on compatibility hosts

The `install-lifecycle` workflow runs on Ubuntu 24.04 (`linux-x64`). Scheduled runs use `main`. To test a change before merging, dispatch the workflow from a branch of this repository. It does not run on pull requests. macOS and Windows self-hosted runner coverage is deferred until those runners exist.

The scenario renders the release installer against a local mirror and installs
the current compiled binary outside the checkout. It checks the embedded
checksum and install ownership. Before setup, it builds a newer binary,
terminates replacement after the install record is written, checks that the
old executable still runs, retries, rolls back with `lando update --rollback`,
then reapplies the update.

The scenario runs setup, starts nginx, checks its HTTP response through
`lando exec`, destroys the app, and runs `uninstall --yes --purge`. It verifies
removal of the executable, install record, runtime directory, and, on Windows,
machine registration. Each run uploads its JSON evidence, including failures.

Only scheduled runs open, update, or close the `install-lifecycle automation failure` issue. Manual runs upload the same evidence.

The update step supplies local compiled bytes at the executable replacement
boundary. It does not fetch a remote manifest or prove release-signature trust;
the signature verification tests cover that separately.

Do not run this purge scenario on a workstation or shared runtime. Isolated Lando roots keep their managed runtime, private runtime directory, and pause process apart, but the socket-proxy helper under `/etc` and cgroups delegation are host-global, and the scenario checks that no other Lando owns them. The script requires `LANDO_LIFECYCLE_FRESH_RUNNER=1` and rejects existing host integration and Lando resources before installation. Inspect the command and prerequisites with `bun run scripts/install-lifecycle-journey.ts --help`.

## Platform acceptance

Compile smoke is not acceptance. Live readiness and journey checks currently run on Linux x64 and Linux arm64 only:

- Live `lando setup` and `lando doctor` run in `platform-readiness`.
- The Drupal canonical journey runs in `drupal-journey`.
- The Rails canonical journey runs in `rails-journey`.

See [the CI tier table](#choose-the-ci-tier) for hosted coverage. The `ci` workflow [starts an app on Windows](#start-an-app-on-windows), and the weekly [provider matrix](#provider-matrix) does so on macOS through Lima. Nightly cron owns [provider-lando e2e on Linux x64 and Linux arm64](#nightly-provider-lando-e2e), where the SQL Server tests run on x64 only. The weekly provider matrix owns cross-engine acceptance coverage.

## Docs build

The `docs-build` job runs on Linux x64 for every PR profile and broad CI. Its result is enforced by the required `ci` check. Reproduce it locally:

```bash
bun run docs:check
bun run docs:test
LANDO_DOCS_CHECK_LAYOUT=smoke bun run docs:build
test -f docs/dist/reference/schemas/app-plan/index.html
```

The layout check renders representative built guides at 390px and desktop width, including the original overflow regression, and verifies that long code blocks scroll inside the guide rather than widening the page. Broad CI runs the same check against every built guide and recipe page. Use `LANDO_DOCS_CHECK_LAYOUT=all bun run docs:build` to reproduce broad coverage locally.

The check uses the installed Google Chrome with its sandbox enabled and does not run guide commands. To use an installed Chromium instead, set `LANDO_DOCS_CHROMIUM` to its executable path.

| Job | Commands |
| --- | --- |
| `docs-build` | `bun run docs:check`, `bun run docs:test`, `LANDO_DOCS_CHECK_LAYOUT=smoke bun run docs:build` (or `all` for broad CI), then confirm `docs/dist/reference/schemas/app-plan/index.html` |

## Branch protection

Protect `main` in GitHub with required status checks enabled. Require this single status check before a pull request can merge to `main`:

- `ci`

When adopting this workflow, replace any previous per-job required status checks with `ci` in the repository's branch protection or ruleset. Workflow edits do not change GitHub settings. The old summary jobs no longer report checks.

The final `ci` job skips draft PRs and cancelled workflows. Otherwise it requires successful selection and every selected gate. Any other result fails `ci`, including a failure, a cancellation, an unexpected skip, or GitHub's undocumented `abandoned` result for a job whose runner was lost. The gate prints one `<job>: <result>` line per unsuccessful job. Only policy-excluded jobs may be skipped. The dependency-audit workflow and scheduled evidence workflows are not PR merge gates.

If GitHub loses a runner before it starts any steps and the only failure is the final `ci` validator reporting that loss, CI automatically reruns the failed jobs once. The `report-failure` job's result never counts: a failure to file the issue does not block that rerun. An independent failure, a timeout after a step starts, or a later attempt does not trigger another automatic rerun. This behavior only takes effect once the retry workflow is on `main`, because GitHub runs `workflow_run` workflows from the default branch.

## Effect upgrade checks

Approve the Effect update on Renovate's Dependency Dashboard. The pin lives in the root workspace catalog in `package.json`; the PR also updates `bun.lock`. Run from the repository root on the update branch:

```bash
bun run bootstrap
bun run codegen:check
bun run typecheck
bun run test:selection effect-upgrade
bun run dev:guides docs/guides/agent-native/mcp.mdx --once
bun run dev:guides docs/guides/plugins/authoring-new-plugin.mdx --once
```

Bootstrap regenerates the compiled decoders. The preset does not run guide scenarios or replace PR checks. The lockfile change selects the `runtime` CI profile.

Check for stale pins with `git grep -n -F '<previous-version>'`, substituting the previous Effect version. Review the release notes for RPC, MCP, Stream, Layer, TestClock, and Schema changes. The real-pipe tests and the MCP guide check the `-32600` reply for JSON that isn't a JSON-RPC message ([#2804](https://github.com/lando/v4-preview/issues/2804)). Check whether the release removes the need for the close guard tracked in [#1835](https://github.com/lando/v4-preview/issues/1835) ([Effect-TS/effect#11016](https://github.com/Effect-TS/effect/issues/11016)), and whether it fixes request-id decoding tracked in [#3018](https://github.com/lando/v4-preview/issues/3018) ([Effect-TS/effect#11724](https://github.com/Effect-TS/effect/issues/11724)): integer ids beyond 2^53 - 1 lose precision, and `null` or boolean ids are not rejected with `-32600`. The MCP stdio session passes `onStdinEnd: "drain"` to `McpServer.layerStdio` explicitly and treats the end of its guarded stdout sink as the end of the drain, because Effect reports no other completion for a built `layerStdio` drain ([Effect-TS/effect#11725](https://github.com/Effect-TS/effect/issues/11725)). Check whether the release adds that signal or changes how stdout ends after the last response; the EOF rows in `mcp/test/stdio-real-pipe.test.ts` and the MCP guide's immediate-EOF step fail if it does.

## Bun upgrade smoke checks

After updating `.bun-version`, run these before opening a release-tooling PR:

```bash
bun --version
bun run test:unit
bun test --changed
bun run build
./core/dist/lando --version
./core/dist/lando --help
```

The default developer and CI install remains hoisted `bun install --frozen-lockfile`. Do not commit `linker = "isolated"` and do not make the global store the local default. `bun run dedupe` and `bun run prune` are maintainer recipes; prune is destructive and must not run in CI. `bun dedupe` is not a no-op on the current lockfile, so it is not scheduled.

A non-blocking linux-x64 experiment job (`bun-install-isolated-experiment`, `continue-on-error: true`) runs:

```bash
BUN_INSTALL_GLOBAL_STORE=1 bun install --linker=isolated --frozen-lockfile
```

That command succeeds against this lockfile without rewriting it. The hoisted frozen install stays the merge gate until the isolated global store is no longer experimental.
