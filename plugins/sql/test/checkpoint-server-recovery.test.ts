import { afterEach, expect, test } from "bun:test";
import { AbsolutePath, AppId, PortablePath, ProviderId, ServiceName } from "@lando/sdk/schema";
import {
  EnvironmentValueResolver,
  RuntimeProvider,
  RuntimeProviderRegistry,
  type ServiceRuntimeInfo,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeExecutableAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { Effect, Result, Stream } from "effect";
import {
  CheckpointRecoveryObservation,
  observeCheckpointRecoveryVersion,
} from "../src/checkpoint-recovery-observation.ts";
import { checkpointMember } from "../src/checkpoint-target.ts";
import { executeDbCommand } from "../src/execute.ts";
import { cleanupSqlTestDeps, makeSqlTestDeps } from "./support/fakes.ts";

afterEach(cleanupSqlTestDeps);

test.each([
  "same",
  "recreated",
  "changed-image",
  "changed-volume",
  "still-running",
  "interrupted-swap",
] as const)(
  "recovery capture requires the observed MongoDB runtime to be stopped and unchanged (%s)",
  async (scenario) => {
    const harness = makeSqlTestDeps({ type: "mongodb:8", password: "test", observedVersion: "8.0.12" });
    const { deps } = harness;
    const service = ServiceName.make("database");
    const store = "sql-app_database_data";
    const root = AbsolutePath.make(deps.plan.root);
    const target = { kind: "server", name: service, family: "mongodb", type: "mongodb:8" } as const;
    const connection = deps.plan.services[service]?.connection;
    const plan = makeExecutableAppPlanFixture({
      root,
      id: AppId.make("sql-app"),
      provider: ProviderId.make(TestRuntimeProvider.id),
      stores: [{ name: store, kind: "data", scope: "service" }],
      services: {
        [service]: makeServicePlanFixture({
          name: service,
          type: "mongodb:8",
          provider: ProviderId.make(TestRuntimeProvider.id),
          mounts: [{ type: "volume", target: PortablePath.make("/data/db"), store, readOnly: false }],
          ...(connection === undefined ? {} : { connection }),
        }),
      },
    });
    const capture = (runtimeDeps = deps) =>
      executeDbCommand(
        runtimeDeps,
        { action: "snapshot", service: "database" },
        { target, onCapture: () => {} },
      );

    const recovery = await Effect.runPromise(
      Effect.gen(function* () {
        yield* capture();
        const member = yield* checkpointMember({ service, store, plan });
        const volume = yield* deps.inspectVolume(service, store, "/data/db");
        const identity = volume?.identity;
        if (member.kind !== "sql" || volume === undefined || identity === undefined)
          return yield* Effect.die("Expected a bound MongoDB store.");
        const observed = yield* observeCheckpointRecoveryVersion({ plan, service, store }, member).pipe(
          Effect.provideService(EnvironmentValueResolver, deps.environmentResolver),
          Effect.provideService(RuntimeProviderRegistry, makeTestRuntimeProviderRegistry()),
          Effect.provideService(RuntimeProvider, {
            ...TestRuntimeProvider,
            inspect: ({ app, service }) =>
              deps.inspect(service).pipe(
                Effect.map(
                  ({ running, containerId, imageIdentity }): ServiceRuntimeInfo => ({
                    app,
                    service,
                    providerId: plan.provider,
                    status: running ? "running" : "exited",
                    ...(containerId === undefined ? {} : { containerId }),
                    ...(imageIdentity === undefined ? {} : { imageIdentity }),
                    publications: { status: "unknown" },
                  }),
                ),
                Effect.orDie,
              ),
            locateVolume: () => Effect.succeed({ ...identity, presence: "present", identity }),
            observeBoundVolume: () => Effect.succeed(volume),
            execStream: ({ service, expectedContainerId }, { command, env }) =>
              Stream.unwrap(
                deps.inspect(service).pipe(
                  Effect.map(({ running, containerId }) =>
                    running && containerId === expectedContainerId
                      ? deps.exec(service, command, env)
                      : Stream.die("The observed MongoDB container is not running."),
                  ),
                  Effect.orDie,
                ),
              ).pipe(Stream.orDie),
          }),
        );
        const running = yield* deps.inspect("database");
        if (!running.running || running.containerId === undefined || running.imageIdentity === undefined)
          return yield* Effect.die("The manual snapshot did not leave a running database to restore.");
        if (scenario !== "still-running")
          yield* deps.suspend("database", {
            containerId: running.containerId,
            imageIdentity: running.imageIdentity,
          });
        return yield* capture({
          ...deps,
          pruneSnapshots: () => Effect.die("A checkpoint capture must not prune ordinary SQL backups."),
          ...(scenario === "interrupted-swap"
            ? { finishInterrupted: () => Effect.succeed({ kind: "reconciled", outcome: "finished-swap" }) }
            : {}),
          inspectVolume: (...args) =>
            deps
              .inspectVolume(...args)
              .pipe(
                Effect.map((current) =>
                  scenario === "changed-volume" && current?.identity !== undefined
                    ? { ...current, identity: { ...current.identity, generation: "replacement-volume" } }
                    : current,
                ),
              ),
          inspect: (name) =>
            deps.inspect(name).pipe(
              Effect.map((current) => ({
                ...current,
                ...(scenario === "recreated" ? { containerId: "replacement-container" } : {}),
                ...(scenario === "changed-image" ? { imageIdentity: "replacement-image" } : {}),
              })),
            ),
        }).pipe(
          Effect.provideService(CheckpointRecoveryObservation, { observed, recoveryReason: "restore" }),
          Effect.result,
        );
      }),
    );
    if (scenario === "same") {
      expect(Result.isSuccess(recovery)).toBe(true);
      const snapshots = harness.snapshots();
      expect(snapshots.map(({ metadata }) => metadata?.version)).toEqual(["8.0.12", "8.0.12"]);
      expect(snapshots.map(({ metadata }) => metadata?.recoveryReason)).toEqual(["manual", "restore"]);
    } else {
      expect(recovery).toMatchObject({ _tag: "Failure", failure: { _tag: "SqlRecoveryUnavailableError" } });
      expect(harness.snapshots().map(({ metadata }) => metadata?.version)).toEqual(["8.0.12"]);
    }
    expect((await Effect.runPromise(deps.inspect("database"))).running).toBe(scenario === "still-running");
  },
);
