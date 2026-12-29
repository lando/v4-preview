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
  ["record", "none", "settled"],
  ["record", "write denied", "settled"],
  ["server-version", "write denied", "settled"],
  ["exact-image", "write denied", "settled"],
  ["applied-plan", "none", "unsettled"],
  ["applied-plan", "write denied", "refused"],
  ["applied-plan", "peer restarted", "refused"],
] as const)(
  "native MySQL checkpoint restore (version source: %s, fault: %s) is %s",
  async (source, fault, expected) => {
    const runtime = makeTestRuntimeProvider();
    const { harness, mover } = await makeRetentionTestDeps({ password: "test" }, runtime);
    const service = ServiceName.make("database");
    const store = "mysql-data";
    const target = PortablePath.make("/var/lib/mysql");
    const plan = makeExecutableAppPlanFixture({
      root: AbsolutePath.make(harness.root),
      stores: [{ name: store, kind: "data", scope: "service" }],
      services: {
        [service]: makeServicePlanFixture({
          name: service,
          type: "mysql:8.0",
          artifact: { kind: "ref", ref: "mysql:8.0" },
          mounts: [{ type: "volume", target, store, readOnly: false }],
          dataVersion: {
            label: "MySQL",
            target,
            ...(source === "exact-image"
              ? {}
              : { series: { image: "8.0", depth: 2, records: [], upgrade: "in-place" } }),
            refusals: [],
          },
        }),
      },
    });
    const ref = { app: plan.id, store, scope: "service" } as const;
    const imageIdentity = "sha256:mysql-runtime";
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
            family: "mysql",
            ...(source === "record" ? {} : { version: "8.0.36" }),
            ...(source === "record" || source === "applied-plan"
              ? { dataVersion: { label: "MySQL", series: "8.0", source } }
              : {}),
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
    } else {
      expect(result).toMatchObject({ _tag: "Success" });
    }
    expect(progress).toEqual(expected === "refused" ? [] : ["publishing", "committed"]);
    expect(Buffer.concat(bytes)).toEqual(Buffer.from(expected === "refused" ? before : checkpoint));
    expect(await Effect.runPromise(databaseMigrationUnsettled(state, store))).toBe(expected === "unsettled");
  },
);
