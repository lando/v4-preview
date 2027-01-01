import { afterEach, expect, onTestFinished, spyOn, test } from "bun:test";
import { join } from "node:path";
import { sqliteSnapshotStore } from "@lando/data-mover/snapshot-paths";
import { makeTestDataMover } from "@lando/data-mover/testing";
import { makeLandoPaths } from "@lando/paths";
import { ServiceNotFoundError, appliedStateVersionError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  NamedLandofile,
  PortablePath,
  ProviderId,
  ServiceName,
  SnapshotInfo,
  appliedPlanRecord,
  planAppIdentity,
} from "@lando/sdk/schema";
import {
  CommandConfirmation,
  DataMover,
  EnvironmentValueResolver,
  EventService,
  PathsService,
  RuntimeCwd,
  RuntimeProviderRegistry,
  ServiceReadiness,
  StateStore,
  UserAppResolver,
} from "@lando/sdk/services";
import {
  makeExecutableAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProvider,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeTestStateStore } from "@lando/state-store/testing";
import { DateTime, Deferred, Effect, Fiber, Layer, Schema, Stream } from "effect";
import { runDbCommand } from "../src/command-runtime.ts";
import { cleanupSqlTestDeps, makeSqlTestDeps } from "./support/fakes.ts";

afterEach(cleanupSqlTestDeps);

const scenarios = [
  "readiness",
  "protected receipt",
  "foreign engine",
  "idle foreign engine",
  "idle export",
  "idle foreign export",
  "idle catalog list",
  "idle prune preview",
  "idle prune apply",
] as const;

test.each(scenarios)(
  "SQLite command authorizes runtime work through %s without using an unverified storage engine",
  async (scenario) => {
    const f = makeSqlTestDeps({ password: "secret" });
    const service = ServiceName.make("database");
    const providerId = ProviderId.make("test");
    const protection = appliedStateVersionError({
      providerId,
      operation: "applied-state.read",
      path: "/state/sql-port.json",
      storedVersion: 12,
      supportedVersion: 11,
      scope: "app",
      appId: "sql-port",
    });
    const planned: AppPlan = makeExecutableAppPlanFixture({
      id: AppId.make("sql-port"),
      name: "sql-port",
      slug: "sql-port",
      root: AbsolutePath.make(f.root),
      provider: providerId,
      services: {
        [service]: makeServicePlanFixture({
          name: service,
          type: "php:8.3",
          provider: providerId,
          sqlite: { path: "db.sqlite" },
          artifact: { kind: "ref", ref: "php:8.3" },
          mounts: [
            {
              type: "bind",
              source: AbsolutePath.make(f.root),
              target: PortablePath.make("/app"),
              readOnly: false,
              role: "app",
              realization: "accelerated",
            },
          ],
        }),
      },
    });
    const engine = (marker: "a" | "b") => ({
      fingerprint: `podman-storage-v1:${marker.repeat(64)}`,
      endpoint: "unix:///managed/podman.sock",
    });
    const idle = scenario.startsWith("idle ");
    const foreign =
      scenario === "foreign engine" ||
      scenario === "idle foreign engine" ||
      scenario === "idle foreign export";
    const exportInput = { action: "export", file: join(f.root, "export.sql") } as const;
    let prepared = false;
    const recorded =
      idle || foreign
        ? appliedPlanRecord({ ...planned, engineIdentity: engine("a") })
        : appliedPlanRecord(planned);
    const owner = planAppIdentity(recorded);
    const snapshot = SnapshotInfo.make({
      id: "catalogued",
      owner,
      store: { app: planned.id, store: sqliteSnapshotStore("db.sqlite") },
      sizeBytes: 12,
      digest: "sha256:test",
      createdAt: DateTime.makeUnsafe("2026-09-11T00:00:00Z"),
      metadata: { family: "sqlite", service, path: "db.sqlite", version: "3.53.4", recoveryReason: "manual" },
    });
    const catalog = new Map([[snapshot.id, snapshot]]);
    const suspended = new ServiceNotFoundError({
      providerId,
      operation: "suspend",
      service,
      message: "Suspension failed after stopping.",
      remediation: "Retry.",
    });
    const observed: string[] = [];
    const baseProvider = {
      ...makeTestRuntimeProvider(),
      ...(idle || foreign
        ? {
            engineIdentity: engine("a"),
            readEngineIdentity: Effect.sync(() =>
              !idle || prepared ? engine(foreign ? "b" : "a") : undefined,
            ),
            getStatus: Effect.succeed({ state: "idle" as const }),
            ensureReady: Effect.sync(() => {
              prepared = true;
            }),
          }
        : {}),
      inspect: () =>
        Effect.succeed({
          app: planned.id,
          service,
          providerId,
          publications: { status: "unknown" as const },
          ...(scenario === "idle export"
            ? { status: "absent" as const }
            : { status: "running" as const, containerId: "exact", imageIdentity: "image" }),
        }),
      suspend: () => Effect.fail(suspended),
      resume: () => Effect.void,
    };
    const provider = new Proxy(baseProvider, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function"
          ? (...args: ReadonlyArray<unknown>) => {
              observed.push(String(property));
              return (value as (...inner: ReadonlyArray<unknown>) => unknown).apply(target, [...args]);
            }
          : value;
      },
    });
    const entered = Deferred.makeUnsafe<Parameters<typeof ServiceReadiness.Service.wait>[0]>();
    const release = Deferred.makeUnsafe<void>();
    const unused = Effect.die("Unused test service method");
    const registry = makeTestRuntimeProviderRegistry({
      list: Effect.succeed([providerId]),
      appliedPlansFor: () => Effect.succeed([recorded]),
      readAppliedPlanStrict: () =>
        scenario === "protected receipt" ? Effect.fail(protection) : Effect.succeed(recorded),
      select: () => Effect.succeed(provider),
      resolveAppliedPlan: (_root, _app, lookup) =>
        lookup === "exact" ? Effect.succeed(recorded) : Effect.die("SQL commands must ask for the exact app"),
    });
    const teardown = spyOn(registry, "resolveTeardownEvidence");
    onTestFinished(() => {
      try {
        expect(teardown).not.toHaveBeenCalled();
      } finally {
        teardown.mockRestore();
      }
    });
    const services = Layer.mergeAll(
      Layer.succeed(ServiceReadiness, {
        // Without services it only asks whether a wait is allowed.
        wait: (options) =>
          options.services.length === 0 || foreign
            ? Effect.void
            : Deferred.succeed(entered, options).pipe(Effect.andThen(Deferred.await(release))),
      }),
      Layer.succeed(UserAppResolver, {
        current: Effect.succeed({
          stage: "load-scoped" as const,
          pendingSites: [],
          context: { appRoot: planned.root, env: {} },
          document: Schema.decodeUnknownSync(NamedLandofile)({
            name: planned.name,
            services: {
              database: { type: "php:8.3", sqlite: { path: "db.sqlite" } },
            },
          }),
        }),
        load: () => Effect.die("unused"),
      }),
      Layer.succeed(RuntimeProviderRegistry, registry),
      Layer.succeed(DataMover, {
        ...makeTestDataMover().service,
        listSnapshots: () => Effect.sync(() => [...catalog.values()]),
        removeSnapshot: ({ id }) => Effect.sync(() => void catalog.delete(id)),
      }),
      Layer.succeed(EnvironmentValueResolver, f.deps.environmentResolver),
      Layer.succeed(CommandConfirmation, { require: () => Effect.void }),
      Layer.succeed(EventService, {
        publish: () => Effect.void,
        subscribe: () => Stream.empty,
        subscribeQueue: unused,
        subscribeWithHistory: () => unused,
        waitFor: () => unused,
        waitForAny: () => unused,
        query: () => Effect.succeed([]),
      }),
      Layer.succeed(PathsService, makeLandoPaths()),
      Layer.succeed(RuntimeCwd, f.root),
      Layer.succeed(StateStore, makeTestStateStore().service),
      Layer.succeed(PrivateFileAccessService, f.deps.privateFileAccess),
    );

    if (foreign) {
      const refused = await Effect.runPromise(
        runDbCommand(
          scenario === "idle foreign export" ? exportInput : { action: idle ? "snapshot" : "reset" },
        ).pipe(Effect.provide(services), Effect.result, Effect.timeout("2 seconds")),
      );
      expect(refused).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "AppPlacementError",
          remediation: expect.stringContaining("lando destroy --provider=test --keep-data --yes"),
        },
      });
      expect(prepared).toBe(idle);
      expect(observed).toEqual([]);
      return;
    }
    if (scenario === "idle export") {
      const refused = await Effect.runPromise(
        runDbCommand(exportInput).pipe(Effect.provide(services), Effect.result),
      );
      expect(refused).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "SqlRecoveryUnavailableError", remediation: expect.stringContaining("lando start") },
      });
      expect(prepared).toBe(true);
      expect(await Bun.file(exportInput.file).exists()).toBe(false);
      return;
    }
    if (
      scenario === "idle catalog list" ||
      scenario === "idle prune preview" ||
      scenario === "idle prune apply"
    ) {
      const preview = scenario === "idle prune preview";
      const result = await Effect.runPromise(
        runDbCommand(
          scenario === "idle catalog list"
            ? { action: "snapshots" }
            : { action: "prune", preview, keepLatest: 0 },
        ).pipe(Effect.provide(services)),
      );
      expect(result).toMatchObject(
        scenario === "idle catalog list"
          ? { snapshots: [{ id: "catalogued" }] }
          : {
              pruneCandidates: ["catalogued"],
              prunedSnapshotIds: preview ? [] : ["catalogued"],
              retentionApplied: !preview,
            },
      );
      expect([...catalog.keys()]).toEqual(scenario === "idle prune apply" ? [] : ["catalogued"]);
      expect(prepared).toBe(false);
      expect(observed).toEqual([]);
      return;
    }
    if (scenario === "protected receipt") {
      const result = await Effect.runPromise(
        runDbCommand({ action: "reset" }).pipe(
          Effect.provide(services),
          Effect.result,
          Effect.timeout("2 seconds"),
        ),
      );
      expect(result).toMatchObject({ _tag: "Failure", failure: protection });
      return;
    }
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            runDbCommand({ action: "reset" }).pipe(Effect.result, Effect.provide(services)),
          );
          const selected = yield* Effect.raceFirst(
            Deferred.await(entered),
            Fiber.join(fiber).pipe(Effect.flatMap((outcome) => Effect.die(outcome))),
          );
          const waiting = fiber.pollUnsafe();
          yield* Deferred.succeed(release, undefined);
          return { selected, waiting, outcome: yield* Fiber.join(fiber) };
        }),
      ).pipe(Effect.timeout("2 seconds")),
    );

    expect(result.selected).toEqual({ provider, plan: recorded, services: [service] });
    expect(result.waiting).toBeUndefined();
    expect(result.outcome).toMatchObject({ _tag: "Failure", failure: suspended });
  },
);
