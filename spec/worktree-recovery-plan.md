# Work plan for recovering interrupted Git worktree operations

> **Proposal only.** [Issue #4478](https://github.com/lando/v4-preview/issues/4478) remains open. This document records a design and disposable fixture results. It changes no command, consent rule or default.

## What a retry may do

**Leave historical interruptions alone.** A missing checkout can be a moved checkout. A Git lock can belong to the user. Preserve these folders, locks and registrations. Never infer permission to adopt, unlock, delete or prune from their names, contents or absence. The narrower recovery path in [#4623](https://github.com/lando/v4-preview/pull/4623) covers an interrupted second move during ordinary removal. Its marker cannot authorize creation or forced removal.

## Required transaction protocol

The engine needs a durable operation journal. Reuse StateStore, the repository and app locks, Git checkout identity and verified directory handles. A marker inside the checkout or its admin record can corroborate an operation ID, but cannot survive deletion of those locations, establish user consent, or prove provider teardown.

Limit the first version to **new creates after verified Git publication and before releasing Lando’s own initialization lock**. Require an exact retry of a plain create. Exclude adoption, copying settings, seeding and startup until those handoffs are specified. Keep forced removal separate. Do not infer a completed operation from a missing path or Git record.

## Existing mechanisms at the tested revision

The source references and observations below use [793218cd57359c2eb3b238e59aee1a3f6e9cfd53](https://github.com/lando/v4-preview/commit/793218cd57359c2eb3b238e59aee1a3f6e9cfd53), the #4623 candidate.

- `git/src/worktree-incarnation.ts` binds the checkout and admin directories, the two pointer files, branch and HEAD. It requires a published backlink. It omits lock identity, file contents, private refs and reflogs. `git/src/owned-directory.ts` verifies parent directory handles, then uses path-based child rename, unlink and recursive removal. Checking a child before calling these methods does not make the final mutation conditional on that child's identity.
- `git/src/worktree-create.ts` creates the branch, claims the admin with a generic lock, places the checkout, writes the backlink, verifies HEAD and branch, then unlocks. Failure cleanup can remove the admin, checkout and branch. `engine/src/operations/worktree-request.ts` fingerprints an already configured local override. The seed journal cannot identify this earlier interval.
- `engine/src/operations/app-worktree.ts` confirms outside the mutation locks and rechecks inside. App teardown runs before Git removal. `git/src/worktree-remove.ts` takes the forced path before writing #4623's marker. A previously restored non-force checkout may retain its old marker. It grants no later force authority.
- `git/src/named-commits.ts` enumerates selected ref tips and stash history. It omits earlier linked HEAD reflog entries. `git/src/ref-mutation.ts` restricts workspace publication to its own namespace. The compare-and-update pattern is useful. Keep recovery refs separate. The reachability check in `git/src/commits.ts` cannot reconstruct local ref names, reflog ordering or non-commit objects.

## Receipt and cancellation rules

Use a separate private, versioned, fail-on-corruption userData bucket outside Git and app teardown. Follow the transition model in `engine/src/operations/worktree-provision.ts`. Discover it using canonical common directory plus requested absolute destination, then compare the recorded identities, including the source checkout and common directory, instead of treating the key as ownership. Protect pending receipts from missing-root cleanup. Serialize competing attempts under repository then established app mutation locks and enforce exact previous state in each bucket transition. External Git and editors do not take those locks.

Persist a random operation ID, phase, monotonic revision, operation kind and immutable normalized request digest. Bind the source and target directories, their parents, branch, resolved starting commit, user intent and applicable flags, planned resource generations, staged checkout, admin, initialization lock and pointer identities as each becomes available. Include stable file identities and exact content fingerprints for metadata. Never store credentials, local override contents or raw environment. Reject unavailable identity, mismatched operation IDs, unsupported versions, copied or linked paths and ambiguous multiple records. Recheck both Git directions, local changes and lock ownership at each side effect.

Write and confirm a pending phase **before** each external effect. Mask cancellation only around the bounded publication or mutation and result recording. Verify the postcondition before advancing. A crash leaves a pending step, never a grant to repeat it blindly. On write errors reopen under lock and reconcile the exact old or new revision with the external state. A visible rename with failed directory sync is still uncertain. Reestablish durability before advancing. Stop if neither revision matches. `state-store/src/atomic.ts` syncs staged bytes, renames and then syncs the parent where supported. Its create-only fallback and ordinary directory rename cannot guarantee no replacement against outside writers. Windows directory sync is unavailable through this adapter. Require an explicit filesystem capability or hold that step. Do not promise power-loss safety across independent stores.

## Compatibility

An older executable will not consult a new bucket. In particular, `git/src/private-build.ts` can clear a preexisting build directory by name. Never use a legacy disposable name as the sole surviving copy or as the recovery archive. The design needs a protected location outside those cleanup paths and a tested way to fence old writers or refuse unsupported mixed-version operation. A new executable encountering an old folder must not synthesize identity, consent or a transaction record for it.

## Creation boundaries

1. After validation, before branch or admin mutation, reserve intent. Record whether the branch preexisted. An interrupted branch claim without positive creation proof cannot authorize branch deletion. Preserve ambiguous state.
2. Record the claimed lock and admin, staged checkout, pointer and original destination before placement. Require a no-replacement publication or stop. Verify the same folder after moving. Until backlink publication has been verified, preserve folders and lock on ambiguous exit. Do not let the ordinary failure finalizer roll back a published or externally changed checkout.
3. Persist publication intent, write the backlink once, verify both links, branch, commit and lock, then persist published identity. The proposed retry starts only here. Verify exact request, live checkout, unchanged local state and exclusive ownership of the same initialization lock. Remove only that exact lock. Refuse a replacement even if its bytes match. Today's stat-then-unlink cannot guarantee this. A missing lock after a crash alone cannot establish who released it.
4. Record verified unlock and explicit handoff to the engine. Resume only an authorized create with no conflicting local files, app, seed or data owner. Save local override provenance and completion before clearing the operation. Preserve the normal adoption rule for all other checkouts. Cancellation after publication retains the receipt and files. Never delete a checkout to simulate rollback.

## Forced removal boundaries

1. Repeat the existing confirmation and review checks. Bind the reviewed checkout and resource plan under locks. A receipt never implies consent to `--force`, `--yes`, `--volumes` or `--purge`. Persist teardown intent before teardown and verify resource-specific outcomes before recording completion. A provider timeout or partially completed hooks require reconciliation, independent of Git state.
2. Before removing identity-bearing metadata or starting irreversible file deletion, preserve any unique history. Include detached HEAD, both sides of linked reflog entries, private refs, annotated and non-commit objects, worktree-specific state and the full stash stack. Shared refs and stash ordering must stay untouched. Require a verified durable recovery archive or separately owned, conflict-checked Git references with an explicit retention policy plus the original reflog/ref mapping. Pinning commits alone does not preserve reflog bytes. Missing objects, unsupported storage, changed snapshots or archive conflicts stop the operation.
3. An exact request still cannot authorize deleting new files after an interruption. A verified, non-overwriting quarantine and retention strategy must account for open handles and late writers. An ordinary recursive delete can erase its own evidence midway. If the remaining tree, identity or progress is uncertain, retain it and stop. Do not replay deletion at a reused path. No change to completed force semantics is proposed here.
4. Retire the exact admin registration only after independently verifying completion and preserved history. Record intent before retiring it and the verified result afterward. Never infer that step from a stale registration. Keep a terminal receipt long enough to distinguish a retry from a different generation. No worktree-wide prune.

### How to verify retained history

Before any retirement, inventory the exact worktree generation. Record the source ref names, direct object IDs, object kinds, symbolic targets, ordered reflog entries with old and new IDs, and the stash sequence. Include worktree-private refs and detached commits even if the main checkout cannot list them. Recheck the source after preservation. Stop on any change or unreadable entry.

For each unique object, require a verified mapping to a durable recovery ref or archive outside the checkout, its admin directory and disposable build paths. Compare direct IDs and object types, including annotated tags. Check that all required objects and histories are readable through the retained roots alone. Verify the original names, logs and stash order can be reconstructed. Shared branches and stashes must be unchanged. Mere object availability in the source, reachability from a temporary ref, or a successful Git integrity check cannot prove retention.

Test restoration into a fresh isolated repository with only the proposed retained roots and metadata. Compare against the original inventory. Inject a missing private ref, dropped old reflog entry, reordered stash, conflicting recovery ref and changed checkout between review and retirement. Each must block retirement. This acceptance test remains to be implemented.

## Reproduction evidence

Linux x64, Git 2.52.0, Bun 1.5.0, at the revision above. Each case used a fresh temporary Git repository, separate Lando roots and an unavailable provider socket. The probes exercised the Git adapter and then retried through the compiled CLI. They did not interrupt a live provider teardown.

### Historical ambiguity

Use the disposable fixture in `git/test/worktree-fixture.ts` in a separate child process per case. Give the source a minimal app, commit it, save a tracked edit in a stash and create a linked branch named `feature`. Record the branch tip and stash ID. For the force cases, also make a detached commit and switch back to the branch. Verify that no branch contains that commit and keep the linked HEAD log for comparison.

Inject an immediate child exit before normal finalizers at the boundaries below. For the missing-pointer case, simulate partial recursive removal by unlinking only the fixture's pointer. For the missing-folder case, allow the fixture's folder removal to finish. Add an untracked note if the directory survives. Retry creation by name or removal by exact fixture path with the original explicit Git-removal, force and confirmation flags. Use JSON output.

| Interruption | Control without an interrupted Lando operation | Observed retry |
| --- | --- | --- |
| Create after placement, before writing the admin backlink | Move the backlink aside in an otherwise completed locked checkout. Git omits the checkout from its list. | `invalid-destination` |
| Create after writing the backlink, before unlock | Lock a completed worktree with native Git using reason `initializing`. Both list as locked. The native lock had an extra trailing newline. | `adoption-required` |
| Forced removal after the checkout pointer disappears | Move the pointer aside while retaining the files. Git marks the record prunable. | `worktree-changed` |
| Forced removal after the folder disappears, before registration retirement | Move an intact checkout elsewhere. Git marks the original path prunable even though the moved checkout can still resolve HEAD. | `worktree-changed` |

All four controls passed with 12 assertions. All four compiled retries refused and preserved the observed branch, stash ID, remaining registration entries and Git reflogs. The three surviving folders kept their new notes. Both force cases retained identical linked HEAD log bytes and a readable detached commit. These refusals establish the historical hold. They do not establish that any deletion can safely resume.

### Limits of identity and atomic publication

Two further disposable probes passed with 13 assertions.

1. Capture `worktreeIncarnation` on a fresh linked checkout. Create two detached commits on separate visits, returning to the original branch each time. Leave one reachable only through the reflog and give the other a private `refs/worktree/private` ref. Check that the main checkout cannot resolve that ref. Push two stashes and verify the older ID. Add an untracked note and lock the worktree. Replace the lock with identical bytes on a different inode. The incarnation still compared equal before and after lock replacement. The note remained intact.
2. Use `writeFileAtomic` on a private disposable receipt. Write a pending phase, then attempt to publish the next phase with an injected `beforeCommit` rejection. The old phase remained. Repeat with a `syncDirectory` rejection after rename. The new phase was visible despite the reported error. This measured process-level visibility. Power-loss durability remains untested.

All 38 existing tests in the four files below passed. They exercise the underlying primitives independently of the disposable probes.

```sh
bun test state-store/test/atomic.test.ts git/test/ref-identity.test.ts git/test/inert-ref-publication.test.ts engine/test/operations/worktree-provision.test.ts --timeout=60000
```

## Remaining qualification

Inject abrupt exits and cancellation on both sides of every journal write and external mutation. Test competing retries, copied metadata, lock swaps during unlock, branch reuse, path relocation, private ref changes, corrupt and newer records, failed synchronization, old-client cleanup, changed provider generations and late writes through open handles. Exercise files and reftable storage under SHA-1 and SHA-256. Verify dry runs remain read-only and retries never repeat hooks, copy data twice, discard unknown files or invalidate retained history. Run the compiled CLI on native Linux, Windows and macOS filesystems. The disposable Linux probes do not qualify those recovery paths.
