import { expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  AbsolutePath,
  type AppPlan,
  FileSyncSessionRef,
  PortNumber,
  PortablePath,
  ServiceName,
  type ServicePlan,
  SnapshotId,
  type SnapshotInfo,
  appliedPlanRecord,
  planAppIdentity,
  planDataId,
} from "@lando/sdk/schema";
import {
  DataMover,
  type FileSyncEngineShape,
  RuntimeProviderRegistry,
  ToolingEngine,
} from "@lando/sdk/services";
import { TestFileSyncEngine, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Cause, DateTime, Effect, Exit, Layer } from "effect";
import {
  beginOrResumeAcceleratedStart,
  readJournal,
} from "../../src/operations/accelerated-start-journal.ts";
import { startApp } from "../../src/operations/start.ts";
import { app } from "./accelerated-start-recovery-support.ts";
import { emptySnapshots } from "./data-mover-support.ts";
import {
  databaseRuntime,
  databaseVolume,
  pulledDatabaseImage,
  versionedPlan,
} from "./data-version-support.ts";
import {
  type FailurePoint,
  changedPlan,
  oldPlan,
  ordinaryPlan,
  rotationHarness,
  syncPlan,
  targetFor,
  withEngineId,
} from "./start-file-sync-rotation-support.ts";
import { harnessCapabilities } from "./start-progress-topology-support.ts";

const tmpfsTarget = PortablePath.make("/app/tmp");

const start = (harness: Effect.Success<ReturnType<typeof rotationHarness>>) =>
  startApp({}, targetFor(harness.desired)).pipe(Effect.provide(harness.layer));

test("a downgrade refuses before file-sync rotation can quiesce or remove the original database", async () => {
  const name = ServiceName.make("web");
  const previousService = oldPlan.services[name];
  const desiredService = changedPlan.services[name];
  if (previousService === undefined || desiredService === undefined) throw new Error("Missing web service");
  const previous = versionedPlan(oldPlan, previousService, "11.4");
  const desired = versionedPlan(changedPlan, desiredService, "10.11");
  const original = databaseRuntime(previous, name);
  const harness = await Effect.runPromise(
    rotationHarness({
      previous,
      desired,
      inspect: () => Effect.succeed(original),
      observeBoundVolume: () => Effect.succeed(databaseVolume(previous)),
      exec: (target) =>
        target.expectedContainerId === original.containerId
          ? Effect.succeed({ exitCode: 0, stdout: "+11.4.13-MariaDB\n\0", stderr: "" })
          : Effect.die("Attempted to read a different container"),
    }),
  );

  const error = await Effect.runPromise(Effect.flip(start(harness)));

  expect(error).toMatchObject({ _tag: "ServiceDataVersionError", dataVersion: { direction: "downgrade" } });
  expect(harness.calls).toEqual([]);
  expect(harness.applied()).toEqual(appliedPlanRecord(previous));
});

test("rotates the complete old session set before init and preserves named volumes without destroy hooks", async () => {
  const harness = await Effect.runPromise(rotationHarness());
  await Effect.runPromise(start(harness));
  expect(harness.calls).toEqual([
    "quiesce",
    "ready",
    "drain",
    "dispose",
    "targets",
    "complete",
    "retire",
    "init",
    "prepare",
    "create:web",
    "create:worker",
    "apply",
  ]);
  expect(harness.cleanedPlans).toEqual([appliedPlanRecord(oldPlan)]);
  expect(harness.sessions.map(({ spec }) => spec)).toEqual(
    changedPlan.fileSync.map(({ session }) => session),
  );
  expect(harness.applied()?.fileSync).toEqual(changedPlan.fileSync);
  expect(harness.events.filter(({ _tag }) => _tag === "message.info")).toHaveLength(1);
  expect(harness.events.some(({ _tag }) => _tag === "pre-destroy" || _tag === "post-destroy")).toBe(false);
  const journal = await Effect.runPromise(readJournal(app).pipe(Effect.provide(harness.layer)));
  expect(journal.pending).toBeNull();
});

test.each(["includes", "tmpfs", "store", "source", "removed-session"] as const)(
  "rotates app-wide when %s changes the planned session set",
  async (change) => {
    const desired: AppPlan = syncPlan({
      ...oldPlan,
      services: Object.fromEntries(
        Object.entries(oldPlan.services).map(([name, service]) => [
          name,
          {
            ...service,
            mounts:
              change === "removed-session" && name === "worker"
                ? []
                : [
                    ...service.mounts.map((mount) =>
                      mount.type !== "bind"
                        ? mount
                        : {
                            ...mount,
                            ...(change === "includes" ? { includes: [".git"] } : {}),
                            ...(change === "source" ? { source: `${oldPlan.root}/moved` } : {}),
                          },
                    ),
                    ...(change === "tmpfs"
                      ? [{ type: "tmpfs" as const, target: tmpfsTarget, readOnly: false }]
                      : []),
                    ...(change === "store"
                      ? [
                          {
                            type: "volume" as const,
                            store: "data",
                            target: PortablePath.make("/app/data"),
                            readOnly: false,
                          },
                        ]
                      : []),
                  ],
          },
        ]),
      ),
    });
    const harness = await Effect.runPromise(rotationHarness({ desired }));
    await Effect.runPromise(start(harness));
    expect(harness.cleanedPlans).toEqual([appliedPlanRecord(oldPlan)]);
    expect(harness.sessions.map(({ spec }) => spec)).toEqual(desired.fileSync.map(({ session }) => session));
  },
);

test.each(["quiesce", "ready", "drain", "conflict"] as const)(
  "%s failure preserves old history and targets and permits retry",
  async (failAt) => {
    const harness = await Effect.runPromise(rotationHarness({ failAt }));
    const failed = await Effect.runPromiseExit(start(harness));
    expect(Exit.isFailure(failed)).toBe(true);
    expect(harness.sessions.map(({ spec }) => spec)).toEqual(oldPlan.fileSync.map(({ session }) => session));
    expect(harness.cleanedPlans).toEqual([]);
    expect(harness.applied()).toEqual(appliedPlanRecord(oldPlan));
    expect(await Effect.runPromise(readJournal(app).pipe(Effect.provide(harness.layer)))).toMatchObject({
      pending: null,
    });
    await Effect.runPromise(start(harness));
    expect(harness.sessions.every(({ ref }) => ref.startsWith("new-"))).toBe(true);
  },
);

test.each(["dispose", "targets", "complete"] as const)(
  "%s interruption resumes disposing without requiring the deleted live sessions",
  async (failAt) => {
    const harness = await Effect.runPromise(rotationHarness({ failAt }));
    const failed = await Effect.runPromiseExit(start(harness));
    expect(Exit.isFailure(failed) && Cause.hasInterrupts(failed.cause)).toBe(true);
    expect(harness.phase()).toBe("disposing");
    expect(harness.applied()).toEqual(appliedPlanRecord(oldPlan));
    harness.calls.splice(0);
    await Effect.runPromise(start(harness));
    expect(harness.calls).not.toContain("drain");
    expect(harness.sessions.map(({ spec }) => spec)).toEqual(
      changedPlan.fileSync.map(({ session }) => session),
    );
  },
);

test("completed disposal with old applied record finishes retirement without restarting old writers", async () => {
  const harness = await Effect.runPromise(rotationHarness({ failAt: "retire" }));
  const failed = await Effect.runPromiseExit(start(harness));
  expect(Exit.isFailure(failed) && Cause.hasInterrupts(failed.cause)).toBe(true);
  expect(harness.phase()).toBe("completed");
  expect(harness.sessions).toHaveLength(0);
  expect(harness.applied()).toEqual(appliedPlanRecord(oldPlan));
  harness.calls.splice(0);
  await Effect.runPromise(start(harness));
  expect(harness.calls).toEqual(["retire", "init", "prepare", "create:web", "create:worker", "apply"]);
});

test.each([
  ["while removing the database container", "retire"],
  ["after the database container was removed and before a replacement is recorded", "retire-after"],
] as const)("a failure %s leaves a listed, verified restore point", async (_when, failAt) => {
  const name = ServiceName.make("web");
  const originalService = oldPlan.services[name];
  const desiredService = changedPlan.services[name];
  if (originalService === undefined || desiredService === undefined) throw new Error("Missing web service");
  const { nonSqlCreds: _oldCreds, sqlite: _oldSqlite, ...before } = originalService;
  const { nonSqlCreds: _newCreds, sqlite: _newSqlite, ...after } = desiredService;
  const connection = {
    family: "mariadb" as const,
    port: PortNumber.make(3306),
    creds: { user: "user", password: "password", database: "db" },
  };
  const previous = versionedPlan(oldPlan, { ...before, connection }, "10.11");
  const desired = versionedPlan(changedPlan, { ...after, connection }, "11.4");
  const volume = databaseVolume(previous);
  const original = databaseRuntime(previous, name);
  const id = SnapshotId.make("rotation-backup");
  const snapshots = new Map<SnapshotId, SnapshotInfo>();
  const runtime: { status: "running" | "exited" } = { status: "running" };
  const harness = await Effect.runPromise(
    rotationHarness({
      previous,
      desired,
      failAt,
      inspect: () => Effect.sync(() => ({ ...original, status: runtime.status })),
      exec: () => Effect.succeed({ exitCode: 0, stdout: "+10.11.19-MariaDB\n\0", stderr: "" }),
      observeBoundVolume: () => Effect.succeed(volume),
      locateVolume: (ref) =>
        Effect.succeed(
          ref.store === volume.ref.store && volume.identity !== undefined
            ? { ...volume.identity, identity: volume.identity }
            : { nativeName: ref.store, coordinationKey: ref.store },
        ),
      providerOverrides: {
        capabilities: { ...harnessCapabilities, artifactPull: true },
        pullArtifact: (spec) => Effect.succeed(pulledDatabaseImage(spec, desired.provider)),
        run: () => Effect.succeed({ exitCode: 0, stdout: "populated\0+10.11.19-MariaDB\n\0", stderr: "" }),
        suspend: () =>
          Effect.sync(() => {
            runtime.status = "exited";
          }),
        resume: () =>
          Effect.sync(() => {
            runtime.status = "running";
          }),
      },
      dataMoverLayer: Layer.succeed(DataMover, {
        ...emptySnapshots,
        snapshot: (store, options, onCommit) =>
          Effect.sync(() => {
            if (runtime.status !== "exited") throw new Error("Captured while the database was running");
            const handle = { id, store, ownerKey: planAppIdentity(previous).ownerKey };
            snapshots.set(id, {
              id,
              store,
              owner: planAppIdentity(previous),
              digest: "sha256:snapshot",
              sizeBytes: 10,
              createdAt: DateTime.makeUnsafe(1),
              ...(options?.metadata === undefined ? {} : { metadata: options.metadata }),
            });
            onCommit?.(handle);
            return handle;
          }),
        removeSnapshot: (handle) =>
          Effect.sync(() => {
            snapshots.delete(handle.id);
          }),
        listSnapshots: () => Effect.sync(() => [...snapshots.values()]),
      }),
    }),
  );

  const failed = await Effect.runPromiseExit(start(harness));

  expect(Exit.isFailure(failed) && Cause.hasInterrupts(failed.cause)).toBe(true);
  expect(harness.phase()).toBe("completed");
  expect(runtime.status).toBe("exited");
  if (failAt === "retire-after") expect(harness.applied()).toBeUndefined();
  const listed = await Effect.runPromise(
    Effect.flatMap(DataMover, (mover) =>
      mover.listSnapshots({
        app: planDataId(previous),
        ownerKey: planAppIdentity(previous).ownerKey,
        store: volume.ref.store,
        service: name,
      }),
    ).pipe(Effect.provide(harness.layer)),
  );
  expect(listed).toMatchObject([
    {
      id,
      metadata: {
        service: name,
        recoveryReason: "upgrade",
        volumeInstanceId: volume.identity?.generation,
        dataVersion: { label: "MariaDB", series: "10.11", source: "record" },
      },
    },
  ]);
});

test("retired state without a replacement journal starts fresh from the drained host", async () => {
  const harness = await Effect.runPromise(rotationHarness({ failAt: "retire-after" }));
  expect(Exit.isFailure(await Effect.runPromiseExit(start(harness)))).toBe(true);
  expect(harness.applied()).toBeUndefined();
  expect((await Effect.runPromise(readJournal(app).pipe(Effect.provide(harness.layer)))).pending).toBeNull();
  harness.calls.splice(0);
  await Effect.runPromise(start(harness));
  expect(harness.calls).toEqual(["init", "prepare", "create:web", "create:worker", "apply"]);
});

test.each(["prepare", "flush"] satisfies FailurePoint[])(
  "replacement journal after %s interruption resumes the recorded attempt",
  async (failAt) => {
    const harness = await Effect.runPromise(rotationHarness({ failAt }));
    expect(Exit.isFailure(await Effect.runPromiseExit(start(harness)))).toBe(true);
    const before = await Effect.runPromise(readJournal(app).pipe(Effect.provide(harness.layer)));
    expect(before.pending?.phase).toBe("preparing");
    const attemptsAtApply: Array<string | undefined> = [];
    const registry = await Effect.runPromise(RuntimeProviderRegistry.pipe(Effect.provide(harness.layer)));
    const provider = await Effect.runPromise(registry.select(harness.desired));
    harness.calls.splice(0);
    await Effect.runPromise(
      startApp({}, targetFor(harness.desired)).pipe(
        Effect.provideService(
          RuntimeProviderRegistry,
          makeTestRuntimeProviderRegistry({
            base: registry,
            select: () =>
              Effect.succeed({
                ...provider,
                apply: (plan, options) =>
                  readJournal(app).pipe(
                    Effect.tap(({ pending }) => Effect.sync(() => attemptsAtApply.push(pending?.attemptId))),
                    Effect.orDie,
                    Effect.andThen(provider.apply(plan, options)),
                    Effect.provide(harness.layer),
                  ),
              }),
          }),
        ),
        Effect.provide(harness.layer),
      ),
    );
    const after = await Effect.runPromise(readJournal(app).pipe(Effect.provide(harness.layer)));
    expect(attemptsAtApply).toEqual([before.pending?.attemptId]);
    expect(after.pending).toBeNull();
    expect(harness.calls).not.toContain("dispose");
    expect(harness.calls.includes("invalidate")).toBe(failAt === "flush");
    expect(harness.sessions).toHaveLength(2);
  },
);

test.each(["extraSession", "missingSession"] as const)(
  "%s blocks rotation before any mutation",
  async (option) => {
    const harness = await Effect.runPromise(rotationHarness({ [option]: true }));
    expect(Exit.isFailure(await Effect.runPromiseExit(start(harness)))).toBe(true);
    expect(harness.calls).toEqual([]);
    expect(harness.applied()).toEqual(appliedPlanRecord(oldPlan));
  },
);

test("unchanged sessions reuse history without disposing targets", async () => {
  const harness = await Effect.runPromise(rotationHarness({ desired: oldPlan }));
  await Effect.runPromise(start(harness));
  expect(harness.sessions.every(({ ref }) => ref.startsWith("old-"))).toBe(true);
  expect(harness.cleanedPlans).toEqual([]);
  expect(harness.calls).toEqual(["invalidate", "init", "prepare", "apply"]);
});

test("unfinished old attempt retains its identity restrictions before rotation", async () => {
  const harness = await Effect.runPromise(rotationHarness());
  await Effect.runPromise(beginOrResumeAcceleratedStart(oldPlan, app).pipe(Effect.provide(harness.layer)));
  expect(Exit.isFailure(await Effect.runPromiseExit(start(harness)))).toBe(true);
  expect(harness.calls).toEqual([]);
  expect(harness.sessions.every(({ ref }) => ref.startsWith("old-"))).toBe(true);
});

test("ordinary opt-out cannot supersede an unfinished accelerated journal", async () => {
  const harness = await Effect.runPromise(rotationHarness({ desired: ordinaryPlan }));
  await Effect.runPromise(beginOrResumeAcceleratedStart(oldPlan, app).pipe(Effect.provide(harness.layer)));
  expect(Exit.isFailure(await Effect.runPromiseExit(start(harness)))).toBe(true);
  expect(harness.calls).toEqual([]);
  expect(harness.applied()).toEqual(appliedPlanRecord(oldPlan));
});

test("rotates accelerated-to-ordinary through old engine and creates zero sessions", async () => {
  const harness = await Effect.runPromise(rotationHarness({ desired: ordinaryPlan }));
  await Effect.runPromise(start(harness));
  expect(harness.calls.slice(0, 7)).toEqual([
    "quiesce",
    "ready",
    "drain",
    "dispose",
    "targets",
    "complete",
    "retire",
  ]);
  expect(harness.cleanedPlans).toEqual([appliedPlanRecord(oldPlan)]);
  expect(harness.sessions).toEqual([]);
  expect(harness.applied()?.fileSync).toEqual([]);
  expect(harness.calls.filter((call) => call.startsWith("create:"))).toEqual([]);
  harness.calls.splice(0);
  await Effect.runPromise(start(harness));
  expect(harness.calls).toEqual(["init", "apply"]);
});

test.each(["quiesce", "ready", "drain", "conflict"] as const)(
  "ordinary opt-out refuses %s failure without disposing targets",
  async (failAt) => {
    const harness = await Effect.runPromise(rotationHarness({ desired: ordinaryPlan, failAt }));
    expect(Exit.isFailure(await Effect.runPromiseExit(start(harness)))).toBe(true);
    expect(harness.applied()).toEqual(appliedPlanRecord(oldPlan));
    expect(harness.cleanedPlans).toEqual([]);
    expect(harness.calls).not.toContain("apply");
    await Effect.runPromise(start(harness));
    expect(harness.applied()?.fileSync).toEqual([]);
  },
);

test.each(["missingSession", "unknownApplied"] as const)(
  "ordinary opt-out refuses %s without mutation",
  async (failure) => {
    const harness = await Effect.runPromise(rotationHarness({ desired: ordinaryPlan, [failure]: true }));
    expect(Exit.isFailure(await Effect.runPromiseExit(start(harness)))).toBe(true);
    expect(harness.applied()).toEqual(appliedPlanRecord(oldPlan));
    expect(harness.calls).toEqual([]);
  },
);

test("engine switch drains through old engine A before creating sessions on engine B", async () => {
  const desired = withEngineId(changedPlan, "engine-b");
  const bCalls: string[] = [];
  const engineB: FileSyncEngineShape = {
    ...TestFileSyncEngine,
    id: "engine-b",
    sessionsPersistAcrossProcesses: true,
    isAvailable: Effect.succeed(true),
    listSessions: () => Effect.succeed([]),
    createSession: (spec) =>
      Effect.sync(() => {
        bCalls.push(`create:${spec.service}`);
        harness.calls.push(`create-b:${spec.service}`);
        return FileSyncSessionRef.make(`b-${spec.service}`);
      }),
    flushSession: () => Effect.void,
    appLifecycle: {
      disposalPhase: () => Effect.succeed("absent" as const),
      invalidateDrain: () => Effect.void,
      drain: () => Effect.void,
      dispose: () => Effect.void,
      completeDisposal: () => Effect.void,
    },
  };
  const harness = await Effect.runPromise(rotationHarness({ desired, alternateEngines: [engineB] }));
  await Effect.runPromise(start(harness));
  // Old engine A quiesce/drain/dispose precede any B session creation.
  expect(harness.calls.slice(0, 7)).toEqual([
    "quiesce",
    "ready",
    "drain",
    "dispose",
    "targets",
    "complete",
    "retire",
  ]);
  expect(harness.calls.filter((call) => call.startsWith("create:"))).toEqual([]);
  expect(bCalls).toEqual(["create:web", "create:worker"]);
  expect(harness.calls.indexOf("create-b:web")).toBeGreaterThan(harness.calls.indexOf("complete"));
  expect(harness.applied()?.fileSync.every((entry) => entry.engineId === "engine-b")).toBe(true);
});

test("matching session specs still rotate when only the engine id changes", async () => {
  const desired = withEngineId(oldPlan, "engine-b");
  const engineB: FileSyncEngineShape = {
    ...TestFileSyncEngine,
    id: "engine-b",
    sessionsPersistAcrossProcesses: true,
    isAvailable: Effect.succeed(true),
    listSessions: () => Effect.succeed([]),
    createSession: (spec) => Effect.succeed(FileSyncSessionRef.make(`b-${spec.service}`)),
    flushSession: () => Effect.void,
    appLifecycle: {
      disposalPhase: () => Effect.succeed("absent" as const),
      invalidateDrain: () => Effect.void,
      drain: () => Effect.void,
      dispose: () => Effect.void,
      completeDisposal: () => Effect.void,
    },
  };
  const harness = await Effect.runPromise(rotationHarness({ desired, alternateEngines: [engineB] }));
  await Effect.runPromise(start(harness));
  expect(harness.calls).toContain("drain");
  expect(harness.cleanedPlans).toEqual([appliedPlanRecord(oldPlan)]);
  expect(harness.applied()?.fileSync.every((entry) => entry.engineId === "engine-b")).toBe(true);
});

test("unavailable old engine blocks ordinary opt-out without unsafe apply", async () => {
  const harness = await Effect.runPromise(
    rotationHarness({
      desired: ordinaryPlan,
      injectedEngineId: "not-the-applied-engine",
    }),
  );
  const failed = await Effect.runPromiseExit(start(harness));
  expect(Exit.isFailure(failed)).toBe(true);
  expect(harness.calls).toEqual([]);
  expect(harness.applied()).toEqual(appliedPlanRecord(oldPlan));
  expect(harness.sessions.every(({ ref }) => ref.startsWith("old-"))).toBe(true);
});

test.each([true, false])(
  "unsupported desired mode fails before init, preparation, or rotation (fresh=%s)",
  async (fresh) => {
    const engine: FileSyncEngineShape = {
      ...TestFileSyncEngine,
      id: "unsupported",
      capabilities: { ...TestFileSyncEngine.capabilities, modes: ["one-way-safe"] },
    };
    const harness = await Effect.runPromise(
      rotationHarness({
        fresh,
        desired: withEngineId(oldPlan, engine.id),
        alternateEngines: [engine],
      }),
    );
    const result = await Effect.runPromiseExit(start(harness));
    expect(Exit.isFailure(result)).toBe(true);
    expect(harness.calls).toEqual([]);
    expect(harness.applied()).toEqual(fresh ? undefined : appliedPlanRecord(oldPlan));
  },
);

const secretSource = join(changedPlan.root, "rotation-token.txt");
const secretEntry = {
  name: "token",
  uid: 0,
  gid: 0,
  mode: 0o444,
  source: { kind: "file", path: AbsolutePath.make(secretSource) },
} as const;
const web = changedPlan.services[ServiceName.make("web")];
if (web === undefined) throw new Error("Missing web service");
const secretServices = [
  [
    "a secret file",
    { ...web, secretFiles: [{ ...secretEntry, target: PortablePath.make("/run/secrets/token") }] },
  ],
  [
    "a build secret",
    {
      ...web,
      artifact: { kind: "build" as const, context: changedPlan.root, specInline: "FROM scratch" },
      buildSecrets: [{ ...secretEntry, id: "token" }],
    },
  ],
] as const;
const rotationWith = (service: ServicePlan, events: AppPlan["events"]) =>
  Effect.runPromise(
    rotationHarness({
      desired: {
        ...syncPlan({ ...changedPlan, services: { ...changedPlan.services, [service.name]: service } }),
        events,
      },
    }),
  );

test.each(secretServices)(
  "a rotation waits for the pre-start step that writes the source of %s",
  async (_, service) => {
    const harness = await rotationWith(service, {
      "pre-start": [
        { step: { cmd: "write-token", service: "web" }, source: "host", sourceIndex: 0, status: "active" },
      ],
    });
    const steps = Layer.succeed(
      ToolingEngine,
      ToolingEngine.of({
        id: "test",
        run: ({ tool }) =>
          Effect.sync(() => {
            writeFileSync(secretSource, "token");
            return { tool, service: ":host", exitCode: 0, stdout: "", stderr: "" };
          }),
      }),
    );
    try {
      await Effect.runPromise(start(harness).pipe(Effect.provide(steps)));
    } finally {
      rmSync(secretSource, { force: true });
    }
    expect(harness.calls).toContain("retire");
    expect(harness.calls.at(-1)).toBe("apply");
  },
);

test.each(secretServices)("a rotation keeps the old app when nothing can write %s", async (_, service) => {
  const harness = await rotationWith(service, {});
  expect(await Effect.runPromise(Effect.flip(start(harness)))).toMatchObject({
    _tag: "SecretNotFoundError",
    secret: "token",
  });
  expect(harness.calls).toEqual([]);
});

test("a rotation leaves a file that an earlier service's build can write to the apply that needs it", async () => {
  const worker = changedPlan.services[ServiceName.make("worker")];
  if (worker === undefined) throw new Error("Missing worker service");
  const harness = await Effect.runPromise(
    rotationHarness({
      desired: syncPlan({
        ...changedPlan,
        services: {
          [web.name]: {
            ...web,
            extensions: {
              ...web.extensions,
              "@lando/core/service-features": { buildSteps: [{ phase: "app", command: "install" }] },
            },
          },
          [worker.name]: {
            ...worker,
            provenance: { derivedFrom: web.name },
            secretFiles: [{ ...secretEntry, target: PortablePath.make("/run/secrets/token") }],
          },
        },
      }),
    }),
  );
  await Effect.runPromiseExit(start(harness));
  expect(harness.calls).toContain("apply");
});
