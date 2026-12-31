import { withTeardownStorage } from "@lando/container-runtime/provider-assembly";
import type { PruneStorageOptions, StoragePruneResult } from "@lando/sdk/app";
import { annotateFailureContext } from "@lando/sdk/command-result";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { MessageInfoEvent } from "@lando/sdk/events";
import { planDataId } from "@lando/sdk/schema";
import { EventService, StateStore } from "@lando/sdk/services";
import { DateTime, Effect, Exit, Ref } from "effect";
import {
  type ResolvedAppTarget,
  reloadAppTarget,
  resolveDesiredAppTargetReadOnly,
} from "../landofile/app-resolution.ts";
import { withPlanVolumeCoordination } from "../lifecycle/volume-coordination.ts";
import { inUseHolders } from "../lifecycle/volume-delete-refusal.ts";
import { withHeldVolumesRemoved } from "../lifecycle/volume-removal.ts";
import { interruptOnAbort } from "../subsystems/healthcheck/attempt.ts";
import { appLockTarget, withAppMutationLock } from "./app-mutation-lock.ts";
import type { StorageOwner } from "./storage-holders.ts";
import { observePruneTarget } from "./storage-prune-observe.ts";
import {
  type PendingSkip,
  type RemovedContainer,
  releaseCandidate,
  unprovenPruneEngine,
} from "./storage-prune-recheck.ts";
import {
  type Candidate,
  type ListedVolume,
  observeStorageEngine,
  owningEngine,
} from "./storage-prune-target.ts";

type Removed = StoragePruneResult["removed"][number];
type Outcome =
  | { readonly kind: "removed"; readonly volume: Removed }
  | { readonly kind: "skipped"; readonly skip: PendingSkip };
/** Invocation-local deletion progress, reported only in the failure context. */
type DeletionProgress = { readonly deleted: readonly string[]; readonly pending?: string };

/**
 * Lists unused volumes and freezes each deletable one. An interactive preview may prepare the
 * owning runtime; it does so under the app lock and releases the lock before returning.
 */
export const previewStoragePrune = Effect.fn("StoragePrune.preview")(function* (
  target?: ResolvedAppTarget,
  options?: { readonly prepare?: true },
) {
  const initial = target ?? (yield* resolveDesiredAppTargetReadOnly("existing"));
  const { plan, rows } =
    options?.prepare === true
      ? yield* withAppMutationLock(
          appLockTarget(initial.plan),
          reloadAppTarget(initial, { readOnly: true, capabilities: "available", purpose: "existing" }).pipe(
            Effect.flatMap((current) => observePruneTarget(current, "prepare")),
          ),
        )
      : yield* observePruneTarget(
          target === undefined
            ? initial
            : yield* reloadAppTarget(target, {
                readOnly: true,
                capabilities: "available",
                purpose: "existing",
              }),
          "observe",
        );
  const volumes: readonly ListedVolume[] = rows.map(({ listed }) => listed);
  return { app: plan.name, target: initial, volumes };
});

const removeCandidate = Effect.fnUntraced(function* (input: {
  readonly owner: StorageOwner;
  readonly removedContainers: Map<string, RemovedContainer>;
  readonly candidate: Candidate;
  readonly progress: Ref.Ref<DeletionProgress>;
}) {
  const {
    owner: { plan, provider },
    candidate,
    progress,
  } = input;
  const { name, scope } = candidate.store;
  const events = yield* EventService;
  const kept = yield* releaseCandidate(input.owner, candidate, input.removedContainers);
  if (kept !== undefined) return kept;
  const deleted = yield* Ref.make(false);
  // The app and volume locks protect this recheck from every operation that honors them. No
  // engine offers a generation-conditional delete, so a native Docker or Podman client that
  // replaces the volume between the last check and the engine's delete can still lose it.
  return yield* withHeldVolumesRemoved({
    provider: {
      ...provider,
      removeVolume: (ref, generation) =>
        owningEngine(provider).pipe(
          Effect.flatMap((engine) =>
            engine === candidate.identity.engine
              ? provider.removeVolume(ref, generation)
              : Effect.fail(
                  new ProviderUnavailableError({
                    providerId: provider.id,
                    operation: "removeVolume",
                    message: "The connected engine no longer matches the storage prune approval.",
                    remediation: "Reconnect to the original engine and review the prune again.",
                  }),
                ),
          ),
        ),
    },
    volumes: [
      { ref: { app: planDataId(plan), store: name, scope }, generation: candidate.identity.generation },
    ],
    // Announced only for a volume that passed the recheck. Narration may block on observers, so the
    // shared delete proves the generation again after it; a holder that appears meanwhile makes the
    // engine refuse the delete, which is reported as a held skip below.
    beforeRemove: () =>
      events
        .publish(
          MessageInfoEvent.make({ body: `Deleting unused volume ${name}.`, timestamp: DateTime.nowUnsafe() }),
        )
        .pipe(Effect.catchTag("EventError", () => Effect.void)),
    onAttempt: () => Ref.update(progress, ({ deleted }) => ({ deleted, pending: name })),
    onNotDeleted: () => Ref.update(progress, ({ deleted }) => ({ deleted })),
    // The shared delete retires this generation's initialization receipt. The provider's ownership
    // inventory keeps the volume's member until a volume-removing destroy observes it absent and
    // retires it.
    recordRemoval: () =>
      Ref.set(deleted, true).pipe(
        Effect.andThen(Ref.update(progress, (current) => ({ deleted: [...current.deleted, name] }))),
      ),
    // A volume found absent at the shared delete's own recheck is rebound, not deleted.
    body: Ref.get(deleted).pipe(
      Effect.map(
        (removed): Outcome =>
          removed
            ? { kind: "removed", volume: { store: name, scope } }
            : { kind: "skipped", skip: { store: name, scope, reason: "gone" } },
      ),
    ),
  }).pipe(
    Effect.catchCause((cause) => {
      const holders = inUseHolders(cause);
      // The engine refused a delete because something uses the volume; it may not name the holder.
      return holders !== undefined
        ? Effect.succeed<Outcome>({
            kind: "skipped",
            skip: { store: name, scope, reason: "held", holders },
          })
        : Effect.failCause(cause);
    }),
  );
});

/** Why an inventory row is kept without a deletion attempt under the lock. */
const keptRow = (
  { store, scope, usage, approval }: ListedVolume,
  holders: Extract<PendingSkip, { reason: "held" }>["holders"],
): PendingSkip => {
  const reported = scope === undefined ? { store } : { store, scope };
  switch (usage.kind) {
    case "unproven":
      return { ...reported, reason: "unproven", detail: "its exact native volume binding was not proven" };
    case "held":
      return { ...reported, reason: "held", holders, heldBy: usage.heldBy };
    case "helpers":
    case "removed-service":
    case "unheld":
      return approval === undefined
        ? {
            ...reported,
            reason: "unproven",
            detail: "its creation or storage engine identity was not proven",
          }
        : { ...reported, reason: "not-approved" };
    default:
      return usage satisfies never;
  }
};

const executePrune = Effect.fnUntraced(function* (input: {
  readonly initial: ResolvedAppTarget;
  readonly approved: PruneStorageOptions["approved"];
  readonly progress: Ref.Ref<DeletionProgress>;
}) {
  const owner = yield* observePruneTarget(
    yield* reloadAppTarget(input.initial, { readOnly: true, capabilities: "available", purpose: "existing" }),
    "prepare",
  );
  const { plan, provider, rows } = owner;
  const unmatched = input.approved === undefined ? undefined : new Set(input.approved);
  const engine = rows.some(({ candidate }) => candidate !== undefined)
    ? yield* observeStorageEngine(provider)
    : undefined;
  const skipped: PendingSkip[] = [];
  const candidates: Candidate[] = [];
  for (const { candidate, holders, listed } of rows) {
    if (candidate === undefined || (unmatched !== undefined && !unmatched.delete(listed.approval))) {
      skipped.push(keptRow(listed, holders));
    } else if (candidate.identity.engine !== engine?.key) {
      skipped.push(unprovenPruneEngine(candidate));
    } else {
      candidates.push(candidate);
    }
  }
  const removed: Removed[] = [];
  const removedContainers = new Map<string, RemovedContainer>();
  if (candidates.length > 0) {
    // Delete in the canonical physical order the volume locks use, independent of listing order.
    candidates.sort(({ identity: left }, { identity: right }) =>
      left.coordinationKey < right.coordinationKey
        ? -1
        : left.coordinationKey > right.coordinationKey
          ? 1
          : 0,
    );
    const stores = candidates.map(({ store }) => store);
    const outcomes = yield* withTeardownStorage(
      engine?.proof,
      withPlanVolumeCoordination({
        plan: { ...plan, services: {}, stores },
        provider,
        stateStore: yield* StateStore,
        ownershipTolerantStores: new Set(stores.map(({ name }) => name)),
        body: () =>
          Effect.forEach(candidates, (candidate) =>
            removeCandidate({ owner, removedContainers, candidate, progress: input.progress }),
          ),
      }),
    );
    for (const outcome of outcomes) {
      switch (outcome.kind) {
        case "removed":
          removed.push(outcome.volume);
          break;
        case "skipped":
          skipped.push(outcome.skip);
          break;
        default:
          return outcome satisfies never;
      }
    }
  }
  const removedHolders = new Set(
    [...removedContainers.values()].flatMap(({ container, holderName }) => [container, holderName]),
  );
  return {
    app: plan.name,
    ...(unmatched !== undefined && unmatched.size > 0 ? { unmatchedApprovals: [...unmatched] } : {}),
    containersRemoved: [...removedContainers.values()].map(({ container, service }) => ({
      container,
      service,
    })),
    removed,
    skipped: skipped.map<StoragePruneResult["skipped"][number]>((entry) =>
      entry.reason === "held"
        ? {
            ...entry,
            holders: entry.holders.flatMap((holder) => {
              // An engine refusal may name holders without providing their IDs.
              if (typeof holder === "string") return removedHolders.has(holder) ? [] : [holder];
              return removedContainers.has(holder.id) ? [] : [holder.name];
            }),
          }
        : entry,
    ),
  } satisfies StoragePruneResult;
});

/**
 * Deletes unused volumes under the app mutation lock after reloading the desired plan at the
 * pinned root. With `approved`, only those frozen identities may be deleted; without it, the
 * candidates found under the lock are frozen and deleted without a prompt.
 */
export const pruneAppStorage = Effect.fn("StoragePrune.run")(function* (
  options?: PruneStorageOptions,
  target?: ResolvedAppTarget,
) {
  const initial = target ?? (yield* resolveDesiredAppTargetReadOnly("existing"));
  const progress = yield* Ref.make<DeletionProgress>({ deleted: [] });
  const run = withAppMutationLock(
    appLockTarget(initial.plan),
    executePrune({ initial, approved: options?.approved, progress }),
  );
  // A pending interrupt must not replace the annotated cause.
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(restore(interruptOnAbort(run, options?.signal)));
      if (Exit.isSuccess(exit)) return exit.value;
      const { deleted, pending } = yield* Ref.get(progress);
      if (deleted.length === 0 && pending === undefined) return yield* Effect.failCause(exit.cause);
      return yield* Effect.failCause(
        annotateFailureContext(exit.cause, {
          storagePruned: [...deleted],
          storagePruneUnconfirmed: pending === undefined ? [] : [pending],
        }),
      );
    }),
  );
});

export type StoragePruneError = Effect.Error<ReturnType<typeof pruneAppStorage>>;
