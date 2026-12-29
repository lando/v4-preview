import { expect, test } from "bun:test";
import { join } from "node:path";
import { RedactionService } from "@lando/redaction/service";
import {
  AbsolutePath,
  type AppCheckpointInfo,
  AppId,
  ProviderId,
  ServiceName,
  type VolumeSnapshotArtifact,
} from "@lando/sdk/schema";
import {
  DataMover,
  EventService,
  PathsService,
  RuntimeProvider,
  RuntimeProviderRegistry,
  StateStore,
  type StateStoreShape,
} from "@lando/sdk/services";
import {
  makeExecutableAppPlanFixture,
  makeTestRuntimeProvider,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { volumeInitialization } from "@lando/state-store/volume-initialization";
import { DateTime, Effect, Layer, Stream } from "effect";
import { publishCheckpoint, verifyCheckpointMember } from "../src/checkpoints.ts";
import { layer } from "../src/service.ts";
import { withCheckpointSeed } from "../src/snapshot-seed.ts";
import { runScoped, store, withCatalog } from "./catalog-fixture.ts";
import { writeFixtureVolume } from "./support.ts";
import { concatBytes } from "./tar-fixture.ts";

const events = Layer.succeed(
  EventService,
  EventService.of({
    publish: () => Effect.void,
    subscribe: () => Stream.empty,
    subscribeQueue: Effect.never,
    waitFor: () => Effect.never,
    subscribeWithHistory: () => Effect.never,
    waitForAny: () => Effect.never,
    query: () => Effect.succeed([]),
  }),
);

test.each([
  ["native", "success"],
  ["copy", "success"],
  ["native", "wrong-claim"],
  ["copy", "wrong-claim"],
  ["native", "revoked-claim"],
  ["copy", "revoked-claim"],
  ["native", "replaced-generation"],
  ["copy", "replaced-generation"],
  ["native", "deleted-manifest"],
  ["copy", "deleted-manifest"],
  ["native", "ordinary-restore"],
  ["copy", "ordinary-restore"],
] as const)("%s checkpoint seed: %s", (transport, outcome) =>
  withCatalog(async (f) => {
    const physical = makeTestRuntimeProvider();
    const artifacts: VolumeSnapshotArtifact[] = [];
    const provider = RuntimeProvider.of({
      ...physical,
      snapshotVolume: (spec) =>
        physical.snapshotVolume(spec).pipe(
          Effect.tap((ref) =>
            Effect.sync(() => {
              artifacts.push({ ref, labels: {}, createdAt: DateTime.makeUnsafe(0) });
            }),
          ),
        ),
      listVolumeSnapshots: () => Effect.sync(() => [...artifacts]),
    });
    const target = { app: AppId.make("worktree"), store: "worktree-database" };
    const targetRoot = AbsolutePath.make(join(f.root, "worktree"));
    const create = (ref: typeof store, root: AbsolutePath) =>
      provider.apply(
        makeExecutableAppPlanFixture({
          id: ref.app,
          root,
          provider: ProviderId.make(provider.id),
          services: {},
          stores: [{ name: ref.store, kind: "data", scope: "app" }],
        }),
        { reconcile: false },
      );
    const registry = makeTestRuntimeProviderRegistry({ select: () => Effect.succeed(provider) });
    const ports = Layer.mergeAll(
      Layer.succeed(PathsService, f.paths),
      Layer.succeed(StateStore, f.stateStore),
      Layer.succeed(RuntimeProviderRegistry, registry),
      RedactionService.layer,
      events,
    );
    const program = Effect.gen(function* () {
      yield* create(store, f.owner.appRoot);
      yield* create(target, targetRoot);
      yield* writeFixtureVolume(provider, store, "checkpoint payload");
      const read = (ref: typeof store) =>
        Stream.runCollect(provider.exportVolume(ref)).pipe(Effect.map(concatBytes));
      const before = yield* read(target);
      const source = yield* read(store);
      const observed = (yield* provider.listVolumes(target))[0];
      if (observed?.identity === undefined) return yield* Effect.die("No target identity");
      const identity = observed.identity;
      const claim = yield* volumeInitialization(f.stateStore, identity);
      yield* claim.recordCreation;
      yield* claim.begin("worktree-operation");

      const mover = yield* DataMover;
      const handle = yield* mover.snapshot(store, { volumeSnapshot: transport, format: "tar" });
      const checkpoint = yield* publishCheckpoint({
        id: crypto.randomUUID(),
        owner: f.owner,
        dataName: store.app,
        createdAt: DateTime.makeUnsafe(0),
        recoveryReason: "manual",
        members: [{ service: ServiceName.make("database"), handle, store: store.store }],
      });
      const member = yield* verifyCheckpointMember(checkpoint, handle);
      let staged = false;
      const result = yield* withCheckpointSeed(
        {
          checkpoint,
          member,
          targetRoot,
          operationId: outcome === "wrong-claim" ? "other-operation" : "worktree-operation",
        },
        mover.restore(handle, target, {
          mode: outcome === "ordinary-restore" ? "restore" : "seed",
          beforeCommit: Effect.gen(function* () {
            staged = true;
            if (outcome === "revoked-claim") {
              yield* claim.finish({ operationId: "worktree-operation", outcome: "failed" });
            }
            if (outcome === "replaced-generation") {
              yield* provider.removeVolume(target, identity.generation);
              yield* create(target, targetRoot);
              const replacement = (yield* provider.listVolumes(target))[0]?.identity;
              if (replacement === undefined) return yield* Effect.die("No replacement identity");
              const newClaim = yield* volumeInitialization(f.stateStore, replacement);
              yield* newClaim.recordCreation;
              yield* newClaim.begin("worktree-operation");
            }
            if (outcome === "deleted-manifest") {
              yield* Effect.promise(() =>
                Bun.file(
                  join(f.paths.checkpointsDir, checkpoint.owner.ownerKey, `${checkpoint.id}.json`),
                ).delete(),
              );
            }
          }),
        }),
      ).pipe(Effect.result);
      return { result, before, source, after: yield* read(target), staged };
    }).pipe(
      Effect.provide(layer.pipe(Layer.provideMerge(ports))),
      Effect.provideService(RuntimeProvider, provider),
    );

    const { result, before, source, after, staged } = await runScoped(program);
    if (outcome === "success") {
      expect(result._tag).toBe("Success");
      expect(after).toEqual(source);
    } else {
      expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "SnapshotOwnershipError" } });
      expect(staged).toBe(outcome !== "wrong-claim" && outcome !== "ordinary-restore");
      expect(after).toEqual(before);
    }
  }),
);

test.each(["before listing", "after listing"] as const)(
  "keep-zero pruning keeps members pinned %s",
  (timing) =>
    withCatalog(async (f) => {
      const mover = f.mover();
      const pinned = await runScoped(mover.snapshot(store, { volumeSnapshot: "native" }));
      const disposable = await runScoped(mover.snapshot(store, { volumeSnapshot: "native" }));
      const checkpoint: AppCheckpointInfo = {
        id: crypto.randomUUID(),
        owner: f.owner,
        dataName: store.app,
        createdAt: DateTime.makeUnsafe(0),
        recoveryReason: "manual",
        members: [{ service: ServiceName.make("database"), handle: pinned, store: store.store }],
      };
      const publish = publishCheckpoint(checkpoint).pipe(
        Effect.provideService(PathsService, f.paths),
        Effect.provideService(StateStore, f.stateStore),
        Effect.provideService(RuntimeProviderRegistry, f.registry),
      );
      let published = timing === "before listing";
      if (published) await runScoped(publish);
      const stateStore: StateStoreShape = {
        ...f.stateStore,
        withLock: (key, body) =>
          Effect.gen(function* () {
            if (!published) {
              yield* publish.pipe(Effect.orDie);
              published = true;
            }
            return yield* f.stateStore.withLock(key, body);
          }),
      };

      expect(await runScoped(f.mover(f.recording, stateStore).pruneSnapshots({ keepLatest: 0 }))).toEqual([
        disposable.id,
      ]);
      expect((await runScoped(mover.listSnapshots({}))).map(({ id }) => id)).toEqual([pinned.id]);
      expect([...f.artifacts.keys()]).toEqual([pinned.id]);
    }),
);
