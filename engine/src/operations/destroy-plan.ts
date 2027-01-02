import { basename } from "node:path";
import type { DestroyAppError, DestroyAppOptions } from "@lando/sdk/app";
import { AppResolveError, FileSyncStopError } from "@lando/sdk/errors";
import type { PreDestroyEvent } from "@lando/sdk/events";
import { type AbsolutePath, AppId, type AppRef, type ResourceOwnership } from "@lando/sdk/schema";
import { type AppliedOrphanGroup, RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect, Result } from "effect";
import type { AppLifecycle } from "../app/lifecycle.ts";
import type { ResolvedAppTarget } from "../landofile/app-resolution.ts";
import { TeardownProvider } from "../providers/app-placement.ts";
import {
  pendingStartDisposal,
  readDiscardableStart,
  unfinishedStartRefusal,
} from "./accelerated-start-disposal.ts";
import type { TeardownResolution } from "./applied-state-target.ts";
import { type SnapshotPurge, makeSnapshotPurgeSelection } from "./destroy-snapshots.ts";
import { prepareDestroySteps } from "./destroy-steps.ts";
import type { LandofileEventPlan } from "./landofile-events.ts";
import { type WorkerRootRecord, workerRecordsForRoot } from "./missing-root-records.ts";
import type { RootRecovery } from "./missing-root-recovery.ts";
import { prepareMissingRootStartDisposal } from "./missing-root-start-disposal.ts";
import { appRootExists } from "./stop-root.ts";
import type { RetirementReceipt } from "./superseded-realizations.ts";

/**
 * A teardown that goes by the recorded app root alone and never plans the Landofile. `missing` is for a
 * folder that is gone. `recorded` is for an app that goes for good, whatever is at its folder now: it runs
 * no Landofile events, drops the app's claims on shared caches, and always withdraws its routes.
 */
export type TeardownByRoot = "missing" | "recorded";

/** Verified teardown evidence, after preparing any idle owners for live preflight. */
export type TeardownPlan = SnapshotPurge & {
  readonly evidence: PreDestroyEvent["evidence"] | undefined;
  readonly root: AbsolutePath;
  readonly byRoot?: TeardownByRoot;
  /** Every spelling of the app folder this teardown was asked for, `root` included. */
  readonly recordRoots: ReadonlyArray<AbsolutePath>;
  readonly name: string;
  readonly refs: ReadonlyArray<AppRef>;
  readonly managedOwner?: AppLifecycle["destroyScope"] & { readonly app: AppRef };
  readonly applied: ResolvedAppTarget | undefined;
  /**
   * The Landofile hooks for an applied teardown, resolved from the Landofile at the applied root.
   * Undefined for retained recovery: that target is the desired plan itself, so its Landofile
   * loaded, and the executor runs no authored steps while disposing an unfinished start.
   */
  readonly authored: LandofileEventPlan | undefined;
  readonly retained: ResolvedAppTarget | undefined;
  readonly target: ResolvedAppTarget | undefined;
  /** Only its file-sync journal holds this attempt. It does not authorize planful bring-down. */
  readonly skipPlannedRemoval?: true;
  readonly groups: ReadonlyArray<AppliedOrphanGroup>;
  readonly inventory: ReadonlyArray<ResourceOwnership>;
  readonly workers: ReadonlyArray<WorkerRootRecord>;
  /** The root's workers that serve a provider this scoped teardown leaves alone. */
  readonly otherProviderWorkers: ReadonlyArray<WorkerRootRecord>;
  readonly refreshSnapshotPurge?: ReturnType<typeof makeSnapshotPurgeSelection>;
  readonly recovery?: RootRecovery;
  readonly followUpOrphans: boolean;
  readonly options: DestroyAppOptions;
  readonly retire?: Effect.Effect<RetirementReceipt | undefined, DestroyAppError>;
  readonly missingStart?: Effect.Success<ReturnType<typeof prepareMissingRootStartDisposal>>;
};

export const uniqueDestroyRefs = (refs: ReadonlyArray<AppRef>): ReadonlyArray<AppRef> => [
  ...new Map(refs.map((ref) => [`${ref.kind}\0${ref.id}\0${ref.root}`, ref])).values(),
];

export const planUserTeardown = Effect.fn("AppOperation.planUserTeardown")(function* <E, R>(
  resolution: TeardownResolution,
  options: DestroyAppOptions,
  request: {
    readonly desired: Effect.Effect<ResolvedAppTarget | undefined, E, R>;
    readonly preparedOwners: ReadonlySet<string>;
    readonly snapshotRoots?: ReadonlyArray<AbsolutePath>;
    readonly byRoot?: TeardownByRoot;
    /** Only snapshots and leftover workers can be removed, so an unfinished start is another teardown's work. */
    readonly leftoversOnly?: boolean;
  },
) {
  let applied: ResolvedAppTarget | undefined;
  let groups: ReadonlyArray<AppliedOrphanGroup> = [];
  let inventory: ReadonlyArray<ResourceOwnership> = [];
  let landofilePresent = false;
  let root: AbsolutePath;
  switch (resolution.kind) {
    case "applied":
      applied = resolution.target;
      root = applied.root;
      inventory = resolution.ownership ?? [];
      landofilePresent = request.byRoot === undefined;
      break;
    case "orphans":
      groups = resolution.groups;
      inventory = resolution.ownership ?? [];
      root = resolution.root;
      landofilePresent = resolution.landofilePresent;
      break;
    case "owned":
      inventory = resolution.ownership;
      root = resolution.root;
      landofilePresent = resolution.landofilePresent;
      break;
    case "absent":
      root = resolution.root;
      landofilePresent = resolution.landofilePresent;
      break;
    default: {
      const unreachable: never = resolution;
      return unreachable;
    }
  }
  const resolveSteps = yield* prepareDestroySteps(
    root,
    request.byRoot === "recorded" ? undefined : applied,
    options,
  );
  const selectPurge =
    options.purgeSnapshots === true
      ? makeSnapshotPurgeSelection({
          roots: request.snapshotRoots ?? [root],
          preparedOwners: request.preparedOwners,
        })
      : undefined;
  const { infos, snapshots, leftoverRoots } =
    selectPurge === undefined ? { infos: [], snapshots: [], leftoverRoots: [] } : yield* selectPurge;
  const scopedProvider = yield* TeardownProvider;
  // With nothing else recorded, a worker here is one an earlier teardown could not stop. A scoped
  // teardown always looks, because the root's workers may serve the app on another provider.
  const findWorkers =
    scopedProvider !== undefined ||
    request.byRoot !== undefined ||
    (applied === undefined && groups.length === 0 && inventory.length === 0);
  const recordedWorkers = findWorkers ? yield* workerRecordsForRoot(root) : [];
  const workers = recordedWorkers.filter(
    (worker) => !worker.retained && (scopedProvider === undefined || worker.providerId === scopedProvider),
  );
  const workerRefs = workers.map((worker): AppRef => ({ kind: "user", id: worker.appId, root }));
  const engineRefs: ReadonlyArray<AppRef> = [
    ...(applied === undefined ? [] : [applied.app]),
    ...groups.map((group): AppRef => ({ kind: "user", id: group.appId, root })),
    ...inventory.flatMap((hint) =>
      hint.appIds.map((id): AppRef => ({ kind: "user", id, root: hint.appRoot })),
    ),
    ...infos.map((info): AppRef => ({ kind: "user", id: info.store.app, root: info.owner.appRoot })),
  ];
  const recorded = uniqueDestroyRefs([...engineRefs, ...workerRefs]);
  const desiredResult =
    engineRefs.length === 0 && request.byRoot === undefined
      ? yield* request.desired.pipe(Effect.result)
      : undefined;
  const desired = desiredResult === undefined ? undefined : Result.getOrUndefined(desiredResult);
  const journalRefs = uniqueDestroyRefs([
    { kind: "user", id: AppId.make(root), root },
    ...recorded,
    ...(desired === undefined ? [] : [desired.app]),
  ]);
  // The accelerated-start journal is keyed by app root, so read it once per distinct root.
  const journalRoots =
    request.leftoversOnly === true ? [] : [...new Map(journalRefs.map((ref) => [ref.root, ref])).values()];
  const pending = yield* Effect.forEach(journalRoots, (app) =>
    readDiscardableStart(app).pipe(Effect.map(({ pending }) => ({ app, pending }))),
  );
  const unfinished = pending.filter(({ pending }) => pending !== null && pending.phase !== "completed");
  const registry = yield* RuntimeProviderRegistry;
  let retained: ResolvedAppTarget | undefined;
  let skipPlannedRemoval = false;
  const first = unfinished[0];
  // Only an app whose folder is gone has nothing left to sync back to.
  if (request.byRoot === "recorded" && first?.pending != null && (yield* appRootExists(root)))
    return yield* unfinishedStartRefusal(root, first.pending);
  const missingStart =
    request.byRoot !== undefined && first?.pending != null
      ? yield* prepareMissingRootStartDisposal(first.app, first.pending, {
          volumes:
            options.volumes === true && request.byRoot === "recorded"
              ? "removable"
              : options.volumes === true,
        })
      : undefined;
  if (first !== undefined && missingStart === undefined) {
    retained =
      desiredResult === undefined
        ? yield* request.desired.pipe(Effect.catch(() => Effect.succeed(undefined)))
        : desired;
    if (unfinished.length !== 1 || retained === undefined) {
      return yield* Effect.fail(
        new FileSyncStopError({
          engineId: first.pending?.engineId ?? "unavailable",
          sessionRef: first.pending?.appId ?? first.app.id,
          message: "Retained sync state cannot be matched to a readable app plan for safe destroy.",
          remediation: "Restore the matching Landofile, then run the same command again.",
        }),
      );
    }
    if (
      retained.root !== root ||
      retained.app.id !== first.pending?.appId ||
      (applied !== undefined && retained.app.id !== applied.app.id)
    ) {
      return yield* Effect.fail(
        new AppResolveError({
          reason: "mismatch",
          detail: "app-ref",
          message: "The desired app identity differs from retained runtime state.",
          remediation: "Restore the matching app plan before destroying retained sync state.",
        }),
      );
    }
    const provider = yield* registry.select(retained.plan);
    const disposal = yield* pendingStartDisposal(retained.app, retained.plan, provider);
    const { id, provider: providerId } = retained.plan;
    skipPlannedRemoval =
      disposal?.storage !== undefined &&
      (yield* registry.readAppliedPlanStrict(retained.plan)) === undefined &&
      !inventory.some((holding) => holding.providerId === providerId && holding.appIds.includes(id));
    if (skipPlannedRemoval) applied = undefined;
  }
  if (
    desiredResult !== undefined &&
    Result.isFailure(desiredResult) &&
    !landofilePresent &&
    leftoverRoots.length === 0
  )
    return yield* Effect.fail(desiredResult.failure);
  const authored = retained === undefined ? yield* resolveSteps : undefined;
  if (desired !== undefined) yield* registry.readAppliedPlanStrict(desired.plan);
  const target = retained ?? applied;
  const evidenceRefs = uniqueDestroyRefs([
    ...recorded,
    ...(retained === undefined ? [] : [retained.app]),
    ...(missingStart === undefined ? [] : [missingStart.app]),
  ]);
  if (inventory.length > 0 && evidenceRefs.length === 0)
    return yield* Effect.fail(
      new AppResolveError({
        reason: "mismatch",
        detail: "app-ref",
        message: "The ownership inventory has no recorded app identity.",
        remediation: "Repair the provider ownership inventory, then run the same command again.",
      }),
    );
  // An uncataloged archive records no app, so its bracket names the desired app, else the root.
  const refs =
    evidenceRefs.length > 0
      ? evidenceRefs
      : leftoverRoots.map(
          (owner): AppRef => desired?.app ?? { kind: "user", id: AppId.make(owner), root: owner },
        );
  return {
    evidence:
      retained !== undefined || missingStart !== undefined
        ? "retained"
        : applied !== undefined
          ? "applied"
          : groups.length > 0
            ? "orphans"
            : inventory.length > 0 || workerRefs.length > 0
              ? "inventory"
              : snapshots.length > 0 || leftoverRoots.length > 0
                ? "snapshots"
                : undefined,
    root,
    ...(request.byRoot === undefined ? {} : { byRoot: request.byRoot }),
    recordRoots: [root, ...(request.snapshotRoots ?? [])],
    name:
      applied?.plan.name ?? retained?.plan.name ?? recorded[0]?.id ?? desired?.plan.name ?? basename(root),
    refs,
    applied,
    authored,
    retained,
    target,
    ...(skipPlannedRemoval ? { skipPlannedRemoval: true as const } : {}),
    groups,
    inventory,
    workers,
    otherProviderWorkers:
      scopedProvider === undefined
        ? []
        : recordedWorkers.filter(
            (worker) => worker.providerId !== undefined && worker.providerId !== scopedProvider,
          ),
    snapshots,
    leftoverRoots,
    ...(selectPurge !== undefined && authored?.outcome.status === "ran"
      ? { refreshSnapshotPurge: selectPurge }
      : {}),
    followUpOrphans: request.byRoot !== undefined && applied !== undefined,
    options,
    ...(missingStart === undefined ? {} : { missingStart }),
  } satisfies TeardownPlan;
});
