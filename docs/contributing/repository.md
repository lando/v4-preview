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

Read this before you write a CLI command, SSH peer, or agent tool on top of
the Workspaces controller in [`engine/src/workspaces/`](../../engine/src/workspaces/).
No CLI command or SSH peer ships yet. The controller and its
[recovery tests](../../engine/test/workspaces/) exist, and the tests use doubles
for the Git and app lifecycle owners. Your adapter carries requests and
receipts. It never decides what happened. The receipt, action, and status
shapes are the public `Workspace*` schemas in `@lando/sdk/schema`, such as
`WorkspaceReceipt` and `WorkspaceStatus`.

If a reply goes missing, the client knows what it sent, not what ran.
Under the user data root, `workspaces/client.json` keeps the original request
and the machine it was sent to. The target's `workspaces/target.json` holds
the outcome, and the controller can replay it even if the client never saw
it. After removal, only the request that completed the removal can replay
success.

Only the controller settles a request. It reports `removed` only if it
finds the workspace's tombstone. A receipt or a `removed` error from a Git
or lifecycle adapter isn't proof that the workspace is gone.

The client's list shows one row per workspace, holding at most one claim.
Each row's `pendingRequests` array names every request whose delivery is
still `unknown` or `unfinished`, as `{ requestId, method }`, oldest first.
That includes an `unknown` request a newer one has fenced off. The array is
`[]` when there are none. The client builds it from its stored requests each
time it lists, so the field exists only on list rows and nothing in it comes
from the target.

A listed ID lets you ask about a request. It grants no authority and doesn't
mean the request can resume. Status without a request ID asks about the
latest unsettled request, and so does an `inspect` action, which names only
the workspace. Neither picks an earlier request for you. If the replies to a
removal and to a later stop both go missing, pass the removal's ID to reach
the unfinished removal.

Three things are called pending. `state: "pending"` means the client hasn't
seen a workspace snapshot yet. `pendingRequests` names unsettled requests,
such as a stop on a running workspace. `pending` on a status answer
describes the one request that answer is about.

For example, a successful create receipt can omit `workspace`. The client
keeps the name and drops the request from `pendingRequests`. Without a
snapshot, the state stays `pending` until a command such as
`workspace:status` reports it. Don't infer `running` from the receipt alone.

Status reads `headCommit` from the workspace's own repository. It takes no
lock, never waits, and writes nothing. Status omits `headCommit` when it can't
read the repository, such as during an unfinished create or a removal. An
omitted value doesn't tell you that HEAD changed or that the checkout is gone,
and it isn't something to ask the user to repair.

A failed `hello` proves `undelivered` only when the client can rule out
every other send. If this was the only attempt, the client can report
`undelivered` and release the name. That same failure on a retry tells you
nothing about the earlier attempt. Keep using the original ID and machine
while the outcome is unknown.

The client also can't rule out a send if someone explicitly forgot the
binding and the workspace's records while the request was being dispatched.
A failed `hello` then leaves delivery `unknown` unless the caller already
has stronger evidence, such as an `unfinished` checkpoint. A checkpoint or
settlement the target did return still counts, but the receipt offers no
client actions, and a late reply doesn't bring the forgotten workspace back.

When comparing machines, distinguish a denial from a connection failure.
A target that denies a quote is `refused`. Show the denial code, such as
`revoked`, without capacity figures. A target that can't determine its
budget reports `budget-unknown` with only the figures it knows. Reserve
`unreachable` for a machine that didn't answer.

#### Offer `next` as choices

A receipt's `next` array lists alternatives. Show them as options and let the
caller pick one. Don't run them top to bottom. An action's `id` is a full
command ID such as `apps:workspace:status`, which this page shortens to
`workspace:status`. Each action has a `kind` that says what choosing it does:

| `kind` | Effect |
| --- | --- |
| `inspect` | Changes nothing on the target, such as `workspace:status`. The client saves what it observes. |
| `resume` | Sends the same stored request again to the same machine. The action carries the request ID in `flags.request`. |
| `supersede` | Sends a new request, such as a stop. Once the target accepts it, the earlier request can't be resumed and answers `stale`. |
| `prerequisite` | A separate command that has to succeed first, such as `app:trust` on the target or `workspace:fetch` on the client. |

Accepting a superseding stop doesn't free anything. The target releases the
workspace's CPU and memory claim only after it proves the app stopped.

Suppose a start gets no reply, then the target accepts a stop for the
same generation. The start still has `unknown` delivery, but the client
offers only `inspect`. The stop rules out running that start now. It
doesn't tell you what happened to the missing reply. Even if an `unfinished`
stop receipt omits the workspace, the client remembers which request the
target accepted. That checkpoint alone doesn't prove the app stopped.

Proof of which request the target admitted doesn't refresh the snapshot.
A replayed stop is history. If the client has since observed the workspace
running, the replay doesn't replace that observation.

Show only the actions the receipt lists, and don't build one yourself. The
controller offers a superseding stop for an unfinished create or start that
still holds its claim. It drops `resume` for a create or start once the offer
is revoked, because revocation is permanent and the target would never admit
that request again. A stop or remove can still be resumed there, so a client
can retire its workspaces.

The client saves an explicit `revoked` denial in `client.json`. It applies
to every create or start in this clone that names the same target
installation and the same frozen offer generation, whatever alias the
machine has. It holds after a restart and through replies that never arrive.
Don't infer revocation from a receipt that lists no `resume`.

Suppose a start never reached the target and the offer was revoked.
Status offers only `inspect`, even if the client never got a denial.
The client may narrow the target's choices but can't add to them. It can
suggest its own actions only if the target has no record of the request
and lists no actions. An empty list on a checkpoint stays empty.

The controller currently emits only `on: "client"` actions and doesn't emit
`prerequisite` yet. The schema allows both prerequisites and actions for a
person at the hosting machine (`on: "target"`). Display those choices rather
than running them. Never approve host access on a person's behalf.

#### Don't read `settled` as success

`delivery: "settled"` means the target recorded a final verdict and will run
nothing more for that request. The verdict can be a failure. It can also be
`stale`, when a later request superseded this one. Report success only when
the command result succeeded, or when `workspace:status` reports the pending
request's `outcome` as `success`.

When a target denies a request, `WorkspaceMachineError` keeps both
`reason: "denied"` and the specific `denial` code, such as `revoked`.
You can use that code even if you only receive the replay.

When the Git or app lifecycle owner fails a request, you get the owner's
diagnostics in the live reply. The controller fails with the owner's own
cause and attaches the receipt to it with
`annotateWorkspaceReceipt(cause, receipt)` from `@lando/sdk/command-result`.
The error object itself is unchanged, so read the receipt from the cause:
`failureOutcomeFromCause(cause).workspaceReceipt`. The command result envelope
projects it to `error.context.receipt`, the same place a Workspaces error
keeps its receipt.

After a create, start, or stop step fails in the ordinary way, the target
tries to observe the app once more. A remove gets no such observation, and
a cancellation or a storage error can skip the attempt. If the
owner fails the observation too, the live reply still fails with the
original cause, and the attached receipt is `unfinished`.

A replay uses only the stored tag and reason:

- `ServiceNotReadyError`, `EnvironmentValueResolutionError`, and
  `SecretStoreUnavailableError` replay with their own tag and original
  reason, such as a readiness failure's `healthcheck-failed`. This holds even
  when a provider raised the error. These three are checked first.
- `HostApprovalRequiredError` replays with its own tag and
  `approval-required`.
- Any other provider or provider-selection error replays with its own tag and
  `provider-failed`, whatever it first reported. `ArtifactBuildError` and
  `ProviderCapabilityError` are provider errors, so they replay this way.
- The message and remediation are generic. The log tail, provider ID,
  approval items, and any additional failures are gone.

An owner error that isn't a provider error and isn't named above, such as
`BuildPhaseFailedError`, never has its tag stored. When one of them settles a
failed create or start, the replay falls back to `WorkspaceNotStartedError`
with `start-failed`. The live reply still carried the original error.

Two kinds of failure settle a create or start, and they differ in when they
happen:

- **Refused before admission.** A check that rejects the request before the
  target admits it, such as a denial or a quota refusal, settles as that
  refusal. Nothing ran and no claim was taken.
- **Failed after admission.** The target has to know how the activation step
  ended for this request, and then observe the app stopped or absent. Either
  the step itself returned the failure, or every step finished and the app
  stopped afterward. The second case has no owner error, so it reports
  `WorkspaceNotStartedError` with `start-failed` and never runs the step
  again. A cancelled request, a failed evidence check, or an observation
  that's missing or inconclusive leaves the request `unfinished`, even if
  the app looks stopped. So does a failure that came only from cleanup,
  because cleanup alone can't prove the activation failed. A rollback or
  cleanup failure that accompanies a primary activation failure doesn't by
  itself stop an otherwise proven failure from settling.

For a `StateStoreError`, check which side raised it:

- **Target.** A storage error during a step, rollback, cleanup, or final
  observation doesn't establish a verdict. A failed write might still
  have reached disk. The receipt reports the last confirmed steps and
  offers only `inspect`. Ask `workspace:status` what the target recorded.
- **Client.** If the client couldn't save a validated reply, the target's
  answer still stands. Read the receipt on the failure to find out what
  the target confirmed.

Show diagnostics when the live reply arrives, because you can't fetch them
again. Match a replay on its tag and reason only.

#### Expiry is not a request

The target checks for expired workspaces when it reconciles a create, start,
stop, or remove on that machine. A replay of a settled request or a refusal
before reconciliation doesn't trigger this check. A workspace in active use
waits for a later check.

An expiry stop is the target's own maintenance. It has no request ID or
`next` action and doesn't change the workspace's generation. A caller that
saw generation 4 before the expiry can still send a start, stop, or remove at
4, and the first one the target accepts becomes 5.

`workspace:status` reports `expired: true` without performing the stop or
writing to the target. The client can still save the observation.

If the target can't prove the app stopped and file sync drained, its stored
record stays `running` and keeps the claim. That `running` is only what the
record says. Status shows what it observes, so it can report the workspace as
`stopped` while still listing the claim. Don't treat that as freed capacity.

While a recorded expiry stop is unproven, a request that is otherwise
current and authorized answers `busy`. Nothing is recorded for it, so send
the same request again later. A stale or denied request still gets its own
error, not `busy`. A request for another workspace goes ahead with a
`reconcile-failed` warning. A later reconciliation picks the stop up from
the same record and repeats it only if the lifecycle owner proves it
never ran. If the app starts again outside Workspaces after a confirmed
shutdown but before the claim is released, a later visit records a new
stop for that run. Your adapter has nothing to resume.

If the runtime check failed before the target recorded an expiry stop,
an explicit stop can still go ahead. It needs the same proof of shutdown
and sync drain as any other stop.

If you implement the lifecycle owner, keep ordinary step evidence read-only.
`resolveMaintenanceStop` has a narrower job. Under the app root mutation
lock, verify the pinned workspace and rule out delayed effects from the
interrupted stop. Finish only the shutdown or sync drain still needed for
that token. If you can't do that safely, report `unknown`. The controller
asks again on a later visit and checks the app after resolution before
releasing the claim.

A start on a running workspace that hasn't expired doesn't restart the app.
After approval, the target checks under the workspace lock that the app is
still running. Only then does it renew the expiry from the TTL you pass or
the stored one. A replay returns the first answer without checking again or
moving the expiry.

If the check is inconclusive or exceeds the controller's deadline, the
start answers `busy`. If the observer reports a timeout, storage error, or
approval failure, you get that error instead. Neither case changes the
claim, expiry, or generation. The request ID is still usable.

A start can't extend a run that has already expired. That covers a start
that arrives after the deadline and one whose admission is still in progress
when the deadline passes. The target finishes the expiry stop first, then
runs the request as a full start of a stopped workspace. If it can't prove
that stop, the start answers `busy` like any other request.

If a stopped workspace starts outside Workspaces, the target applies its
stored TTL once, when it notices the new run.

#### A session that ends early is never rerun

While a `run`, `exec`, `attach`, or `preview` is open, the target keeps
checking that it may continue. Two kinds of check run every 5 seconds, and
neither waits for the other.

The first reads the offer and the host approval, plus the workspace's expiry
for a preview. When one fails, the session ends with
`WorkspaceUseEndedError` and `revoked`, `approval-revoked`, or `expired`.

The second observes the app. An observed stop ends the session with
`app-stopped`. An inconclusive observation, or a provider that is briefly
unavailable, ends nothing. If a probe is still running after 5 seconds, the
target cancels it, waits for its cleanup, and tries once more with a
10-second limit. If that attempt also times out, the session ends with
`WorkspaceUncertainError` and `outcome-unknown`. That error means the target
couldn't observe the app. It doesn't mean the app stopped.

Neither error carries a receipt, and the target never runs the command
again. Don't resend it for the caller. Report the error and let the caller
check `workspace:status` before opening a new session.

#### What a resumed request rechecks and what it keeps

The controller records each step and a new operation token before it calls the
step's owner. If the process dies before it records the result, the owner must
answer for that exact token:

- **`complete`:** the controller moves on.
- **`not-applied`:** the step never began, so the controller runs it.
- **`incomplete`:** the step began, nothing of it still runs, and running it
  again finishes it. The controller runs it again. A `destroy` or `prune` that
  stopped halfway answers this, because it only has to delete what is left.

If the owner answers `unknown`, the controller leaves the workspace `partial`
instead of repeating the step. It reports `WorkspaceUncertainError` with
`reason: "outcome-unknown"`. If the step itself reports `reason: "timeout"`,
the live reply keeps `timeout`. In both cases the receipt says
`delivery: "unfinished"`.

A running app doesn't prove that a start finished. The app may have been
started by hand, or the start may have died before its readiness checks
passed. The lifecycle owner has to tie its proof to the token and produce it
after readiness.

Before requesting another bundle for a pending `checkout`, the controller
asks the lifecycle owner for evidence. The workspace ID is the creation
token, and the new repository records it. A checkout is built in a hidden
folder and moved into place in one step, with the app's managed override
already written. So the folder at the path answers for the step:

- **It records this ID:** `complete`.
- **Nothing is there:** `not-applied`. The controller runs the checkout again,
  which clears the hidden folder a killed one left.
- **It is another folder:** fail with `name-in-use`. The person can move it and
  resume, and the client isn't asked for a bundle first. Never change or
  remove that folder.
- **It can't be read:** `unknown`.

`findWorkspaceRepository` in `@lando/git/workspace-repository` looks this up.

Resume treats guards and steps differently. Guards run fresh on every attempt:
authority, approval, locks, and for a removal the stopped and clean checks.
The list of completed steps is frozen. A resume continues after them and never
reorders or repeats them, so a removal whose `destroy` finished doesn't
destroy again.

A removal deletes only what its fresh guard allows. Between two attempts, the
person can move or delete the folder, or add a commit that is preserved
elsewhere, and the next attempt still finishes. That is why `destroy` finds
the app by the recorded workspace instead of its folder, and why `prune`
succeeds when the folder is gone.

- **The workspace's folder** is the one in the recorded checkout, and it
  records the workspace ID. If a create died before the checkout was recorded,
  the ID alone decides.
- **A folder that is neither** isn't the workspace. The guard answers
  `Absent`, and `prune` leaves the folder alone.
- **A folder that is only one of the two** is a copy, or a container changed
  its record. The guard refuses it as `replaced`, and the person moves it.
- **An app that has containers or volumes again after `destroy`** makes the
  guard and `prune` refuse as `recreated`. `lando destroy` in the folder
  clears them.
- **Ignored Git repositories** need a confirmation of their own. Pass the ones
  the person confirmed as `confirmedRepositories` with each dispatch, resumes
  included. The guard refuses any other as `ignored`.
- **`prune` moves the folder to a hidden place before it deletes anything.** A
  killed one therefore never leaves half a workspace that looks like someone
  else's folder.

Put the refs or paths a refusal is about in its `items`, relative to the
workspace folder. The controller can replace the message, because it reaches
SSH clients and may name a path on the host. It keeps `items` in the live
reply and drops them from the stored verdict.

An unfinished removal is the only record of what was deleted, so nothing
replaces it. A new start, stop, or remove for that workspace answers
`invalid-state`, even with a new request ID and even on the host. Resume the
original remove with its request ID. It continues once the fresh guards
prove the app is stopped, file sync is drained, and nothing in the folder
would be lost.

Forward the dispatch callback's `resume` value separately from the frozen
intent. If the app restarted outside Workspaces during an interrupted
removal, an explicit resume can stop it again before checking the guards.
The target records that stop separately, so a lost reply doesn't erase the
deletion history. A new removal or a delayed copy of the first request
can't initiate that stop.

A workspace that stopped before its checkout existed can't be started
either. A start answers `invalid-state`, and the workspace can still be
removed.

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
