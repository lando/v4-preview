import {
  type DataVersionRead,
  decodeVersionRecords,
  versionRecordCommand,
} from "@lando/container-runtime/data-version-records";
import { ownsServiceContainer } from "@lando/container-runtime/native-ownership";
import { mapFailures } from "@lando/sdk/command-result";
import { MessageInfoEvent } from "@lando/sdk/events";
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
import { EventService, type ProviderError, StateStore, type StateStoreShape } from "@lando/sdk/services";
import { readVolumePublication } from "@lando/state-store/volume-publication";
import { DateTime, Effect } from "effect";
import type { PreparedRuntimeProvider } from "../providers/prepared.ts";
import { type DataVersionEvidence, judgeDataVersion } from "./data-version-judgment.ts";
import {
  type ContainerDataUpgrade,
  type DataUpgrade,
  type DataVersionSeries,
  type OfflineDataVersionCheck,
  dataMount,
  mountShadowsRecords,
} from "./data-version-types.ts";
import { refuseDataVersion } from "./upgrade-restore-remediation.ts";

/** What looking at one applied container settled. A read that proves no version says why. */
type ContainerObservation =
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

const immutableImageId = (value: string | undefined) =>
  /^(?:sha256:)?([a-f0-9]{64})$/u.exec(value ?? "")?.[1];

const observeContainer = Effect.fnUntraced(
  function* (input: {
    readonly provider: PreparedRuntimeProvider;
    readonly appliedPlan: AppPlanBase;
    readonly service: ServicePlan;
    readonly mount: VolumeMountPlan;
    readonly contract: ServiceDataVersion;
    readonly series: DataVersionSeries;
    readonly appliedSeries: string | undefined;
    readonly stateStore: StateStoreShape;
  }) {
    const { stateStore, provider, appliedPlan, service, mount, contract, series, appliedSeries } = input;
    const target = { app: appliedPlan.id, service: service.name, plan: appliedPlan };
    const runtime = yield* provider
      .inspect(target)
      .pipe(mapFailures(() => unverified("the applied database container could not be observed")));
    const root = planAppIdentity(appliedPlan).appRoot;
    const absent = runtime.status === "absent";
    if (
      runtime.app !== target.app ||
      (runtime.appRoot !== root && !(absent && runtime.appRoot === undefined)) ||
      runtime.providerId !== appliedPlan.provider ||
      runtime.service !== service.name ||
      (runtime.status === "running" &&
        runtime.labels !== undefined &&
        !ownsServiceContainer(appliedPlan, runtime))
    )
      return unverified(
        "the applied database container could not be confirmed as the one that belongs to this app",
      );
    if (absent) return { kind: "offline", container: "absent" } satisfies ContainerObservation;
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
      volume.identity.ownerRoot !== root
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
    const artifact = service.artifact;
    const expectedImage =
      artifact?.kind === "ref"
        ? immutableImageId(artifact.digest ?? artifact.ref.split("@").at(-1))
        : undefined;
    // A healthy server on the exact applied image has opened the data, so it vouches for that series
    // where the records are missing or lag behind it.
    if (
      runtime.health === "healthy" &&
      appliedSeries !== undefined &&
      expectedImage !== undefined &&
      expectedImage === immutableImageId(runtime.imageIdentity) &&
      (read.kind === "empty" ||
        (read.kind !== "unavailable" && compareDataSeries(appliedSeries, read.version, series.depth) === 1))
    )
      return {
        kind: "read",
        read: { kind: "verified", version: appliedSeries },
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

/**
 * What about a service's stored data an apply has to check: the applied plans whose version of it
 * differs, or none of them when no applied plan covers its volume. `undefined` when it needs no check.
 */
export const storedDataCheck = (
  desired: AppPlanBase,
  service: ServicePlan,
  appliedPlans: readonly AppPlanBase[],
) => {
  const contract = service.dataVersion;
  const series = contract?.series;
  if (contract === undefined || series === undefined || series.image === undefined) return undefined;
  const mount = dataMount(service, contract.target);
  if (
    mount === undefined ||
    mount.type !== "volume" ||
    !desired.stores.some(({ name, kind }) => name === mount.store && kind === "data")
  )
    return undefined;
  const covering = appliedPlans.flatMap((appliedPlan) => {
    const applied = appliedPlan.services[service.name];
    const previousMount = applied === undefined ? undefined : dataMount(applied, contract.target);
    if (
      applied === undefined ||
      previousMount?.type !== "volume" ||
      previousMount.store !== mount.store ||
      previousMount.subpath !== mount.subpath
    )
      return [];
    const appliedSeries =
      applied.dataVersion?.label === contract.label && applied.dataVersion.target === contract.target
        ? applied.dataVersion.series?.image
        : undefined;
    return [{ appliedPlan, applied, previousMount, appliedSeries }];
  });
  const changed = covering.filter(({ appliedSeries }) => appliedSeries !== series.image);
  return covering.length > 0 && changed.length === 0
    ? undefined
    : { contract, series: { ...series, image: series.image }, mount, changed };
};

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
    const check = storedDataCheck(desired, service, appliedPlans);
    if (check === undefined) continue;
    const { contract, series, mount, changed } = check;
    // This store's data is discarded by the reset, so there is no version to compare or preserve.
    if (discardedStores.has(mount.store)) continue;
    let upgrade: ContainerDataUpgrade | undefined;
    let unverifiedReason: string | undefined;
    for (const { appliedPlan, applied, previousMount, appliedSeries } of changed) {
      const runtime = yield* provider;
      const observation = yield* observeContainer({
        provider: runtime,
        stateStore,
        appliedPlan,
        service: applied,
        mount: previousMount,
        contract,
        series,
        appliedSeries,
      });
      const to = series.image;
      if (observation.kind === "offline") {
        offlineChecks.push({
          service: service.name,
          target: contract.target,
          store: mount.store,
          contract,
          series,
          appliedPlan,
          appliedSeries,
          container: observation.container,
        });
        continue;
      }
      const { read, evidence, generation } = observation;
      const verdict = judgeDataVersion({ read, evidence, appliedSeries, series });
      switch (verdict.kind) {
        case "current":
          break;
        case "unverified":
          unverifiedReason ??= verdict.reason;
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
            to,
            source: verdict.source,
            ...(generation === undefined ? {} : { admittedGeneration: generation }),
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
      });
    }
    if (upgrade !== undefined) dataUpgrades.push(upgrade);
    // Capture reads a known upgrade's data itself, and warns or refuses when it can't.
    else if (unverifiedReason !== undefined)
      unverifiedVersions.push({ service: service.name, reason: unverifiedReason });
  }
  return { dataUpgrades, offlineChecks, unverified: unverifiedVersions };
});

export const publishDataUpgradeNotices = Effect.fnUntraced(function* (
  dataUpgrades: readonly Pick<DataUpgrade, "service" | "label" | "from" | "to">[],
) {
  if (dataUpgrades.length === 0) return;
  const events = yield* EventService;
  for (const { service, from, to, label } of dataUpgrades)
    yield* events.publish(
      MessageInfoEvent.make({
        body: `Moving ${service} from ${label} ${from} to ${to} on its existing data.`,
        timestamp: DateTime.nowUnsafe(),
      }),
    );
});
