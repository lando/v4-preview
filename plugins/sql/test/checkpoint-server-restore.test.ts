import { afterEach, expect, test } from "bun:test";
import { makeLandoPaths } from "@lando/paths";
import { AppCheckpointConflictError, StateStoreError } from "@lando/sdk/errors";
import { AbsolutePath, PortablePath, ServiceName } from "@lando/sdk/schema";
import {
  DataMover,
  EnvironmentValueResolver,
  EventService,
  PathsService,
  RuntimeCwd,
  RuntimeProvider,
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
import { databaseMigrationUnsettled } from "@lando/state-store/database-migration";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Stream } from "effect";
import { snapshotParticipant } from "../src/snapshot-participant.ts";
import { cleanupSqlTestDeps } from "./support/fakes.ts";
import { makeRetentionTestDeps } from "./support/retention-store.ts";

afterEach(cleanupSqlTestDeps);

test.each([
  ["mysql", "record", "none", "settled"],
  ["mysql", "record", "write denied", "settled"],
  ["mysql", "server-version", "write denied", "settled"],
  ["mysql", "exact-image", "write denied", "settled"],
  ["mysql", "applied-plan", "none", "unsettled"],
  ["mysql", "applied-plan", "write denied", "refused"],
  ["mysql", "applied-plan", "peer restarted", "refused"],
  ["mysql", "retagged", "none", "incompatible"],
  ["mysql", "build", "write denied", "settled"],
  ["mysql", "build-readback", "none", "unsettled"],
  ["mysql", "build-retagged", "none", "incompatible"],
  ["mysql", "new-build", "none", "incompatible"],
  ["mongodb", "exact-image", "none", "settled"],
  ["mongodb", "retagged", "none", "incompatible"],
  ["mongodb", "build", "none", "settled"],
  ["mssql", "exact-image", "none", "settled"],
  ["mssql", "retagged", "none", "incompatible"],
] as const)(
  "native %s checkpoint restore (scenario: %s, fault: %s) is %s",
  async (family, source, fault, expected) => {
    const runtime = makeTestRuntimeProvider();
    const { harness, mover } = await makeRetentionTestDeps({ password: "test" }, runtime);
    const service = ServiceName.make("database");
    const built = source === "build" || source === "build-readback" || source === "build-retagged";
    const retagged = source === "retagged" || source === "build-retagged";
    const diskOnly = source === "record" || source === "build-readback" || source === "build-retagged";
    const dataSource = diskOnly ? "record" : source === "applied-plan" ? source : undefined;
    const imageIdentity = `sha256:${family}-runtime`;
    const store = `${family}-data`;
    const target = PortablePath.make(
      { mysql: "/var/lib/mysql", mongodb: "/data/db", mssql: "/var/opt/mssql" }[family],
    );
    const refName = {
      mysql: "mysql:8.0",
      mongodb: "mongo:8",
      mssql: "mcr.microsoft.com/mssql/server:2022-latest",
    }[family];
    const plan = makeExecutableAppPlanFixture({
      root: AbsolutePath.make(harness.root),
      stores: [{ name: store, kind: "data", scope: "service" }],
      services: {
        [service]: makeServicePlanFixture({
          name: service,
          type: family,
          artifact: { kind: "ref", ref: refName, ...(built && { origin: "build" as const }) },
          mounts: [{ type: "volume", target, store, readOnly: false }],
          ...(family === "mysql" && {
            dataVersion: {
              label: "MySQL",
              target,
              ...(source === "exact-image"
                ? {}
                : {
                    series: {
                      ...(source === "build-readback" || source === "build-retagged"
                        ? { imageId: imageIdentity }
                        : { image: "8.0" }),
                      imageVersion: { env: "MYSQL_VERSION", pattern: String.raw`^(\d+\.\d+)` },
                      depth: 2,
                      records: [],
                      upgrade: "in-place",
                    },
                  }),
              refusals: [],
            },
          }),
        }),
      },
    });
    const desired =
      built || source === "new-build"
        ? makeExecutableAppPlanFixture({
            ...plan,
            services: {
              [service]: makeServicePlanFixture({
                ...plan.services[service],
                artifact: { kind: "build", context: plan.root },
              }),
            },
          })
        : plan;
    const ref = { app: plan.id, store, scope: "service" } as const;
    const state = makeTestStateStore().service;
    const denied = new StateStoreError({ reason: "io", operation: "mutate", remediation: "Check access." });
    const active = new AppCheckpointConflictError({ message: "Peer restarted.", remediation: "Stop it." });
    const unused = Effect.die("Unexpected checkpoint restore dependency");
    const before = await new Bun.Archive({ payload: "before restore" }).bytes();
    const checkpoint = await new Bun.Archive({ payload: "checkpoint" }).bytes();
    const write = (bytes: Uint8Array) =>
      runtime.importVolume({ target: ref, archive: Stream.make(bytes), beforeCommit: Effect.void });
    const progress: string[] = [];

    const { result, bytes } = await Effect.runPromise(
      Effect.gen(function* () {
        yield* runtime.apply(plan, { reconcile: false });
        const running = yield* runtime.inspect({ app: plan.id, plan, service });
        yield* runtime.bringDownObserved(running, "stop");
        const { identity } = yield* runtime.locateVolume(ref);
        if (identity === undefined) return yield* Effect.die("Missing fixture volume.");
        yield* write(checkpoint);
        const handle = yield* mover.snapshot(ref, {
          volumeSnapshot: "native",
          metadata: {
            service,
            family,
            ...(diskOnly ? {} : { version: family === "mssql" ? "16.0.1000" : "8.0.36" }),
            ...(dataSource === undefined
              ? {}
              : { dataVersion: { label: "MySQL", series: "8.0", source: dataSource } as const }),
            volumeInstanceId: identity.generation,
            imageIdentity,
            recoveryReason: "manual",
          },
        });
        const snapshot = yield* mover.resolveSnapshot(handle.id, { ownerKey: handle.ownerKey, store });
        yield* write(before);
        const result = yield* snapshotParticipant
          .restore({
            plan,
            desiredPlan: desired,
            service,
            store,
            snapshot,
            verifyQuiet: fault === "peer restarted" ? Effect.fail(active) : Effect.void,
            beforeCommit: Effect.sync(() => void progress.push("publishing")),
            onCommit: () => progress.push("committed"),
          })
          .pipe(Effect.result);
        const bytes = yield* Stream.runCollect(runtime.exportVolume(ref));
        return { result, bytes };
      }).pipe(
        Effect.scoped,
        Effect.provideService(RuntimeProvider, {
          ...runtime,
          findArtifact: () =>
            Effect.succeed({
              providerId: plan.provider,
              ref: refName,
              imageId: retagged ? "sha256:retagged" : imageIdentity,
              ...(family === "mysql" && {
                env: { MYSQL_VERSION: source === "retagged" ? "8.4.1" : "8.0.36" },
              }),
            }),
          inspect: (input) => runtime.inspect(input).pipe(Effect.map((info) => ({ ...info, imageIdentity }))),
        }),
        Effect.provideService(RuntimeProviderRegistry, makeTestRuntimeProviderRegistry()),
        Effect.provideService(DataMover, mover),
        Effect.provideService(StateStore, {
          ...state,
          open: (spec) =>
            fault === "write denied" && spec.namespace === "database-migration"
              ? Effect.map(state.open(spec), (bucket) => ({ ...bucket, mutate: () => Effect.fail(denied) }))
              : state.open(spec),
        }),
        Effect.provideService(EnvironmentValueResolver, harness.deps.environmentResolver),
        Effect.provideService(PathsService, makeLandoPaths()),
        Effect.provideService(RuntimeCwd, plan.root),
        Effect.provideService(UserAppResolver, { current: unused, load: () => unused }),
        Effect.provideService(ServiceReadiness, { wait: () => unused }),
        Effect.provideService(EventService, {
          publish: () => Effect.void,
          subscribe: () => Stream.empty,
          subscribeQueue: unused,
          subscribeWithHistory: () => unused,
          waitFor: () => unused,
          waitForAny: () => unused,
          query: () => unused,
        }),
      ),
    );

    if (expected === "refused") {
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "SqlRecoveryUnavailableError", cause: fault === "peer restarted" ? active : denied },
      });
    } else if (expected === "incompatible") {
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "SqlRecoveryUnavailableError", service },
      });
    } else {
      expect(result).toMatchObject({ _tag: "Success" });
    }
    const committed = expected === "settled" || expected === "unsettled";
    expect(progress).toEqual(committed ? ["publishing", "committed"] : []);
    expect(Buffer.concat(bytes)).toEqual(Buffer.from(committed ? checkpoint : before));
    expect(await Effect.runPromise(databaseMigrationUnsettled(state, store))).toBe(expected === "unsettled");
  },
);
