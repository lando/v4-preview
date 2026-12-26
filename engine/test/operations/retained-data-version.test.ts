import { expect, test } from "bun:test";
import { APP_LABEL, STORE_LABEL, VOLUME_INSTANCE_LABEL } from "@lando/container-runtime/labels";
import { STORAGE_SCOPE_LABEL } from "@lando/container-runtime/volume-classes";
import { volumeOwnershipLabels } from "@lando/container-runtime/volume-ownership";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import { DataTransferError, ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  PortNumber,
  PortablePath,
  type ServiceDataVersion,
  ServiceName,
  type ServicePlan,
  SnapshotId,
  type SnapshotInfo,
  type VolumeIdentity,
  type VolumeLocator,
  planAppIdentity,
  planDataId,
} from "@lando/sdk/schema";
import { DataMover, type ExecResult, type ServiceRuntimeInfo } from "@lando/sdk/services";
import { TestRuntimeProvider, makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { withPhysicalVolumeLock } from "@lando/state-store/volume-lock";
import { DateTime, Effect, Exit, Layer } from "effect";
import { withStorageResetActivation } from "../../src/operations/app-activation.ts";
import type { DataVersionSeries } from "../../src/operations/data-version-types.ts";
import { rebuildApp } from "../../src/operations/rebuild.ts";
import { restartApp } from "../../src/operations/restart.ts";
import { startApp } from "../../src/operations/start.ts";
import { ContinueCommand } from "../../src/operations/upgrade-restore-remediation.ts";
import { makeTestStateStore, recordInterruptedPublication } from "../../src/testing/state-store.ts";
import { emptySnapshots } from "./data-mover-support.ts";
import {
  VERSION_ENV,
  databaseRuntime,
  imageIdOf,
  pulledDatabaseImage,
  unstamped,
  versionedPlan,
  versionedService,
} from "./data-version-support.ts";
import { makeHarness, plan, web } from "./start-progress-topology-support.ts";

const restorePointId = SnapshotId.make("retained-pre-upgrade");
const mysqlHeader80 =
  "40 232 170 240 0 0 0 0 0 1 56 174 0 0 0 1 0 0 0 0 1 194 187 209 0 8 0 0 0 0 0 0 0 0 255 255 255 254";
const mysqlHeader84 =
  "183 144 8 88 0 0 0 0 0 1 58 29 0 0 0 1 0 0 0 0 2 235 127 233 0 8 0 0 0 0 0 0 0 0 255 255 255 254";

const dbTarget = (desired: AppPlan) => ({
  root: desired.root,
  plan: desired,
  app: { kind: "user" as const, id: desired.id, root: desired.root },
});

const catalogPlan = (
  family: "mysql" | "postgres",
  port: number,
  target: string,
  image: string,
  contract: Pick<ServiceDataVersion, "label"> & Pick<DataVersionSeries, "depth" | "upgrade" | "records">,
): AppPlan => {
  const { nonSqlCreds: _nonSqlCreds, sqlite: _sqlite, ...base } = web;
  const { label, ...series } = contract;
  const mountTarget = PortablePath.make(target);
  const store = "version-test-data";
  const service = makeServicePlanFixture({
    ...base,
    serviceTypeId: `${family}:${image}`,
    artifact: { kind: "ref", ref: `${family}:${image}`, digest: `sha256:${"1".repeat(64)}` },
    connection: {
      family,
      port: PortNumber.make(port),
      creds: { user: "user", password: "password", database: "db" },
    },
    mounts: [...base.mounts, { type: "volume", target: mountTarget, store, readOnly: false }],
    dataVersion: {
      target: mountTarget,
      label,
      series: {
        imageVersion: { env: VERSION_ENV[family], pattern: String.raw`^(\d+(?:\.\d+)?)` },
        image,
        imageId: imageIdOf(image),
        ...series,
      },
      refusals: [],
    },
  });
  return makeAppPlanFixture({
    ...plan,
    services: { ...plan.services, [web.name]: service },
    stores: [...plan.stores, { kind: "data", scope: "service", name: store }],
    primaryService: plan.primaryService,
  });
};

const mysqlPlan = (image: string) =>
  catalogPlan("mysql", 3306, "/var/lib/mysql", image, {
    label: "MySQL",
    depth: 2,
    upgrade: "in-place",
    records: [
      {
        path: PortablePath.make("/var/lib/mysql/mysql_upgrade_history"),
        pattern: String.raw`"version"\s*:\s*"(\d+\.\d+\.\d+)"`,
      },
      { path: PortablePath.make("/var/lib/mysql/mysql.ibd"), format: "innodb-dictionary-header" },
    ],
  });

const postgresPlan = (image: string) =>
  catalogPlan("postgres", 5432, "/var/lib/postgresql/data", image, {
    label: "PostgreSQL",
    depth: 1,
    upgrade: "unsupported",
    records: [
      { path: PortablePath.make("/var/lib/postgresql/data/PG_VERSION"), pattern: String.raw`^(\d+)` },
    ],
  });

const mariadbDatabase = () => {
  const { nonSqlCreds: _nonSqlCreds, sqlite: _sqlite, ...base } = web;
  return {
    ...base,
    connection: {
      family: "mariadb" as const,
      port: PortNumber.make(3306),
      creds: { user: "user", password: "password", database: "db" },
    },
  };
};

type ContainerStatus = "absent" | "exited" | "running" | "restarting" | "paused";

interface VolumeControls {
  readonly setGeneration: (next: string) => void;
  readonly setHelperStdout: (next: string) => void;
  readonly setVolumePresence: (next: "present" | "absent") => void;
  readonly setVolumeUnproven: () => void;
  readonly setContainerStatus: (next: ContainerStatus) => void;
  readonly setHolders: (next: ReadonlyArray<{ readonly id: string; readonly name: string }>) => void;
}

const retainedFixture = (input: {
  readonly desired: AppPlan;
  readonly applied?: AppPlan;
  /** Every plan recorded for the folder; defaults to `applied`. */
  readonly appliedPlans?: readonly AppPlan[];
  readonly containerStatus?: ContainerStatus;
  readonly volumePresence?: "present" | "absent";
  readonly helperStdout?: string;
  readonly holders?: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  readonly applyFailure?: boolean;
  readonly volumeUnproven?: true;
  /** Why the snapshots cannot be listed. */
  readonly unlisted?: DataTransferError;
  readonly helperPullFailure?: true;
  /** What the version read prints inside the running container. */
  readonly containerStdout?: string;
  /** Replaces the version read inside the running container. */
  readonly containerRead?: Effect.Effect<ExecResult, ProviderUnavailableError>;
  readonly serviceExec?: false;
  /** The volume the running container turns out to mount. */
  readonly boundStore?: string;
  /** The folder the applied container turns out to belong to. */
  readonly containerRoot?: AbsolutePath;
  /** What the version read finds once Lando finishes the interrupted restore on the volume. */
  readonly finishedStdout?: string;
  /** Lando saved a record of that restore. */
  readonly recorded?: true;
  readonly onPreStart?: (controls: VolumeControls) => void;
  readonly onBeforeCapture?: (controls: VolumeControls) => void;
  readonly onHelperRead?: (readNumber: number, controls: VolumeControls) => void;
}) => {
  const { applied } = input;
  const desired = unstamped(input.desired);
  const owner = planAppIdentity(applied ?? desired);
  const storeDef = desired.stores.find((s) => s.kind === "data");
  if (storeDef === undefined) throw new Error("fixture requires a data store");
  const ref = { app: planDataId(applied ?? desired), store: storeDef.name, scope: storeDef.scope };
  let generation = "retained-volume-gen";
  let volumePresence = input.volumePresence ?? "present";
  let volumeUnproven = input.volumeUnproven ?? false;
  let helperStdout = input.helperStdout ?? "empty\0-\0";
  let holders = input.holders ?? [];
  const currentPhysical = (): VolumeIdentity => ({
    coordinationKey: `retained:${ref.store}`,
    nativeName: ref.store,
    generation,
    ownerRoot: owner.appRoot,
    origin: volumeUnproven ? "adopted" : "created",
  });
  const currentLabels = (): Record<string, string> => ({
    [APP_LABEL]: ref.app,
    [STORE_LABEL]: storeDef.name,
    [STORAGE_SCOPE_LABEL]: storeDef.scope,
    [VOLUME_INSTANCE_LABEL]: generation,
    ...volumeOwnershipLabels(applied ?? desired, storeDef),
  });
  const actions: string[] = [];
  const counts = { locateVolume: 0, pullHelper: 0, runHelper: 0, volumeHolders: 0, inspect: 0 };
  const captured: Parameters<DataMover["Service"]["snapshot"]>[1][] = [];
  const snapshots = new Set<SnapshotId>();
  const stateStore = makeTestStateStore();
  let containerStatus = input.containerStatus ?? "absent";
  const runtimeOf = (service: ServiceName): ServiceRuntimeInfo => ({
    ...databaseRuntime(applied ?? desired, service),
    appRoot: owner.appRoot,
    status: containerStatus,
  });
  const controls: VolumeControls = {
    setGeneration: (next) => {
      generation = next;
    },
    setHelperStdout: (next) => {
      helperStdout = next;
    },
    setVolumePresence: (next) => {
      volumePresence = next;
    },
    setVolumeUnproven: () => {
      volumeUnproven = true;
    },
    setContainerStatus: (next) => {
      containerStatus = next;
    },
    setHolders: (next) => {
      holders = next;
    },
  };
  const family = desired.services[web.name]?.connection?.family ?? "mariadb";
  const label = desired.services[web.name]?.dataVersion?.label ?? "MariaDB";
  const desiredSeries = input.desired.services[web.name]?.dataVersion?.series?.image ?? "10.11";

  const mover = DataMover.of({
    ...emptySnapshots,
    snapshot: (store, opts, onCommit) => {
      const physical = currentPhysical();
      return withPhysicalVolumeLock(
        stateStore.service,
        { key: physical.coordinationKey, name: physical.nativeName, mode: "exclusive" },
        Effect.sync(() => {
          actions.push("capture");
          captured.push(opts);
          const handle = { id: restorePointId, ownerKey: owner.ownerKey, store };
          snapshots.add(restorePointId);
          onCommit?.(handle);
          return handle;
        }),
      ).pipe(Effect.catchTag("StateStoreError", Effect.die));
    },
    removeSnapshot: (handle) =>
      Effect.sync(() => {
        actions.push("remove-snapshot");
        snapshots.delete(handle.id);
      }),
    listSnapshots: (filter) =>
      Effect.succeed(
        filter.ownerKey === owner.ownerKey && filter.service === web.name && filter.store === ref.store
          ? [
              { id: "older-manual", volumeInstanceId: generation, recoveryReason: undefined },
              { id: "matching-point", volumeInstanceId: generation },
              { id: "wrong-generation", volumeInstanceId: "other-gen" },
              { id: "wrong-version", volumeInstanceId: generation, series: "5.5" },
              {
                id: "from-running-server",
                volumeInstanceId: generation,
                version: `${desiredSeries}.9-MariaDB`,
              },
              { id: "from-newer-server", volumeInstanceId: generation, version: "11.8.2-MariaDB" },
            ].map(
              ({ id, volumeInstanceId, series = desiredSeries, version, ...rest }, index): SnapshotInfo => ({
                id: SnapshotId.make(id),
                store: ref,
                owner,
                digest: `sha256:${id}`,
                sizeBytes: 10,
                createdAt: DateTime.makeUnsafe(index),
                metadata:
                  version === undefined
                    ? {
                        capture: "offline-volume" as const,
                        service: web.name,
                        ...("recoveryReason" in rest ? {} : { recoveryReason: "upgrade" as const }),
                        volumeInstanceId,
                        family,
                        dataVersion: { label, series, source: "record" as const },
                      }
                    : {
                        service: web.name,
                        recoveryReason: "manual" as const,
                        volumeInstanceId,
                        family,
                        version,
                        imageIdentity: "sha256:running",
                      },
              }),
            )
          : [],
      ).pipe(
        Effect.andThen((listed) =>
          input.unlisted === undefined ? Effect.succeed(listed) : Effect.fail(input.unlisted),
        ),
      ),
  });

  const harness = makeHarness({
    plannedApp: desired,
    appliedPlans: input.appliedPlans ?? (applied === undefined ? [] : [applied]),
    ...(input.appliedPlans === undefined ? { resolveAppliedPlan: () => Effect.succeed(applied) } : {}),
    stateStore,
    dataMoverLayer: Layer.succeed(DataMover, mover),
    locateVolume: (): Effect.Effect<VolumeLocator> =>
      Effect.sync(() => {
        counts.locateVolume += 1;
        const physical = currentPhysical();
        return volumePresence === "absent"
          ? { nativeName: ref.store, coordinationKey: physical.coordinationKey, presence: "absent" as const }
          : {
              nativeName: ref.store,
              coordinationKey: physical.coordinationKey,
              presence: "present" as const,
              identity: physical,
              labels: currentLabels(),
            };
      }),
    inspect: (target) =>
      Effect.sync((): ServiceRuntimeInfo => {
        if (target.plan !== undefined) counts.inspect += 1;
        if (containerStatus === "absent") {
          return {
            app: target.app,
            appRoot: owner.appRoot,
            service: target.service,
            providerId: desired.provider,
            status: "absent",
            publications: { status: "missing" },
            mounts: { status: "missing" },
          };
        }
        return {
          ...runtimeOf(target.service),
          ...(target.plan === undefined || input.containerRoot === undefined
            ? {}
            : { appRoot: input.containerRoot }),
        };
      }),
    providerOverrides: {
      ...(input.recorded === true
        ? {
            list: () => Effect.sync(() => (containerStatus === "absent" ? [] : [runtimeOf(web.name)])),
            exec: () => Effect.die("half-replaced data must not be read"),
          }
        : {}),
      capabilities: {
        ...TestRuntimeProvider.capabilities,
        artifactPull: true,
        ...(input.serviceExec === false ? { serviceExec: false } : {}),
      },
      pullArtifact: (spec) =>
        Effect.suspend(() => {
          const helper = spec.ref.includes("library/alpine");
          if (helper) counts.pullHelper += 1;
          return helper && input.helperPullFailure === true
            ? Effect.fail(
                new ProviderUnavailableError({
                  providerId: desired.provider,
                  operation: "pullArtifact",
                  message: "Registry unreachable",
                  remediation: "Retry.",
                }),
              )
            : Effect.succeed(pulledDatabaseImage(spec, desired.provider));
        }),
      suspend: () =>
        Effect.sync(() => {
          actions.push("suspend");
          containerStatus = "exited";
        }),
      resume: () =>
        Effect.sync(() => {
          actions.push("resume");
          containerStatus = "running";
        }),
      observeBoundVolume: () =>
        containerStatus === "absent"
          ? Effect.fail(
              new ProviderUnavailableError({
                providerId: desired.provider,
                operation: "observeBoundVolume",
                message: "No container",
                remediation: "None",
              }),
            )
          : Effect.succeed({
              ref: { app: ref.app, store: input.boundStore ?? ref.store },
              identity: { ...currentPhysical(), nativeName: input.boundStore ?? ref.store },
              labels: currentLabels(),
            }),
      volumeHolders: () =>
        Effect.sync(() => {
          counts.volumeHolders += 1;
          const own = { id: databaseRuntime(desired, web.name).containerId, name: "database" };
          return input.recorded === true && containerStatus === "running" ? [own, ...holders] : holders;
        }),
      run: (spec) =>
        Effect.sync(() => {
          if (input.finishedStdout !== undefined && spec.mounts?.[0]?.readOnly === false) {
            actions.push("finish");
            helperStdout = input.finishedStdout;
            return { exitCode: 0, stdout: "lando-volume-reconcile:finished-swap\n", stderr: "" };
          }
          if (spec.mounts?.[0]?.readOnly !== true) throw new Error("Offline version read must be read-only");
          counts.runHelper += 1;
          input.onHelperRead?.(counts.runHelper, controls);
          return {
            exitCode: 0,
            stdout: helperStdout,
            stderr: "",
          };
        }),
    },
    ...(input.containerStdout === undefined && input.containerRead === undefined
      ? {}
      : {
          exec: () =>
            input.containerRead ??
            Effect.succeed({ exitCode: 0, stdout: input.containerStdout ?? "", stderr: "" }),
        }),
    onPublish: (event) =>
      Effect.sync(() => {
        if (event._tag === "pre-start") input.onPreStart?.(controls);
        if (event._tag === "message.info" && event.body.startsWith("Saving a restore point of"))
          input.onBeforeCapture?.(controls);
      }),
    onStop: () => {
      actions.push("stop");
      if (input.recorded === true) containerStatus = "exited";
    },
    onDestroy: () => actions.push("teardown"),
    onApply: () =>
      Effect.gen(function* () {
        actions.push("apply");
        if (input.applyFailure === true) {
          return yield* new ProviderUnavailableError({
            providerId: desired.provider,
            operation: "apply",
            message: "Apply failed.",
            remediation: "Retry.",
          });
        }
        containerStatus = "running";
      }),
  });

  const record = recordInterruptedPublication(stateStore.service, {
    key: currentPhysical().coordinationKey,
    nativeName: ref.store,
    generation,
  });
  return { ...harness, record, target: dbTarget(desired), actions, counts, captured, snapshots };
};

test.each([
  { name: "applied plan gone (#2998)", hasApplied: false, operation: "start" as const },
  { name: "applied plan present, container absent (start)", hasApplied: true, operation: "start" as const },
  {
    name: "applied plan present, container absent (restart)",
    hasApplied: true,
    operation: "restart" as const,
  },
  {
    name: "applied plan present, container absent (rebuild)",
    hasApplied: true,
    operation: "rebuild" as const,
  },
])(
  "refuses newer retained data when $name before any apply, stop, or teardown",
  async ({ hasApplied, operation }) => {
    const db = mariadbDatabase();
    const applied = hasApplied ? versionedPlan(plan, db, "11.4") : undefined;
    const desired = versionedPlan(plan, db, "10.11");
    const f = retainedFixture({
      desired,
      ...(applied === undefined ? {} : { applied }),
      containerStatus: "absent",
      helperStdout: "populated\0+11.4.13-MariaDB\n\0",
    });
    const launch = operation === "start" ? startApp : operation === "restart" ? restartApp : rebuildApp;
    const error = await Effect.runPromise(launch({}, f.target).pipe(Effect.provide(f.layer), Effect.flip));

    expect(error).toMatchObject({
      _tag: "ServiceDataVersionError",
      dataVersion: { direction: "downgrade", evidence: "record", dataVersion: "11.4", imageVersion: "10.11" },
      message: expect.stringContaining("no container was created or replaced"),
      restorePoint: { id: "matching-point", command: "lando start --restore-point matching-point" },
    });
    expect(f.actions).toEqual([]);
    expect(f.counts.volumeHolders).toBe(0);
  },
);

test.each([
  ["older-manual", "older-manual"],
  ["wrong-generation", "matching-point"],
  ["wrong-version", "matching-point"],
  ["from-running-server", "from-running-server"],
  ["from-newer-server", "matching-point"],
  ["unknown", "matching-point"],
])("a refused start whose user named %s offers %s", async (named, offered) => {
  const f = retainedFixture({
    desired: versionedPlan(plan, mariadbDatabase(), "10.11"),
    containerStatus: "absent",
    helperStdout: "populated\0+11.4.13-MariaDB\n\0",
  });
  const error = await Effect.runPromise(
    startApp({}, f.target).pipe(
      Effect.provideService(ContinueCommand, { verb: "start", restorePoints: [named] }),
      Effect.provide(f.layer),
      Effect.flip,
    ),
  );
  expect(error).toMatchObject({
    restorePoint: { id: offered, command: `lando start --restore-point ${offered}` },
  });
});

test("snapshots that cannot be listed are not reported as missing", async () => {
  const unlisted = new DataTransferError({
    message: "The snapshot index is unreadable.",
    remediation: "Check permissions in Lando's data directory.",
  });
  const f = retainedFixture({
    desired: versionedPlan(plan, mariadbDatabase(), "10.11"),
    containerStatus: "absent",
    helperStdout: "populated\0+11.4.13-MariaDB\n\0",
    unlisted,
  });
  const error = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer), Effect.flip));
  expect(error).toMatchObject({
    _tag: "ServiceDataVersionError",
    cause: unlisted,
    remediation: expect.stringContaining(
      "could not list the snapshots of web: The snapshot index is unreadable. Check permissions in Lando's data directory.",
    ),
  });
  expect(error).not.toHaveProperty("restorePoint");
});

test("refuses unsupported older PostgreSQL data with no container before apply", async () => {
  const desired = postgresPlan("18");
  const f = retainedFixture({
    desired,
    containerStatus: "absent",
    helperStdout: "populated\0+17\n\0",
  });
  const error = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer), Effect.flip));

  expect(error).toMatchObject({
    _tag: "ServiceDataVersionError",
    dataVersion: { direction: "upgrade", evidence: "record", dataVersion: "17", imageVersion: "18" },
    message: expect.stringContaining("no container was created or replaced"),
  });
  expect(f.actions).toEqual([]);
});

test("captures an offline-volume restore point without imageIdentity for a retained in-place upgrade", async () => {
  const db = mariadbDatabase();
  const desired = versionedPlan(plan, db, "11.4");
  const f = retainedFixture({
    desired,
    containerStatus: "absent",
    helperStdout: "populated\0+10.11.9-MariaDB\n\0",
  });
  const result = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer)));

  expect(f.actions).toEqual(["capture", "apply"]);
  expect(f.captured[0]?.metadata).toEqual({
    capture: "offline-volume",
    service: web.name,
    volumeInstanceId: "retained-volume-gen",
    family: "mariadb",
    recoveryReason: "upgrade",
    dataVersion: { label: "MariaDB", series: "10.11", source: "record" },
  });
  expect(f.captured[0]?.metadata && "imageIdentity" in f.captured[0].metadata).toBe(false);
  expect(result.dataVersionChanges).toEqual([
    { service: web.name, from: "10.11", to: "11.4", restorePoint: restorePointId },
  ]);
  // On entry, after the record read, and right before the copy.
  expect(f.counts.volumeHolders).toBe(3);
});

test("noSnapshot skips retained capture while still reporting the upgrade and refusing a downgrade", async () => {
  const db = mariadbDatabase();
  const upgradeDesired = versionedPlan(plan, db, "11.4");
  const upgradeFixture = retainedFixture({
    desired: upgradeDesired,
    containerStatus: "absent",
    helperStdout: "populated\0+10.11.9-MariaDB\n\0",
  });
  const upgradeResult = await Effect.runPromise(
    startApp({ noSnapshot: true }, upgradeFixture.target).pipe(Effect.provide(upgradeFixture.layer)),
  );
  expect(upgradeFixture.actions).toEqual(["apply"]);
  expect(upgradeFixture.snapshots.size).toBe(0);
  expect(upgradeResult.dataVersionChanges).toEqual([{ service: web.name, from: "10.11", to: "11.4" }]);

  const downgradeDesired = versionedPlan(plan, db, "10.11");
  const downgradeFixture = retainedFixture({
    desired: downgradeDesired,
    containerStatus: "absent",
    helperStdout: "populated\0+11.4.13-MariaDB\n\0",
  });
  const error = await Effect.runPromise(
    startApp({ noSnapshot: true }, downgradeFixture.target).pipe(
      Effect.provide(downgradeFixture.layer),
      Effect.flip,
    ),
  );
  expect(error).toMatchObject({
    _tag: "ServiceDataVersionError",
    dataVersion: { direction: "downgrade", evidence: "record", dataVersion: "11.4", imageVersion: "10.11" },
  });
  expect(downgradeFixture.actions).toEqual([]);
});

test("fails retained capture with ServiceRestorePointError naming active volume holders before apply", async () => {
  const db = mariadbDatabase();
  const desired = versionedPlan(plan, db, "11.4");
  const f = retainedFixture({
    desired,
    containerStatus: "absent",
    helperStdout: "populated\0+10.11.9-MariaDB\n\0",
    holders: [{ id: "foreign-1", name: "stray-backup-container" }],
  });
  const error = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer), Effect.flip));

  expect(error).toMatchObject({
    _tag: "ServiceRestorePointError",
    service: web.name,
    message: expect.stringContaining("stray-backup-container"),
    remediation: expect.stringContaining("--no-snapshot"),
  });
  expect(f.actions).toEqual([]);
  expect(f.snapshots.size).toBe(0);
});

test("keeps and reports a committed retained restore point when apply fails", async () => {
  const db = mariadbDatabase();
  const desired = versionedPlan(plan, db, "11.4");
  const f = retainedFixture({
    desired,
    containerStatus: "absent",
    helperStdout: "populated\0+10.11.9-MariaDB\n\0",
    applyFailure: true,
  });
  const exit = await Effect.runPromiseExit(startApp({}, f.target).pipe(Effect.provide(f.layer)));

  if (Exit.isSuccess(exit)) throw new Error("expected apply to fail");
  const outcome = failureOutcomeFromCause(exit.cause);
  expect(outcome.failureContext?.restorePointIds).toEqual([restorePointId]);
  expect([...f.snapshots]).toEqual([restorePointId]);
  expect(f.actions).toEqual(["capture", "apply"]);
  expect(
    f.events.some((event) => event._tag === "message.info" && event.body.includes(String(restorePointId))),
  ).toBe(true);
});

test("first start with an absent volume runs no helper, no holder lookup, and no extra locateVolume", async () => {
  const db = mariadbDatabase();
  const desired = versionedPlan(plan, db, "11.4");
  const f = retainedFixture({
    desired,
    containerStatus: "absent",
    volumePresence: "absent",
  });
  const result = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer)));

  expect(result.dataVersionChanges).toBeUndefined();
  expect(f.actions).toEqual(["apply"]);
  expect(f.counts.pullHelper).toBe(0);
  expect(f.counts.runHelper).toBe(0);
  expect(f.counts.volumeHolders).toBe(0);
  expect(f.events.some((event) => event._tag === "message.warn")).toBe(false);
  // Warm start on the same series also adds zero helper/holder/inspect calls for data version.
  const warm = retainedFixture({
    desired,
    applied: desired,
    containerStatus: "running",
    volumePresence: "present",
  });
  const warmResult = await Effect.runPromise(startApp({}, warm.target).pipe(Effect.provide(warm.layer)));
  expect(warmResult.dataVersionChanges).toBeUndefined();
  expect(warm.counts.pullHelper).toBe(0);
  expect(warm.counts.runHelper).toBe(0);
  expect(warm.counts.volumeHolders).toBe(0);
  expect(warm.counts.inspect).toBe(0);
});

test.each([
  { name: "empty volume", desiredImage: "8.4", stdout: "empty\0-\0-\0", expectWarning: false },
  {
    name: "equal verified version",
    desiredImage: "8.4",
    stdout: `populated\0-\0+${mysqlHeader84}\0`,
    expectWarning: false,
  },
  {
    name: "floor equal to desired series",
    desiredImage: "8.4",
    stdout: `populated\0+{"version":"8.4.13"}\0+${mysqlHeader80}\0`,
    expectWarning: true,
  },
  { name: "unavailable record", desiredImage: "8.4", stdout: "populated\0-\0-\0", expectWarning: true },
])(
  "retained volume with $name proceeds without capture (warn=$expectWarning)",
  async ({ desiredImage, stdout, expectWarning }) => {
    const desired = mysqlPlan(desiredImage);
    const f = retainedFixture({
      desired,
      containerStatus: "absent",
      helperStdout: stdout,
    });
    const result = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer)));

    expect(f.actions).toEqual(["apply"]);
    expect(f.snapshots.size).toBe(0);
    expect(result.dataVersionChanges).toBeUndefined();
    const warnings = f.events.filter(
      (event) => event._tag === "message.warn" && event.code === "LANDO_DATABASE_VERSION_UNVERIFIED",
    );
    expect(warnings.length).toBe(expectWarning ? 1 : 0);
  },
);

test("floor above desired series refuses with ServiceDataVersionError and takes no snapshot", async () => {
  const desired = mysqlPlan("8.0");
  const f = retainedFixture({
    desired,
    containerStatus: "absent",
    helperStdout: `populated\0+{"version":"8.4.13"}\0+${mysqlHeader80}\0`,
  });
  const error = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer), Effect.flip));

  expect(error).toMatchObject({
    _tag: "ServiceDataVersionError",
    dataVersion: { direction: "downgrade", evidence: "record", dataVersion: "8.4", imageVersion: "8.0" },
  });
  expect(f.actions).toEqual([]);
  expect(f.snapshots.size).toBe(0);
});

test("floor below desired series never labels a snapshot as verified", async () => {
  const desired = mysqlPlan("9.7");
  const f = retainedFixture({
    desired,
    containerStatus: "absent",
    helperStdout: `populated\0+{"version":"8.4.13"}\0+${mysqlHeader80}\0`,
  });
  const result = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer)));

  expect(f.actions).toEqual(["apply"]);
  expect(f.snapshots.size).toBe(0);
  expect(result.dataVersionChanges).toBeUndefined();
  expect(
    f.events.some(
      (event) => event._tag === "message.warn" && event.code === "LANDO_DATABASE_VERSION_UNVERIFIED",
    ),
  ).toBe(true);
});

/** `applied` as a custom image leaves it: the version is unknown. */
const withoutSeries = (applied: AppPlan): AppPlan => {
  const service = applied.services[web.name];
  if (service?.dataVersion?.series === undefined) throw new Error("expected series");
  const { image: _dropped, imageId: _imageId, ...series } = service.dataVersion.series;
  return makeAppPlanFixture({
    ...applied,
    services: {
      ...applied.services,
      [web.name]: {
        ...service,
        artifact: { kind: "ref", ref: "custom:latest" },
        dataVersion: { ...service.dataVersion, series },
      },
    },
    primaryService: applied.primaryService,
  });
};

test("a stopped container with an unknown applied series is still checked offline", async () => {
  const db = mariadbDatabase();
  const desired = versionedPlan(plan, db, "10.11");
  const applied = withoutSeries(versionedPlan(plan, db, "11.4"));
  const f = retainedFixture({
    desired,
    applied,
    containerStatus: "exited",
    helperStdout: "populated\0+11.4.13-MariaDB\n\0",
  });
  const error = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer), Effect.flip));

  expect(error).toMatchObject({
    _tag: "ServiceDataVersionError",
    dataVersion: { direction: "downgrade", evidence: "record", dataVersion: "11.4", imageVersion: "10.11" },
  });
  expect(f.actions).toEqual([]);
});

test("storage:reset skips the offline data version check for a store being reset", async () => {
  const db = mariadbDatabase();
  const desired = versionedPlan(plan, db, "10.11");
  const f = retainedFixture({
    desired,
    containerStatus: "absent",
    helperStdout: "populated\0+11.4.13-MariaDB\n\0",
  });
  await Effect.runPromise(
    withStorageResetActivation(
      {
        operation: "start",
        target: f.target,
        services: [web.name],
        signal: undefined,
        managed: undefined,
        resetStorage: { scope: { kind: "service" } },
      },
      () => Effect.void,
    ).pipe(Effect.provide(f.layer)),
  );
  expect(f.counts.runHelper).toBe(0);
  expect(f.counts.pullHelper).toBe(0);
});

const changedByHook = (
  containerStatus: "absent" | "exited",
  changes: Pick<Parameters<typeof retainedFixture>[0], "onPreStart" | "onBeforeCapture">,
) => {
  const db = mariadbDatabase();
  return retainedFixture({
    desired: versionedPlan(plan, db, "11.4"),
    ...(containerStatus === "exited" ? { applied: versionedPlan(plan, db, "10.11") } : {}),
    containerStatus,
    helperStdout: "populated\0+10.11.9-MariaDB\n\0",
    ...changes,
  });
};

test.each(["absent", "exited"] as const)(
  "refuses another volume that replaced the admitted one (container %s)",
  async (containerStatus) => {
    // After the coordination verified the volume, so only capture's own check can see it.
    const f = changedByHook(containerStatus, {
      onBeforeCapture: ({ setGeneration }) => setGeneration("replaced-generation"),
    });
    const error = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer), Effect.flip));
    expect(error).toMatchObject({
      _tag: "ServiceRestorePointError",
      service: web.name,
      message: expect.stringContaining("another volume replaced"),
    });
    expect(f.actions).toEqual([]);
  },
);

test.each(["absent", "exited"] as const)(
  "a hook that leaves older data gets a point labelled with it (container %s)",
  async (containerStatus) => {
    const f = changedByHook(containerStatus, {
      onPreStart: ({ setHelperStdout }) => setHelperStdout("populated\0+10.6.18-MariaDB\n\0"),
    });
    const result = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer)));
    expect(f.captured[0]?.metadata?.dataVersion).toEqual({
      label: "MariaDB",
      series: "10.6",
      source: "record",
    });
    expect(result.dataVersionChanges).toEqual([
      { service: web.name, from: "10.6", to: "11.4", restorePoint: restorePointId },
    ]);
  },
);

test.each([
  ["absent", "populated\0+11.4.2-MariaDB\n\0"],
  ["exited", "populated\0+11.4.2-MariaDB\n\0"],
  ["absent", "empty\0-\0"],
] as const)(
  "a hook that leaves nothing to upgrade starts without a point (container %s)",
  async (container, disk) => {
    const f = changedByHook(container, { onPreStart: ({ setHelperStdout }) => setHelperStdout(disk) });
    const result = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer)));
    expect(f.actions).toEqual(["apply"]);
    expect(result.dataVersionChanges).toBeUndefined();
    expect(f.events.some((event) => event._tag === "message.info" && /Moving web/u.test(event.body))).toBe(
      false,
    );
  },
);

test("a hook that leaves newer data is refused before a container is created", async () => {
  const f = changedByHook("absent", {
    onPreStart: ({ setHelperStdout }) => setHelperStdout("populated\0+11.8.2-MariaDB\n\0"),
  });
  const error = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer), Effect.flip));
  expect(error).toMatchObject({
    _tag: "ServiceDataVersionError",
    dataVersion: { direction: "downgrade", dataVersion: "11.8" },
  });
  expect(f.actions).toEqual([]);
});

test("a container-less volume whose record became unreadable gets an unverified point", async () => {
  const f = changedByHook("absent", {
    onPreStart: ({ setHelperStdout }) => setHelperStdout("populated\0-\0"),
  });
  const result = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer)));
  expect(f.actions).toEqual(["capture", "apply"]);
  expect(f.captured[0]?.metadata).toMatchObject({
    capture: "offline-volume",
    dataVersion: { label: "MariaDB", series: "10.11", source: "applied-plan" },
  });
  expect(result.dataVersionChanges).toEqual([
    { service: web.name, from: "10.11", to: "11.4", restorePoint: restorePointId },
  ]);
  const text = f.events.flatMap((event) =>
    event._tag === "message.info" || event._tag === "message.warn" ? [event.body] : [],
  );
  expect(text.some((body) => body.includes("could not be verified: "))).toBe(true);
  expect(text.some((body) => body.includes("could not confirm that its data is from MariaDB 10.11"))).toBe(
    true,
  );
});

test.each(["absent", "exited"] as const)(
  "a volume that shows an interrupted restore is finished and read again before its version is judged (container %s)",
  async (containerStatus) => {
    const db = mariadbDatabase();
    const f = retainedFixture({
      desired: versionedPlan(plan, db, "11.4"),
      ...(containerStatus === "exited" ? { applied: versionedPlan(plan, db, "10.11") } : {}),
      containerStatus,
      helperStdout: "interrupted\0-\0",
      finishedStdout: "populated\0+11.8.2-MariaDB\n\0",
    });
    const error = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer), Effect.flip));
    expect(error).toMatchObject({
      _tag: "ServiceDataVersionError",
      dataVersion: { direction: "downgrade", dataVersion: "11.8" },
    });
    expect(f.actions).toEqual(["finish"]);
    expect(f.events).toContainEqual(
      expect.objectContaining({ body: "Finished an interrupted restore, import, or upgrade of web." }),
    );
  },
);

test.each([startApp, restartApp])(
  "a running database on half-replaced data is judged by the finished data, never restarted (%p)",
  async (launch) => {
    const db = mariadbDatabase();
    const run = async (finished: string) => {
      const f = retainedFixture({
        desired: versionedPlan(plan, db, "10.11"),
        applied: versionedPlan(plan, db, "11.4"),
        containerStatus: "running",
        helperStdout: `populated\0+${finished}-MariaDB\n\0`,
        finishedStdout: `populated\0+${finished}-MariaDB\n\0`,
        recorded: true,
      });
      await Effect.runPromise(f.record);
      return { f, exit: await Effect.runPromiseExit(launch({}, f.target).pipe(Effect.provide(f.layer))) };
    };
    // The restore brought back data the desired version opens, though the old container ran a newer one.
    const compatible = await run("10.11.9");
    expect(Exit.isSuccess(compatible.exit)).toBe(true);
    expect(compatible.f.actions.slice(0, 2)).toEqual(["stop", "finish"]);
    expect(compatible.f.actions.at(-1)).toBe("apply");

    const newer = await run("11.8.2");
    expect(Exit.isFailure(newer.exit)).toBe(true);
    if (Exit.isFailure(newer.exit))
      expect(failureOutcomeFromCause(newer.exit.cause).error).toMatchObject({
        _tag: "ServiceDataVersionError",
        dataVersion: { direction: "downgrade", evidence: "record", dataVersion: "11.8" },
      });
    expect(newer.f.actions).toEqual(["stop", "finish"]);
  },
);

test("an interruption that appears after admission is finished before the restore point is taken", async () => {
  const db = mariadbDatabase();
  const f = retainedFixture({
    desired: versionedPlan(plan, db, "11.4"),
    containerStatus: "absent",
    helperStdout: "populated\0+10.11.9-MariaDB\n\0",
    finishedStdout: "populated\0+10.6.18-MariaDB\n\0",
    onPreStart: ({ setHelperStdout }) => setHelperStdout("interrupted\0-\0"),
  });
  await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer)));
  expect(f.actions).toEqual(["finish", "capture", "apply"]);
  expect(f.captured[0]?.metadata?.dataVersion).toEqual({
    label: "MariaDB",
    series: "10.6",
    source: "record",
  });
});

test("equal data under a type that cannot upgrade in place starts", async () => {
  const f = retainedFixture({ desired: postgresPlan("18"), helperStdout: "populated\0+18\n\0" });
  await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer)));
  expect(f.actions).toEqual(["apply"]);
});

test.each([
  ["api", "db"],
  ["db", "api"],
] as const)("%s needing no point keeps the point taken for %s", async (current, upgraded) => {
  const services = [ServiceName.make("api"), ServiceName.make("db")];
  const base = makeAppPlanFixture({
    ...plan,
    services: Object.fromEntries(
      services.map((name) => [
        name,
        versionedService(
          { ...mariadbDatabase(), name, dependsOn: [] },
          { image: "11.4", store: `${name}-data` },
        ),
      ]),
    ),
    stores: services.map((name) => ({ name: `${name}-data`, scope: "service", kind: "data" })),
    primaryService: services[0],
  });
  let hooked = false;
  let status: "absent" | "running" = "absent";
  const saved: string[] = [];
  const harness = makeHarness({
    plannedApp: unstamped(base),
    appliedPlans: [],
    resolveAppliedPlan: () => Effect.succeed(undefined),
    onPublish: (event) =>
      Effect.sync(() => {
        if (event._tag === "pre-start") hooked = true;
      }),
    dataMoverLayer: Layer.succeed(DataMover, {
      ...emptySnapshots,
      snapshot: (store, _options, onCommit) =>
        Effect.sync(() => {
          saved.push(store.store);
          const handle = { id: restorePointId, ownerKey: planAppIdentity(base).ownerKey, store };
          onCommit?.(handle);
          return handle;
        }),
    }),
    inspect: (target) =>
      Effect.succeed({
        app: target.app,
        appRoot: planAppIdentity(base).appRoot,
        service: target.service,
        providerId: base.provider,
        status,
        publications: { status: "missing" as const },
        mounts: { status: "missing" as const },
      }),
    locateVolume: (ref) => {
      const store = base.stores.find(({ name }) => name === ref.store);
      if (store === undefined) return Effect.die(`unknown store ${ref.store}`);
      const generation = `${ref.store}-gen`;
      const location = { coordinationKey: `pair:${ref.store}`, nativeName: ref.store };
      return Effect.succeed({
        ...location,
        presence: "present" as const,
        identity: {
          ...location,
          generation,
          ownerRoot: planAppIdentity(base).appRoot,
          origin: "created" as const,
        },
        labels: {
          [APP_LABEL]: planDataId(base),
          [STORE_LABEL]: store.name,
          [STORAGE_SCOPE_LABEL]: store.scope,
          [VOLUME_INSTANCE_LABEL]: generation,
          ...volumeOwnershipLabels(base, store),
        },
      });
    },
    onApply: () => {
      status = "running";
    },
    providerOverrides: {
      capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true },
      pullArtifact: (spec) => Effect.succeed(pulledDatabaseImage(spec, base.provider)),
      volumeHolders: () => Effect.succeed([]),
      run: (spec) =>
        Effect.sync(() => ({
          exitCode: 0,
          stdout:
            hooked && spec.mounts?.[0]?.store === `${current}-data`
              ? "populated\0+11.4.2-MariaDB\n\0"
              : "populated\0+10.11.9-MariaDB\n\0",
          stderr: "",
        })),
    },
  });
  const result = await Effect.runPromise(
    startApp({}, dbTarget(unstamped(base))).pipe(Effect.provide(harness.layer)),
  );
  expect(saved).toEqual([`${upgraded}-data`]);
  expect(result.dataVersionChanges).toEqual([
    { service: ServiceName.make(upgraded), from: "10.11", to: "11.4", restorePoint: restorePointId },
  ]);
});

test("refuses offline capture when a holder appears during the capture helper read", async () => {
  const db = mariadbDatabase();
  const desired = versionedPlan(plan, db, "11.4");
  const f = retainedFixture({
    desired,
    containerStatus: "absent",
    helperStdout: "populated\0+10.11.9-MariaDB\n\0",
    onHelperRead: (readNumber, { setHolders }) => {
      if (readNumber === 2) setHolders([{ id: "late-1", name: "late-external-writer" }]);
    },
  });
  const error = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer), Effect.flip));

  expect(error).toMatchObject({
    _tag: "ServiceRestorePointError",
    service: web.name,
    message: expect.stringContaining("late-external-writer"),
  });
  expect(f.actions).toEqual([]);
  expect(f.snapshots.size).toBe(0);
});

test("refuses stopped-container capture when the container starts running during the capture helper read", async () => {
  const db = mariadbDatabase();
  const applied = versionedPlan(plan, db, "10.11");
  const desired = versionedPlan(plan, db, "11.4");
  const f = retainedFixture({
    desired,
    applied,
    containerStatus: "exited",
    helperStdout: "populated\0+10.11.9-MariaDB\n\0",
    onHelperRead: (readNumber, { setContainerStatus }) => {
      if (readNumber === 2) setContainerStatus("running");
    },
  });
  const error = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer), Effect.flip));

  expect(error).toMatchObject({
    _tag: "ServiceRestorePointError",
    service: web.name,
  });
  expect(f.actions).toEqual([]);
  expect(f.snapshots.size).toBe(0);
});

test("stopped fallback keeps unverified capture and warns once with services.<name>.type remediation", async () => {
  const db = mariadbDatabase();
  const applied = versionedPlan(plan, db, "10.11");
  const desired = versionedPlan(plan, db, "11.4");
  const f = retainedFixture({
    desired,
    applied,
    containerStatus: "exited",
    helperStdout: "populated\0-\0",
  });
  const result = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer)));

  expect(f.actions).toEqual(["capture", "apply"]);
  expect(f.captured[0]?.metadata?.dataVersion).toEqual({
    label: "MariaDB",
    series: "10.11",
    source: "applied-plan",
  });
  expect(result.dataVersionChanges).toEqual([
    { service: web.name, from: "10.11", to: "11.4", restorePoint: restorePointId },
  ]);
  expect(
    f.events.filter(
      (event) => event._tag === "message.warn" && event.code === "LANDO_DATABASE_VERSION_UNVERIFIED",
    ),
  ).toMatchObject([{ remediation: expect.stringMatching(/services\.web\.type/u) }]);
});

test.each([
  {
    reason: "volume gone",
    mutate: (c: { setVolumePresence: (v: "absent") => void }) => c.setVolumePresence("absent"),
  },
  { reason: "volume unproven", mutate: (c: { setVolumeUnproven: () => void }) => c.setVolumeUnproven() },
  {
    reason: "container present",
    mutate: (c: { setContainerStatus: (v: "running") => void }) => c.setContainerStatus("running"),
  },
])("offline capture refusal for $reason does not show disk-space remediation", async ({ mutate }) => {
  const db = mariadbDatabase();
  const desired = versionedPlan(plan, db, "11.4");
  const f = retainedFixture({
    desired,
    containerStatus: "absent",
    helperStdout: "populated\0+10.11.9-MariaDB\n\0",
    onBeforeCapture: mutate,
  });
  const error = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer), Effect.flip));

  expect(error._tag).toBe("ServiceRestorePointError");
  if (error._tag === "ServiceRestorePointError") {
    expect(error.remediation).not.toMatch(/free disk space/i);
  }
  expect(f.actions).toEqual([]);
  expect(f.snapshots.size).toBe(0);
});

const unverifiedWarnings = (f: ReturnType<typeof retainedFixture>) =>
  f.events.filter(
    (event) => event._tag === "message.warn" && event.code === "LANDO_DATABASE_VERSION_UNVERIFIED",
  );
const knownUpgrade = (
  containerStatus: "absent" | "exited",
  unreadable: Pick<
    Parameters<typeof retainedFixture>[0],
    "helperStdout" | "volumeUnproven" | "helperPullFailure" | "volumePresence"
  >,
) =>
  retainedFixture({
    desired: mysqlPlan("8.4"),
    applied: mysqlPlan("8.0"),
    containerStatus,
    helperStdout: `populated\0-\0+${mysqlHeader80}\0`,
    ...unreadable,
  });

test.each([
  ["absent", "no version record", "populated\0-\0-\0"],
  ["absent", "an unfinished dictionary upgrade", "populated\0-\0!mysql_dd_upgrade_info\0"],
  ["exited", "an unfinished dictionary upgrade", "populated\0-\0!mysql_dd_upgrade_info\0"],
] as const)(
  "a known upgrade of unreadable data gets an unverified point (container %s, %s)",
  async (containerStatus, _reason, helperStdout) => {
    const f = knownUpgrade(containerStatus, { helperStdout });
    const result = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer)));

    expect(f.actions).toEqual(["capture", "apply"]);
    expect(f.captured[0]?.metadata?.capture).toBe(
      containerStatus === "absent" ? "offline-volume" : undefined,
    );
    expect(f.captured[0]?.metadata?.dataVersion).toEqual({
      label: "MySQL",
      series: "8.0",
      source: "applied-plan",
    });
    expect(result.dataVersionChanges).toEqual([
      { service: web.name, from: "8.0", to: "8.4", restorePoint: restorePointId },
    ]);
    expect(unverifiedWarnings(f)).toHaveLength(1);
  },
);

test.each([
  ["absent", "the volume is unproven", { volumeUnproven: true }],
  ["absent", "the helper image cannot be pulled", { helperPullFailure: true }],
  ["exited", "the helper image cannot be pulled", { helperPullFailure: true }],
] as const)(
  "a known upgrade that cannot be saved refuses unless --no-snapshot (container %s, %s)",
  async (containerStatus, _reason, unreadable) => {
    const f = knownUpgrade(containerStatus, unreadable);
    const error = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer), Effect.flip));
    expect(error).toMatchObject({
      _tag: "ServiceRestorePointError",
      service: web.name,
      dataVersion: { label: "MySQL", from: "8.0", to: "8.4" },
      remediation: expect.stringContaining("--no-snapshot"),
    });
    expect(f.actions).toEqual([]);

    const skipped = knownUpgrade(containerStatus, unreadable);
    await Effect.runPromise(
      startApp({ noSnapshot: true }, skipped.target).pipe(Effect.provide(skipped.layer)),
    );
    expect(skipped.actions).toEqual(["apply"]);
    expect(unverifiedWarnings(skipped)).toHaveLength(1);
  },
);

test("a known upgrade whose container and volume are both gone is a plain first start", async () => {
  const f = knownUpgrade("absent", { volumePresence: "absent" });
  const result = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer)));
  expect(f.actions).toEqual(["apply"]);
  expect(f.counts.pullHelper).toBe(0);
  expect(result.dataVersionChanges).toBeUndefined();
  expect(unverifiedWarnings(f)).toEqual([]);
});

const runningUnfinishedUpgrade = (from: string, to: string) =>
  retainedFixture({
    desired: mysqlPlan(to),
    applied: mysqlPlan(from),
    containerStatus: "running",
    containerStdout: "-\0!mysql_dd_upgrade_info\0",
    helperStdout: "populated\0-\0!mysql_dd_upgrade_info\0",
  });

test("a running server with an unfinished dictionary upgrade is saved before a known upgrade", async () => {
  const f = runningUnfinishedUpgrade("8.0", "8.4");
  const result = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer)));
  expect(f.actions).toEqual(["suspend", "capture", "apply"]);
  expect(f.captured[0]?.metadata?.dataVersion).toEqual({
    label: "MySQL",
    series: "8.0",
    source: "applied-plan",
  });
  expect(result.dataVersionChanges).toEqual([
    { service: web.name, from: "8.0", to: "8.4", restorePoint: restorePointId },
  ]);
  expect(unverifiedWarnings(f)).toHaveLength(1);
});

test("a running server with an unfinished dictionary upgrade warns when no upgrade is known", async () => {
  const f = runningUnfinishedUpgrade("8.4", "8.0");
  await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer)));
  expect(f.actions).toEqual(["apply"]);
  expect(unverifiedWarnings(f)).toMatchObject([
    { context: { service: web.name, reason: expect.stringContaining("mysql_dd_upgrade_info") } },
  ]);
});

const runningUpgrade = (
  input: Partial<Parameters<typeof retainedFixture>[0]> & {
    readonly extraMount?: ServicePlan["mounts"][number];
  } = {},
) => {
  const { extraMount, ...rest } = input;
  const withMount = (app: AppPlan): AppPlan => {
    const service = app.services[web.name];
    if (extraMount === undefined || service === undefined) return app;
    return {
      ...app,
      services: { ...app.services, [web.name]: { ...service, mounts: [...service.mounts, extraMount] } },
    };
  };
  return retainedFixture({
    desired: withMount(mysqlPlan("8.4")),
    applied: withMount(mysqlPlan("8.0")),
    containerStatus: "running",
    containerStdout: `-\0+${mysqlHeader80}\0`,
    helperStdout: `populated\0-\0+${mysqlHeader80}\0`,
    ...rest,
  });
};
const containerGone = new ProviderUnavailableError({
  providerId: plan.provider,
  operation: "exec",
  message: "Container is gone.",
  remediation: "Retry.",
});

const expectVerifiedPoint = (f: ReturnType<typeof runningUpgrade>, changes: unknown) => {
  expect(f.actions).toEqual(["suspend", "capture", "apply"]);
  // Capture read the stopped data itself.
  expect(f.captured[0]?.metadata?.dataVersion).toEqual({ label: "MySQL", series: "8.0", source: "record" });
  expect(changes).toEqual([{ service: web.name, from: "8.0", to: "8.4", restorePoint: restorePointId }]);
  expect(unverifiedWarnings(f)).toEqual([]);
};

test.each([
  ["the read fails", { containerRead: Effect.fail(containerGone) }],
  ["the read never answers", { containerRead: Effect.never }],
  ["the provider can't run commands in it", { serviceExec: false }],
] as const)(
  "a known upgrade of a running server is saved when %s",
  async (_reason, input) => {
    const f = runningUpgrade(input);
    const result = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer)));
    expectVerifiedPoint(f, result.dataVersionChanges);
  },
  15_000,
);

test.each(["its current name", "an earlier name"] as const)(
  "a failed look at one applied plan doesn't hide the upgrade recorded under %s",
  async (known) => {
    const current = mysqlPlan("8.0");
    const earlier: AppPlan = { ...current, id: AppId.make("earlier-name"), name: "earlier-name" };
    const [upgraded, unknown] = known === "its current name" ? [current, earlier] : [earlier, current];
    const f = runningUpgrade({
      applied: upgraded,
      appliedPlans: [current, earlier].map((entry) => (entry === unknown ? withoutSeries(entry) : entry)),
      containerRead: Effect.fail(containerGone),
    });
    const result = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer)));
    expect(f.actions).toEqual(["suspend", "capture", "teardown", "apply"]);
    expect(result.dataVersionChanges).toEqual([
      { service: web.name, from: "8.0", to: "8.4", restorePoint: restorePointId },
    ]);
  },
);

test("a restarting database under the app's earlier name is refused with the whole-app stop", async () => {
  const earlier: AppPlan = { ...mysqlPlan("8.0"), id: AppId.make("earlier-name"), name: "earlier-name" };
  const f = runningUpgrade({ applied: earlier, appliedPlans: [earlier], containerStatus: "restarting" });
  const error = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer), Effect.flip));
  expect(error).toMatchObject({
    _tag: "ServiceRestorePointError",
    remediation: expect.stringContaining("Run `lando stop`, then retry"),
  });
  expect(f.actions).toEqual([]);
});

/** An upgrade to `text` was cut short, so the history names it while the dictionary still says 8.0. */
const conflictingRecords = (text: string) => {
  const records = `+{"version":"${text}.13"}\0+${mysqlHeader80}\0`;
  return { containerStdout: records, helperStdout: `populated\0${records}` };
};

test("conflicting records on a running server don't hide a known upgrade", async () => {
  const f = runningUpgrade(conflictingRecords("8.4"));
  const result = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer)));
  expect(f.actions).toEqual(["suspend", "capture", "apply"]);
  expect(f.captured[0]?.metadata?.dataVersion).toEqual({
    label: "MySQL",
    series: "8.0",
    source: "applied-plan",
  });
  expect(result.dataVersionChanges).toEqual([
    { service: web.name, from: "8.0", to: "8.4", restorePoint: restorePointId },
  ]);
  expect(unverifiedWarnings(f)).toHaveLength(1);
});

test("conflicting records on a running server warn when no upgrade is known", async () => {
  const applied = withoutSeries(mysqlPlan("8.0"));
  const f = runningUpgrade({ ...conflictingRecords("8.4"), applied });
  await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer)));
  expect(f.actions).toEqual(["apply"]);
  expect(unverifiedWarnings(f)).toMatchObject([
    { context: { service: web.name, reason: expect.stringContaining("conflicting version records") } },
  ]);
});

const NESTED: ServicePlan["mounts"][number] = {
  type: "volume",
  store: "dictionary",
  target: PortablePath.make("/var/lib/mysql/mysql.ibd"),
  readOnly: false,
};
test.each([
  ["it is restarting", { containerStatus: "restarting" }, "Run `lando stop --service web`, then retry"],
  ["it is paused", { containerStatus: "paused" }, "Unpause it with your container runtime, then retry"],
  ["it belongs to another folder", { containerRoot: AbsolutePath.make("/foreign") }, "retry"],
  ["it mounts another volume", { boundStore: "foreign" }, "Inspect the volume mounted by web"],
  ["a nested mount hides a version record", { extraMount: NESTED }, "database volume mount"],
] as const)(
  "a known upgrade is refused unless --no-snapshot when %s",
  async (_reason, input, remediation) => {
    for (const launch of [startApp, restartApp, rebuildApp]) {
      const f = runningUpgrade(input);
      const error = await Effect.runPromise(launch({}, f.target).pipe(Effect.provide(f.layer), Effect.flip));
      expect(error).toMatchObject({
        _tag: "ServiceRestorePointError",
        service: web.name,
        dataVersion: { label: "MySQL", from: "8.0", to: "8.4" },
        remediation: expect.stringContaining(remediation),
      });
      if (error._tag === "ServiceRestorePointError") expect(error.remediation).toContain("--no-snapshot");
      expect(f.actions).toEqual([]);
    }
    const skipped = runningUpgrade(input);
    await Effect.runPromise(
      startApp({ noSnapshot: true }, skipped.target).pipe(Effect.provide(skipped.layer)),
    );
    expect(skipped.actions).toEqual(["apply"]);
    expect(unverifiedWarnings(skipped)).toHaveLength(1);
  },
);
