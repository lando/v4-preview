import { randomUUID } from "node:crypto";
import { type AppCheckpointInfo, ServiceName, type SnapshotHandle } from "@lando/sdk/schema";
import { DataMover, PathsService, RuntimeProviderRegistry, StateStore } from "@lando/sdk/services";
import { DateTime, Effect } from "effect";
import { runScoped, store, withCatalog } from "./catalog-fixture.ts";

export const nativeSnapshot = Effect.scoped(
  DataMover.use((mover) => mover.snapshot(store, { volumeSnapshot: "native" })),
);
export const otherStore = { ...store, store: "another-database" };

export const manifest = (first: SnapshotHandle, others: readonly SnapshotHandle[] = [], label?: string) =>
  Effect.gen(function* () {
    const mover = yield* DataMover;
    const snapshot = yield* mover.resolveSnapshot(first.id, { ownerKey: first.ownerKey });
    const member = (handle: SnapshotHandle) => ({
      store: handle.store.store,
      service: ServiceName.make("database"),
      handle,
    });
    return {
      id: randomUUID(),
      owner: snapshot.owner,
      dataName: first.store.app,
      createdAt: DateTime.makeUnsafe(0),
      recoveryReason: "manual",
      members: [member(first), ...others.map(member)],
      ...(label === undefined ? {} : { label }),
    } satisfies AppCheckpointInfo;
  });

export const withCheckpoints = (
  body: (
    fixture: Parameters<Parameters<typeof withCatalog>[0]>[0],
  ) => Effect.Effect<void, unknown, DataMover | PathsService | StateStore | RuntimeProviderRegistry>,
) =>
  withCatalog((f) =>
    runScoped(
      body(f).pipe(
        Effect.provideService(DataMover, f.mover()),
        Effect.provideService(PathsService, f.paths),
        Effect.provideService(StateStore, f.stateStore),
        Effect.provideService(RuntimeProviderRegistry, f.registry),
      ),
    ),
  );
