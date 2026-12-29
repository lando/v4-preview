import { SCRATCH_LABEL } from "@lando/container-runtime/labels";
import {
  isGlobalScopedVolume,
  teardownVolumeClasses,
  volumeClassForStore,
  volumeClassFromLabels,
} from "@lando/container-runtime/volume-classes";
import { findAppRoot } from "@lando/landofile/discovery";
import { discoveryCwd } from "@lando/landofile/operation-discovery";
import type { DestroyAppOptions } from "@lando/sdk/app";
import { AppResolveError } from "@lando/sdk/errors";
import { type AbsolutePath, type DestroyPreview, planAppIdentity } from "@lando/sdk/schema";
import { Effect } from "effect";
import { resolveAppIdentity } from "../planner/app-identity.ts";
import { matchesAppPlanIdentity } from "../providers/app-plan-identity.ts";
import { missingDestroyRoots, requireDestroyLeftovers } from "./destroy-resolution.ts";
import { previewSnapshotCatalogs } from "./destroy-snapshots.ts";
import {
  type HostInventory,
  deduplicateObservedServices,
  observeHostInventory,
  serviceEffectiveProviderId,
  volumeEffectiveProviderId,
} from "./host-inventory.ts";

export type DestroyPlan = Pick<DestroyPreview, "target" | "providerId" | "actions">;
type ProviderInventory = DestroyPreview["inventory"]["providers"][number];
type DeferredCheck = DestroyPreview["deferredChecks"][number];

/** Confirmation needs no inventory. Describe scope, never the presence of a resource. */
export const planDestroy = (target: DestroyPlan["target"], options: DestroyAppOptions): DestroyPlan => {
  const volumes = teardownVolumeClasses(options);
  const data = volumes.includes("data") ? "remove" : "keep";
  const caches = volumes.includes("cache") ? "remove-unused" : "keep";
  const recovery = options.purgeSnapshots === true ? "remove" : "keep";
  return {
    target,
    ...(options.providerId === undefined ? {} : { providerId: options.providerId }),
    actions: {
      containers: "remove",
      networks: "remove",
      routes: "withdraw",
      dataVolumes: data,
      snapshots: recovery,
      checkpoints: recovery,
      cacheVolumes: caches,
      builtImages: caches,
      ...(target.kind === "missing" ? { retainedFileSyncCopies: data } : {}),
      snapshotScope: "all-providers",
    },
  };
};

const providerInventory = (host: HostInventory, roots: readonly AbsolutePath[]) => {
  const services = deduplicateObservedServices(host.snapshots, host.appliedPlans);
  let hasResources = false;
  const providers = host.providerIds.map((providerId): ProviderInventory => {
    const known =
      host.dataRoot !== undefined &&
      !host.appliedStateErrors.some((issue) => issue.providerId === providerId) &&
      !host.newerVersionIssues.some((issue) => issue.providerId === providerId);
    const plans = host.appliedPlans.filter(
      (plan) =>
        plan.provider === providerId &&
        plan.id !== "global" &&
        roots.includes(planAppIdentity(plan).appRoot) &&
        matchesAppPlanIdentity(plan, { kind: "user", id: plan.id }),
    );
    hasResources ||= plans.length > 0;
    const recorded = plans.map((plan) => ({
      app: plan.name,
      services: Object.keys(plan.services).sort(),
      routes: plan.routes.map((route) => `${route.hostname}${route.pathPrefix ?? ""}`).sort(),
      dataStores: plan.stores
        .filter((store) => volumeClassForStore(store) === "data" && store.scope !== "global")
        .map((store) => store.name)
        .sort(),
      cacheStores: plan.stores
        .filter((store) => volumeClassForStore(store) === "cache")
        .map((store) => store.name)
        .sort(),
    }));
    const row: Pick<ProviderInventory, "providerId" | "recorded"> = {
      providerId,
      recorded: known ? recorded : "unknown",
    };
    if (!host.confirmedProviderIds.includes(providerId))
      return { ...row, runtime: { state: host.idleProviderIds.includes(providerId) ? "idle" : "unknown" } };
    const owned = services.filter(
      (service) =>
        service.appRoot !== undefined &&
        roots.includes(service.appRoot) &&
        service.app !== "global" &&
        service.labels?.[SCRATCH_LABEL] !== "TRUE" &&
        serviceEffectiveProviderId(service, host.appliedPlans) === providerId &&
        service.status !== "absent",
    );
    hasResources ||= owned.length > 0;
    if (owned.some((service) => service.containerId === undefined && service.status === "unknown"))
      return { ...row, runtime: { state: "unknown" } };
    const volumes = { data: new Set<string>(), cache: new Set<string>() };
    for (const snapshot of host.snapshots) {
      for (const volume of snapshot.volumes) {
        if (
          volumeEffectiveProviderId(volume, snapshot.providerId) !== providerId ||
          volume.identity === undefined ||
          !roots.includes(volume.identity.ownerRoot) ||
          volume.ref.app === "global" ||
          isGlobalScopedVolume(volume.labels) ||
          volume.labels?.[SCRATCH_LABEL] === "TRUE"
        )
          continue;
        hasResources = true;
        volumes[volumeClassFromLabels(volume.labels)].add(volume.identity.nativeName);
      }
    }
    return {
      ...row,
      runtime: {
        state: "observed",
        containers: owned.map((service) => service.service).sort(),
        dataVolumes: [...volumes.data].sort(),
        appCacheVolumes: [...volumes.cache].sort(),
      },
    };
  });
  return { providers, hasResources };
};

const previewRoots = Effect.fnUntraced(function* ({ target, providerId }: DestroyPlan) {
  switch (target.kind) {
    case "missing":
      return { ...(yield* missingDestroyRoots(target.path)), needsEvidence: false };
    case "worktree":
      return { canonical: target.path, candidates: [target.path], needsEvidence: false };
    case "app": {
      const discovered = yield* findAppRoot();
      const { appRoot } = yield* resolveAppIdentity(discovered ?? (yield* discoveryCwd()));
      // An explicitly scoped destroy can return unchanged without a Landofile or any holdings.
      const needsEvidence = discovered === undefined && providerId === undefined;
      return { canonical: appRoot, candidates: [appRoot], needsEvidence };
    }
    default:
      return target satisfies never;
  }
});

/** Read only: no owner preparation, mutation locks, desired-plan evaluation, or lifecycle steps. */
export const previewDestroy = Effect.fn("AppOperation.previewDestroy")(function* (
  plan: DestroyPlan,
  observed?: HostInventory,
) {
  const { canonical, candidates, needsEvidence } = yield* previewRoots(plan);
  const host =
    observed ??
    (yield* observeHostInventory({
      retryCommand: "lando destroy --dry-run",
      ...(plan.providerId === undefined ? {} : { providerId: plan.providerId }),
    }));
  if (host.providerIds.length === 0)
    return yield* new AppResolveError({
      reason: "not-found",
      detail: "provider-evidence",
      message: "No installed provider could be selected for the destroy preview.",
      remediation: "Check the provider selection and run `lando doctor` before retrying.",
    });
  const purge = plan.actions.snapshots === "remove";
  const { snapshots, checkpoints } = yield* previewSnapshotCatalogs(candidates, purge);
  const { providers, hasResources } = providerInventory(host, candidates);
  const inventory = { providers, snapshots, checkpoints };
  const hasPurgeTarget = purge && [snapshots, checkpoints].some((count) => count !== "unknown" && count > 0);
  if (needsEvidence && !hasResources && !hasPurgeTarget)
    yield* requireDestroyLeftovers(canonical, host, purge);
  const deferredChecks: DeferredCheck[] = ["ownership", "in-use", "file-sync", "lifecycle-hooks"];
  if (plan.actions.cacheVolumes === "remove-unused") deferredChecks.push("shared-caches-and-images");
  if (plan.target.kind === "worktree" && plan.target.checkout !== "keep") deferredChecks.push("git-recheck");
  return { ...plan, dryRun: true, root: canonical, inventory, deferredChecks } satisfies DestroyPreview;
});
