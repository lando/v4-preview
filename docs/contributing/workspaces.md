---
title: Recover a Workspace request
description: Carry Workspace requests, receipts, and status in a CLI, SSH, or agent adapter.
---

# Recover a Workspace request

For a CLI command, SSH peer, or agent tool on the Workspaces controller in [`engine/src/workspaces/`](../../engine/src/workspaces/), your adapter carries requests and receipts and never decides what happened; the controller owns every outcome. The public shapes are the `Workspace*` schemas in `@lando/sdk/schema`.

For what a person sees, read [Work on a second branch in a workspace](../guides/tooling/workspaces.mdx). That guide is the home of the CLI tests, in `docs/guides/tooling/workspaces.cases.ts`. One case compares the output the guide shows with what Lando prints, so change both together.

`workspaces/client.json` keeps the original request and its machine. `workspaces/target.json` holds the outcome and can replay it even when the client never saw the reply. Only the controller settles a request, and it reports `removed` only from the workspace tombstone, never from an owner's own receipt or error.

## Keep the frozen request ID and destination

- Retry with the stored request ID and machine. Never mint a new request to learn what happened.
- `pendingRequests` on a client list row names every request still `unknown` or `unfinished` as `{ requestId, method }`, oldest first. It includes fenced-off `unknown` requests and is `[]` when none exist; the client derives it on each list.
- The client defaults to the latest unsettled request. Local `workspace:status` prefers an unfinished removal that the target still owns, even if a later stop is waiting. Use `--request` to inspect a specific request.
- When the workspace folder is missing or replaced, list and status point to `lando workspace:remove <name>`. Listing leaves both records untouched. An interrupted removal may have moved the folder itself, so its recovery instructions take priority.
- If commits cannot be brought home, removal can suggest moving the entire stopped workspace aside. Keep that directory until you have recovered your work. Stash positions change on a push, so a command that deletes by position can discard a different stash by the time someone runs it.
- A create receipt can omit `workspace`; keep the name, drop the request from `pendingRequests`, and leave state `pending` until status reports a snapshot. Do not infer `running` from the receipt.
- Status omits `headCommit` when it cannot read the workspace repository, such as during an unfinished create or removal. Treat that as unreadable, not moved or gone.
- A failed `hello` proves `undelivered` only when the client can rule out every other send. On a retry it says nothing about the earlier attempt. After an explicit forget during dispatch, a failed `hello` leaves delivery `unknown` unless stronger evidence, such as an `unfinished` checkpoint, exists. A late reply never brings a forgotten workspace back.

## Show `next` as choices

A receipt's `next` array lists alternatives. Show them as choices and let the caller pick one; never run them in order. An action's `id` is a full command ID such as `apps:workspace:status`, shortened here to `workspace:status`.

| `kind` | Effect |
| --- | --- |
| `inspect` | Changes nothing on the target, such as `workspace:status`. The client saves what it observes. |
| `resume` | Sends the same stored request to the same machine. `flags.request` carries the request ID. |
| `supersede` | Sends a new request, such as a stop or a start. Once accepted, the earlier request answers `stale` instead of resuming. |

Show only the actions the receipt lists, and do not invent one. A `create` or `start` checkpoint on a `partial` workspace that has a checkout also lists a superseding `start` that finishes it while its offer is active. The controller drops `resume` for a create or start under a revoked offer, and the superseding `start` with it; a stop or remove can still resume there, and a superseding `stop` stays while the claim is held. Accepting a superseding stop does not release the claim until the target proves the app stopped.

The client saves an explicit `revoked` denial for the target installation and frozen offer generation, whatever the machine alias; do not infer revocation from a missing `resume`. The client may narrow the target's choices but cannot add to them, and may suggest its own actions only when the target has no record of the request and lists none. An empty list on a checkpoint stays empty.

Actions marked `on: "target"` are for a person at the host: display them, never run them or approve host access for a person.

A denied quote is `refused` with its denial code and no capacity figures; `budget-unknown` includes only known figures; `unreachable` means no answer.

## Leave the project's neighbors alone

A workspace's folder sits beside its project: `/x/shop.probe-97ca1eb2` for workspace `probe` of `/x/shop`. Because both have the same parent, `../shared` in a Landofile reaches `/x/shared` from either one. A Composer path repository or an npm `file:` link to `../shared` also resolves the same on the host and in mounts that the Landofile declares. A service that mounts only the app's folder can't see `/x/shared`, from the project or from the workspace.

Everything else in `/x` belongs to the person. Before you add code that writes or deletes there, check that it touches only one of these:

- The folder in the workspace's `checkout.root`. If its checkout was never recorded, use `workspaceFolder()` and require the creation token in the folder's `.git`.
- The two hidden folders from `hiddenWorkspacePaths()`, which a create or removal can leave behind. Their names, `.lando-` and 12 hex digits, come from the workspace's ID.

Never sweep the parent folder by name. `hasWorkspaceFolderName()` only tells you when `target.json` is worth reading. A matching name doesn't prove that a folder is a workspace.

## Ask only about what the project hasn't approved

A local workspace can use the host access that its project's configuration used when the workspace was created, such as an outside mount, a secret file, or the SSH agent, whenever that access is approved for the project. Lando applies this wherever it looks up a saved approval for the folder, so `lando start`, tooling, and one-off containers there get the same answer as `workspace:start`. An adapter has nothing to copy or confirm.

- `HostApprovalRequiredError` lists only the items that still need an answer. Show those, and point a person at the host to `lando workspace:start <name>` in a terminal.
- Host code, such as a TypeScript Landofile or a `:host` step, always needs the workspace's own approval. So does access that the workspace's Landofile adds or widens.
- `trust: "inherited"` in a receipt means that the last activation used at least one of the project's approvals. Revoking in the project with `lando app:trust --revoke` ends that access at the next check.

Nothing is saved for the workspace folder. The record of what the project used is part of the workspace's row in `target.json`, and the rule is in [`workspace-access.ts`](../../engine/src/project-approval/workspace-access.ts). Never decide from a file inside the workspace, because its containers can write there.

## Say what a claim limits

`claim` is in a workspace's receipt and status while it holds capacity. `cpus` and `memoryBytes` are what it reserves from the budget, and reserving limits nothing. `limits` holds only what the create request named, and each value applies to every container on its own, not to the app as a whole. `enforcement` says whether the containers have those limits:

| `enforcement` | `enforcementReason` | Show |
| --- | --- | --- |
| `pending` | | The app hasn't started yet. `limits`, when present, apply once it does. |
| `per-container` | | Each container runs with `limits`, or with `cpus` and `memoryBytes` when `limits` is missing. |
| `advisory` | `not-applied` | No limit was asked for. Show only what is reserved. |
| `advisory` | `provider-unsupported` | The app runs without the limits, because its provider can't apply them. `provider` names it. |

A dry run has the same claim in `requested`, always `pending`, because it reads no project configuration and so can't know the provider.

Don't show a reserved value as a limit, with one exception. An earlier version limited every container to the whole reservation and stored no `limits`, so a `per-container` claim without them is limited to its `cpus` and `memoryBytes`. Use `effectiveLimits` from `@lando/engine/workspaces/local` instead of reading `limits`. A claim with another `enforcement` and no `limits` has no limit.

An adapter doesn't apply or pass on limits. The planner reads them from the workspace's row in `target.json` for every plan of an app in the folder or below it, and for a scratch fork of one, so `lando start` and `lando rebuild` there keep them. The same row keeps `lando` on the host out of reach of the workspace's containers, even after one of them rewrites `.lando.local.yml`, breaks `.git`, or adds an app in a subfolder. While `target.json` can't be read, planning such an app fails with `StateStoreError`, as the workspace commands do. `lando stop` and `lando destroy` still work, except while an unfinished start with accelerated file sync needs the plan to tear down safely. The lookup is in [`root-record.ts`](../../engine/src/workspaces/root-record.ts), and the limits are applied in [`workspace-limits.ts`](../../engine/src/planner/workspace-limits.ts).

## Resume explicitly

A `resume` action resends the frozen request under its stored scope; it does not let you edit the intent or choose another destination. On `workspace:status`, a request ID only selects which request to ask about and sends nothing.

Before continuing unfinished work, the target rechecks authority, permissions, approval, guards, and locks. Completed steps stay frozen, so a resume never reorders or repeats them. Forward the dispatch callback's `resume` value separately from the frozen intent: after an out-of-band restart during an interrupted removal, only an explicit resume may stop the app again before checking the guards. A delayed copy of the original request or a new removal cannot initiate that stop.

If a local `workspace:create` or `workspace:start` was interrupted while starting the app, use the resume action from `workspace:status`. Lando can run the app start again once it holds the app's mutation lock and verifies the original checkout. Start events can run again, even if the containers are already running. Status alone does not start the app. A fresh `workspace:start <name>` is also an option for a partial workspace with its checkout, but it sends a new request rather than reusing the original flags.

Journal, tokens, evidence, maintenance stops, removal guards, and locks are controller internals. Read [`engine/src/workspaces/`](../../engine/src/workspaces/) and the [recovery tests](../../engine/test/workspaces/); do not duplicate or bypass them.

## Do not read `settled` as success

`delivery: "settled"` means the target recorded a final verdict and will run nothing more for that request. The verdict can be a failure or `stale`. Report success only when the command result succeeded, or when `workspace:status` reports the pending request's `outcome` as `success`.

A denial keeps `WorkspaceMachineError` with `reason: "denied"` and its `denial` code, including on replay.

When the Git or app lifecycle owner fails a request, the live reply carries the owner's diagnostics. The controller fails with the owner's own cause and attaches the receipt using `annotateWorkspaceReceipt(cause, receipt)` from `@lando/sdk/command-result`. Read it with `failureOutcomeFromCause(cause).workspaceReceipt`; the command result envelope projects it to `error.context.receipt`. Show live diagnostics when they arrive, because a replay cannot fetch them again. A replay carries only the stored tag and reason, with generic message and remediation; the mapping is in [`engine/src/workspaces/owner-failure.ts`](../../engine/src/workspaces/owner-failure.ts).

For a `StateStoreError`, check which side raised it. On the target, a failed write may have reached disk: the receipt reports confirmed steps and offers only `inspect`, so ask status what was recorded. On the client, a failed save leaves the target's answer standing; read the receipt.

## Never rerun a lost session

A `run`, `exec`, `attach`, or `preview` session can end with `WorkspaceUseEndedError` or `WorkspaceUncertainError`; neither carries a receipt, and the target never runs the command again. Do not resend it for the caller. Report the error and let the caller check `workspace:status` before opening a new session.

## Expiry is not a request

An expiry stop is the target's own maintenance: it has no request ID or `next` action, does not change the workspace's generation, and `workspace:status` reports `expired: true` without performing it; an adapter has nothing to resume for expiry.
