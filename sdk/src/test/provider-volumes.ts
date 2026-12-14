import { Effect } from "effect";
import { VolumeOperationError } from "../errors/index.ts";
import {
  AbsolutePath,
  type AppPlan,
  type PortablePath,
  type ServicePlan,
  type VolumeCreationFact,
  type VolumeIdentity,
  type VolumeInfo,
  type VolumeRef,
  landoNativeAppSlug,
  landoServiceContainerName,
  planAppIdentity,
  planDataId,
} from "../schema/index.ts";
import type { CommandSpec, ExecTarget, RuntimeProviderShape } from "../services/index.ts";
import { TEST_PROVIDER_ID } from "./_shared.ts";
import { type TestProviderVolumesOptions, testVolumeCreationLabels } from "./provider-volume-labels.ts";
import { testVolumeDatabaseProbe } from "./provider-volume-probe.ts";

export type { TestProviderVolumesOptions } from "./provider-volume-labels.ts";

type Environment = Readonly<Record<string, string>>;
type TestVolume = {
  readonly info: VolumeInfo & { readonly identity: VolumeIdentity };
  readonly database: ServicePlan["connection"];
  readonly initialEnvironment: Environment | undefined;
  fileBytes?: Uint8Array;
  treeBytes?: Uint8Array;
};
type VolumeBinding = {
  readonly ref: VolumeRef;
  readonly generation: string;
};
type VolumeHolder = { readonly id: string; readonly name: string };
type EnsureInput = {
  readonly ref: VolumeRef;
  readonly plan?: AppPlan;
  readonly service?: ServicePlan | undefined;
  readonly environment?: Environment | undefined;
};
export interface EnsuredVolume {
  readonly volume: TestVolume;
  readonly created: boolean;
}

const appScope = "app";
const locator = (ref: VolumeRef) => ({
  coordinationKey: JSON.stringify(["endpoint:test", ref.app, ref.scope ?? appScope, ref.store]),
  nativeName: ref.store,
});
const testVolumeRoot = AbsolutePath.make("/tmp/lando-sdk-test");

const creationFact = (volume: TestVolume): VolumeCreationFact => ({
  nativeName: volume.info.identity.nativeName,
  generation: volume.info.identity.generation,
  ownerRoot: volume.info.identity.ownerRoot,
});

export const makeTestProviderVolumes = (options: TestProviderVolumesOptions = {}) => {
  const volumes = new Map<string, TestVolume>();
  const mounted = new Map<
    string,
    { readonly name: string; readonly bindings: ReadonlyMap<PortablePath, VolumeBinding> }
  >();
  const get = (ref: VolumeRef) => volumes.get(locator(ref).coordinationKey);
  const currentVolume = (binding: VolumeBinding) => {
    const volume = get(binding.ref);
    return volume?.info.identity.generation === binding.generation ? volume : undefined;
  };
  const holders = (ref: VolumeRef): ReadonlyArray<VolumeHolder> => {
    const target = get(ref);
    if (target === undefined) return [];
    return [...mounted.entries()].flatMap(([id, { name, bindings }]) =>
      [...bindings.values()].some((binding) => currentVolume(binding) === target) ? [{ id, name }] : [],
    );
  };
  const ensure = (input: EnsureInput): EnsuredVolume => {
    const location = locator(input.ref);
    const current = volumes.get(location.coordinationKey);
    if (current !== undefined) return { volume: current, created: false };
    const generation = crypto.randomUUID();
    const labels =
      input.plan === undefined
        ? {}
        : testVolumeCreationLabels(input.plan, input.ref, generation, options.volumeLabels);
    const created: TestVolume = {
      info: {
        ref: { ...input.ref, scope: input.ref.scope ?? appScope },
        instanceId: generation,
        provenance: "known",
        identity: {
          ...location,
          generation,
          ownerRoot: input.plan === undefined ? testVolumeRoot : planAppIdentity(input.plan).appRoot,
          origin: "created",
        },
        ...(Object.keys(labels).length === 0 ? {} : { labels }),
      },
      database: input.service?.connection,
      initialEnvironment: input.environment,
    };
    volumes.set(location.coordinationKey, created);
    return { volume: created, created: true };
  };
  // Match real providers: create planned data volumes even if no service mounts them.
  const ensurePlanStore = (
    plan: AppPlan,
    store: AppPlan["stores"][number],
    environments: ReadonlyMap<string, Environment>,
  ): { readonly fact?: VolumeCreationFact } => {
    if (store.kind !== "data" || store.scope === "global") return {};
    const owner = Object.values(plan.services).find((service) =>
      service.mounts.some(
        (mount) => mount.type === "volume" && mount.store === store.name && mount.subpath === undefined,
      ),
    );
    const { volume, created } = ensure({
      ref: { app: planDataId(plan), store: store.name, scope: store.scope },
      plan,
      ...(owner === undefined ? {} : { service: owner, environment: environments.get(owner.name) }),
    });
    return created ? { fact: creationFact(volume) } : {};
  };
  const attach = (input: {
    readonly plan: AppPlan;
    readonly service: ServicePlan;
    readonly containerId: string;
    readonly environment: Environment | undefined;
  }): readonly VolumeCreationFact[] => {
    const { plan, service, containerId } = input;
    const current = mounted.get(containerId)?.bindings;
    if (
      current !== undefined &&
      [...current.values()].every((binding) => currentVolume(binding) !== undefined)
    )
      return [];
    const bindings = new Map<PortablePath, VolumeBinding>();
    const facts: VolumeCreationFact[] = [];
    for (const mount of service.mounts) {
      // A subpath mount binds the same volume, so removing it must still see this container.
      if (mount.type !== "volume") continue;
      const store = plan.stores.find((entry) => entry.name === mount.store);
      if (store?.kind !== "data" || store.scope === "global") continue;
      const { volume, created } = ensure({
        ref: { app: planDataId(plan), store: store.name, scope: store.scope },
        plan,
        service,
        environment: input.environment,
      });
      if (created) facts.push(creationFact(volume));
      bindings.set(mount.target, {
        ref: volume.info.ref,
        generation: volume.info.identity.generation,
      });
    }
    mounted.set(containerId, {
      name: landoServiceContainerName(landoNativeAppSlug(plan), service.name),
      bindings,
    });
    return facts;
  };
  return {
    attach,
    holders,
    mountForeignVolume: (ref: VolumeRef, holder: VolumeHolder, destination: PortablePath) =>
      Effect.sync(() => {
        const { volume } = ensure({ ref });
        const bindings = new Map(mounted.get(holder.id)?.bindings);
        bindings.set(destination, { ref, generation: volume.info.identity.generation });
        mounted.set(holder.id, { name: holder.name, bindings });
      }),
    get,
    ensure,
    ensurePlanStore,
    list: (filter: Parameters<RuntimeProviderShape["listVolumes"]>[0]) =>
      [...volumes.values()]
        .map(({ info }) => info)
        .filter(
          ({ ref, labels }) =>
            (filter.app === undefined || ref.app === filter.app) &&
            (filter.store === undefined || ref.store === filter.store) &&
            (filter.scope === undefined || ref.scope === filter.scope) &&
            Object.entries(filter.labels ?? {}).every(([key, value]) => labels?.[key] === value),
        ),
    locate: (ref: VolumeRef, _options?: Parameters<RuntimeProviderShape["locateVolume"]>[1]) => {
      const volume = get(ref);
      return volume === undefined
        ? { ...locator(ref), presence: "absent" as const }
        : {
            ...locator(ref),
            presence: "present" as const,
            identity: volume.info.identity,
            ...(volume.info.labels === undefined ? {} : { labels: volume.info.labels }),
          };
    },
    remove: (ref: VolumeRef, expectedGeneration: string) =>
      Effect.suspend(() => {
        const volume = get(ref);
        if (volume === undefined) return Effect.void;
        if (volume.info.identity.generation !== expectedGeneration)
          return Effect.fail(
            new VolumeOperationError({
              providerId: TEST_PROVIDER_ID,
              operation: "removeVolume",
              store: ref.store,
              message: "The target volume was replaced.",
              remediation: "Inspect the current volume before retrying.",
            }),
          );
        const coordinationKey = volume.info.identity.coordinationKey;
        const inUseBy = holders(ref).map(({ name }) => name);
        if (inUseBy.length > 0)
          return Effect.fail(
            new VolumeOperationError({
              providerId: TEST_PROVIDER_ID,
              operation: "removeVolume",
              store: ref.store,
              message: `The volume ${ref.store} is still mounted by ${inUseBy.join(", ")}.`,
              remediation: "Remove the containers that mount this volume, then retry.",
              inUseBy,
            }),
          );
        volumes.delete(coordinationKey);
        return Effect.void;
      }),
    forget: (containerId: string) => mounted.delete(containerId),
    purge: (app: AppPlan["id"]) => {
      let removed = 0;
      for (const [key, volume] of volumes) {
        if (volume.info.ref.app !== app) continue;
        volumes.delete(key);
        removed += 1;
      }
      return removed;
    },
    observe: (
      target: Parameters<NonNullable<RuntimeProviderShape["observeBoundVolume"]>>[0],
      containerId: string,
      destination: PortablePath,
    ) => {
      const binding = mounted.get(containerId)?.bindings.get(destination);
      const volume = binding === undefined ? undefined : currentVolume(binding);
      return target.expectedContainerId === containerId && volume !== undefined
        ? Effect.succeed(volume.info)
        : Effect.fail(
            new VolumeOperationError({
              providerId: TEST_PROVIDER_ID,
              operation: "observeBoundVolume",
              message: `Could not observe the expected volume mount for ${target.service}.`,
              remediation: "Apply a service with a private data volume and observe its current container.",
            }),
          );
    },
    // Reader-path guides run without a database server. Model an already provisioned
    // stock database, not credential writes; only a bound probe with matching inputs succeeds.
    probe: (target: ExecTarget, containerId: string, command: CommandSpec) =>
      testVolumeDatabaseProbe(
        target,
        containerId,
        command,
        [...(mounted.get(containerId)?.bindings.values() ?? [])]
          .map(currentVolume)
          .filter((volume) => volume !== undefined),
      ),
  };
};
