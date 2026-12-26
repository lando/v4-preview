import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  APP_LABEL,
  PROVIDER_LABEL,
  STORE_LABEL,
  VOLUME_INSTANCE_LABEL,
} from "@lando/container-runtime/labels";
import { STORAGE_SCOPE_LABEL } from "@lando/container-runtime/volume-classes";
import { volumeOwnershipLabels } from "@lando/container-runtime/volume-ownership";
import { makeDataMoverService } from "@lando/data-mover/service";
import { makeLandoPaths } from "@lando/paths";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  LoadScopedLandofile,
  NamedLandofile,
  PortNumber,
  PortablePath,
  ProviderId,
  type ServiceDataVersion,
  ServiceName,
  type SnapshotMetadata,
  type VolumeLocator,
  appliedPlanRecord,
  planAppIdentity,
} from "@lando/sdk/schema";
import {
  AppPlanner,
  CommandConfirmation,
  DataMover,
  EnvironmentValueResolver,
  EventService,
  PathsService,
  RuntimeCwd,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  ServiceReadiness,
  StateStore,
  UserAppResolver,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeExecutableAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { databaseMigrationUnsettled } from "@lando/state-store/database-migration";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import * as DiskStateStore from "@lando/state-store/service";
import { requireExclusiveVolumeLock, withPhysicalVolumeLock } from "@lando/state-store/volume-lock";
import { readVolumePublication, volumePublication } from "@lando/state-store/volume-publication";
import { type Context, DateTime, Effect, Layer, Schema, Stream } from "effect";
import { runDbCommand } from "../src/command-runtime.ts";
import type { DbCommandInput } from "../src/command-types.ts";
import { renderRecoveryHint } from "../src/commands/recovery-hint.ts";
import { renderDbSnapshots } from "../src/commands/snapshots.ts";
import type { DbCommandResult } from "../src/schemas.ts";
import { refuseConfirmation } from "./support/fakes.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const providerId = ProviderId.make("test");
const serviceName = ServiceName.make("database");
const storeName = "sql-app_database_data";

const seriesPoint = {
  capture: "offline-volume",
  service: serviceName,
  volumeInstanceId: "vol-gen-1",
  family: "mysql",
  dataVersion: { label: "MySQL", series: "8.0", source: "record" },
  recoveryReason: "upgrade",
} as const;

const manualPoint = {
  service: serviceName,
  volumeInstanceId: "vol-gen-1",
  family: "mysql",
  version: "8.0.46",
  imageIdentity: "sha256:mysql-8046",
  recoveryReason: "manual",
} as const;

const mysqlContract = (image: string): ServiceDataVersion => ({
  label: "MySQL",
  target: PortablePath.make("/var/lib/mysql"),
  series: {
    image,
    depth: 2,
    records: [
      {
        path: PortablePath.make("/var/lib/mysql/mysql_upgrade_history"),
        pattern: "([0-9]+\\.[0-9]+\\.[0-9]+)",
      },
    ],
    upgrade: "in-place",
  },
  refusals: [],
});

const postgresContract = (image: string): ServiceDataVersion => ({
  label: "PostgreSQL",
  target: PortablePath.make("/var/lib/postgresql/data"),
  series: {
    image,
    depth: 1,
    records: [
      {
        path: PortablePath.make("/var/lib/postgresql/data/PG_VERSION"),
        pattern: "^(\\d+)",
      },
    ],
    upgrade: "unsupported",
  },
  refusals: [],
});

const mariadbContract = (image: string): ServiceDataVersion => ({
  label: "MariaDB",
  target: PortablePath.make("/var/lib/mysql"),
  series: {
    image,
    depth: 2,
    records: [
      {
        path: PortablePath.make("/var/lib/mysql/mariadb_upgrade_info"),
        pattern: "^(\\d+\\.\\d+\\.\\d+)",
      },
    ],
    upgrade: "in-place",
  },
  refusals: [],
});

const makePlan = (
  root: string,
  series: string,
  options: {
    readonly family?: "mysql" | "mariadb" | "postgres" | "mongodb";
    readonly imageRef?: string;
    readonly sqlite?: { readonly path: string };
    readonly storeScope?: "app" | "service" | "global";
    readonly noDataVersionContract?: boolean;
    readonly omitSeriesImage?: boolean;
    readonly subpath?: string;
    readonly sharedWithService?: string;
    readonly scheduled?: boolean;
  } = {},
) => {
  const {
    family = "mysql",
    imageRef,
    sqlite,
    storeScope = "service",
    noDataVersionContract = false,
    omitSeriesImage = false,
    subpath,
    sharedWithService,
    scheduled = false,
  } = options;
  const identity = planAppIdentity({ root: AbsolutePath.make(root) });
  const contract: ServiceDataVersion | undefined =
    family === "mongodb"
      ? undefined
      : family === "postgres"
        ? postgresContract(series)
        : family === "mariadb"
          ? mariadbContract(series)
          : mysqlContract(series);
  const effectiveContract: ServiceDataVersion | undefined =
    contract !== undefined && omitSeriesImage && contract.series !== undefined
      ? {
          ...contract,
          series: {
            imageId: "sha256:unversioned",
            depth: contract.series.depth,
            records: contract.series.records,
            upgrade: contract.series.upgrade,
          },
        }
      : contract;
  const targetMount =
    family === "postgres" ? "/var/lib/postgresql/data" : family === "mongodb" ? "/data/db" : "/var/lib/mysql";
  const port = family === "postgres" ? 5432 : family === "mongodb" ? 27017 : 3306;
  const effectiveImageRef = imageRef ?? `${family === "mongodb" ? "mongo" : family}:${series}`;
  return makeExecutableAppPlanFixture({
    id: AppId.make("sql-app"),
    name: "sql-app",
    slug: "sql-app",
    root: AbsolutePath.make(root),
    identity,
    provider: providerId,
    stores: [
      {
        name: storeName,
        kind: "data",
        scope: storeScope,
      },
    ],
    services: {
      [serviceName]: makeServicePlanFixture({
        name: serviceName,
        type: sqlite === undefined ? `${family}:${series}` : "php:8.3",
        serviceTypeId: sqlite === undefined ? family : "php",
        provider: providerId,
        artifact: { kind: "ref", ref: sqlite === undefined ? effectiveImageRef : "php:8.3" },
        mounts:
          sqlite === undefined
            ? [
                {
                  type: "volume",
                  store: storeName,
                  target: PortablePath.make(targetMount),
                  readOnly: false,
                  ...(subpath === undefined ? {} : { subpath }),
                },
              ]
            : [],
        endpoints:
          sqlite === undefined
            ? [
                {
                  kind: "published",
                  port,
                  protocol: "tcp",
                  name: "database",
                  publication: { hostPort: port },
                },
              ]
            : [],
        extensions: {},
        ...(sqlite === undefined
          ? {
              connection: {
                family,
                port: PortNumber.make(port),
                creds: { user: "lando", password: "test-only", database: "sql-app" },
              },
              ...(noDataVersionContract || effectiveContract === undefined
                ? {}
                : { dataVersion: effectiveContract }),
            }
          : { sqlite }),
      }),
      ...(sharedWithService === undefined
        ? {}
        : {
            [ServiceName.make(sharedWithService)]: makeServicePlanFixture({
              name: ServiceName.make(sharedWithService),
              type: "php:8.3",
              serviceTypeId: "php",
              provider: providerId,
              artifact: { kind: "ref", ref: "php:8.3" },
              mounts: [
                {
                  type: "volume",
                  store: storeName,
                  target: PortablePath.make("/mnt/shared"),
                  readOnly: false,
                },
              ],
              endpoints: [],
              extensions: {},
            }),
          }),
      ...(scheduled
        ? {
            [ServiceName.make("database-schedule")]: makeServicePlanFixture({
              name: ServiceName.make("database-schedule"),
              type: `${family}:${series}`,
              serviceTypeId: family,
              provider: providerId,
              artifact: { kind: "ref", ref: effectiveImageRef },
              mounts: [
                {
                  type: "volume",
                  store: storeName,
                  target: PortablePath.make(targetMount),
                  readOnly: false,
                },
              ],
              endpoints: [],
              extensions: {},
              provenance: { clonedBy: { feature: "schedule.compile", from: "database" } },
            }),
          }
        : {}),
    },
    primaryService: undefined,
  });
};

/** The plan before anyone read the version of its database image, which a Dockerfile may still have to build. */
const readingImage = (plan: ReturnType<typeof makePlan>, built: boolean): ReturnType<typeof makePlan> => {
  const service = plan.services[serviceName];
  if (service?.dataVersion?.series === undefined) throw new Error("fixture requires a version contract");
  const { image: _unread, ...series } = service.dataVersion.series;
  return makeExecutableAppPlanFixture({
    ...plan,
    services: {
      ...plan.services,
      [serviceName]: {
        ...service,
        ...(built ? { artifact: { kind: "build" as const, context: plan.root } } : {}),
        dataVersion: {
          ...service.dataVersion,
          series: { ...series, imageVersion: { env: "PG_MAJOR", pattern: "^(\\d+)" } },
        },
      },
    },
    primaryService: plan.primaryService,
  });
};

const makeVolumeLocator = (
  plan: ReturnType<typeof makePlan>,
  options: {
    readonly generation?: string;
    readonly presence?: "present" | "absent";
    readonly ownerRoot?: string;
  } = {},
): VolumeLocator => {
  const generation = options.generation ?? "vol-gen-1";
  const ownerRoot = AbsolutePath.make(options.ownerRoot ?? plan.root);
  const store = plan.stores[0];
  if (store === undefined) throw new Error("fixture requires a store");
  const base = { coordinationKey: `daemon:${storeName}`, nativeName: storeName };
  if (options.presence === "absent") return { ...base, presence: "absent" };
  const ownershipPlan =
    options.ownerRoot === undefined
      ? plan
      : { ...plan, root: ownerRoot, identity: planAppIdentity({ root: ownerRoot }) };
  return {
    ...base,
    presence: "present",
    identity: {
      ...base,
      generation,
      ownerRoot,
      origin: "created",
    },
    labels: {
      ...volumeOwnershipLabels(ownershipPlan, store),
      [APP_LABEL]: "sql-app",
      [PROVIDER_LABEL]: providerId,
      [STORE_LABEL]: storeName,
      [STORAGE_SCOPE_LABEL]: store.scope,
      [VOLUME_INSTANCE_LABEL]: generation,
    },
  };
};

const makeHarness = async (
  options: {
    readonly confirm?: Context.Service.Shape<typeof CommandConfirmation>["require"];
    readonly family?: "mysql" | "mariadb" | "postgres" | "mongodb";
    readonly desiredSeries?: string;
    readonly desiredImageRef?: string;
    /** The Landofile's own `image:`. The plan carries an image either way. */
    readonly authoredImage?: string;
    readonly appliedSeries?: string;
    /** The Landofile builds the database image from a Dockerfile, so no plan states its version. */
    readonly built?: boolean;
    /** What the image states about its version, or why it can't be read. Undefined: nothing. */
    readonly image?: { readonly PG_MAJOR?: string } | ProviderUnavailableError;
    readonly onDiskRecord?: string;
    readonly generation?: string;
    readonly volumePresence?: "present" | "absent";
    readonly ownerRoot?: string;
    readonly holders?: ReadonlyArray<{ readonly id: string; readonly name: string; readonly helper?: true }>;
    readonly sqlite?: { readonly path: string };
    readonly storeScope?: "app" | "service" | "global";
    readonly noDataVersionContract?: boolean;
    readonly appliedOmitSeriesImage?: boolean;
    readonly omitSeriesImage?: boolean;
    readonly subpath?: string;
    readonly sharedWithService?: string;
    readonly scheduled?: boolean;
    readonly onSnapshot?: () => void;
    readonly onRestoreStart?: () => void;
    /** What happens once the last check before the replacement passed: Ctrl+C, or a failed swap. */
    readonly replacement?: "cancelled" | "fails";
  } = {},
) => {
  const root = mkdtempSync(join(tmpdir(), "lando-sql-retained-"));
  roots.push(root);
  const paths = makeLandoPaths({
    userConfRoot: join(root, "conf"),
    userDataRoot: join(root, "data"),
    userCacheRoot: join(root, "cache"),
    env: {},
  });
  const stateStore = await Effect.runPromise(
    StateStore.pipe(
      Effect.provide(DiskStateStore.layer.pipe(Layer.provide(Layer.succeed(PathsService, paths)))),
    ),
  );
  const privateFileAccess = await Effect.runPromise(
    Effect.scoped(PrivateFileAccessService.pipe(Effect.provide(PrivateFileAccessService.layer))),
  );

  let desiredSeries = options.desiredSeries ?? "8.0";
  let onDiskRecord = options.onDiskRecord ?? "8.4.13";
  let holders: ReadonlyArray<{ readonly id: string; readonly name: string; readonly helper?: true }> =
    options.holders ?? [];
  let locateCallback: (() => void) | undefined;
  let locateCount = 0;
  let generation = options.generation ?? "vol-gen-1";
  let volumePresence: "present" | "absent" = options.volumePresence ?? "present";
  let ownerRoot = options.ownerRoot;
  const calls: string[] = [];
  const seenScopes: string[] = [];
  const restored: string[] = [];
  const captured: string[] = [];
  const notices: string[] = [];
  let repair: { readonly exitCode: number; readonly stdout: string; readonly stderr: string } = {
    exitCode: 0,
    stdout: "lando-volume-reconcile:nothing-to-do",
    stderr: "",
  };
  const planOpts = {
    ...(options.family === undefined ? {} : { family: options.family }),
    ...(options.desiredImageRef === undefined ? {} : { imageRef: options.desiredImageRef }),
    ...(options.sqlite === undefined ? {} : { sqlite: options.sqlite }),
    ...(options.storeScope === undefined ? {} : { storeScope: options.storeScope }),
    ...(options.noDataVersionContract === undefined
      ? {}
      : { noDataVersionContract: options.noDataVersionContract }),
    ...(options.omitSeriesImage === undefined ? {} : { omitSeriesImage: options.omitSeriesImage }),
    ...(options.subpath === undefined ? {} : { subpath: options.subpath }),
    ...(options.sharedWithService === undefined ? {} : { sharedWithService: options.sharedWithService }),
    ...(options.scheduled === undefined ? {} : { scheduled: options.scheduled }),
  };
  const planDesired = () => {
    const planned = makePlan(root, desiredSeries, planOpts);
    return options.built === true || options.image !== undefined
      ? readingImage(planned, options.built === true)
      : planned;
  };
  let currentPlan = planDesired();
  const applied =
    options.appliedSeries === undefined
      ? undefined
      : appliedPlanRecord(
          makePlan(root, options.appliedSeries, {
            ...planOpts,
            ...(options.appliedOmitSeriesImage === undefined
              ? {}
              : { omitSeriesImage: options.appliedOmitSeriesImage }),
          }),
        );

  const provider: RuntimeProviderShape = {
    ...TestRuntimeProvider,
    id: providerId,
    capabilities: {
      ...TestRuntimeProvider.capabilities,
      artifactPull: true,
      volumeSnapshot: "native",
      volumeArchive: false,
    },
    pullArtifact: ({ ref }) => {
      const { image } = options;
      if (image !== undefined && "_tag" in image) return Effect.fail(image);
      return Effect.succeed({
        ref,
        providerId,
        digest: ref.slice(ref.indexOf("@") + 1),
        ...(image === undefined ? {} : { imageId: "sha256:read", env: image }),
      });
    },
    inspect: () => {
      calls.push("inspect");
      return Effect.succeed({
        app: AppId.make("sql-app"),
        service: serviceName,
        providerId,
        publications: { status: "missing" as const },
        status: "absent" as const,
      });
    },
    observeVolume: () => {
      calls.push("observeVolume");
      return Effect.die("retained path must not call observeVolume");
    },
    locateVolume: (ref) => {
      calls.push("locateVolume");
      seenScopes.push(`locate:${ref.scope ?? "none"}`);
      const wrongScope = options.storeScope !== undefined && ref.scope !== options.storeScope;
      const locator = makeVolumeLocator(currentPlan, {
        generation,
        presence: wrongScope ? "absent" : volumePresence,
        ...(ownerRoot === undefined ? {} : { ownerRoot }),
      });
      locateCount += 1;
      if (locateCount === 1) locateCallback?.();
      return Effect.succeed(locator);
    },
    volumeHolders: (ref, opts) => {
      calls.push(opts?.reclaimStaleHelpers === true ? "volumeHolders:reclaim" : "volumeHolders");
      seenScopes.push(`holders:${ref.scope ?? "none"}`);
      return Effect.succeed(holders);
    },
    listVolumes: ({ app, store }) => {
      const locator = makeVolumeLocator(currentPlan, { generation });
      return Effect.succeed([
        {
          ref: { app: app ?? AppId.make("sql-app"), store: store ?? storeName },
          ...(locator.identity === undefined ? {} : { identity: locator.identity }),
          provenance: "known" as const,
        },
      ]);
    },
    snapshotVolume: ({ snapshotId }) => {
      calls.push("snapshotVolume");
      captured.push(snapshotId ?? "snapshot");
      options.onSnapshot?.();
      return Effect.succeed({
        provider: providerId,
        id: snapshotId ?? "snapshot",
        digest: "sha256:fixture",
        sizeBytes: 12,
        format: "native",
      });
    },
    restoreVolume: (spec, restoreOptions) =>
      Effect.gen(function* () {
        calls.push("restoreVolume");
        options.onRestoreStart?.();
        if (restoreOptions?.beforeCommit !== undefined) yield* restoreOptions.beforeCommit;
        if (options.replacement === "cancelled") return yield* Effect.interrupt;
        if (options.replacement === "fails")
          return yield* new ProviderUnavailableError({
            providerId,
            operation: "restoreVolume",
            message: "The swap failed.",
            remediation: "Retry.",
          });
        restored.push(spec.snapshot.id);
      }),
    removeVolumeSnapshot: () => Effect.void,
    run: ({ command }) => {
      if (command.some((part) => part.includes("lando-volume-reconcile:"))) {
        calls.push("repair");
        return Effect.succeed(repair);
      }
      calls.push("run");
      return Effect.succeed({
        exitCode: 0,
        stdout: `populated\0+${onDiskRecord}\n\0`,
        stderr: "",
      });
    },
    exec: () => {
      calls.push("exec");
      return Effect.die("retained restore must not exec");
    },
    execStream: () => {
      calls.push("exec");
      return Stream.die("retained restore must not exec");
    },
    suspend: () => {
      calls.push("suspend");
      return Effect.die("retained restore must not suspend");
    },
    resume: () => {
      calls.push("resume");
      return Effect.die("retained restore must not resume");
    },
  };

  const mover = makeDataMoverService(
    Effect.succeed(provider),
    { redactText: (text) => text, publish: () => Effect.void },
    { paths, stateStore, privateFileAccess },
  );

  const seedSnapshot = (metadata: SnapshotMetadata) =>
    Effect.runPromise(
      Effect.scoped(
        mover.snapshot(
          { app: AppId.make("sql-app"), store: storeName },
          {
            metadata,
            ...(currentPlan.identity?.repoGroupKey === undefined
              ? {}
              : { repoGroupKey: currentPlan.identity.repoGroupKey }),
          },
        ),
      ),
    );

  const run = (input: DbCommandInput) => {
    currentPlan = planDesired();
    const landofile = LoadScopedLandofile.make({
      stage: "load-scoped",
      document: Schema.decodeUnknownSync(NamedLandofile)({
        name: "sql-app",
        services: {
          database:
            options.built === true
              ? { type: options.family ?? "mysql", build: { context: "." } }
              : options.sqlite === undefined
                ? options.authoredImage === undefined
                  ? { type: `${options.family ?? "mysql"}:${desiredSeries}` }
                  : { type: options.family ?? "mysql", image: options.authoredImage }
                : { type: "php:8.3", sqlite: options.sqlite },
        },
      }),
      pendingSites: [],
      context: { appRoot: AbsolutePath.make(root), env: {} },
    });
    const unused = Effect.die("unused test service method");
    const layers = Layer.mergeAll(
      Layer.succeed(
        ServiceReadiness,
        ServiceReadiness.of({
          wait: () => {
            calls.push("readiness");
            return Effect.die("retained restore must not wait for readiness");
          },
        }),
      ),
      Layer.succeed(UserAppResolver, {
        current: Effect.succeed(landofile),
        load: () => Effect.succeed(landofile),
      }),
      Layer.succeed(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({
          list: Effect.succeed([providerId]),
          appliedPlansFor: () => Effect.succeed(applied === undefined ? [] : [applied]),
          readAppliedPlanStrict: () => Effect.succeed(applied),
          resolveAppliedPlan: () => Effect.succeed(applied),
          select: () => Effect.succeed(provider),
        }),
      ),
      Layer.succeed(DataMover, mover),
      Layer.succeed(EnvironmentValueResolver, {
        openSession: () => {
          calls.push("openSession");
          return Effect.die("retained path must not open an environment session");
        },
      }),
      Layer.succeed(CommandConfirmation, { require: options.confirm ?? (() => Effect.void) }),
      Layer.succeed(
        EventService,
        EventService.of({
          publish: (event) =>
            Effect.sync(() => {
              if (event._tag === "message.info") notices.push(String(event.body));
            }),
          subscribe: () => Stream.empty,
          subscribeQueue: unused,
          subscribeWithHistory: () => unused,
          waitFor: () => unused,
          waitForAny: () => unused,
          query: () => Effect.succeed([]),
        }),
      ),
      Layer.succeed(PathsService, paths),
      Layer.succeed(RuntimeCwd, AbsolutePath.make(root)),
      Layer.succeed(StateStore, stateStore),
      PrivateFileAccessService.layer,
      Layer.succeed(
        AppPlanner,
        AppPlanner.of({
          plan: (_landofile, planOptions) =>
            planOptions.purpose === "existing"
              ? Effect.succeed(currentPlan)
              : Effect.die("expected purpose: existing"),
        }),
      ),
    );
    return Effect.runPromise(runDbCommand(input).pipe(Effect.result, Effect.provide(layers), Effect.scoped));
  };

  const coordinationKey = `daemon:${storeName}`;
  /** Leave the record that a restore killed during its file swap leaves behind. */
  const interruptRestore = (response: Partial<typeof repair>) => {
    repair = { ...repair, ...response };
    return Effect.runPromise(
      withPhysicalVolumeLock(
        stateStore,
        { key: coordinationKey, name: storeName, mode: "exclusive" },
        Effect.gen(function* () {
          const hold = yield* requireExclusiveVolumeLock(coordinationKey);
          yield* (yield* volumePublication(stateStore, coordinationKey)).begin(hold, {
            nativeName: storeName,
            generation,
            providerId,
            transactionId: "11111111-1111-4111-8111-111111111111",
            operation: "restore-archive",
            startedAt: DateTime.makeUnsafe(0),
          });
        }),
      ),
    );
  };

  return {
    root,
    mover,
    calls,
    notices,
    interruptRestore,
    setRepair: (response: Partial<typeof repair>) => {
      repair = { ...repair, ...response };
    },
    hasInterruptedRestore: async () =>
      (await Effect.runPromise(readVolumePublication(stateStore, coordinationKey))) !== null,
    /** Whether the next start has to read the data's version. */
    nextStartChecks: () => Effect.runPromise(databaseMigrationUnsettled(stateStore, storeName)),
    seenScopes,
    restored,
    captured,
    seedSnapshot,
    run,
    setDesiredSeries: (series: string) => {
      desiredSeries = series;
    },
    setOnDiskRecord: (record: string) => {
      onDiskRecord = record;
    },
    setHolders: (
      next: ReadonlyArray<{ readonly id: string; readonly name: string; readonly helper?: true }>,
    ) => {
      holders = next;
    },
    setGeneration: (next: string) => {
      generation = next;
    },
    setVolumePresence: (next: "present" | "absent") => {
      volumePresence = next;
    },
    setOwnerRoot: (next: string) => {
      ownerRoot = next;
    },
    onFirstLocate: (fn: () => void) => {
      locateCount = 0;
      locateCallback = fn;
    },
  };
};

test("a declined restore of a database without a container saves and changes nothing", async () => {
  const h = await makeHarness({
    desiredSeries: "8.0",
    onDiskRecord: "8.4.13",
    confirm: refuseConfirmation,
  });
  const point = await h.seedSnapshot(seriesPoint);
  h.calls.length = 0;

  const outcome = await h.run({ action: "restore", snapshotId: point.id });

  expect(outcome).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "CommandConfirmationError", steps: [expect.stringContaining(point.id)] },
  });
  expect(h.calls.filter((call) => /snapshot|restore|suspend/iu.test(call))).toEqual([]);
});

test("restores a series snapshot with no applied plan, tags undo metadata, and restores the undo point without --any-series", async () => {
  const h = await makeHarness({ desiredSeries: "8.0", onDiskRecord: "8.4.13" });
  const point = await h.seedSnapshot(seriesPoint);
  h.calls.length = 0;

  const outcome = await h.run({ action: "restore", snapshotId: point.id });
  expect(outcome._tag).toBe("Success");
  if (outcome._tag !== "Success") return;
  const result: DbCommandResult = outcome.success;

  expect(result.snapshotId).toBe(point.id);
  expect(result.databaseLeftStopped).toBe(true);
  expect(result.restoredSeries).toBe("8.0");
  expect(result.startCommands).toEqual(["lando start"]);
  expect(result.undoPrerequisite).toEqual({
    verified: true,
    step: "select-data-series",
    series: "8.4",
    command: "lando app:config:set services.database.type mysql:8.4",
  });
  expect(h.restored).toEqual([point.id]);
  expect(h.calls).not.toContain("exec");
  expect(h.calls).not.toContain("suspend");
  expect(h.calls).not.toContain("resume");
  expect(h.calls).not.toContain("readiness");
  expect(h.calls).not.toContain("openSession");
  const holderChecks = h.calls.filter((call) => call.startsWith("volumeHolders"));
  expect(holderChecks[0]).toBe("volumeHolders:reclaim");
  expect(holderChecks.slice(1)).toEqual(["volumeHolders", "volumeHolders", "volumeHolders"]);

  const hint = renderRecoveryHint(result);
  const nextIndex = hint.indexOf("\nNext:\n");
  expect(nextIndex).toBeGreaterThanOrEqual(0);
  const beforeNext = hint.slice(0, nextIndex);
  const nextSection = hint.slice(nextIndex);
  expect(nextSection).toContain("lando start");
  expect(nextSection).not.toContain("lando db:restore");
  expect(nextSection).not.toContain("lando app:config:set");
  expect(beforeNext).toContain(
    `To undo this restore instead, run \`lando db:restore ${result.recoverySnapshotId} --service database --yes --any-series\`.`,
  );
  expect(beforeNext).not.toContain("Run `lando start` to start the database.");
  expect(result.nextStep).toContain("lando start");

  const undoList = await Effect.runPromise(
    h.mover.listSnapshots({ id: result.recoverySnapshotId ?? "missing" }),
  );
  const undoMeta = undoList[0]?.metadata;
  expect(undoMeta).toEqual({
    capture: "offline-volume",
    service: serviceName,
    volumeInstanceId: "vol-gen-1",
    family: "mysql",
    dataVersion: { label: "MySQL", series: "8.4", source: "record" },
    recoveryReason: "restore",
  });

  // Pin to 8.4 and restore the undo point without --any-series
  h.setDesiredSeries("8.4");
  h.setOnDiskRecord("8.0.46");
  const undoOutcome = await h.run({
    action: "restore",
    snapshotId: result.recoverySnapshotId ?? "missing",
  });
  expect(undoOutcome._tag).toBe("Success");
  if (undoOutcome._tag !== "Success") return;
  const undoResult: DbCommandResult = undoOutcome.success;
  expect(undoResult.restoredSeries).toBe("8.4");
  expect(undoResult.databaseLeftStopped).toBe(true);
  expect(undoResult.startCommands).toEqual(["lando start"]);
});

test("restores a series snapshot with an applied plan when the container is absent", async () => {
  const h = await makeHarness({ desiredSeries: "8.0", appliedSeries: "8.4", onDiskRecord: "8.4.13" });
  const point = await h.seedSnapshot({
    service: serviceName,
    volumeInstanceId: "vol-gen-1",
    family: "mysql",
    imageIdentity: "sha256:mysql-80",
    dataVersion: { label: "MySQL", series: "8.0", source: "record" },
    recoveryReason: "upgrade",
  });
  h.calls.length = 0;

  const outcome = await h.run({ action: "restore", snapshotId: point.id });
  expect(outcome._tag).toBe("Success");
  if (outcome._tag !== "Success") return;
  const result: DbCommandResult = outcome.success;
  expect(result.databaseLeftStopped).toBe(true);
  expect(result.restoredSeries).toBe("8.0");
  expect(result.startCommands).toEqual(["lando start"]);
  expect(h.restored).toEqual([point.id]);
  expect(h.calls).not.toContain("exec");
  expect(h.calls).not.toContain("suspend");
  expect(h.calls).not.toContain("resume");
  expect(h.calls).not.toContain("readiness");
  expect(h.calls).not.toContain("openSession");
});

describe("what a restore leaves for the next start", () => {
  const families = [
    ["mysql", "MySQL", "8.0", "8.4"],
    ["mariadb", "MariaDB", "10.11", "11.4"],
    ["postgres", "PostgreSQL", "14", "19"],
  ] as const;

  test.each(families)("%s data of another version has to be checked", async (family, label, old, applied) => {
    const h = await makeHarness({ family, desiredSeries: applied, appliedSeries: applied });
    const point = await h.seedSnapshot({
      ...seriesPoint,
      family,
      dataVersion: { label, series: old, source: "record" },
    });
    expect(await h.nextStartChecks()).toBe(false);
    const outcome = await h.run({ action: "restore", snapshotId: point.id, anySeries: true });
    expect(outcome._tag).toBe("Success");
    expect(await h.nextStartChecks()).toBe(true);
  });

  test.each(families)("%s data of the applied version does not", async (family, label, _old, applied) => {
    const h = await makeHarness({ family, desiredSeries: applied, appliedSeries: applied });
    const point = await h.seedSnapshot({
      ...seriesPoint,
      family,
      dataVersion: { label, series: applied, source: "record" },
    });
    const outcome = await h.run({ action: "restore", snapshotId: point.id });
    expect(outcome._tag).toBe("Success");
    expect(await h.nextStartChecks()).toBe(false);
  });

  test("is already there when the replacement is cut off", async () => {
    const h = await makeHarness({ desiredSeries: "8.4", appliedSeries: "8.4", replacement: "fails" });
    const point = await h.seedSnapshot(seriesPoint);
    const outcome = await h.run({ action: "restore", snapshotId: point.id, anySeries: true });
    expect(outcome._tag).toBe("Failure");
    expect(await h.nextStartChecks()).toBe(true);
  });
});

test("an authored image is what the undo instructions tell the user to change", async () => {
  const h = await makeHarness({ desiredSeries: "8.0", authoredImage: "mysql:8.0", onDiskRecord: "8.4.13" });
  const point = await h.seedSnapshot(seriesPoint);
  const outcome = await h.run({ action: "restore", snapshotId: point.id });
  expect(outcome).toMatchObject({
    success: {
      undoPrerequisite: { command: "lando app:config:set services.database.image mysql:8.4" },
    },
  });
});

describe.each(["cancelled", "fails"] as const)(
  "a restore without a container that ends during the replacement (%s)",
  (replacement) => {
    test.each([
      ["finished-swap", 0, "database is stopped and holds the snapshot's data."],
      ["discarded-staging", 0, undefined],
      ["nothing-to-do", 0, undefined],
      ["no verdict", 1, "database is stopped, and its data may be incomplete."],
    ] as const)("settles its data first: %s", async (verdict, exitCode, says) => {
      const h = await makeHarness({ desiredSeries: "8.0", replacement });
      const point = await h.seedSnapshot(seriesPoint);
      h.setRepair({ exitCode, stdout: `lando-volume-reconcile:${verdict}` });
      const run = h.run({ action: "restore", snapshotId: point.id });
      if (replacement === "cancelled") {
        await run.catch(() => undefined);
        expect(h.notices.map((notice) => notice.split(" Run ")[0]?.split(" `lando")[0])).toEqual(
          says === undefined ? [] : [says],
        );
      } else {
        const message = says ?? "Lando couldn't restore the volume.";
        expect(await run).toMatchObject({
          failure: { _tag: "DataTransferError", message: expect.stringContaining(message) },
        });
        expect(h.notices).toEqual([]);
      }
      expect(h.calls.indexOf("repair")).toBeGreaterThan(h.calls.indexOf("restoreVolume"));
      if (exitCode === 0) return;
      // The record was kept, so the next command settles it.
      h.setRepair({ exitCode: 0, stdout: "lando-volume-reconcile:finished-swap" });
      await h.run({ action: "restore", snapshotId: point.id }).catch(() => undefined);
      expect(h.notices).toContain("Finished an interrupted restore of database.");
    });
  },
);

test.each([
  ["a catalog version", {}, "mysql 8.0"],
  ["a service whose image names no version", { noDataVersionContract: true }, "same image"],
  ["a service whose version can't be read from its image", { omitSeriesImage: true }, "same image"],
] as const)("db:snapshots says what a snapshot restores into for %s", async (_title, options, expected) => {
  const h = await makeHarness({ desiredSeries: "8.0", appliedSeries: "8.0", ...options });
  await h.seedSnapshot(manualPoint);
  const restoresInto = async (input: Partial<DbCommandInput>) => {
    const listed = await h.run({ action: "snapshots", ...input });
    if (listed._tag !== "Success") throw new Error("listing failed");
    return renderDbSnapshots(listed.success, Date.now());
  };
  const own = await restoresInto({});
  expect(own).toContain(expected);
  expect(own.includes("same image")).toBe(expected === "same image");
  // Another app's service isn't known here, so its snapshots keep the rule for their database family.
  expect(await restoresInto({ fromPath: h.root })).not.toContain("same image");
});

test("refuses retained restore when a container holds the volume, without overwriting", async () => {
  const h = await makeHarness({
    desiredSeries: "8.0",
    holders: [{ id: "c-stopped", name: "stopped-foreign-holder" }],
  });
  const point = await h.seedSnapshot(seriesPoint);
  h.captured.length = 0;

  const outcome = await h.run({ action: "restore", snapshotId: point.id });
  expect(outcome._tag).toBe("Failure");
  if (outcome._tag !== "Failure") return;
  expect(outcome.failure).toMatchObject({ _tag: "SqlRecoveryUnavailableError" });
  expect(String((outcome.failure as { reason?: string }).reason)).toContain("stopped-foreign-holder");
  expect(h.captured).toEqual([]);
  expect(h.restored).toEqual([]);
});

test("refuses retained restore on swapped generation, foreign owner, absent volume, exact snapshot, and unverified offline snapshot", async () => {
  // Swapped generation
  {
    const h = await makeHarness({ desiredSeries: "8.0" });
    const point = await h.seedSnapshot(seriesPoint);
    h.setGeneration("vol-gen-2");
    h.captured.length = 0;
    const outcome = await h.run({ action: "restore", snapshotId: point.id });
    expect(outcome).toMatchObject({ _tag: "Failure", failure: { _tag: "SqlRecoveryUnavailableError" } });
    expect(h.captured).toEqual([]);
    expect(h.restored).toEqual([]);
  }

  // Foreign owner
  {
    const h = await makeHarness({ desiredSeries: "8.0" });
    const point = await h.seedSnapshot(seriesPoint);
    h.setOwnerRoot("/other/app");
    h.captured.length = 0;
    const outcome = await h.run({ action: "restore", snapshotId: point.id });
    expect(outcome).toMatchObject({ _tag: "Failure", failure: { _tag: "SqlRecoveryUnavailableError" } });
    expect(h.captured).toEqual([]);
    expect(h.restored).toEqual([]);
  }

  // Absent volume
  {
    const h = await makeHarness({ desiredSeries: "8.0" });
    const point = await h.seedSnapshot(seriesPoint);
    h.setVolumePresence("absent");
    h.captured.length = 0;
    const outcome = await h.run({ action: "restore", snapshotId: point.id });
    expect(outcome._tag).toBe("Failure");
    if (outcome._tag === "Failure") {
      expect(outcome.failure).toMatchObject({ _tag: "SqlRecoveryUnavailableError" });
      expect(String((outcome.failure as { reason?: string }).reason)).toMatch(/volume it came from/u);
    }
    expect(h.captured).toEqual([]);
    expect(h.restored).toEqual([]);
  }

  // Exact snapshot (family without a series contract)
  {
    const h = await makeHarness({ family: "mongodb", desiredSeries: "7.0" });
    const point = await h.seedSnapshot({
      service: serviceName,
      volumeInstanceId: "vol-gen-1",
      family: "mongodb",
      version: "7.0.14",
      imageIdentity: "sha256:mongo-7014",
      recoveryReason: "manual",
    });
    h.captured.length = 0;
    const outcome = await h.run({ action: "restore", snapshotId: point.id });
    expect(outcome._tag).toBe("Failure");
    if (outcome._tag === "Failure") {
      expect(outcome.failure).toMatchObject({ _tag: "SqlRecoveryUnavailableError" });
      const failure = outcome.failure as { message?: string; reason?: string; remediation?: string };
      expect(failure.reason ?? "").toContain("7.0.14");
      expect(failure.remediation ?? "").toContain("mongodb 7.0.14");
      expect(failure.remediation ?? "").toContain("lando start");
      expect(failure.remediation ?? "").toContain(`lando db:restore ${point.id} --service database`);
      expect(failure.remediation ?? "").toContain("lando db:import");
      expect(failure.remediation ?? "").not.toContain("app:config:set");
    }
    expect(h.captured).toEqual([]);
    expect(h.restored).toEqual([]);
  }

  // Offline snapshot without dataVersion requires --any-series
  {
    const h = await makeHarness({ desiredSeries: "8.0" });
    const point = await h.seedSnapshot({
      capture: "offline-volume",
      service: serviceName,
      volumeInstanceId: "vol-gen-1",
      family: "mysql",
      recoveryReason: "restore",
    });
    h.captured.length = 0;
    const refused = await h.run({ action: "restore", snapshotId: point.id });
    expect(refused).toMatchObject({ _tag: "Failure", failure: { _tag: "SqlRecoveryUnavailableError" } });
    expect(h.captured).toEqual([]);
    expect(h.restored).toEqual([]);

    const accepted = await h.run({ action: "restore", snapshotId: point.id, anySeries: true });
    expect(accepted._tag).toBe("Success");
    if (accepted._tag === "Success") {
      const acceptedResult: DbCommandResult = accepted.success;
      expect(acceptedResult.databaseLeftStopped).toBe(true);
      expect(acceptedResult.restoredSeries).toBeUndefined();
    }
  }
});

test("a holder appearing between undo capture and publication blocks publication", async () => {
  let setLateHolder: (() => void) | undefined;
  const h = await makeHarness({
    desiredSeries: "8.0",
    onSnapshot: () => setLateHolder?.(),
  });
  const point = await h.seedSnapshot(seriesPoint);
  h.captured.length = 0;
  setLateHolder = () => h.setHolders([{ id: "c-late", name: "late-writer" }]);

  const outcome = await h.run({ action: "restore", snapshotId: point.id });
  expect(outcome._tag).toBe("Failure");
  if (outcome._tag !== "Failure") return;
  expect(outcome.failure).toMatchObject({
    _tag: "SqlRecoveryOperationError",
    recoverySnapshotId: h.captured[0],
  });
  expect(h.restored).toEqual([]);
});

test("snapshots and prune with no applied plan touch no provider volume or container call", async () => {
  const h = await makeHarness({ desiredSeries: "8.0" });
  const point = await h.seedSnapshot(seriesPoint);
  h.calls.length = 0;

  const listed = await h.run({ action: "snapshots" });
  expect(listed._tag).toBe("Success");
  if (listed._tag === "Success") {
    expect(listed.success.snapshots?.map((s) => s.id)).toContain(point.id);
  }
  expect(h.calls).toEqual([]);

  const pruned = await h.run({ action: "prune", preview: true, recovery: true, keepLatest: 0 });
  expect(pruned._tag).toBe("Success");
  if (pruned._tag === "Success") {
    expect(pruned.success.pruneCandidates).toEqual([point.id]);
  }
  expect(h.calls).toEqual([]);
});

test("import, export, reset, seed, snapshot, and SQLite still require an applied plan", async () => {
  const h = await makeHarness({ desiredSeries: "8.0" });
  const serverActions: ReadonlyArray<DbCommandInput> = [
    { action: "import", file: "dump.sql" },
    { action: "export", file: "dump.sql" },
    { action: "reset" },
    { action: "seed", file: "dump.sql" },
    { action: "snapshot" },
  ];
  for (const action of serverActions) {
    const outcome = await h.run(action);
    expect(outcome).toMatchObject({ _tag: "Failure", failure: { _tag: "PlanReplanRequiredError" } });
  }

  const sqliteHarness = await makeHarness({ sqlite: { path: "db/app.sqlite" } });
  const sqliteActions: ReadonlyArray<DbCommandInput> = [
    { action: "snapshots" },
    { action: "prune", preview: true },
    { action: "restore", snapshotId: "snap-1" },
  ];
  for (const action of sqliteActions) {
    const outcome = await sqliteHarness.run(action);
    expect(outcome).toMatchObject({ _tag: "Failure", failure: { _tag: "PlanReplanRequiredError" } });
  }
});

test("retained restore with no applied plan and unreadable disk record still succeeds with unverified undo and omits dataVersion", async () => {
  const h = await makeHarness({ desiredSeries: "8.0", onDiskRecord: "not-a-version" });
  const point = await h.seedSnapshot(seriesPoint);

  const outcome = await h.run({ action: "restore", snapshotId: point.id });
  expect(outcome._tag).toBe("Success");
  if (outcome._tag !== "Success") return;
  const result: DbCommandResult = outcome.success;
  expect(result.databaseLeftStopped).toBe(true);
  expect(result.undoPrerequisite).toEqual({ verified: false, step: "verify-data-series" });
  expect(renderRecoveryHint(result)).not.toContain(`lando db:restore ${result.recoverySnapshotId}`);

  const undoList = await Effect.runPromise(
    h.mover.listSnapshots({ id: result.recoverySnapshotId ?? "missing" }),
  );
  expect(undoList[0]?.metadata).toEqual({
    capture: "offline-volume",
    service: serviceName,
    volumeInstanceId: "vol-gen-1",
    family: "mysql",
    recoveryReason: "restore",
  });
});

test("retained restore forwards non-default store scope to locateVolume and volumeHolders", async () => {
  const h = await makeHarness({ desiredSeries: "8.0", onDiskRecord: "8.4.13", storeScope: "app" });
  const point = await h.seedSnapshot(seriesPoint);

  const outcome = await h.run({ action: "restore", snapshotId: point.id });
  expect(outcome._tag).toBe("Success");
  expect(h.seenScopes).toContain("locate:app");
  expect(h.seenScopes).toContain("holders:app");
});

test("exact snapshot refusal omits app:config:set when version maps to no catalog series", async () => {
  const h = await makeHarness({ desiredSeries: "8.0", noDataVersionContract: true });
  const point = await h.seedSnapshot(manualPoint);
  const outcome = await h.run({ action: "restore", snapshotId: point.id });
  expect(outcome._tag).toBe("Failure");
  if (outcome._tag === "Failure") {
    expect(outcome.failure).toMatchObject({ _tag: "SqlRecoveryUnavailableError" });
    const failure = outcome.failure as { reason?: string; remediation?: string };
    expect(failure.reason ?? "").toContain("8.0.46");
    expect(failure.remediation ?? "").toContain("8.0.46");
    expect(failure.remediation ?? "").not.toContain("app:config:set");
  }
});

test.each([
  ["desired", undefined],
  ["applied", "7.0"],
] as const)(
  "exact snapshot with missing container (%s plan) proves volume absent and generation mismatch before exact-snapshot refusal",
  async (_planKind, appliedSeries) => {
    const exactMeta = {
      service: serviceName,
      volumeInstanceId: "vol-gen-1",
      family: "mongodb",
      version: "7.0.14",
      imageIdentity: "sha256:mongo-7014",
      recoveryReason: "manual" as const,
    };

    // 1. Absent volume -> "restores only into the volume it came from", with start + db:import commands
    {
      const h = await makeHarness({
        family: "mongodb",
        desiredSeries: "7.0",
        ...(appliedSeries === undefined ? {} : { appliedSeries }),
      });
      const point = await h.seedSnapshot(exactMeta);
      h.setVolumePresence("absent");
      const outcome = await h.run({ action: "restore", snapshotId: point.id });
      expect(outcome._tag).toBe("Failure");
      if (outcome._tag === "Failure") {
        expect(outcome.failure).toMatchObject({ _tag: "SqlRecoveryUnavailableError" });
        const failure = outcome.failure as { reason?: string; remediation?: string };
        expect(failure.reason ?? "").toMatch(/volume it came from/u);
        expect(failure.remediation ?? "").toContain("lando start");
        expect(failure.remediation ?? "").toContain("lando db:import <dump> --service database");
        expect(failure.remediation ?? "").not.toContain("app:config:set");
      }
    }

    // 2. Present volume with different generation -> same physical volume identity mismatch error
    {
      const h = await makeHarness({
        family: "mongodb",
        desiredSeries: "7.0",
        ...(appliedSeries === undefined ? {} : { appliedSeries }),
      });
      const point = await h.seedSnapshot(exactMeta);
      h.setGeneration("vol-gen-2");
      const outcome = await h.run({ action: "restore", snapshotId: point.id });
      expect(outcome._tag).toBe("Failure");
      if (outcome._tag === "Failure") {
        expect(outcome.failure).toMatchObject({ _tag: "SqlRecoveryUnavailableError" });
        const failure = outcome.failure as { reason?: string; remediation?: string };
        expect(failure.reason ?? "").toBe("A snapshot restores only into the data volume it came from.");
        expect(failure.remediation ?? "").not.toContain("app:config:set");
      }
    }

    // 3. Present volume with matching generation -> simplified exact-snapshot refusal
    {
      const h = await makeHarness({
        family: "mongodb",
        desiredSeries: "7.0",
        ...(appliedSeries === undefined ? {} : { appliedSeries }),
      });
      const point = await h.seedSnapshot(exactMeta);
      const outcome = await h.run({ action: "restore", snapshotId: point.id });
      expect(outcome._tag).toBe("Failure");
      if (outcome._tag === "Failure") {
        expect(outcome.failure).toMatchObject({ _tag: "SqlRecoveryUnavailableError" });
        const failure = outcome.failure as { reason?: string; remediation?: string };
        expect(failure.reason ?? "").toContain("7.0.14");
        expect(failure.remediation ?? "").toContain("mongodb 7.0.14");
        expect(failure.remediation ?? "").toContain("lando start");
        expect(failure.remediation ?? "").not.toContain("app:config:set");
      }
    }
  },
);

test("manual MySQL snapshot with only version restores without a container and its undo point restores directly", async () => {
  const h = await makeHarness({ desiredSeries: "8.0", onDiskRecord: "8.0.46" });
  const point = await h.seedSnapshot(manualPoint);
  h.calls.length = 0;

  const outcome = await h.run({ action: "restore", snapshotId: point.id });
  expect(outcome._tag).toBe("Success");
  if (outcome._tag !== "Success") return;
  const result: DbCommandResult = outcome.success;
  expect(result.snapshotId).toBe(point.id);
  expect(result.restoredSeries).toBe("8.0");
  expect(result.databaseLeftStopped).toBe(true);
  expect(result.startCommands).toEqual(["lando start"]);
  expect(result.undoPrerequisite).toBeUndefined();
  expect(h.restored).toEqual([point.id]);
  expect(h.calls).not.toContain("exec");
  expect(h.calls).not.toContain("openSession");

  // Undo point of this restore can itself be restored without --any-series
  const undoId = result.recoverySnapshotId ?? "missing";
  const undoOutcome = await h.run({ action: "restore", snapshotId: undoId });
  expect(undoOutcome._tag).toBe("Success");
  if (undoOutcome._tag !== "Success") return;
  const undoResult: DbCommandResult = undoOutcome.success;
  expect(undoResult.restoredSeries).toBe("8.0");
  expect(undoResult.databaseLeftStopped).toBe(true);
  expect(h.restored).toEqual([point.id, undoId]);
});

test("refuses mysql:8.0.30 for an 8.0.46 manual snapshot without a container before any overwrite, naming the next command", async () => {
  const h = await makeHarness({
    desiredSeries: "8.0",
    desiredImageRef: "mysql:8.0.30",
    onDiskRecord: "8.0.46",
  });
  const point = await h.seedSnapshot(manualPoint);
  h.captured.length = 0;
  h.restored.length = 0;

  const outcome = await h.run({ action: "restore", snapshotId: point.id });
  expect(outcome._tag).toBe("Failure");
  if (outcome._tag !== "Failure") return;
  expect(outcome.failure).toMatchObject({ _tag: "SqlRecoveryUnavailableError" });
  const failure = outcome.failure as { message?: string; reason?: string; remediation?: string };
  expect(failure.message ?? "").toContain("8.0.30");
  expect(failure.message ?? "").toContain("8.0.46");
  expect(failure.remediation ?? "").toBe(
    `Run \`lando app:config:set services.database.image mysql:8.0.46\`, then \`lando db:restore ${point.id} --service database\`.`,
  );
  expect(failure.message ?? "").not.toMatch(/retained|physical|series restore point/iu);
  expect(failure.remediation ?? "").not.toMatch(/retained|physical|series restore point/iu);
  expect(h.captured).toEqual([]);
  expect(h.restored).toEqual([]);
});

test("refuses mariadb:10.11.6 for a 10.11.8 manual snapshot before any overwrite, but allows mariadb:10.11", async () => {
  const refusedHarness = await makeHarness({
    family: "mariadb",
    desiredSeries: "10.11",
    desiredImageRef: "mariadb:10.11.6",
    onDiskRecord: "10.11.8",
  });
  const point = await refusedHarness.seedSnapshot({
    service: serviceName,
    volumeInstanceId: "vol-gen-1",
    family: "mariadb",
    version: "10.11.8-MariaDB-ubu2204",
    imageIdentity: "sha256:mariadb-10118",
    recoveryReason: "manual",
  });
  refusedHarness.captured.length = 0;
  const refused = await refusedHarness.run({ action: "restore", snapshotId: point.id });
  expect(refused._tag).toBe("Failure");
  expect(refusedHarness.captured).toEqual([]);
  expect(refusedHarness.restored).toEqual([]);

  // Never turns 10.11 into 10.11.0: unknown patch is allowed
  const allowedHarness = await makeHarness({
    family: "mariadb",
    desiredSeries: "10.11",
    desiredImageRef: "mariadb:10.11",
    onDiskRecord: "10.11.8",
  });
  const allowedPoint = await allowedHarness.seedSnapshot({
    service: serviceName,
    volumeInstanceId: "vol-gen-1",
    family: "mariadb",
    version: "10.11.8-MariaDB-ubu2204",
    imageIdentity: "sha256:mariadb-10118",
    recoveryReason: "manual",
  });
  const allowed = await allowedHarness.run({ action: "restore", snapshotId: allowedPoint.id });
  expect(allowed._tag).toBe("Success");
  if (allowed._tag === "Success") {
    const allowedResult: DbCommandResult = allowed.success;
    expect(allowedResult.restoredSeries).toBe("10.11");
  }
});

test("allows PostgreSQL 16.16 manual snapshot to restore onto postgres:16.15 without a container", async () => {
  const h = await makeHarness({
    family: "postgres",
    desiredSeries: "16",
    desiredImageRef: "postgres:16.15",
    onDiskRecord: "16",
  });
  const point = await h.seedSnapshot({
    service: serviceName,
    volumeInstanceId: "vol-gen-1",
    family: "postgres",
    version: "16.16 (Debian 16.16-1.pgdg120+1)",
    imageIdentity: "sha256:pg-1616",
    recoveryReason: "manual",
  });
  const outcome = await h.run({ action: "restore", snapshotId: point.id });
  expect(outcome._tag).toBe("Success");
  if (outcome._tag !== "Success") return;
  const result: DbCommandResult = outcome.success;
  expect(result.restoredSeries).toBe("16");
  expect(result.databaseLeftStopped).toBe(true);
  expect(result.startCommands).toEqual(["lando start"]);
  expect(h.restored).toEqual([point.id]);
});

test("old manual snapshot without a parseable version keeps the exact rule", async () => {
  const h = await makeHarness({ desiredSeries: "8.0", onDiskRecord: "8.0.46" });
  const point = await h.seedSnapshot({
    service: serviceName,
    volumeInstanceId: "vol-gen-1",
    family: "mysql",
    version: "custom-build",
    imageIdentity: "sha256:mysql-custom",
    recoveryReason: "manual",
  });
  h.captured.length = 0;
  const outcome = await h.run({ action: "restore", snapshotId: point.id });
  expect(outcome._tag).toBe("Failure");
  if (outcome._tag === "Failure") {
    expect(outcome.failure).toMatchObject({ _tag: "SqlRecoveryUnavailableError" });
    const failure = outcome.failure as { reason?: string; remediation?: string };
    expect(failure.reason ?? "").toContain("custom-build");
    expect(failure.remediation ?? "").toContain("lando start");
    expect(failure.remediation ?? "").toContain(`lando db:restore ${point.id} --service database`);
  }
  expect(h.captured).toEqual([]);
  expect(h.restored).toEqual([]);
});

test("exact snapshot with missing container fails with absent-volume error and runs no helper if the volume disappears before the lock", async () => {
  const h = await makeHarness({ desiredSeries: "8.0", onDiskRecord: "8.4.13" });
  const point = await h.seedSnapshot(manualPoint);
  h.calls.length = 0;
  h.onFirstLocate(() => h.setVolumePresence("absent"));

  const outcome = await h.run({ action: "restore", snapshotId: point.id });
  expect(outcome._tag).toBe("Failure");
  if (outcome._tag === "Failure") {
    expect(outcome.failure).toMatchObject({ _tag: "SqlRecoveryUnavailableError" });
    const failure = outcome.failure as { reason?: string };
    expect(failure.reason ?? "").toMatch(/volume it came from/u);
  }
  expect(h.calls).not.toContain("run");
});

test("retained restore succeeds when applied contract has no series.image", async () => {
  const h = await makeHarness({
    desiredSeries: "8.0",
    appliedSeries: "8.4",
    appliedOmitSeriesImage: true,
    onDiskRecord: "8.4.13",
  });
  const point = await h.seedSnapshot(seriesPoint);
  const outcome = await h.run({ action: "restore", snapshotId: point.id });
  expect(outcome._tag).toBe("Success");
  if (outcome._tag === "Success") {
    const result: DbCommandResult = outcome.success;
    expect(result.databaseLeftStopped).toBe(true);
    expect(result.restoredSeries).toBe("8.0");
  }
});

test("retained restore refuses shared store or subpath mount before capture", async () => {
  const shared = await makeHarness({ desiredSeries: "8.0", sharedWithService: "appserver" });
  const point = await shared.seedSnapshot(seriesPoint);
  shared.captured.length = 0;
  const sharedOutcome = await shared.run({ action: "restore", snapshotId: point.id });
  expect(sharedOutcome._tag).toBe("Failure");
  if (sharedOutcome._tag === "Failure") {
    expect(sharedOutcome.failure).toMatchObject({ _tag: "SqlRecoveryUnavailableError" });
    const failure = sharedOutcome.failure as { message?: string; remediation?: string };
    expect(failure.message ?? "").toContain("appserver");
    expect(failure.remediation ?? "").toContain("lando start");
    expect(failure.remediation ?? "").toContain("lando db:export");
    expect(failure.remediation ?? "").toContain("lando db:import");
  }
  expect(shared.captured).toEqual([]);
  expect(shared.restored).toEqual([]);

  const subpath = await makeHarness({ desiredSeries: "8.0", subpath: "data" });
  const subpathPoint = await subpath.seedSnapshot(seriesPoint);
  subpath.captured.length = 0;
  const subpathOutcome = await subpath.run({ action: "restore", snapshotId: subpathPoint.id });
  expect(subpathOutcome._tag).toBe("Failure");
  if (subpathOutcome._tag === "Failure") {
    expect(subpathOutcome.failure).toMatchObject({ _tag: "SqlRecoveryUnavailableError" });
  }
  expect(subpath.captured).toEqual([]);
  expect(subpath.restored).toEqual([]);
});

test("a database with scheduled jobs restores without a container, but not beside a service that shares its volume", async () => {
  const scheduled = await makeHarness({ scheduled: true });
  const point = await scheduled.seedSnapshot(seriesPoint);
  const outcome = await scheduled.run({ action: "restore", snapshotId: point.id });
  expect(outcome).toMatchObject({ _tag: "Success", success: { databaseLeftStopped: true } });
  expect(scheduled.restored).toEqual([point.id]);

  const shared = await makeHarness({ scheduled: true, sharedWithService: "web" });
  const sharedPoint = await shared.seedSnapshot(seriesPoint);
  const refused = await shared.run({ action: "restore", snapshotId: sharedPoint.id });
  expect(refused).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "SqlRecoveryUnavailableError",
      message: `Lando can't restore database from a snapshot: web also uses volume ${storeName}.`,
    },
  });
  expect(shared.restored).toEqual([]);
});

test("db:snapshots and db:snapshots:prune scope by service on a shared store", async () => {
  const h = await makeHarness({ desiredSeries: "8.0" });
  const dbSnap = await h.seedSnapshot(seriesPoint);
  const otherSnap = await h.seedSnapshot({
    capture: "offline-volume",
    service: ServiceName.make("analytics"),
    volumeInstanceId: "vol-gen-1",
    family: "mysql",
    dataVersion: { label: "MySQL", series: "8.0", source: "record" },
    recoveryReason: "upgrade",
  });

  const listed = await h.run({ action: "snapshots" });
  expect(listed._tag).toBe("Success");
  if (listed._tag === "Success") {
    expect(listed.success.snapshots?.map((s) => s.id)).toEqual([dbSnap.id]);
  }

  const pruned = await h.run({ action: "prune", recovery: true, keepLatest: 0 });
  expect(pruned._tag).toBe("Success");
  if (pruned._tag === "Success") {
    expect(pruned.success.prunedSnapshotIds).toEqual([dbSnap.id]);
  }
  const remaining = await Effect.runPromise(h.mover.listSnapshots({ id: otherSnap.id }));
  expect(remaining.map((s) => s.id)).toEqual([otherSnap.id]);
});

test("beforeCommit checks holders without reclaiming, and blocks publication on any holder including another helper", async () => {
  // 1. Zero holders during beforeCommit succeeds and does not reclaim stale helpers
  {
    const h = await makeHarness({ desiredSeries: "8.0" });
    const point = await h.seedSnapshot(seriesPoint);
    h.calls.length = 0;

    const outcome = await h.run({ action: "restore", snapshotId: point.id });
    expect(outcome._tag).toBe("Success");
    expect(h.restored).toEqual([point.id]);
    const restoreCallIndex = h.calls.indexOf("restoreVolume");
    expect(restoreCallIndex).toBeGreaterThanOrEqual(0);
    const afterRestoreCalls = h.calls.slice(restoreCallIndex + 1);
    expect(afterRestoreCalls).toContain("volumeHolders");
    expect(afterRestoreCalls).not.toContain("volumeHolders:reclaim");
  }

  // 2. Another helper (helper: true) appearing during restore also blocks publication
  {
    let setOtherHelper: (() => void) | undefined;
    const h = await makeHarness({
      desiredSeries: "8.0",
      onRestoreStart: () => setOtherHelper?.(),
    });
    const point = await h.seedSnapshot(seriesPoint);
    h.captured.length = 0;
    setOtherHelper = () =>
      h.setHolders([{ id: "c-other-helper", name: "other-writable-helper", helper: true }]);

    const outcome = await h.run({ action: "restore", snapshotId: point.id });
    expect(outcome._tag).toBe("Failure");
    if (outcome._tag === "Failure") {
      expect(outcome.failure).toMatchObject({
        _tag: "SqlRecoveryOperationError",
        recoverySnapshotId: h.captured[0],
      });
    }
    expect(h.restored).toEqual([]);
  }

  // 3. External holder appearing after restore has started blocks publication and reports undo point
  {
    let setExternalHolder: (() => void) | undefined;
    const h = await makeHarness({
      desiredSeries: "8.0",
      onRestoreStart: () => setExternalHolder?.(),
    });
    const point = await h.seedSnapshot(seriesPoint);
    h.captured.length = 0;
    setExternalHolder = () => h.setHolders([{ id: "c-external", name: "external-during-extract" }]);

    const outcome = await h.run({ action: "restore", snapshotId: point.id });
    expect(outcome._tag).toBe("Failure");
    if (outcome._tag === "Failure") {
      expect(outcome.failure).toMatchObject({
        _tag: "SqlRecoveryOperationError",
        recoverySnapshotId: h.captured[0],
      });
    }
    expect(h.restored).toEqual([]);
  }
});

test.each([
  ["finished-swap", ["Finished an interrupted restore of database."]],
  ["discarded-staging", ["Discarded an interrupted restore of database; its previous data is unchanged."]],
  ["nothing-to-do", []],
])(
  "a restore without a container settles an interrupted one (%s) before it reads or saves the data",
  async (verdict, notices) => {
    const h = await makeHarness();
    const point = await h.seedSnapshot(seriesPoint);
    await h.interruptRestore({ stdout: `lando-volume-reconcile:${verdict}` });
    h.calls.length = 0;
    const outcome = await h.run({ action: "restore", snapshotId: point.id });
    expect(outcome._tag).toBe("Success");
    expect(
      h.calls.filter((call) => ["repair", "run", "snapshotVolume", "restoreVolume"].includes(call)),
    ).toEqual(["repair", "run", "snapshotVolume", "restoreVolume"]);
    expect(h.notices).toEqual(notices);
    expect(await h.hasInterruptedRestore()).toBe(false);
  },
);

test("an interrupted restore that can't be settled refuses the next one until its cause is fixed", async () => {
  const h = await makeHarness();
  const point = await h.seedSnapshot(seriesPoint);
  await h.interruptRestore({ exitCode: 1, stdout: "", stderr: "No space left on device" });
  h.captured.length = 0;
  const restore = { action: "restore", snapshotId: point.id } as const;
  expect(await h.run(restore)).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "SqlRecoveryUnavailableError",
      message:
        "An earlier restore, import, or upgrade of the database volume for database was cut short and couldn't be finished.",
      reason: "Lando could not finish it: Lando's storage helper failed: No space left on device.",
      remediation: "Check that the container runtime has free disk space, then retry.",
    },
  });

  h.setHolders([{ id: "adminer-1", name: "adminer" }]);
  expect(await h.run(restore)).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "SqlRecoveryUnavailableError",
      reason: "Lando could not finish it: adminer is using the volume.",
      remediation: "Stop adminer, then retry.",
    },
  });
  expect(h.captured).toEqual([]);
  expect(h.restored).toEqual([]);

  h.setHolders([]);
  h.setRepair({ exitCode: 0, stdout: "lando-volume-reconcile:finished-swap", stderr: "" });
  expect((await h.run(restore))._tag).toBe("Success");
  expect(await h.hasInterruptedRestore()).toBe(false);
});

describe("a database whose version Lando does not read from the Landofile", () => {
  const postgresPoint = {
    ...seriesPoint,
    family: "postgres",
    dataVersion: { label: "PostgreSQL", series: "16", source: "record" },
  } as const;
  const base = { family: "postgres", onDiskRecord: "17" } as const;
  const unreachable = new ProviderUnavailableError({
    providerId,
    operation: "pullArtifact",
    message: "registry.test did not answer.",
    remediation: "Check the network, then retry.",
  });
  const refuse = async (options: Parameters<typeof makeHarness>[0]) => {
    const h = await makeHarness({ ...base, ...options });
    const point = await h.seedSnapshot(postgresPoint);
    h.captured.length = 0;
    const outcome = await h.run({ action: "restore", snapshotId: point.id });
    expect(h.captured).toEqual([]);
    expect(h.restored).toEqual([]);
    return { outcome, anyway: `\`lando db:restore ${point.id} --service database --any-series\`` };
  };
  const restore = async (options: Parameters<typeof makeHarness>[0], input: Partial<DbCommandInput> = {}) => {
    const h = await makeHarness({ ...base, ...options });
    const point = await h.seedSnapshot(postgresPoint);
    const outcome = await h.run({ action: "restore", snapshotId: point.id, ...input });
    if (outcome._tag === "Failure") throw outcome.failure;
    const result: DbCommandResult = outcome.success;
    expect(result.restoredSeries).toBe("16");
    return { h, result };
  };

  test("a Dockerfile build is refused by the version it last ran, with the flag that works", async () => {
    const { outcome, anyway } = await refuse({ built: true, desiredSeries: "17", appliedSeries: "17" });
    expect(outcome).toMatchObject({
      failure: {
        message: expect.stringContaining("holds PostgreSQL 16 data, but database last ran PostgreSQL 17."),
        remediation: `Select PostgreSQL 16 in the Dockerfile of database, then run ${anyway}.`,
      },
    });
  });

  test("a Dockerfile build that last ran the snapshot's version needs no flag", async () => {
    const { result } = await restore({
      built: true,
      desiredSeries: "16",
      appliedSeries: "16",
      onDiskRecord: "16",
    });
    expect(result.startCommands).toEqual(["lando start"]);
    expect(result.undoPrerequisite).toBeUndefined();
  });

  test("a Dockerfile build whose record has no version is read from the image that ran", async () => {
    const { result } = await restore({
      built: true,
      desiredSeries: "16",
      appliedSeries: "16",
      appliedOmitSeriesImage: true,
      image: { PG_MAJOR: "16" },
    });
    expect(result.startCommands).toEqual(["lando start"]);
  });

  test("a Dockerfile build that never ran is refused with the flag", async () => {
    const { outcome, anyway } = await refuse({ built: true, desiredSeries: "16" });
    expect(outcome).toMatchObject({
      failure: {
        message: "Lando can't tell which PostgreSQL version database is set to.",
        remediation: `The snapshot holds PostgreSQL 16 data. Check that database is set to the same version, then run ${anyway}.`,
      },
    });
  });

  test.each([["17"], [undefined]])(
    "--any-series restores a Dockerfile build that last ran %s, and says to edit the Dockerfile",
    async (appliedSeries) => {
      const { h, result } = await restore(
        { built: true, desiredSeries: "17", ...(appliedSeries === undefined ? {} : { appliedSeries }) },
        { anySeries: true },
      );
      expect(await h.nextStartChecks()).toBe(true);
      expect(result.undoPrerequisite).toEqual({ verified: true, step: "select-data-series", series: "17" });
      const hint = renderRecoveryHint(result);
      expect(hint).toContain("lando start");
      expect(hint).not.toContain("app:config:set");
      expect(hint).toContain(`${result.recoverySnapshotId} --service database --yes --any-series`);
      if (appliedSeries !== undefined)
        expect(result.nextStep).toBe(
          "Check that the Dockerfile of database selects PostgreSQL 16, then run `lando start`.",
        );
    },
  );

  test.each([
    ["a Dockerfile build that last ran another version", { built: true, appliedSeries: "17" }],
    ["a Dockerfile build that never ran", { built: true }],
    ["an image that can't be pulled", { image: unreachable }],
    ["an image that states no version", { image: {} }],
  ])(
    "--any-series restores a running server's snapshot by its own version into %s",
    async (_what, options) => {
      const h = await makeHarness({ ...base, desiredSeries: "17", ...options });
      const point = await h.seedSnapshot({ ...manualPoint, family: "postgres", version: "16.4" });
      const input = { action: "restore", snapshotId: point.id } as const;
      expect(await h.run(input)).toMatchObject({
        failure: {
          remediation: expect.stringContaining(
            `lando db:restore ${point.id} --service database --any-series`,
          ),
        },
      });
      expect(h.restored).toEqual([]);
      expect(await h.run({ ...input, anySeries: true })).toMatchObject({ success: { restoredSeries: "16" } });
    },
  );

  test("an image that can't be pulled is reported as that, and --any-series goes on without it", async () => {
    const offline = { desiredSeries: "16", image: unreachable } as const;
    const { outcome, anyway } = await refuse(offline);
    expect(outcome).toMatchObject({
      failure: {
        message: "Lando could not get postgres:16 to check which version database is set to.",
        reason: "registry.test did not answer.",
        remediation: `Check the network, then retry. If you know that database is set to the version of the snapshot, run ${anyway}.`,
      },
    });
    await restore(offline, { anySeries: true });
  });

  test("an image that is here states its version", async () => {
    await restore({ desiredSeries: "16", image: { PG_MAJOR: "16" } });
    const { outcome } = await refuse({ desiredSeries: "17", image: { PG_MAJOR: "17" } });
    expect(outcome).toMatchObject({
      failure: { remediation: expect.stringContaining("services.database.type postgres:16") },
    });
  });

  test("listing snapshots does not need the image", async () => {
    const h = await makeHarness({ ...base, desiredSeries: "16", image: unreachable });
    await h.seedSnapshot(postgresPoint);
    expect(await h.run({ action: "snapshots" })).toMatchObject({
      success: { restoreMatch: "version-series" },
    });
  });
});
