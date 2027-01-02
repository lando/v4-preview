import { mapFailures } from "@lando/sdk/command-result";
import {
  ProviderUnavailableError,
  type ServiceNotFoundError,
  type ServiceStorageResetError,
} from "@lando/sdk/errors";
import { type AppPlanBase, type ServiceName, StorageResetRequest, planDataId } from "@lando/sdk/schema";
import { RuntimeProviderRegistry, type RuntimeProviderShape } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { type ResolvedAppTarget, resolveDesiredAppTarget } from "../landofile/app-resolution.ts";
import { ensureAppPlacementState } from "../providers/app-placement.ts";
import { prepareProvider } from "../providers/prepared.ts";
import { readJournal } from "./accelerated-start-journal.ts";
import { activationStorageRecords } from "./app-activation-storage.ts";
import { appLockTarget, withAppMutationLock } from "./app-mutation-lock.ts";
import { reconcileAppDataIdentity } from "./data-identity-reconcile.ts";
import { validateRequested } from "./service-selection.ts";
import { observeStorageEngine } from "./storage-prune-target.ts";
import { requireFreshResetApp } from "./storage-reset.ts";
import { invalidRequest, selectionChanged } from "./storage-reset-refusals.ts";
import {
  type PlannedStorageReset,
  type StorageResetScope,
  type StorageResetSelection,
  selectStorageReset,
} from "./storage-reset-selection.ts";

const select = <P extends AppPlanBase>(
  plan: P,
  services: ReadonlyArray<ServiceName>,
  scope: StorageResetScope,
): Effect.Effect<PlannedStorageReset<P>, ServiceStorageResetError | ServiceNotFoundError> =>
  validateRequested(plan, services).pipe(
    Effect.flatMap((requested) =>
      Effect.fromResult(selectStorageReset(plan, { services: requested, scope })),
    ),
  );

export const engineRefusal = (provider: Pick<RuntimeProviderShape, "id">) =>
  new ProviderUnavailableError({
    providerId: provider.id,
    operation: "storage-reset",
    message: "The connected storage engine could not be verified for this reset.",
    remediation: "Restore the original engine and review the reset again.",
  });

export const requireResetEngine = Effect.fnUntraced(function* (
  provider: Parameters<typeof observeStorageEngine>[0],
  expected?: string,
) {
  const engine = yield* observeStorageEngine(provider);
  if (engine !== undefined && (expected === undefined || expected === engine.key)) return engine;
  return yield* engineRefusal(provider);
});

export const canInitializeStorage = (provider: Parameters<typeof observeStorageEngine>[0]) =>
  provider.readEngineIdentity !== undefined && provider.engineIdentity === undefined;

export const resetReviewChanged = (plan: AppPlanBase, selection: StorageResetSelection) =>
  selectionChanged(plan, {
    stores: selection.reset.map(({ store }) => store.name).sort(),
    holders: selection.holders,
  });

/** Absence-only review cannot authorize a store that's since acquired an identity. */
export const requireUnidentifiedResetEngine = Effect.fnUntraced(function* ({
  plan,
  selection,
  provider,
  hasReview,
}: {
  readonly plan: AppPlanBase;
  readonly selection: StorageResetSelection;
  readonly provider: RuntimeProviderShape;
  readonly hasReview: boolean;
}) {
  if ((yield* observeStorageEngine(provider)) !== undefined)
    return yield* hasReview ? resetReviewChanged(plan, selection) : engineRefusal(provider);
});

/** What the preview saw of one reset volume; a legacy volume without a generation never matches the proof. */
interface VolumeReceipt {
  readonly store: string;
  readonly previous:
    | { readonly kind: "absent" }
    | { readonly kind: "present"; readonly generation: string | undefined };
}

const volumeReceipt = Effect.fnUntraced(function* (
  plan: AppPlanBase,
  provider: Pick<RuntimeProviderShape, "id" | "locateVolume">,
  store: StorageResetSelection["reset"][number]["store"],
) {
  const ref = { app: planDataId(plan), store: store.name, scope: store.scope };
  const located = yield* provider.locateVolume(ref, { metadataOnly: true });
  switch (located.presence) {
    case "absent":
      return { store: store.name, previous: { kind: "absent" } } satisfies VolumeReceipt;
    case "present":
      return {
        store: store.name,
        previous: { kind: "present", generation: located.identity?.generation },
      } satisfies VolumeReceipt;
    case undefined:
      // Unknown is not absent: a confirmation must name the volumes that exist when it is given.
      return yield* new ProviderUnavailableError({
        providerId: provider.id,
        operation: "locateVolume",
        message: `Lando prepared the app's runtime but could not read volume ${store.name} from its container engine, so it cannot show what the reset would delete. Nothing was deleted.`,
        remediation: "Run `lando doctor` to check the container runtime, then run the reset again.",
      });
    default:
      return located satisfies never;
  }
});

/**
 * Uses the same selection and read-only data-name reconciliation as locked admission, plus a
 * metadata-only receipt of each reset volume's presence and generation, which never starts a helper.
 * Like the start it previews, it first prepares the app's runtime; that touches no app resource,
 * and the app lock it holds meanwhile is released before the caller prompts.
 */
export const previewSelectedStorageReset = Effect.fn("StorageReset.preview")(function* (
  request: { readonly services: ReadonlyArray<ServiceName>; readonly scope: StorageResetScope },
  target?: ResolvedAppTarget,
) {
  const reconciled = yield* reconcileAppDataIdentity(
    target ?? (yield* resolveDesiredAppTarget("live", "create")),
    {
      capabilities: "live",
      purpose: "create",
    },
  );
  const plan = reconciled.plan;
  const { relaunchPlan: _, ...selection } = yield* select(plan, request.services, request.scope);
  const receipt = yield* withAppMutationLock(
    appLockTarget(plan),
    Effect.gen(function* () {
      const registry = yield* RuntimeProviderRegistry;
      const provider = yield* prepareProvider(yield* registry.select(plan));
      const observed = yield* observeStorageEngine(provider);
      if (observed === undefined && !canInitializeStorage(provider)) return yield* engineRefusal(provider);
      const volumes = yield* Effect.forEach(selection.reset, ({ store }) =>
        volumeReceipt(plan, provider, store),
      );
      if (observed === undefined) {
        if (volumes.some(({ previous }) => previous.kind !== "absent")) return yield* engineRefusal(provider);
        const recorded = yield* registry.readAppliedPlanStrict(plan);
        const placement = yield* ensureAppPlacementState(reconciled.app, plan.provider);
        const { pending } = yield* readJournal(reconciled.app);
        const inventory = yield* activationStorageRecords(plan, provider, false);
        if (
          recorded !== undefined ||
          placement.plan !== undefined ||
          placement.superseded.length > 0 ||
          (pending !== null && pending.phase !== "completed") ||
          inventory.length > 0
        )
          return yield* engineRefusal(provider);
        yield* requireFreshResetApp(
          plan,
          selection.reset.map(({ store }) => store.name),
          provider,
        );
        yield* requireUnidentifiedResetEngine({ plan, selection, provider, hasReview: false });
        return { engine: null, unidentifiedAt: provider.runtimeIdentity, volumes };
      }
      yield* requireResetEngine(provider, observed.key);
      return { engine: observed.key, unidentifiedAt: undefined, volumes };
    }),
  );
  return { app: plan.name, target: reconciled, ...selection, ...receipt };
});

export type ReviewedStorageReset = Pick<
  Effect.Success<ReturnType<typeof previewSelectedStorageReset>>,
  "target" | "reset" | "holders" | "startScope" | "volumes" | "engine" | "unidentifiedAt"
>;

const disclosedMounts = (entries: StorageResetSelection["reset"]): ReadonlyArray<string> =>
  entries
    .flatMap(({ store, mounts }) =>
      mounts.map(({ service, target }) => JSON.stringify([store.name, service, target])),
    )
    .sort();

/** Refuse extra keys even on nested scopes, so malformed input cannot widen a reset. */
export const decodeStorageResetRequest = (plan: AppPlanBase, request: unknown) =>
  Schema.decodeUnknownEffect(StorageResetRequest)(request, { onExcessProperty: "error" }).pipe(
    mapFailures((cause) => invalidRequest(plan, cause.message)),
  );

export const planReviewedStorageReset = <P extends AppPlanBase>(
  plan: P,
  services: ReadonlyArray<ServiceName>,
  request: {
    readonly resetStorage: StorageResetRequest;
    readonly reviewed?: ReviewedStorageReset;
  },
) => planReviewedStorageResetImpl(plan, services, request);

const planReviewedStorageResetImpl = Effect.fnUntraced(function* <P extends AppPlanBase>(
  plan: P,
  services: ReadonlyArray<ServiceName>,
  request: {
    readonly resetStorage: StorageResetRequest;
    readonly reviewed?: ReviewedStorageReset;
  },
) {
  const { reviewed, resetStorage } = request;
  const selection = select(plan, services, resetStorage.scope);
  const fresh = yield* reviewed === undefined
    ? selection
    : selection.pipe(mapFailures(() => selectionChanged(plan, { stores: [], holders: [] })));
  const approval =
    reviewed === undefined
      ? resetStorage.approved
      : { stores: reviewed.reset.map(({ store }) => store.name), holders: reviewed.holders };
  if (approval === undefined) return fresh;

  const stores = fresh.reset.map(({ store }) => store.name).sort();
  const equal = (left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean =>
    left.length === right.length && left.every((value, index) => value === right[index]);
  const sameDisclosure =
    reviewed === undefined ||
    (reviewed.target.plan.provider === plan.provider &&
      equal(reviewed.startScope.services.toSorted(), fresh.startScope.services.toSorted()) &&
      equal(disclosedMounts(reviewed.reset), disclosedMounts(fresh.reset)));
  if (
    sameDisclosure &&
    equal(approval.stores.toSorted(), stores) &&
    equal(approval.holders.toSorted(), fresh.holders)
  )
    return fresh;
  return yield* selectionChanged(plan, { stores, holders: fresh.holders });
});
