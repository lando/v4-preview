/**
 * The one place a Lando volume's ownership identity is written and read.
 *
 * Two labels carry ownership, and they are not interchangeable:
 *
 * - `dev.lando.volume-owner` records the canonical app root verbatim for app
 *   storage, or the reserved logical owner for global caches. It is
 *   authoritative for ownership PROOF — the planful volume delete gate in
 *   `@lando/provider-docker`, create-race detection in `volumeCreationFact`,
 *   adoption and witness checks in `volume-observation.ts` /
 *   `native-volume-identity.ts`, and SQL recovery adoption all compare it
 *   against a root they already hold.
 * - `dev.lando.volume-selector` packs provider, app, owner key, and volume
 *   class into ONE value. It is authoritative for SELECTION — bring-down's
 *   local match and scoped volume filters. Ownership has to be complete
 *   inside a single value because the daemon ORs the values listed under one
 *   label key, so splitting ownership across keys would broaden a prune.
 *
 * The invariant: the selector's owner key is derived from the same owner the
 * proof label records, `appIdentityKey("owner", owner)` — for an app root, the
 * derivation the planner uses to stamp `AppPlanBase.identity`. Both labels are
 * emitted together by {@link volumeOwnershipLabels}, so the pair cannot drift.
 *
 * A plan that carries no `identity` is migrated here, at read time, from
 * `plan.root`: the planner assigns `root` from `identity.appRoot`, so the
 * derived key is byte-identical to the one a planned plan carries, and no
 * selector is ever written in a second format. An identity-less plan is
 * trusted to carry a canonical root, because only the planner canonicalizes.
 *
 * No legacy selector format is accepted. The owner key became part of the
 * selector in the same revision that made the planner stamp every plan with an
 * identity, so no volume can carry a selector built from a raw root; volumes
 * older than that revision carry a three-part selector that never matched
 * either form. The labels are not collapsed into one, so nothing here needs a
 * migration path for volumes an earlier build created.
 */
import {
  AbsolutePath,
  type AppPlanBase,
  PHYSICAL_VOLUME_LOCK_TIER,
  type PhysicalVolumeLockTier,
  appIdentityKey,
  planAppIdentity,
  planDataId,
} from "@lando/sdk/schema";

import { dataRootLabels } from "./data-root-labels.ts";
import { isOwnershipRoot } from "./ownership-root.ts";
import {
  type VolumeFilterMap,
  type VolumeSelectorClass,
  buildLandoVolumeFilters,
  volumeSelectorValue,
} from "./podman/volume-prune.ts";
import { volumeClassForStore, volumeClassFromLabels } from "./volume-classes.ts";

/** Canonical app root or reserved global-cache owner. */
export const VOLUME_OWNER_LABEL = "dev.lando.volume-owner";

/** Ownership-complete selection value; the only label a prune filter may select on. */
export const VOLUME_SELECTOR_LABEL = "dev.lando.volume-selector";

// Reserved logical owner, not an app directory. Endpoint locality comes from the daemon.
export const GLOBAL_CACHE_OWNER = AbsolutePath.make("/.lando/global-cache");
const GLOBAL_CACHE_APP = "@global-cache";

export const isGlobalCacheStore = (store: Pick<AppPlanBase["stores"][number], "scope" | "kind">) =>
  store.scope === "global" && store.kind === "cache";

export const ownedVolumeLockTier = (appId: string, shared: boolean): PhysicalVolumeLockTier | undefined =>
  shared
    ? PHYSICAL_VOLUME_LOCK_TIER.cache
    : appId === "global"
      ? PHYSICAL_VOLUME_LOCK_TIER.globalApp
      : undefined;

export const sharedCacheOwnershipLabels = (providerId: string) => ({
  [VOLUME_OWNER_LABEL]: GLOBAL_CACHE_OWNER,
  [VOLUME_SELECTOR_LABEL]: volumeSelectorValue({
    providerId,
    appId: GLOBAL_CACHE_APP,
    ownerKey: appIdentityKey("owner", GLOBAL_CACHE_OWNER),
    volumeClass: "cache",
    scope: "global",
  }),
});

/**
 * A global cache Lando owns as a class on this provider. Caches created before class ownership
 * carry their first app's coherent ownership pair instead; volume labels are immutable, so that
 * persisted form is still Lando's shared cache and stays purgeable.
 */
export const hasSharedCacheOwnership = (
  labels: Readonly<Record<string, string>>,
  providerId: string,
): boolean => {
  if (
    labels["dev.lando.scope"] !== "global" ||
    labels["dev.lando.storage-kind"] !== "cache" ||
    !labels["dev.lando.store"] ||
    !labels["dev.lando.volume-instance"]
  )
    return false;
  if (Object.entries(sharedCacheOwnershipLabels(providerId)).every(([key, value]) => labels[key] === value))
    return true;
  const root = labels[VOLUME_OWNER_LABEL];
  const app = labels["dev.lando.app"];
  return (
    root !== undefined &&
    isOwnershipRoot(root) &&
    app !== undefined &&
    app.length > 0 &&
    (labels["dev.lando.provider"] === undefined || labels["dev.lando.provider"] === providerId) &&
    labels[VOLUME_SELECTOR_LABEL] ===
      volumeSelectorValue({
        providerId,
        appId: app,
        ownerKey: appIdentityKey("owner", root),
        volumeClass: "cache",
      })
  );
};

/** Diagnostic only. Docker records the provider in the selector without a separate provider label. */
export const sharedCacheCreator = (labels: Readonly<Record<string, string>>): string | undefined => {
  const provider = labels["dev.lando.provider"] ?? labels[VOLUME_SELECTOR_LABEL]?.split(":", 1)[0];
  return provider &&
    /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(provider) &&
    hasSharedCacheOwnership(labels, provider)
    ? provider
    : undefined;
};

export const coherentVolumeOwnership = (
  labels: Readonly<Record<string, string>>,
  providerId: string,
): boolean => {
  const root = labels[VOLUME_OWNER_LABEL];
  const app = labels["dev.lando.app"];
  const scope = labels["dev.lando.scope"];
  const kind = labels["dev.lando.storage-kind"];
  if (scope === "global" && kind === "cache") return hasSharedCacheOwnership(labels, providerId);
  if (
    !root ||
    !isOwnershipRoot(root) ||
    !app ||
    !labels["dev.lando.store"] ||
    !labels["dev.lando.volume-instance"]
  )
    return false;
  if (scope !== "app" && scope !== "service" && scope !== "global") return false;
  if (kind !== undefined && kind !== "cache") return false;
  if (labels["dev.lando.provider"] !== undefined && labels["dev.lando.provider"] !== providerId) return false;
  if (labels["dev.lando.app-root"] !== undefined && labels["dev.lando.app-root"] !== root) return false;
  if (labels["dev.lando.owner"] !== undefined && labels["dev.lando.owner"] !== appIdentityKey("owner", root))
    return false;
  if (labels["com.lando.app"] !== undefined && labels["com.lando.app"] !== app) return false;
  return (
    labels[VOLUME_SELECTOR_LABEL] ===
    volumeSelectorValue({
      providerId,
      appId: app,
      ownerKey: appIdentityKey("owner", root),
      volumeClass: volumeClassFromLabels(labels),
    })
  );
};

/** The ownership label pair for one store; neither label is ever written without the other. */
export const volumeOwnershipLabels = (
  plan: Pick<AppPlanBase, "id" | "provider" | "root" | "identity">,
  store: AppPlanBase["stores"][number],
): Readonly<Record<string, string>> => {
  if (isGlobalCacheStore(store)) return sharedCacheOwnershipLabels(plan.provider);
  const ownership = planAppIdentity(plan);
  return {
    [VOLUME_OWNER_LABEL]: ownership.appRoot,
    ...dataRootLabels(ownership.dataRoot),
    [VOLUME_SELECTOR_LABEL]: volumeSelectorValue({
      providerId: plan.provider,
      appId: planDataId(plan),
      ownerKey: ownership.ownerKey,
      volumeClass: volumeClassForStore(store),
    }),
  };
};

/** The selector filters that read back exactly what {@link volumeOwnershipLabels} wrote. */
export const planVolumeFilters = (
  plan: AppPlanBase,
  volumeClasses: ReadonlyArray<VolumeSelectorClass>,
): VolumeFilterMap =>
  buildLandoVolumeFilters(planDataId(plan), {
    providerId: plan.provider,
    ownerKey: planAppIdentity(plan).ownerKey,
    volumeClasses,
  });
