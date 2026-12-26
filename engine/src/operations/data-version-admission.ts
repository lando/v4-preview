import {
  type DataVersionRead,
  decodeVersionRecords,
  versionRecordCommand,
} from "@lando/container-runtime/data-version-records";
import { isProducedArtifact } from "@lando/container-runtime/image-ensure";
import { sameImageId } from "@lando/container-runtime/image-pull";
import { ownsServiceContainer } from "@lando/container-runtime/native-ownership";
import { mapFailures } from "@lando/sdk/command-result";
import {
  type AppPlanBase,
  type ServiceDataVersion,
  type ServiceName,
  type ServicePlan,
  type VolumeMountPlan,
  compareDataSeries,
  isIdleRunStatus,
  planAppIdentity,
  planDataId,
} from "@lando/sdk/schema";
import {
  type ProviderError,
  type ServiceRuntimeInfo,
  StateStore,
  type StateStoreShape,
} from "@lando/sdk/services";
import { databaseMigrationUnsettled } from "@lando/state-store/database-migration";
import { readVolumePublication } from "@lando/state-store/volume-publication";
import { Effect } from "effect";
import type { PreparedRuntimeProvider } from "../providers/prepared.ts";
import { dispatchesArtifactBuild } from "../services/build-artifact-runner.ts";
import {
  type DataVersionEvidence,
  UNSTATED_IMAGE_VERSION,
  judgeDataVersion,
} from "./data-version-judgment.ts";
import {
  type ContainerDataUpgrade,
  type DataUpgrade,
  type DataVersionSeries,
  type OfflineDataVersionCheck,
  dataMount,
  migrationField,
  mountShadowsRecords,
  sameImageName,
} from "./data-version-types.ts";
import { refuseDataVersion } from "./upgrade-restore-remediation.ts";

/** What looking at one applied container settled. A read that proves no version says why. */
type ContainerObservation =
  /** A server already runs from the desired image, so starting that image changes nothing. */
  | { readonly kind: "current" }
  | { readonly kind: "offline"; readonly container: "stopped" | "absent" }
  | {
      readonly kind: "read";
      readonly read: DataVersionRead;
      readonly evidence: DataVersionEvidence;
      /** Present when the volume itself was proven. */
      readonly generation?: string;
    };

const unverified = (reason: string): ContainerObservation => ({
  kind: "read",
  read: { kind: "unavailable", reason },
  evidence: "record",
});

/** A version Lando could not establish, on data for which it knows of no upgrade either. */
export interface UnverifiedDataVersion {
  readonly service: ServiceName;
  readonly reason: string;
}

/** The service will run an image that Lando has not built yet. */
const awaitsBuild = (service: ServicePlan): boolean =>
  dispatchesArtifactBuild(service) && !isProducedArtifact(service);

const isSameImage = (left: string | undefined, right: string | undefined): boolean =>
  left !== undefined && right !== undefined && sameImageId(left, right);

/**
 * Whether an applied service leaves open which image it ran, from before Lando recorded image ids, and
 * its plan gives no sign of a change either. The name of a built image gives none.
 */
const imageChangeUnknown = (
  applied: ServicePlan,
  appliedSeries: DataVersionSeries | undefined,
  desired: ServicePlan,
): boolean =>
  appliedSeries?.imageId === undefined &&
  ((applied.artifact?.kind === "ref" && applied.artifact.origin === "build") ||
    sameImageName(applied, desired));

const belongsToService = (plan: AppPlanBase, service: ServiceName, runtime: ServiceRuntimeInfo): boolean =>
  runtime.app === plan.id &&
  (runtime.appRoot === planAppIdentity(plan).appRoot ||
    (runtime.status === "absent" && runtime.appRoot === undefined)) &&
  runtime.providerId === plan.provider &&
  runtime.service === service &&
  (runtime.status !== "running" || runtime.labels === undefined || ownsServiceContainer(plan, runtime));

/** What the app's own container runs: the planned image, another one, or nothing Lando could tell. */
const containerImageOf = (
  provider: PreparedRuntimeProvider,
  plan: AppPlanBase,
  service: ServiceName,
  { imageId }: DataVersionSeries,
) =>
  provider.inspect({ app: plan.id, service, plan }).pipe(
    Effect.timeout("2 seconds"),
    Effect.map((runtime) => {
      if (runtime.imageIdentity === undefined || imageId === undefined) return "unknown";
      if (!sameImageId(runtime.imageIdentity, imageId)) return "another";
      return runtime.status === "running" && belongsToService(plan, service, runtime) ? "running" : "unknown";
    }),
    Effect.orElseSucceed(() => "unknown" as const),
  );

const observeContainer = Effect.fnUntraced(
  function* (input: {
    readonly provider: PreparedRuntimeProvider;
    readonly appliedPlan: AppPlanBase;
    readonly service: ServicePlan;
    readonly mount: VolumeMountPlan;
    readonly contract: ServiceDataVersion;
    readonly series: DataVersionSeries;
    readonly appliedSeries: DataVersionSeries | undefined;
    readonly stateStore: StateStoreShape;
    /** Learns the image of the app's own container, whatever else can be read. */
    readonly onImage: (imageId: string | undefined) => void;
  }) {
    const { stateStore, provider, appliedPlan, service, mount, contract, series, appliedSeries } = input;
    const target = { app: appliedPlan.id, service: service.name, plan: appliedPlan };
    const runtime = yield* provider
      .inspect(target)
      .pipe(mapFailures(() => unverified("the applied database container could not be observed")));
    if (!belongsToService(appliedPlan, service.name, runtime))
      return unverified(
        "the applied database container could not be confirmed as the one that belongs to this app",
      );
    input.onImage(runtime.imageIdentity);
    if (runtime.status === "absent")
      return { kind: "offline", container: "absent" } satisfies ContainerObservation;
    if (isIdleRunStatus(runtime.status))
      return { kind: "offline", container: "stopped" } satisfies ContainerObservation;
    // Half-replaced data has no version to judge. Admission stops this container to finish the
    // replacement, then checks the volume offline.
    const interrupted = yield* provider
      .locateVolume(
        {
          app: planDataId(appliedPlan),
          store: mount.store,
          scope: appliedPlan.stores.find(({ name }) => name === mount.store)?.scope ?? "service",
        },
        { metadataOnly: true },
      )
      .pipe(
        Effect.flatMap(({ coordinationKey }) => readVolumePublication(stateStore, coordinationKey)),
        mapFailures(() => unverified("Lando could not check whether a restore of the volume was cut short")),
      );
    if (interrupted !== null) return { kind: "offline", container: "stopped" } satisfies ContainerObservation;
    if (runtime.status !== "running")
      return unverified(
        runtime.status === "unknown"
          ? "the applied database container's run state is unknown"
          : `the applied database container is ${runtime.status}`,
      );
    if (isSameImage(runtime.imageIdentity, series.imageId))
      return { kind: "current" } satisfies ContainerObservation;
    if (!runtime.containerId) return unverified("the applied database container has no id to read it by");
    if (!provider.capabilities.serviceExec || provider.observeBoundVolume === undefined)
      return unverified("the provider cannot read data inside a running container");
    const paths = series.records.map(({ path }) => path);
    if (paths.length === 0) return unverified("this service type records no version in its data");
    if (mount.subpath !== undefined || paths.some((path) => !path.startsWith(`${mount.target}/`)))
      return unverified("the database volume mount could not be verified");
    if (
      mountShadowsRecords(
        [...service.mounts, ...(runtime.mounts?.status === "present" ? runtime.mounts.mounts : [])],
        mount,
        paths,
      )
    )
      return unverified("a nested mount shadows a database version record");
    const bound = { ...target, expectedContainerId: runtime.containerId };
    const volume = yield* provider
      .observeBoundVolume(bound, mount.target)
      .pipe(mapFailures(() => unverified("the mounted database volume could not be inspected")));
    if (
      volume.ref.app !== planDataId(appliedPlan) ||
      volume.ref.store !== mount.store ||
      volume.identity?.nativeName !== mount.store ||
      volume.identity.ownerRoot !== planAppIdentity(appliedPlan).appRoot
    )
      return unverified("the mounted volume could not be confirmed as this app's database volume");

    // Read each file at most up to 4 KiB (+1 to recognize truncation), with one pinned exec.
    const output = yield* provider
      .exec(bound, { command: versionRecordCommand(series.records), raw: true })
      .pipe(
        mapFailures(() => unverified("the running container could not be asked for its version records")),
      );
    const read = decodeVersionRecords(output, series.records, contract);
    const { generation } = volume.identity;
    // A healthy server on the exact applied image has opened the data, so it vouches for that series
    // where the records are missing or lag behind it.
    if (
      runtime.health === "healthy" &&
      appliedSeries?.image !== undefined &&
      isSameImage(runtime.imageIdentity, appliedSeries.imageId) &&
      (read.kind === "empty" ||
        (read.kind !== "unavailable" &&
          compareDataSeries(appliedSeries.image, read.version, series.depth) === 1))
    )
      return {
        kind: "read",
        read: { kind: "verified", version: appliedSeries.image },
        evidence: "running-image",
        generation,
      } satisfies ContainerObservation;
    return {
      kind: "read",
      // The server is running, so data exists even though nothing records its version.
      read:
        read.kind === "empty"
          ? { kind: "unavailable", reason: "the running database has no version record" }
          : read,
      evidence: "record",
      generation,
    } satisfies ContainerObservation;
  },
  (effect): Effect.Effect<ContainerObservation> =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration: "2 seconds",
        orElse: () =>
          Effect.succeed(unverified("the running database could not be checked within 2 seconds")),
      }),
      Effect.catch(Effect.succeed),
    ),
);

/** Prefer data Lando could reach over an applied plan's word, then the newest version. */
const supersedes = (
  candidate: ContainerDataUpgrade,
  current: ContainerDataUpgrade,
  depth: DataVersionSeries["depth"],
) =>
  (candidate.admittedGeneration === undefined) === (current.admittedGeneration === undefined)
    ? compareDataSeries(candidate.from, current.from, depth) === 1
    : candidate.admittedGeneration !== undefined;

/** An applied plan that opened a service's data, and what is known about the image it ran. */
export interface CoveringPlan {
  readonly appliedPlan: AppPlanBase;
  readonly applied: ServicePlan;
  readonly previousMount: VolumeMountPlan;
  readonly appliedSeries: DataVersionSeries | undefined;
}

/** The volume with a service's versioned data, and the applied plans that opened it. */
export const versionedData = (
  desired: AppPlanBase,
  service: ServicePlan,
  appliedPlans: readonly AppPlanBase[],
) => {
  const contract = service.dataVersion;
  const series = contract?.series;
  if (contract === undefined || series === undefined) return undefined;
  const mount = dataMount(service, contract.target);
  if (
    mount === undefined ||
    !desired.stores.some(({ name, kind }) => name === mount.store && kind === "data")
  )
    return undefined;
  const covering = appliedPlans.flatMap((appliedPlan): readonly CoveringPlan[] => {
    const applied = appliedPlan.services[service.name];
    const previousMount = applied === undefined ? undefined : dataMount(applied, contract.target);
    if (
      applied === undefined ||
      previousMount?.store !== mount.store ||
      previousMount.subpath !== mount.subpath
    )
      return [];
    const appliedSeries =
      applied.dataVersion?.label === contract.label && applied.dataVersion.target === contract.target
        ? applied.dataVersion.series
        : undefined;
    return [{ appliedPlan, applied, previousMount, appliedSeries }];
  });
  return { contract, series, mount, covering };
};

/**
 * What about a service's stored data an apply has to check: the applied plans that may have opened it
 * with another version, or none of them when no applied plan covers its volume. `undefined` when it
 * needs no check.
 */
export const storedDataCheck = Effect.fnUntraced(function* (
  stateStore: StateStoreShape,
  desired: AppPlanBase,
  service: ServicePlan,
  appliedPlans: readonly AppPlanBase[],
) {
  const data = versionedData(desired, service, appliedPlans);
  if (data === undefined) return undefined;
  const { contract, series, mount, covering } = data;
  // Nothing was read from an image Lando builds itself or could not acquire yet. An image that states
  // no version can only be compared by its id, and build steps still give it another one.
  if (series.image === undefined && (series.imageId === undefined || awaitsBuild(service))) return undefined;
  // An earlier move of this data was cut off or never led to a start, or a restore replaced it, so
  // only the data itself says which version it is, even where every image still matches.
  const unsettled = yield* databaseMigrationUnsettled(stateStore, mount.store);
  const changed = covering.flatMap((plan) => {
    const { applied, appliedSeries } = plan;
    const sameVersion =
      isSameImage(appliedSeries?.imageId, series.imageId) ||
      (series.image !== undefined && appliedSeries?.image === series.image);
    return sameVersion && !unsettled
      ? []
      : [{ ...plan, unknownChange: imageChangeUnknown(applied, appliedSeries, service) }];
  });
  return covering.length > 0 && changed.length === 0
    ? undefined
    : { contract, series, mount, unsettled, changed };
});

export const assessDataVersions = Effect.fn("AppActivation.assessDataVersions")(function* (
  desired: AppPlanBase,
  appliedPlans: readonly AppPlanBase[],
  provider: Effect.Effect<PreparedRuntimeProvider, ProviderError>,
  discardedStores: ReadonlySet<string>,
) {
  const stateStore = yield* StateStore;
  const dataUpgrades: DataUpgrade[] = [];
  const offlineChecks: OfflineDataVersionCheck[] = [];
  const unverifiedVersions: UnverifiedDataVersion[] = [];
  for (const service of Object.values(desired.services)) {
    const check = yield* storedDataCheck(stateStore, desired, service, appliedPlans);
    if (check === undefined) continue;
    const { contract, series, mount, unsettled, changed } = check;
    // This store's data is discarded by the reset, so there is no version to compare or preserve.
    if (discardedStores.has(mount.store)) continue;
    let upgrade: ContainerDataUpgrade | undefined;
    let unverifiedReason: string | undefined;
    for (const { appliedPlan, applied, previousMount, appliedSeries, unknownChange } of changed) {
      if (series.image === undefined) {
        const ran = yield* containerImageOf(yield* provider, appliedPlan, service.name, series);
        const mayDiffer = unsettled || !unknownChange || ran === "another";
        if (mayDiffer && ran !== "running") unverifiedReason ??= UNSTATED_IMAGE_VERSION;
        continue;
      }
      const runtime = yield* provider;
      let containerImage: string | undefined;
      const observation = yield* observeContainer({
        provider: runtime,
        stateStore,
        appliedPlan,
        service: applied,
        mount: previousMount,
        contract,
        series,
        appliedSeries,
        onImage: (imageId) => {
          containerImage = imageId;
        },
      });
      if (observation.kind === "current") continue;
      // The container itself can show the change an older record left open.
      const quiet =
        unknownChange &&
        !unsettled &&
        (containerImage === undefined ||
          series.imageId === undefined ||
          sameImageId(containerImage, series.imageId));
      if (observation.kind === "offline") {
        offlineChecks.push({
          service: service.name,
          target: contract.target,
          store: mount.store,
          contract,
          series,
          appliedPlan,
          appliedSeries: appliedSeries?.image,
          container: observation.container,
          quiet,
        });
        continue;
      }
      const { read, evidence, generation } = observation;
      const verdict = judgeDataVersion({ read, evidence, appliedSeries: appliedSeries?.image, series });
      switch (verdict.kind) {
        case "current":
          break;
        case "unverified":
          if (!quiet) unverifiedReason ??= verdict.reason;
          break;
        case "refuse":
          return yield* refuseDataVersion({
            desired,
            appliedPlan,
            service: { ...service, dataVersion: contract },
            mount,
            providerId: runtime.id,
            finding: verdict.finding,
            generation,
            containerState: "running",
          });
        case "upgrade": {
          const candidate: ContainerDataUpgrade = {
            kind: "container",
            service: service.name,
            target: contract.target,
            store: mount.store,
            appliedPlan,
            label: contract.label,
            from: verdict.from,
            to: verdict.to,
            source: verdict.source,
            ...(generation === undefined ? {} : { admittedGeneration: generation }),
            ...migrationField(series),
          };
          if (upgrade === undefined || supersedes(candidate, upgrade, series.depth)) upgrade = candidate;
          break;
        }
        default:
          return verdict satisfies never;
      }
    }
    if (changed.length === 0) {
      offlineChecks.push({
        service: service.name,
        target: contract.target,
        store: mount.store,
        contract,
        series,
        appliedPlan: undefined,
        appliedSeries: undefined,
        container: "absent",
        quiet: false,
      });
    }
    if (upgrade !== undefined) dataUpgrades.push(upgrade);
    // Capture reads a known upgrade's data itself, and warns or refuses when it can't.
    else if (unverifiedReason !== undefined)
      unverifiedVersions.push({ service: service.name, reason: unverifiedReason });
  }
  return { dataUpgrades, offlineChecks, unverified: unverifiedVersions };
});
