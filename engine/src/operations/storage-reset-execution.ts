import { MessageInfoEvent } from "@lando/sdk/events";
import {
  type AppPlanBase,
  type AppRef,
  type ServiceName,
  type VolumeCreationFact,
  type VolumeRef,
  planAppIdentity,
} from "@lando/sdk/schema";
import type { EventServiceShape, RuntimeProviderShape } from "@lando/sdk/services";
import { DateTime, Effect } from "effect";
import { StartAfterStop } from "../lifecycle/interrupted-restores.ts";
import { withHeldVolumesRemoved } from "../lifecycle/volume-removal.ts";
import { bringDownSelectedServices } from "./bring-down-services.ts";
import { preflightStorageReset } from "./storage-reset.ts";
import type { AdmittedStorageReset } from "./storage-reset-admission.ts";
import { requireResetEngine } from "./storage-reset-approval.ts";
import {
  recordStorageCreated,
  recordStorageDeleteAbsent,
  recordStorageDeleteAttempted,
  recordStorageDeleteRefused,
  recordStorageDeleted,
} from "./storage-reset-ledger.ts";
import type { PrepareUpgrade } from "./upgrade-restore-points.ts";

export type ResetApplyOptions = {
  readonly volumeBaseline?: AppPlanBase;
  readonly onVolumeCreated: (fact: VolumeCreationFact) => Effect.Effect<void>;
};

type StorageResetExecution<A, E, R> = {
  readonly storageReset: AdmittedStorageReset;
  readonly plan: AppPlanBase;
  readonly appliedPlan: AppPlanBase | undefined;
  readonly services: ReadonlyArray<ServiceName>;
  readonly app: AppRef;
  readonly signal: AbortSignal | undefined;
  readonly provider: Pick<
    RuntimeProviderShape,
    | "id"
    | "engineIdentity"
    | "readEngineIdentity"
    | "locateVolume"
    | "list"
    | "volumeHolders"
    | "removeVolume"
    | "bringDownObserved"
  >;
  readonly events: Pick<EventServiceShape, "publish">;
  readonly prepareUpgrade: PrepareUpgrade;
  readonly apply: (options: ResetApplyOptions) => Effect.Effect<A, E, R>;
};

/**
 * Re-prove the reset before upgrade capture or bring-down. Only after removal does `apply` run
 * with rebound volume coordination, so the caller can record apply intent there before applying.
 */
export const withStorageResetExecution = Effect.fnUntraced(function* <A, E, R>(
  input: StorageResetExecution<A, E, R>,
) {
  const { plan, appliedPlan, provider: selected, events, storageReset, services } = input;
  const { selection } = storageReset;
  const requireEngine = requireResetEngine(selected, storageReset.engine);
  yield* requireEngine;
  const provider = {
    ...selected,
    bringDownObserved: (row, disposition) =>
      requireEngine.pipe(Effect.andThen(() => selected.bringDownObserved(row, disposition))),
    removeVolume: (ref, generation) =>
      requireEngine.pipe(Effect.andThen(() => selected.removeVolume(ref, generation))),
  } satisfies StorageResetExecution<A, E, R>["provider"];
  const resetStores = new Set(selection.reset.map(({ store }) => store.name));
  const resetOwnerRoot = planAppIdentity(plan).appRoot;
  // An intentionally discarded store must not produce a recreated-volume warning.
  const volumeBaseline =
    appliedPlan === undefined
      ? undefined
      : { ...appliedPlan, stores: appliedPlan.stores.filter(({ name }) => !resetStores.has(name)) };
  const onVolumeCreated = (fact: VolumeCreationFact) =>
    resetStores.has(fact.nativeName) && fact.ownerRoot === resetOwnerRoot
      ? recordStorageCreated(fact.nativeName)
      : Effect.void;

  const revalidated = yield* preflightStorageReset({
    plan,
    applied: appliedPlan,
    selection,
    provider,
    admitted: storageReset.proven,
  });
  yield* input.prepareUpgrade;
  const volumes = revalidated.proof.flatMap(({ ref, previous }) =>
    previous.kind === "present" ? [{ ref, generation: previous.generation }] : [],
  );
  const absent = revalidated.proof.flatMap(({ ref, previous }) =>
    previous.kind === "absent" ? [{ ref, ownerRoot: resetOwnerRoot }] : [],
  );
  // Selected start removes only the re-proved holder rows; it reconciles the rest normally.
  const holderServices = new Set([...revalidated.holderRows].map(({ service }) => service));
  const stopped = yield* bringDownSelectedServices({
    app: input.app,
    signal: input.signal,
    providerId: plan.provider,
    provider,
    events,
    services: services.filter((name) => holderServices.has(name)),
    rows: [...revalidated.holderRows],
    disposition: "remove",
  });
  return yield* withHeldVolumesRemoved({
    provider,
    volumes,
    absent,
    beforeRemove: (ref) => {
      const mount = selection.reset.find(({ store }) => store.name === ref.store)?.mounts[0];
      if (mount === undefined) return Effect.void;
      // Narration must not be able to refuse a deletion the proof already accepted.
      return events
        .publish(
          MessageInfoEvent.make({
            body: `Deleting ${mount.service} storage at ${mount.target} (volume ${ref.store}).`,
            timestamp: DateTime.nowUnsafe(),
          }),
        )
        .pipe(Effect.catchTag("EventError", () => Effect.void));
    },
    onAttempt: (ref: VolumeRef) => recordStorageDeleteAttempted(ref.store),
    onNotDeleted: (ref: VolumeRef, why) =>
      why === "in-use" ? recordStorageDeleteRefused(ref.store) : recordStorageDeleteAbsent(ref.store),
    recordRemoval: (ref: VolumeRef) => recordStorageDeleted(ref.store),
    body: Effect.suspend(() =>
      input
        .apply({ ...(volumeBaseline === undefined ? {} : { volumeBaseline }), onVolumeCreated })
        .pipe(Effect.provideService(StartAfterStop, stopped ? "lando start" : undefined)),
    ),
  });
});
