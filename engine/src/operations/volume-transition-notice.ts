import { posix } from "node:path";
import {
  type AppPlanBase,
  BUILD_PREPARE_EXTENSION_KEY,
  BUILD_PREPARE_JOB_EXTENSION_KEY,
  BuildPrepareJob,
  BuildPrepareStamp,
  type DataStorePlan,
  type MountOrigin,
  type ServiceHomePlan,
  type ServicePlan,
  canonicalMountEntry,
  effectiveExcludes,
  serviceAppMount,
} from "@lando/sdk/schema";
import { doubleQuoteYamlScalar } from "@lando/sdk/yaml";
import { Context, Effect, Schema } from "effect";
import { isDependencyEnvironmentStore } from "../planner/dependency-environments.ts";
import { serviceFeatureBuildSteps } from "../planner/extensions.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";

const VolumeTransitionNotices = Context.Reference<Set<string> | undefined>(
  "@lando/engine/VolumeTransitionNotices",
  {
    defaultValue: () => undefined,
  },
);

export const withVolumeTransitionNotices = Effect.fnUntraced(function* <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.fn.Return<A, E, R> {
  const notices = yield* VolumeTransitionNotices;
  return yield* notices === undefined
    ? Effect.provideService(effect, VolumeTransitionNotices, new Set<string>())
    : effect;
});

const unknownReason = (
  service: ServicePlan,
  home: Extract<ServiceHomePlan, { state: "unknown" }>,
): string => {
  switch (home.reason) {
    case "custom-image":
      return "the service uses a custom image";
    case "no-identity":
      return `${service.type} doesn't declare image users`;
    case "undeclared-user":
      return `${service.type} doesn't know where ${home.user ?? "the planned user"}'s home is`;
    default: {
      const unreachable: never = home.reason;
      return unreachable;
    }
  }
};

const dataVolumes = (service: ServicePlan, stores: ReadonlyMap<string, DataStorePlan>) => {
  const volumes = new Map<
    string,
    { readonly store: string; readonly target: string; readonly origin?: MountOrigin }
  >();
  for (const mount of service.mounts) {
    if (mount.type !== "volume") continue;
    const store = stores.get(mount.store);
    if (store?.kind === "cache" || store?.scope === "global") continue;
    switch (mount.origin) {
      case "service":
        volumes.set(mount.target, mount);
        break;
      case "authored":
      case undefined:
        if (store?.kind === "data") volumes.set(mount.target, mount);
        break;
      case "derived":
      case "integration":
        break;
      default: {
        const unreachable: never = mount.origin;
        return unreachable;
      }
    }
  }
  const home = service.home;
  if (home?.state === "persisted") {
    const store = stores.get(home.store);
    if (store?.kind !== "cache" && store?.scope !== "global") volumes.set(home.target, home);
  }
  return volumes;
};

const below = (target: string, parent: string): boolean =>
  target !== parent && target.startsWith(`${parent.replace(/\/+$/u, "")}/`);

export const publishVolumeTransitionNotices = Effect.fn("AppOperation.volumeTransitionNotices")(function* (
  applied: AppPlanBase | undefined,
  desired: AppPlanBase,
  discardedStores?: ReadonlySet<string>,
) {
  if (applied === undefined) return;
  const notices = yield* VolumeTransitionNotices;
  const appliedStores = new Map(applied.stores.map((store) => [store.name, store]));
  const desiredStores = new Map(desired.stores.map((store) => [store.name, store]));
  for (const service of Object.values(desired.services)) {
    const previous = applied.services[service.name];
    if (previous === undefined) continue;
    // A prepare job mounts what its service mounts; the service's own notice covers both.
    if (Schema.is(BuildPrepareJob)(service.extensions[BUILD_PREPARE_JOB_EXTENSION_KEY])) continue;
    const claimNotice = (target: string): boolean => {
      const key = `${desired.root}\0${service.name}\0${target}`;
      if (notices?.has(key)) return false;
      notices?.add(key);
      return true;
    };
    const desiredVolumes = dataVolumes(service, desiredStores);
    for (const old of dataVolumes(previous, appliedStores).values()) {
      if (discardedStores?.has(old.store)) continue;
      const managed = isDependencyEnvironmentStore(applied, previous, old);
      const next = desiredVolumes.get(old.target);
      const replacement =
        managed && next !== undefined && isDependencyEnvironmentStore(desired, service, next);
      let message: string;
      if (managed && !replacement) {
        message = `Service ${service.name} will no longer use its managed dependency environment at ${old.target} (${old.store}).`;
      } else if (
        previous.home?.state === "persisted" &&
        previous.home.target === old.target &&
        previous.home.store === old.store
      ) {
        const home = service.home;
        if (home === undefined) continue;
        switch (home.state) {
          case "unknown":
            message = `Service ${service.name} will no longer keep its home at ${old.target}: ${unknownReason(service, home)}.`;
            break;
          case "persisted":
            if (home.store === old.store && home.target === old.target) continue;
            message = `Service ${service.name} will use home volume ${home.store} at ${home.target} (previously ${old.store} at ${old.target}).`;
            break;
          case "disabled":
          case "authored":
            continue;
          default: {
            const unreachable: never = home;
            return unreachable;
          }
        }
      } else {
        if (next?.store === old.store) continue;
        message =
          next === undefined
            ? `Service ${service.name} will no longer mount volume ${old.store} at ${old.target}.`
            : `Service ${service.name} will use volume ${next.store} at ${next.target} (previously ${old.store} at ${old.target}).`;
      }
      if (!claimNotice(old.target)) continue;
      const storage = `storage: [{ store: ${doubleQuoteYamlScalar(old.store)}, target: ${doubleQuoteYamlScalar(old.target)} }]`;
      const sameType =
        previous.serviceTypeId !== undefined &&
        service.serviceTypeId !== undefined &&
        previous.serviceTypeId === service.serviceTypeId;
      const compatibility =
        managed || sameType
          ? undefined
          : previous.serviceTypeId === undefined || service.serviceTypeId === undefined
            ? "Service-type compatibility is unverified because a recorded declaration identity is missing."
            : `The service type changed from ${previous.serviceTypeId} to ${service.serviceTypeId}.`;
      const remediation = managed
        ? replacement
          ? "Lando prepares a fresh dependency environment; do not reattach the previous store."
          : undefined
        : sameType
          ? `To mount it at its previous location, set ${storage} under services.${service.name} in your Landofile.`
          : "Export the data from the old service first, then import it using the new service's supported tools.";
      yield* publishCommandWarnings([
        {
          code: "LANDO_DATA_VOLUME_NOT_CARRIED",
          message: `${message}\nLando leaves ${old.store} untouched. If your Landofile no longer declares it, lando storage:list shows it and lando storage:prune deletes it once nothing mounts it.${compatibility === undefined ? "" : ` ${compatibility}`}`,
          ...(remediation === undefined ? {} : { remediation }),
          context: { service: String(service.name), target: old.target, store: old.store },
        },
      ]);
    }

    const oldAppMount = serviceAppMount(previous);
    if (oldAppMount === undefined) continue;
    const newAppMount = serviceAppMount(service);
    const excludes = new Set(newAppMount === undefined ? [] : effectiveExcludes(newAppMount));
    for (const old of previous.mounts) {
      if (old.type !== "volume" || old.origin !== "derived") continue;
      if (discardedStores?.has(old.store)) continue;
      if (previous.home?.state === "persisted" && previous.home.target === old.target) continue;
      if (!below(old.target, oldAppMount.target)) continue;
      const next = desiredVolumes.get(old.target);
      if (next !== undefined) {
        if (next.origin !== "authored" || next.store === old.store) continue;
        // A nested bind can have its own shadows. Only the applied app bind's excludes count.
        const path = posix.relative(oldAppMount.target, old.target);
        if (!effectiveExcludes(oldAppMount).some((entry) => canonicalMountEntry(entry) === path)) continue;
      } else {
        if (newAppMount === undefined || !below(old.target, newAppMount.target)) continue;
        if (excludes.has(posix.relative(newAppMount.target, old.target))) continue;
        const shadowed = service.mounts.some(
          (mount) =>
            mount.target === old.target ||
            (below(mount.target, newAppMount.target) && below(old.target, mount.target)),
        );
        if (shadowed) continue;
      }
      if (!claimNotice(old.target)) continue;
      // App steps and a prepare job both run again on the replacement container; an advisory
      // step (the local CA install) reinstalls nothing the old volume held.
      const rerunsSetup =
        serviceFeatureBuildSteps(service.extensions).some(
          (step) => step.phase === "app" && step.advisory === undefined,
        ) || Schema.is(BuildPrepareStamp)(service.extensions[BUILD_PREPARE_EXTENSION_KEY]);
      yield* publishCommandWarnings([
        {
          code: next === undefined ? "LANDO_VOLUME_REPLACED_BY_APP_MOUNT" : "LANDO_DATA_VOLUME_NOT_CARRIED",
          message:
            next === undefined
              ? `Service ${service.name} will see app-mount contents at ${old.target} instead of volume ${old.store}.\nLando left ${old.store} untouched and did not copy its contents to the host.`
              : `Service ${service.name} will use volume ${next.store} at ${old.target} instead of volume ${old.store}.\nLando left ${old.store} untouched and did not copy its contents to ${next.store}.`,
          ...(rerunsSetup
            ? {}
            : { remediation: "Rerun the dependency install or other setup the service needs there." }),
          context: { service: String(service.name), target: old.target, store: old.store },
        },
      ]);
    }
  }
});

export const publishPlacementVolumeTransitionNotices = Effect.fn(
  "AppOperation.placementVolumeTransitionNotices",
)(function* (
  placement: { readonly plan: AppPlanBase | undefined; readonly superseded: readonly AppPlanBase[] },
  desired: AppPlanBase,
  discardedStores?: ReadonlySet<string>,
) {
  for (const applied of [
    ...(placement.plan === undefined ? [] : [placement.plan]),
    ...placement.superseded,
  ]) {
    yield* publishVolumeTransitionNotices(applied, desired, discardedStores);
  }
});
