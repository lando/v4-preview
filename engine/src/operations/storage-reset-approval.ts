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
import { prepareProvider } from "../providers/prepared.ts";
import { appLockTarget, withAppMutationLock } from "./app-mutation-lock.ts";
import { reconcileAppDataIdentity } from "./data-identity-reconcile.ts";
import { validateRequested } from "./service-selection.ts";
import { observeStorageEngine, owningEngine } from "./storage-prune-target.ts";
import type { StorageResetProof } from "./storage-reset.ts";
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

export const requireResetEngine = Effect.fnUntraced(function* (
  provider: Parameters<typeof observeStorageEngine>[0],
  expected?: string,
) {
  const engine = yield* observeStorageEngine(provider);
  if (engine !== undefined && (expected === undefined || expected === engine.key)) return engine;
  return yield* new ProviderUnavailableError({
    providerId: provider.id,
    operation: "storage-reset",
    message: "The connected storage engine could not be verified for this reset.",
    remediation: "Restore the original engine and review the reset again.",
  });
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
      const provider = yield* prepareProvider(yield* (yield* RuntimeProviderRegistry).select(plan));
      const { key: engine } = yield* requireResetEngine(provider);
      const volumes = yield* Effect.forEach(selection.reset, ({ store }) =>
        volumeReceipt(plan, provider, store),
      );
      yield* requireResetEngine(provider, engine);
      return { engine, volumes };
    }),
  );
  return { app: plan.name, target: reconciled, ...selection, ...receipt };
});

export type ReviewedStorageReset = Pick<
  Effect.Success<ReturnType<typeof previewSelectedStorageReset>>,
  "target" | "reset" | "holders" | "startScope" | "volumes" | "engine"
>;

/** Reject a different store before preflight can reclaim its stale helpers. */
export const admitResetEngine = Effect.fnUntraced(function* ({
  plan,
  selection,
  provider,
  reviewed,
}: {
  readonly plan: AppPlanBase;
  readonly selection: StorageResetSelection;
  readonly provider: RuntimeProviderShape;
  readonly reviewed: ReviewedStorageReset | undefined;
}) {
  const engine = yield* requireResetEngine(provider);
  if (reviewed !== undefined && reviewed.engine !== engine.key)
    return yield* selectionChanged(plan, {
      stores: selection.reset.map(({ store }) => store.name).sort(),
      holders: selection.holders,
    });
  return { selection, engine };
});

/**
 * Refuses when a volume the reviewer confirmed was replaced, created, or removed while the prompt
 * was open. Runs on the locked proof, before any holder stops.
 */
export const requireReviewedVolumes = Effect.fnUntraced(function* (
  plan: AppPlanBase,
  selection: StorageResetSelection,
  {
    reviewed,
    proven,
    provider,
  }: {
    readonly reviewed: ReviewedStorageReset;
    readonly proven: StorageResetProof;
    readonly provider: RuntimeProviderShape;
  },
) {
  const unchanged =
    (yield* owningEngine(provider)) === reviewed.engine &&
    proven.length === reviewed.volumes.length &&
    proven.every(({ store, previous }) => {
      const seen = reviewed.volumes.find((volume) => volume.store === store)?.previous;
      switch (previous.kind) {
        case "absent":
          return seen?.kind === "absent";
        case "present":
          return seen?.kind === "present" && seen.generation === previous.generation;
        default:
          return previous satisfies never;
      }
    });
  if (!unchanged)
    return yield* selectionChanged(plan, {
      stores: selection.reset.map(({ store }) => store.name).sort(),
      holders: selection.holders,
    });
});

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
