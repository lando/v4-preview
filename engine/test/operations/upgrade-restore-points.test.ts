import { expect, test } from "bun:test";
import { failureOutcomeFromCause, taggedErrorJson } from "@lando/sdk/command-result";
import { DataTransferError, ProviderUnavailableError } from "@lando/sdk/errors";
import {
  type AppPlan,
  PortNumber,
  ServiceName,
  SnapshotId,
  type VolumeIdentity,
  planAppIdentity,
  planDataId,
} from "@lando/sdk/schema";
import { DataMover, type ServiceRuntimeIdentity, type ServiceRuntimeInfo } from "@lando/sdk/services";
import { TestRuntimeProvider, makeAppPlanFixture } from "@lando/sdk/test";
import { withPhysicalVolumeLock } from "@lando/state-store/volume-lock";
import { DateTime, Deferred, Effect, Exit, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { rebuildApp } from "../../src/operations/rebuild.ts";
import { restartApp } from "../../src/operations/restart.ts";
import { startApp } from "../../src/operations/start.ts";
import { ContinueCommand } from "../../src/operations/upgrade-restore-remediation.ts";
import * as BuildOrchestrator from "../../src/services/build-orchestrator.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";
import { emptySnapshots } from "./data-mover-support.ts";
import { databaseRuntime, pulledDatabaseImage, unstamped, versionedPlan } from "./data-version-support.ts";
import { makeHarness, plan, web } from "./start-progress-topology-support.ts";

const id = SnapshotId.make("pre-upgrade");

const fixture = (
  input: {
    readonly from?: string;
    readonly to?: string;
    readonly state?: "running" | "exited";
    readonly failure?: "pull" | "helper-pull" | "helper-run" | "capture" | "apply" | "replacement";
    readonly failResume?: boolean;
    readonly afterSnapshotCommit?: Effect.Effect<void>;
    /** Recorded on disk at capture time; defaults to the version admission reads. */
    readonly offlineVersion?: string;
    readonly offlineRead?: string;
    readonly foreignHolders?: ReadonlyArray<{
      readonly id: string;
      readonly name: string;
      readonly idle?: true;
    }>;
    /** Another running service of this app mounting the database volume. */
    readonly sharer?: "companion" | "authored";
    /** The runtime fails to describe the container after admission read it, or its mounted volume. */
    readonly unreadable?: "container" | "volume";
    /** Replaces the volume after admission read the running container. */
    readonly replacedAfterAdmission?: boolean;
    readonly recordBuild?: boolean;
    readonly recordPreStop?: boolean;
    readonly absentVolume?: boolean;
    readonly slowHelper?: { readonly pullStarted: Deferred.Deferred<void> };
    /** The image the database last ran, for a service that selects its version with `image`. */
    readonly appliedImage?: string;
  } = {},
) => {
  const from = input.from ?? "10.11";
  const to = input.to ?? "11.4";
  const { nonSqlCreds: _nonSqlCreds, sqlite: _sqlite, ...base } = web;
  const database = {
    ...base,
    connection: {
      family: "mariadb" as const,
      port: PortNumber.make(3306),
      creds: { user: "user", password: "password", database: "db" },
    },
  };
  const sharerName = ServiceName.make("sharer");
  const withSharer = (base: AppPlan): AppPlan => {
    const parent = base.services[web.name];
    if (input.sharer === undefined || parent === undefined) return base;
    const { dataVersion: _dataVersion, connection: _connection, ...shared } = parent;
    return makeAppPlanFixture({
      ...base,
      services: {
        ...base.services,
        [sharerName]: {
          ...shared,
          name: sharerName,
          endpoints: [],
          ...(input.sharer === "companion" ? { provenance: { clonedBy: { from: web.name } } } : {}),
        },
      },
      primaryService: base.primaryService,
    });
  };
  const { appliedImage } = input;
  const versioned = versionedPlan(plan, database, from);
  const ran = versioned.services[web.name];
  const applied = withSharer(
    appliedImage === undefined || ran === undefined
      ? versioned
      : makeAppPlanFixture({
          ...versioned,
          services: {
            ...versioned.services,
            [web.name]: { ...ran, artifact: { kind: "ref", ref: appliedImage } },
          },
          primaryService: versioned.primaryService,
        }),
  );
  const desired = withSharer(unstamped(versionedPlan(plan, database, to)));
  const owner = planAppIdentity(applied);
  const mount = applied.services[web.name]?.mounts.find((mount) => mount.type === "volume");
  if (mount === undefined) throw new Error("fixture requires a mounted store");
  const ref = { app: planDataId(applied), store: mount.store };
  const physical: { -readonly [K in keyof VolumeIdentity]: VolumeIdentity[K] } = {
    coordinationKey: `fixture:${ref.store}`,
    nativeName: ref.store,
    generation: "fixture-volume",
    ownerRoot: owner.appRoot,
    origin: "created",
  };
  const original = { containerId: "database-original", imageIdentity: "sha256:original" };
  let status = input.state ?? "running";
  let native = original;
  let looks = 0;
  const actions: string[] = [];
  const captured: Parameters<DataMover["Service"]["snapshot"]>[1][] = [];
  const snapshots = new Set<SnapshotId>();
  const stateStore = makeTestStateStore();
  const failure = new ProviderUnavailableError({
    providerId: plan.provider,
    operation: "pull",
    message: "Cannot pull the selected artifact.",
    remediation: "Check the connection.",
  });
  const snapshot = (
    series: string,
    snapshotId: string,
    createdAt: number,
    source: "record" | "applied-plan" = "record",
    generation = physical.generation,
  ) => ({
    id: SnapshotId.make(snapshotId),
    store: ref,
    owner,
    digest: "sha256:snapshot",
    sizeBytes: 10,
    createdAt: DateTime.makeUnsafe(createdAt),
    metadata: {
      service: web.name,
      recoveryReason: "upgrade" as const,
      volumeInstanceId: generation,
      family: "mariadb",
      imageIdentity: original.imageIdentity,
      dataVersion: { label: "MariaDB", series, source },
    },
  });
  const mover = DataMover.of({
    ...emptySnapshots,
    snapshot: (store, opts, onCommit) =>
      withPhysicalVolumeLock(
        stateStore.service,
        { key: physical.coordinationKey, name: physical.nativeName, mode: "exclusive" },
        Effect.gen(function* () {
          if (status !== "exited" || store.store !== ref.store || store.app !== ref.app)
            return yield* Effect.die("Snapshot attempted on a running or foreign volume.");
          actions.push("capture");
          captured.push(opts);
          if (input.failure === "capture")
            return yield* new DataTransferError({
              operation: "snapshot",
              message: "Disk is full.",
              remediation: "Free space before retrying.",
            });
          const handle = { id, ownerKey: owner.ownerKey, store };
          snapshots.add(id);
          onCommit?.(handle);
          yield* input.afterSnapshotCommit ?? Effect.void;
          return handle;
        }),
      ).pipe(Effect.catchTag("StateStoreError", Effect.die)),
    removeSnapshot: (handle) =>
      Effect.sync(() => {
        if (handle.ownerKey !== owner.ownerKey || handle.store.store !== ref.store)
          throw new Error("Activation tried to remove a foreign snapshot.");
        snapshots.delete(handle.id);
      }),
    listSnapshots: (filter) =>
      Effect.succeed(
        filter.ownerKey === owner.ownerKey && filter.service === web.name && filter.store === ref.store
          ? [
              snapshot(to, "older", 1),
              snapshot(to, "newest-matching", 2),
              snapshot("5.5", "wrong-series", 3),
              snapshot(to, "unverified", 4, "applied-plan"),
              snapshot(to, "old-volume", 5, "record", "previous-volume"),
            ]
          : [],
      ),
  });
  const changeOriginal = (identity: ServiceRuntimeIdentity, next: "running" | "exited") =>
    Effect.sync(() => {
      if (identity.containerId !== native.containerId || identity.imageIdentity !== native.imageIdentity)
        throw new Error("Activation did not pin the runtime identity.");
      actions.push(next === "running" ? "resume" : "suspend");
      status = next;
    });
  const harness = makeHarness({
    plannedApp: desired,
    appliedPlans: [applied],
    resolveAppliedPlan: () => Effect.succeed(applied),
    stateStore,
    dataMoverLayer: Layer.succeed(DataMover, mover),
    locateVolume: () =>
      Effect.sync(() =>
        input.absentVolume === true
          ? { nativeName: ref.store, coordinationKey: physical.coordinationKey, presence: "absent" as const }
          : {
              nativeName: ref.store,
              coordinationKey: physical.coordinationKey,
              identity: { ...physical },
            },
      ),
    inspect: (target) => {
      if (input.unreadable === "container" && looks++ > 0) return Effect.fail(failure);
      return Effect.sync(
        () =>
          ({
            ...databaseRuntime(applied, target.service),
            ...native,
            appRoot: owner.appRoot,
            status,
            ...(target.service === sharerName ? { containerId: "sharer-container", status: "running" } : {}),
          }) satisfies ServiceRuntimeInfo,
      );
    },
    exec: (_target, command) =>
      Effect.succeed({
        exitCode: 0,
        stdout: command.command.includes("/var/lib/mysql/mariadb_upgrade_info")
          ? `+${from}.7-MariaDB\n\0`
          : "",
        stderr: "",
      }),
    providerOverrides: {
      capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true },
      pullArtifact: (spec) => {
        const { ref } = spec;
        return input.failure === "pull" || (input.failure === "helper-pull" && ref.includes("library/alpine"))
          ? Effect.fail(failure)
          : Effect.gen(function* () {
              if (ref.includes("library/alpine") && input.slowHelper !== undefined) {
                actions.push("helper-pull");
                yield* Deferred.succeed(input.slowHelper.pullStarted, undefined);
                yield* Effect.sleep("5 seconds");
              }
              return pulledDatabaseImage(spec, plan.provider);
            });
      },
      observeBoundVolume: (target) =>
        target.expectedContainerId === native.containerId && input.unreadable !== "volume"
          ? Effect.sync(() => {
              const identity = { ...physical };
              if (input.replacedAfterAdmission === true) physical.generation = "another-volume";
              return { ref, identity };
            })
          : Effect.fail(failure),
      volumeHolders: () =>
        Effect.sync(() => [
          { id: native.containerId, name: "app-web-1" },
          ...(input.sharer === undefined ? [] : [{ id: "sharer-container", name: "app-sharer-1" }]),
          ...(input.foreignHolders ?? []),
        ]),
      run: (spec) =>
        Effect.gen(function* () {
          if (
            status !== "exited" ||
            spec.mounts?.[0]?.readOnly !== true ||
            spec.mounts[0].store !== ref.store
          )
            throw new Error("Offline version read did not use the stopped, read-only database volume.");
          if (input.failure === "helper-run") return yield* failure;
          if (input.slowHelper !== undefined) {
            actions.push("helper-read");
            yield* Effect.sleep("5 seconds");
          }
          return {
            exitCode: 0,
            stdout: input.offlineRead ?? `populated\0+${input.offlineVersion ?? from}.7-MariaDB\n\0`,
            stderr: "",
          };
        }),
      suspend: (_target, identity) => changeOriginal(identity, "exited"),
      resume: (_target, identity) =>
        input.failResume === true ? Effect.fail(failure) : changeOriginal(identity, "running"),
    },
    onStop: () => actions.push("stop"),
    ...(input.recordPreStop === true
      ? {
          onPublish: (event) =>
            Effect.sync(() => {
              if (event._tag === "pre-stop") actions.push(`pre-stop:${status}`);
            }),
        }
      : {}),
    ...(input.recordBuild === true ? { onBuild: () => actions.push("build") } : {}),
    onDestroy: () => actions.push("teardown"),
    onApply: () =>
      Effect.gen(function* () {
        actions.push("apply");
        if (input.failure === "apply") return yield* failure;
        native = { containerId: "database-new", imageIdentity: "sha256:new" };
        if (input.failure === "replacement") return yield* failure;
        status = "running";
      }),
  });
  const target = {
    root: desired.root,
    plan: desired,
    app: { kind: "user" as const, id: desired.id, root: desired.root },
    ...(appliedImage === undefined
      ? {}
      : {
          landofile: literalTestLandofile({
            name: desired.name,
            services: { [web.name]: { type: "mariadb", image: `mariadb:${to}` } },
          }),
        }),
  };
  return { ...harness, target, actions, captured, snapshots, status: () => status };
};

test.each([
  ["start", false],
  ["start", true],
  ["restart", false],
  ["restart", true],
  ["rebuild", false],
  ["rebuild", true],
] as const)(
  "%s (selected=%s) captures under reentrant volume coordination before replacing the database",
  async (operation, selected) => {
    const f = fixture();
    const options = selected ? { services: [web.name] } : {};
    const launch = operation === "start" ? startApp : operation === "restart" ? restartApp : rebuildApp;
    const result = await Effect.runPromise(launch(options, f.target).pipe(Effect.provide(f.layer)));

    expect(f.actions.slice(0, 2)).toEqual(["suspend", "capture"]);
    expect(f.actions).toContain("apply");
    expect(f.status()).toBe("running");
    expect(result.dataVersionChanges).toEqual([
      { service: web.name, from: "10.11", to: "11.4", restorePoint: id },
    ]);
  },
);

test("selected rebuild finishes its artifact build before taking the database offline", async () => {
  const f = fixture({ recordBuild: true });
  await Effect.runPromise(rebuildApp({ services: [web.name] }, f.target).pipe(Effect.provide(f.layer)));
  expect(f.actions).toEqual(["build", "suspend", "capture", "stop", "apply"]);
});

test("whole restart runs pre-stop while the old database is still running", async () => {
  const f = fixture({ recordPreStop: true });
  await Effect.runPromise(restartApp({}, f.target).pipe(Effect.provide(f.layer)));
  expect(f.actions.slice(0, 3)).toEqual(["pre-stop:running", "suspend", "capture"]);
});

test.each([
  ["pull", "running", [], "running", []],
  ["helper-pull", "running", [], "running", []],
  ["capture", "running", ["suspend", "capture", "resume"], "running", []],
  ["apply", "running", ["suspend", "capture", "apply", "resume"], "running", []],
  ["apply", "exited", ["capture", "apply"], "exited", []],
  ["replacement", "running", ["suspend", "capture", "apply"], "exited", [id]],
] as const)(
  "failed %s with a previously %s database keeps a restore point only if the upgrade might have run",
  async (failure, state, actions, finalStatus, remaining) => {
    const f = fixture({ failure, state, ...(state === "exited" ? { offlineVersion: "10.11" } : {}) });
    // Only the real build phase reports a source image that cannot be pulled.
    const layer = failure === "pull" ? BuildOrchestrator.layer.pipe(Layer.provideMerge(f.layer)) : f.layer;
    const error = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(layer), Effect.flip));

    expect(f.actions).toEqual([...actions]);
    expect(f.status()).toBe(finalStatus);
    expect([...f.snapshots]).toEqual([...remaining]);
    expect(error._tag).toBe(
      failure === "capture" || failure === "helper-pull"
        ? "ServiceRestorePointError"
        : "ProviderUnavailableError",
    );
    if (failure === "capture" && error._tag === "ServiceRestorePointError") {
      expect(error.dataVersion).toEqual({ label: "MariaDB", from: "10.11", to: "11.4" });
      expect(error.remediation).toContain("--no-snapshot");
      expect(error.cause).toBeInstanceOf(DataTransferError);
    }
  },
);

test("a failed resume preserves the primary failure and reports the kept point and rollback error", async () => {
  const f = fixture({ failure: "apply", failResume: true });
  const exit = await Effect.runPromiseExit(startApp({}, f.target).pipe(Effect.provide(f.layer)));

  if (Exit.isSuccess(exit)) throw new Error("expected activation to fail");
  const failure = failureOutcomeFromCause(exit.cause);
  expect(taggedErrorJson(failure.error)._tag).toBe("ProviderUnavailableError");
  expect(failure.additionalErrors.map(({ role, error }) => [role, taggedErrorJson(error)._tag])).toEqual([
    ["rollback", "ServiceRestorePointError"],
  ]);
  expect(failure.failureContext?.restorePointIds).toEqual([id]);
  expect([...f.snapshots]).toEqual([id]);
  expect(f.status()).toBe("exited");
});

test("cancelling after snapshot commit resumes the original and removes the committed point", async () => {
  const committed = Deferred.makeUnsafe<void>();
  const f = fixture({
    afterSnapshotCommit: Deferred.succeed(committed, undefined).pipe(Effect.andThen(Effect.never)),
  });
  const fiber = Effect.runFork(startApp({}, f.target).pipe(Effect.provide(f.layer)));
  await Effect.runPromise(Deferred.await(committed).pipe(Effect.timeout("5 seconds")));
  await Effect.runPromise(Fiber.interrupt(fiber));

  const exit = await Effect.runPromise(Fiber.await(fiber));
  if (Exit.isSuccess(exit)) throw new Error("expected capture to be interrupted");
  const outcome = failureOutcomeFromCause(exit.cause);
  expect(outcome.kind).toBe("none");
  expect(outcome.failureContext).toEqual({ discardedRestorePointIds: [id] });
  expect(f.actions).toEqual(["suspend", "capture", "resume"]);
  expect(f.status()).toBe("running");
  expect([...f.snapshots]).toEqual([]);
});

test("an already-stopped database gets an upgrade restore point without resuming it for observation", async () => {
  const f = fixture({ state: "exited", offlineVersion: "10.11" });
  await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer)));
  expect(f.actions).toEqual(["capture", "apply"]);
  expect(f.captured[0]?.metadata).toMatchObject({
    recoveryReason: "upgrade",
    dataVersion: { label: "MariaDB", series: "10.11", source: "record" },
  });
  expect(f.captured[0]?.metadata?.version).toBeUndefined();
  expect(f.events.some((event) => event._tag === "message.warn" && /web.*verified/iu.test(event.body))).toBe(
    false,
  );
});

test("a stopped service whose disk data already matches the desired series starts without a restore point", async () => {
  const f = fixture({ from: "10.11", to: "11.4", state: "exited", offlineVersion: "11.4" });
  const result = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer)));

  expect(f.actions).toEqual(["apply"]);
  expect(f.snapshots.size).toBe(0);
  expect(result.dataVersionChanges).toBeUndefined();
});

test("a stopped service planned at 11.4 refuses a downgrade to 10.11 from its disk record", async () => {
  const f = fixture({ from: "11.4", to: "10.11", state: "exited", offlineVersion: "11.4" });
  const error = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer), Effect.flip));

  expect(error._tag).toBe("ServiceDataVersionError");
  if (error._tag === "ServiceDataVersionError")
    expect(error.dataVersion).toMatchObject({
      direction: "downgrade",
      evidence: "record",
      imageVersion: "10.11",
    });
  expect(f.actions).toEqual([]);
  expect(f.snapshots.size).toBe(0);
});

test("labels a stopped database's snapshot with the record on disk, not the applied image", async () => {
  const f = fixture({ state: "exited", offlineVersion: "10.6" });
  await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer)));
  expect(f.captured[0]?.metadata?.dataVersion).toMatchObject({ series: "10.6", source: "record" });
});

test("a slow offline helper verifies the running database snapshot after one pull before suspension", async () => {
  const pullStarted = Deferred.makeUnsafe<void>();
  const f = fixture({ offlineVersion: "10.6", slowHelper: { pullStarted }, failure: "apply" });
  await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(startApp({}, f.target).pipe(Effect.flip));
      yield* Deferred.await(pullStarted);
      yield* TestClock.adjust("20 seconds");
      yield* Fiber.join(fiber);
    }).pipe(Effect.provide(f.layer), Effect.provide(TestClock.layer())),
  );

  expect(f.actions).toEqual(["helper-pull", "suspend", "helper-read", "capture", "apply", "resume"]);
  expect(f.captured[0]?.metadata?.dataVersion).toMatchObject({ series: "10.6", source: "record" });
});

test("a stopped downgrade check waits for a slow image pull and still refuses verified newer data", async () => {
  const pullStarted = Deferred.makeUnsafe<void>();
  const f = fixture({
    from: "11.4",
    to: "10.11",
    state: "exited",
    offlineVersion: "11.4",
    slowHelper: { pullStarted },
    failure: "apply",
  });
  const exit = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(startApp({}, f.target).pipe(Effect.exit));
      yield* Deferred.await(pullStarted);
      yield* TestClock.adjust("20 seconds");
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(f.layer), Effect.provide(TestClock.layer())),
  );

  expect(Exit.isFailure(exit) && taggedErrorJson(failureOutcomeFromCause(exit.cause).error)._tag).toBe(
    "ServiceDataVersionError",
  );
  expect(f.actions).toEqual(["helper-pull", "helper-read"]);
});

test("an offline helper failure warns and captures an unverified point", async () => {
  const f = fixture({ failure: "helper-run", offlineVersion: "11.8" });
  await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer)));

  expect(f.captured[0]?.metadata?.dataVersion).toMatchObject({ series: "10.11", source: "applied-plan" });
  const warnings = f.events.flatMap((event) => (event._tag === "message.warn" ? [event] : []));
  expect(warnings).toMatchObject([
    { code: "LANDO_DATABASE_VERSION_UNVERIFIED", context: { service: "web" } },
  ]);
  expect(warnings[0]?.body).toMatch(/web.*could not be verified|could not verify.*web/iu);
  expect(warnings[0]?.context?.reason).toBe("the storage helper failed");
  expect(warnings[0]?.remediation).toContain("services.web.type");
});

test.each([false, true])(
  "an upgrade whose locked data volume is absent saves nothing and reports no change (no-snapshot=%s)",
  async (noSnapshot) => {
    // Given a stopped database whose recorded volume was removed from under it.
    const f = fixture({ state: "exited", absentVolume: true });

    // When
    const result = await Effect.runPromise(
      startApp(noSnapshot ? { noSnapshot } : {}, f.target).pipe(Effect.provide(f.layer)),
    );

    // Then the existing data is gone, so there is no upgrade to announce or protect.
    expect(f.actions).toEqual(["apply"]);
    expect(f.snapshots.size).toBe(0);
    expect(result.dataVersionChanges).toBeUndefined();
    expect(f.events.some((event) => event._tag === "message.info" && /Moving web/iu.test(event.body))).toBe(
      false,
    );
  },
);

const infos = (f: ReturnType<typeof fixture>) =>
  f.events.flatMap((event) => (event._tag === "message.info" ? [event.body] : []));
const unverifiedWarnings = (f: ReturnType<typeof fixture>) =>
  f.events.filter(
    (event) => event._tag === "message.warn" && event.code === "LANDO_DATABASE_VERSION_UNVERIFIED",
  );
const launchers = { start: startApp, restart: restartApp, rebuild: rebuildApp };

test.each([
  ["start", "already upgraded", { offlineVersion: "11.4" }],
  ["restart", "already upgraded", { offlineVersion: "11.4" }],
  ["rebuild", "already upgraded", { offlineVersion: "11.4" }],
  ["start", "empty", { offlineRead: "empty\0-\0" }],
] as const)("%s continues without a point when the data is %s at capture", async (operation, _name, disk) => {
  const f = fixture(disk);
  const result = await Effect.runPromise(launchers[operation]({}, f.target).pipe(Effect.provide(f.layer)));

  expect(f.actions[0]).toBe("suspend");
  expect(f.actions.at(-1)).toBe("apply");
  expect(f.actions).not.toContain("resume");
  expect(f.captured).toEqual([]);
  expect(result.dataVersionChanges).toBeUndefined();
  expect(infos(f).filter((body) => /Moving web|restore point|stays offline/u.test(body))).toEqual([]);
});

test.each([false, true])(
  "newer data at capture is refused and leaves the old server stopped (no-snapshot=%s)",
  async (noSnapshot) => {
    const f = fixture({ offlineVersion: "11.8" });
    const error = await Effect.runPromise(
      startApp({ noSnapshot }, f.target).pipe(Effect.provide(f.layer), Effect.flip),
    );

    expect(error).toMatchObject({
      _tag: "ServiceDataVersionError",
      dataVersion: { direction: "downgrade", evidence: "record", dataVersion: "11.8", imageVersion: "11.4" },
    });
    expect(f.actions).toEqual(["suspend"]);
    expect(infos(f)).toEqual([expect.stringMatching(/Left web stopped.*10\.11 cannot open.*11\.8/u)]);
  },
);

test("a later failure does not resume a server that cannot open the data now on disk", async () => {
  const f = fixture({ offlineVersion: "11.4", failure: "apply" });
  const error = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer), Effect.flip));

  expect(error._tag).toBe("ProviderUnavailableError");
  expect(f.actions).toEqual(["suspend", "apply"]);
  expect(f.status()).toBe("exited");
  expect(infos(f)).toContainEqual(expect.stringContaining("Left web stopped"));
});

test("older data than admission read is labelled and reported with the fresh version", async () => {
  const f = fixture({ offlineVersion: "10.6" });
  const result = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer)));

  expect(f.captured[0]?.metadata?.dataVersion).toMatchObject({ series: "10.6", source: "record" });
  expect(result.dataVersionChanges).toEqual([
    { service: web.name, from: "10.6", to: "11.4", restorePoint: id },
  ]);
  expect(infos(f)).toContain("Moving web from MariaDB 10.6 to 11.4 on its existing data.");
});

test.each([
  ["running", ["suspend", "resume"]],
  ["exited", []],
] as const)(
  "a %s database is not copied while another container holds its volume",
  async (state, actions) => {
    const f = fixture({ state, foreignHolders: [{ id: "foreign-1", name: "stray-writer" }] });
    const error = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer), Effect.flip));

    expect(error).toMatchObject({
      _tag: "ServiceRestorePointError",
      message: expect.stringContaining("stray-writer is using the volume."),
      remediation: expect.stringContaining(
        "Stop stray-writer, then retry, or pass `--no-snapshot` only if you have another backup",
      ),
    });
    expect(f.actions).toEqual([...actions]);
    expect(f.captured).toEqual([]);
  },
);

test.each([false, true])(
  "a volume replaced after the running server was read is refused before stopping it (no-snapshot=%s)",
  async (noSnapshot) => {
    const f = fixture({ replacedAfterAdmission: true });
    const error = await Effect.runPromise(
      startApp({ noSnapshot }, f.target).pipe(Effect.provide(f.layer), Effect.flip),
    );

    expect(error).toMatchObject({
      _tag: "ServiceRestorePointError",
      message: expect.stringContaining("another volume replaced"),
    });
    expect(f.actions).toEqual([]);
  },
);

test.each([
  ["a scheduled job's sidecar", { sharer: "companion" }],
  ["another service of the app", { sharer: "authored" }],
  ["a stopped container", { foreignHolders: [{ id: "foreign-1", name: "old-adminer", idle: true }] }],
] as const)("%s on the database volume does not stop an upgrade", async (_label, input) => {
  const f = fixture(input);
  const result = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer)));
  expect(f.actions.slice(0, 2)).toEqual(["suspend", "capture"]);
  expect(result.dataVersionChanges).toEqual([
    { service: web.name, from: "10.11", to: "11.4", restorePoint: id },
  ]);
});

test("a runtime that fails to describe the container before an upgrade stays in the error as its cause", async () => {
  const f = fixture({ unreadable: "container" });
  const error = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer), Effect.flip));
  expect(error).toMatchObject({
    _tag: "ServiceRestorePointError",
    cause: { _tag: "ProviderUnavailableError" },
  });
  expect(f.actions).toEqual([]);
});

test("a stopped database whose volume the runtime cannot describe is not reported as another volume", async () => {
  const f = fixture({ unreadable: "volume", state: "exited" });
  await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer), Effect.exit));
  expect(unverifiedWarnings(f)).toMatchObject([
    {
      body: expect.stringContaining(
        "the container runtime did not say which volume the database container mounts",
      ),
    },
  ]);
});

test("a downgrade is still refused at admission while another container holds the volume", async () => {
  const f = fixture({
    from: "11.4",
    to: "10.11",
    state: "exited",
    foreignHolders: [{ id: "foreign-1", name: "stray-writer" }],
  });
  const error = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer), Effect.flip));
  expect(error._tag).toBe("ServiceDataVersionError");
});

test("--no-snapshot checks the data again but copies nothing", async () => {
  const f = fixture({ offlineVersion: "10.6" });
  const result = await Effect.runPromise(
    startApp({ noSnapshot: true }, f.target).pipe(Effect.provide(f.layer)),
  );
  expect(f.actions).toEqual(["suspend", "apply"]);
  expect(result.dataVersionChanges).toEqual([{ service: web.name, from: "10.6", to: "11.4" }]);
  expect(unverifiedWarnings(f)).toEqual([]);
});

test("--no-snapshot is a way past a volume that cannot be proven quiet", async () => {
  const f = fixture({ foreignHolders: [{ id: "foreign-1", name: "stray-writer" }] });
  const result = await Effect.runPromise(
    startApp({ noSnapshot: true }, f.target).pipe(Effect.provide(f.layer)),
  );
  expect(f.actions).toEqual(["suspend", "apply"]);
  expect(result.dataVersionChanges).toEqual([{ service: web.name, from: "10.11", to: "11.4" }]);
  expect(unverifiedWarnings(f)).toHaveLength(1);
});

test("an unchanged series neither stops nor copies the database", async () => {
  const f = fixture({ to: "10.11" });
  const result = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer)));
  expect(f.actions).toEqual(["apply"]);
  expect(result.dataVersionChanges).toBeUndefined();
});

test.each([
  ["lando start", {}],
  ["lando start -s web --park", { command: { verb: "start", services: [web.name], park: true } }],
  ["lando rebuild --yes", { command: { verb: "rebuild", yes: true } }],
] as const)("a refused downgrade offers the newest matching restore point: %s", async (rerun, input) => {
  const f = fixture({ from: "11.4", to: "10.11" });
  const start = startApp({}, f.target);
  const error = await Effect.runPromise(
    ("command" in input ? start.pipe(Effect.provideService(ContinueCommand, input.command)) : start).pipe(
      Effect.provide(f.layer),
      Effect.flip,
    ),
  );
  const command = `${rerun} --restore-point newest-matching`;
  expect(taggedErrorJson(error)).toMatchObject({
    _tag: "ServiceDataVersionError",
    restorePoint: {
      id: "newest-matching",
      createdAt: expect.stringMatching(/^1970-01-01T00:00:00\.\d{3}Z$/u),
      label: "MariaDB",
      series: "10.11",
      command,
    },
    remediation: `To go back to the MariaDB 10.11 restore point from Jan 1, 1970, 00:00, run \`${command}\`. Lando saves the 11.4 data as an undo point first. To keep the 11.4 data instead, run \`lando app:config:set services.web.type mariadb:11.4\`, then \`lando start\`.`,
  });
  expect(f.actions).toEqual([]);
});

test("a finished upgrade says how to go back to the old version", async () => {
  const f = fixture({ state: "exited", offlineVersion: "10.11" });
  await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer)));
  expect(infos(f)).toContain(
    `Restore point ${id} is available for web. To go back to MariaDB 10.11, run \`lando app:config:set services.web.type mariadb:10.11\`, then \`lando start\`.`,
  );
});

test("a service that selects its version with image goes back to the image it ran", async () => {
  const f = fixture({ state: "exited", offlineVersion: "10.11", appliedImage: "mirror.test/db:stable" });
  await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer)));
  expect(infos(f)).toContain(
    `Restore point ${id} is available for web. To go back to MariaDB 10.11, run \`lando app:config:set services.web.image mirror.test/db:stable\`, then \`lando start\`.`,
  );
});

test.each([
  [false, "The database version for web could not be verified: the storage helper failed."],
  [
    true,
    "The database version for web could not be verified: the storage helper failed. No restore point was saved.",
  ],
])("an unread version says whether a restore point was saved (no-snapshot=%s)", async (noSnapshot, body) => {
  const f = fixture({ failure: "helper-run", offlineVersion: "11.8" });
  await Effect.runPromise(startApp({ noSnapshot }, f.target).pipe(Effect.provide(f.layer)));
  expect(unverifiedWarnings(f)).toMatchObject([{ body }]);
});
