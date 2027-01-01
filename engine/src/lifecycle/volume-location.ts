import { sep } from "node:path";
import { APP_LABEL, VOLUME_INSTANCE_LABEL, VOLUME_OWNER_LABEL } from "@lando/container-runtime/labels";
import {
  type AdoptionReceipt,
  adoptionReceiptsFromSummary,
  dataRootRefusal,
  decideDataRootOwnership,
} from "@lando/container-runtime/native-ownership";
import { ownedVolumeLockTier } from "@lando/container-runtime/volume-ownership";
import { makeLandoPaths } from "@lando/paths";
import { shellArg } from "@lando/paths/shell-quote";
import { mapFailures } from "@lando/sdk/command-result";
import { VolumeOperationError } from "@lando/sdk/errors";
import type { AppPlanBase, DataStorePlan, VolumeIdentity, VolumeLocator, VolumeRef } from "@lando/sdk/schema";
import {
  LANDO_DATA_ROOT_LABEL,
  type PhysicalVolumeLockTier,
  planAppIdentity,
  planDataId,
} from "@lando/sdk/schema";
import { type ProviderError, RuntimeProviderRegistry, type RuntimeProviderShape } from "@lando/sdk/services";
import { Effect, Option } from "effect";
import { scratchIdForInstanceRoot } from "../scratch-app/identity.ts";

// Locating a plan's volumes and proving they did not change while their locks were held.

export type LocatedPlanVolume = {
  readonly ref: VolumeRef;
  readonly store: DataStorePlan;
  readonly locator: VolumeLocator;
  readonly tier?: PhysicalVolumeLockTier;
};

export const isGlobalCache = (store: Pick<DataStorePlan, "scope" | "kind">): boolean =>
  store.scope === "global" && store.kind === "cache";

/**
 * The global app's stores rank above every user app's volumes. Plugins can name them explicitly,
 * so their owner, not their name, decides the tier. A user start
 * already holds its own keys when it starts global services, and nothing takes a global-app key
 * and then a user key, so this order cannot invert.
 */
export const volumeLockTierFor = (
  plan: Pick<AppPlanBase, "id">,
  store: Pick<DataStorePlan, "scope" | "kind">,
): PhysicalVolumeLockTier | undefined => ownedVolumeLockTier(plan.id, isGlobalCache(store));

type VolumeLocation = Pick<VolumeLocator, "coordinationKey" | "nativeName">;

export const sameVolumeLocation = (left: VolumeLocation, right: VolumeLocation): boolean =>
  left.coordinationKey === right.coordinationKey && left.nativeName === right.nativeName;

export const sameVolumeIdentity = (
  left: VolumeIdentity | undefined,
  right: VolumeIdentity | undefined,
): boolean =>
  left === undefined
    ? right === undefined
    : right !== undefined &&
      sameVolumeLocation(left, right) &&
      left.generation === right.generation &&
      left.ownerRoot === right.ownerRoot &&
      left.origin === right.origin;

const outsideCause =
  "This command did not do that. Look for what did, such as a host event step or a `podman volume` or `docker volume` command.";

/** Refuses a volume that something other than this operation changed, saying what happened to it. */
export const volumeChanged = (
  providerId: string,
  expected: LocatedPlanVolume,
  current: VolumeLocator,
): VolumeOperationError => {
  const { locator, store } = expected;
  const volume = `Volume ${locator.nativeName}`;
  const refuse = (message: string, remediation: string) =>
    new VolumeOperationError({
      providerId,
      operation: "coordinateVolume",
      store: store.name,
      message: `${volume} ${message}`,
      remediation: `${outsideCause} ${remediation}`,
    });
  if (!sameVolumeLocation(current, locator))
    return refuse(
      "is now on a different container engine, or has a different name there, than when this command started.",
      "Check which engine your container tools and Lando use, then run the command again.",
    );
  if (current.presence === "absent")
    return refuse(
      "was removed while this command was running.",
      "Then run the command again. Lando creates the volume again, empty, so restore its data if you need it.",
    );
  if (locator.identity === undefined && locator.presence !== "present")
    return refuse(
      "did not exist when this command started, and something else created it before Lando could.",
      "Remove that volume if nothing needs it, then run the command again.",
    );
  return refuse(
    "was removed and created again while this command was running.",
    "Check that the volume now holds the data you expect, then run the command again.",
  );
};

export const uniqueByCoordinationKey = (
  volumes: ReadonlyArray<LocatedPlanVolume>,
): ReadonlyArray<LocatedPlanVolume> => {
  const unique = new Map<string, LocatedPlanVolume>();
  for (const volume of volumes) {
    if (!unique.has(volume.locator.coordinationKey)) unique.set(volume.locator.coordinationKey, volume);
  }
  return [...unique.values()].sort((left, right) =>
    left.locator.coordinationKey < right.locator.coordinationKey
      ? -1
      : left.locator.coordinationKey > right.locator.coordinationKey
        ? 1
        : 0,
  );
};

export const keySetOf = (volumes: ReadonlyArray<LocatedPlanVolume>): ReadonlyArray<string> =>
  [...new Set(volumes.map((volume) => volume.locator.coordinationKey))].sort();

export const sameKeySet = (left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean => {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) if (left[index] !== right[index]) return false;
  return true;
};

/** Who a refused volume's labels name, for an activation that explains the refusal. */
export interface VolumeOwner {
  /** The plan the volume was refused for. */
  readonly refusedRoot: string;
  readonly nativeName: string;
  /** The data id the volume was created under. */
  readonly dataId: string;
  readonly root: string;
  /** Set only when it differs from the refused plan's data root. */
  readonly dataRoot?: string;
}

/**
 * A volume refused because its labels name another app. Stop, destroy, and ephemeral steps report it
 * as the `VolumeOperationError` it is; the owner stays private so their output does not change.
 */
export class ForeignVolumeError extends VolumeOperationError {
  readonly #owner: VolumeOwner;
  constructor(props: ConstructorParameters<typeof VolumeOperationError>[0], owner: VolumeOwner) {
    super(props);
    this.#owner = owner;
  }
  get owner(): VolumeOwner {
    return this.#owner;
  }
}

const volumeOwnerOf = (plan: AppPlanBase, locator: VolumeLocator): VolumeOwner | undefined => {
  if (locator.presence === "absent") return undefined;
  const refusedRoot = planAppIdentity(plan).appRoot;
  const dataId = locator.labels?.[APP_LABEL];
  const root = locator.identity?.ownerRoot ?? locator.labels?.[VOLUME_OWNER_LABEL];
  const dataRoot = locator.labels?.[LANDO_DATA_ROOT_LABEL];
  const otherDataRoot = dataRoot !== undefined && dataRoot !== plan.identity?.dataRoot;
  if (dataId === undefined || root === undefined || (root === refusedRoot && !otherDataRoot))
    return undefined;
  return {
    refusedRoot,
    nativeName: locator.nativeName,
    dataId,
    root,
    ...(otherDataRoot ? { dataRoot } : {}),
  };
};

const ownerRootMismatch = (
  plan: AppPlanBase,
  providerId: string,
  store: DataStorePlan,
  evidence: { readonly locator: VolumeLocator; readonly receipts: readonly AdoptionReceipt[] },
): VolumeOperationError | undefined => {
  const { locator, receipts } = evidence;
  const expected = plan.identity?.dataRoot;
  const labels = locator.presence === "absent" ? undefined : locator.labels;
  const resource = {
    kind: "volume",
    nativeName: locator.nativeName,
    labels,
    volumeInstance: labels?.[VOLUME_INSTANCE_LABEL],
  } as const;
  const owner = volumeOwnerOf(plan, locator);
  const refusal = (text: { readonly message: string; readonly remediation: string }) => {
    const props = { providerId, operation: "coordinateVolume", store: store.name, ...text };
    return owner === undefined ? new VolumeOperationError(props) : new ForeignVolumeError(props, owner);
  };
  if (
    !isGlobalCache(store) &&
    locator.presence === "present" &&
    (expected === undefined
      ? locator.labels?.[LANDO_DATA_ROOT_LABEL] !== undefined
      : decideDataRootOwnership(resource, { dataRoot: expected, receipts }) !== "owned")
  )
    return refusal(dataRootRefusal(resource));
  const self = planAppIdentity(plan).appRoot;
  if (locator.identity === undefined || isGlobalCache(store) || locator.identity.ownerRoot === self) {
    return undefined;
  }
  const volume = `Volume ${locator.nativeName}${locator.nativeName === store.name ? "" : ` (store ${store.name})`}`;
  const ownerRoot = locator.identity.ownerRoot;
  const scratchDir = expected === undefined ? undefined : dataRootScratchDir(expected);
  const ownerScratch = scratchDir === undefined ? undefined : scratchIdForInstanceRoot(scratchDir, ownerRoot);
  const selfScratch = scratchDir === undefined ? undefined : scratchIdForInstanceRoot(scratchDir, self);
  const selfLabel = selfScratch === undefined ? self : `scratch app ${selfScratch}`;
  if (ownerScratch !== undefined)
    return new VolumeOperationError({
      providerId,
      operation: "coordinateVolume",
      store: store.name,
      message: `${volume} belongs to scratch app ${ownerScratch}, not ${selfLabel}.`,
      remediation: `Run lando scratch:destroy ${shellArg(ownerScratch)} to remove that scratch app and its volumes (lando scratch:gc --prune if lando scratch:list no longer shows it), or give this app a different name: or this service a different explicit store:.`,
    });
  return refusal({
    message: `${volume} belongs to the app at ${ownerRoot}, not ${selfLabel}.`,
    remediation: `If that folder still exists, give this app a different name: or this service a different explicit store:. An app keeps the data name it first started with after a rename, so renaming the other app does not free its volumes. If it is gone, run lando destroy --root ${shellArg(ownerRoot)} --volumes to delete its leftovers (this deletes that data), or move the app back there. lando doctor lists app folders that no longer exist.`,
  });
};

/** The scratch directory of a canonical data root, as a plan's identity records it. */
const dataRootScratchDir = (dataRoot: string): string =>
  makeLandoPaths({
    userDataRoot: dataRoot,
    platform: sep === "\\" ? "win32" : "linux",
    sources: { user: false, env: false },
  }).scratchDir;

/**
 * Adoption receipts that can stand in for a missing data-root label on a located plan volume. Only
 * a present, non-cache volume without the label needs them; every other location is its own proof.
 */
export const planAdoptionReceipts = Effect.fnUntraced(function* (
  plan: AppPlanBase,
  store: Pick<DataStorePlan, "name" | "scope" | "kind">,
  locator: VolumeLocator,
  provider: Pick<RuntimeProviderShape, "id" | "engineIdentity" | "readEngineIdentity">,
) {
  if (
    locator.presence !== "present" ||
    locator.labels?.[LANDO_DATA_ROOT_LABEL] !== undefined ||
    plan.identity?.dataRoot === undefined ||
    isGlobalCache(store)
  )
    return [];
  const registry = yield* Effect.serviceOption(RuntimeProviderRegistry);
  if (Option.isNone(registry) || registry.value.resourceOwnership === undefined) return [];
  const ownership = yield* registry.value.resourceOwnership(plan.provider, plan.root).pipe(
    mapFailures(
      (cause) =>
        new VolumeOperationError({
          providerId: provider.id,
          operation: "coordinateVolume",
          store: store.name,
          message: cause.message,
          remediation: cause.remediation,
        }),
    ),
  );
  return yield* adoptionReceiptsFromSummary(ownership, provider);
});

const refuseForeignVolume = Effect.fnUntraced(function* (
  plan: AppPlanBase,
  provider: Pick<RuntimeProviderShape, "id" | "engineIdentity" | "readEngineIdentity">,
  store: DataStorePlan,
  locator: VolumeLocator,
) {
  const receipts = yield* planAdoptionReceipts(plan, store, locator, provider);
  const mismatch = ownerRootMismatch(plan, provider.id, store, { locator, receipts });
  if (mismatch !== undefined) return yield* mismatch;
});

const locatePlanVolumes = (
  plan: AppPlanBase,
  provider: Pick<RuntimeProviderShape, "id" | "locateVolume" | "engineIdentity" | "readEngineIdentity">,
  includeCaches: boolean,
  ownershipTolerantStores: ReadonlySet<string>,
): Effect.Effect<ReadonlyArray<LocatedPlanVolume>, ProviderError> =>
  Effect.forEach(
    plan.stores.filter((store) => includeCaches || !isGlobalCache(store)),
    (store) => {
      const ref: VolumeRef = { app: planDataId(plan), store: store.name, scope: store.scope };
      return provider.locateVolume(ref).pipe(
        Effect.flatMap(
          Effect.fnUntraced(function* (locator) {
            // The caller's own proof refuses a mismatched volume with a store-specific error, so
            // coordination binds it instead of failing first with a generic one.
            if (!ownershipTolerantStores.has(store.name))
              yield* refuseForeignVolume(plan, provider, store, locator);
            const tier = volumeLockTierFor(plan, store);
            return { ref, store, locator, ...(tier === undefined ? {} : { tier }) };
          }),
        ),
      );
    },
  );

/**
 * Locate every plan's volumes with that plan's own refs. Callers pass the desired plan plus the
 * applied plan a halt will also touch, so the two plans are never merged into a manufactured
 * AppPlanBase whose data identity could differ.
 */
export const locateCoordinatedVolumes = (
  input: {
    readonly plan: AppPlanBase;
    readonly additionalPlans?: ReadonlyArray<AppPlanBase>;
    readonly cachePolicy?: "apply" | "purge" | undefined;
    /** Stores whose ownership mismatch the caller's own proof refuses after coordination. */
    readonly ownershipTolerantStores?: ReadonlySet<string> | undefined;
  },
  provider: Pick<RuntimeProviderShape, "id" | "locateVolume" | "engineIdentity" | "readEngineIdentity">,
): Effect.Effect<ReadonlyArray<LocatedPlanVolume>, ProviderError> =>
  Effect.forEach([input.plan, ...(input.additionalPlans ?? [])], (plan) =>
    locatePlanVolumes(
      plan,
      provider,
      input.cachePolicy !== undefined,
      input.ownershipTolerantStores ?? new Set(),
    ),
  ).pipe(Effect.map((volumes) => volumes.flat()));

/**
 * Refuses the volumes a launch refuses, from what the engine lists about them. A launch can also run a
 * container to read an unlabeled volume's owner, or first adopt a volume from before Lando recorded
 * data roots; `unjudged` names the volumes that leaves open.
 */
export const judgeVolumeOwners = Effect.fnUntraced(function* (
  plans: ReadonlyArray<AppPlanBase>,
  provider: Pick<RuntimeProviderShape, "id" | "locateVolume" | "engineIdentity" | "readEngineIdentity">,
  /** The app's record names no data root, so a launch adopts its volumes first. */
  adopts: boolean,
) {
  const unjudged = new Set<string>();
  const located = new Map<string, VolumeLocator>();
  for (const plan of plans) {
    for (const store of plan.stores) {
      if (isGlobalCache(store)) continue;
      const locator =
        located.get(store.name) ??
        (yield* provider.locateVolume(
          { app: planDataId(plan), store: store.name, scope: store.scope },
          { metadataOnly: true },
        ));
      located.set(store.name, locator);
      if (locator.presence === "absent") continue;
      const owner = locator.identity?.ownerRoot;
      if (
        adopts &&
        plan.identity?.dataRoot !== undefined &&
        locator.labels?.[LANDO_DATA_ROOT_LABEL] === undefined &&
        (owner === undefined || owner === planAppIdentity(plan).appRoot)
      ) {
        unjudged.add(store.name);
        continue;
      }
      yield* refuseForeignVolume(plan, provider, store, locator);
      if (owner === undefined) unjudged.add(store.name);
    }
  }
  return { located, unjudged: [...unjudged] };
});

export const verifyLocatedVolumes = (
  expected: ReadonlyArray<LocatedPlanVolume>,
  provider: Pick<RuntimeProviderShape, "id" | "locateVolume">,
  allowedAbsent?: (volume: LocatedPlanVolume) => boolean,
): Effect.Effect<void, ProviderError> =>
  Effect.forEach(
    expected,
    (volume) =>
      provider
        .locateVolume(volume.ref)
        .pipe(
          Effect.flatMap((current) =>
            sameVolumeLocation(current, volume.locator) &&
            (sameVolumeIdentity(current.identity, volume.locator.identity) ||
              (current.presence === "absent" && allowedAbsent?.(volume) === true))
              ? Effect.void
              : Effect.fail(volumeChanged(provider.id, volume, current)),
          ),
        ),
    { discard: true },
  );
