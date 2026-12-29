import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { AbsolutePath, ProviderId } from "@lando/sdk/schema";
import { StateStore, type StateStoreShape, physicalVolumeLockKey } from "@lando/sdk/services";
import { DateTime, Effect, Schema } from "effect";
import * as StateStoreLayer from "../src/service.ts";
import {
  type ExclusiveVolumeLockHandle,
  requireExclusiveVolumeLock,
  withPhysicalVolumeLock,
} from "../src/volume-lock.ts";
import {
  VOLUME_PUBLICATION_VERSION,
  type VolumePublicationBeginInput,
  planVolumePublicationWrite,
  readVolumePublication,
  volumePublication,
} from "../src/volume-publication.ts";

const coordinationKey = '["endpoint:unix:///run/podman.sock","lando-demo--database--data"]';
const otherKey = '["endpoint:unix:///run/podman.sock","lando-demo--other--data"]';
const startedAt = DateTime.makeUnsafe("2026-12-22T00:00:00.000Z");

const sampleInput = (overrides: Partial<VolumePublicationBeginInput> = {}): VolumePublicationBeginInput => ({
  nativeName: "lando-demo--database--data",
  generation: "gen-1",
  ownerRoot: AbsolutePath.make("/app"),
  providerId: ProviderId.make("lando"),
  transactionId: "tx-1",
  operation: "restore-archive",
  snapshotId: "snap-1",
  startedAt,
  ...overrides,
});

const isolated = async (body: (store: StateStoreShape) => Promise<void>) => {
  const root = await mkdtemp(join(tmpdir(), "lando-publication-"));
  try {
    const store = await Effect.runPromise(
      StateStore.pipe(Effect.provide(StateStoreLayer.layerAt(makeLandoPaths({ userDataRoot: root }).roots))),
    );
    await body(store);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const underLock = <A, E>(
  store: StateStoreShape,
  key: string,
  body: (hold: ExclusiveVolumeLockHandle) => Effect.Effect<A, E>,
) =>
  withPhysicalVolumeLock(
    store,
    { key, name: "lando-demo--database--data", mode: "exclusive" },
    requireExclusiveVolumeLock(key).pipe(Effect.flatMap(body)),
  );

describe("planVolumePublicationWrite", () => {
  test("legal edges: begin from absent, begin from publishing, settle/reconcile/retire from publishing", () => {
    const first = planVolumePublicationWrite(null, coordinationKey, {
      operation: "begin",
      input: sampleInput({ transactionId: "tx-1" }),
    });
    expect(first._tag).toBe("Set");
    expect(first.result).toBe(true);
    const active = first._tag === "Set" ? first.value : null;
    expect(active?.state).toBe("publishing");
    expect(active?.transactionId).toBe("tx-1");

    // Superseding an interrupted publication after extract reconciled under the same lock.
    const replaced = planVolumePublicationWrite(active, coordinationKey, {
      operation: "begin",
      input: sampleInput({ transactionId: "tx-2", operation: "import" }),
    });
    expect(replaced._tag).toBe("Set");
    expect(replaced.result).toBe(true);
    const next = replaced._tag === "Set" ? replaced.value : null;
    expect(next?.transactionId).toBe("tx-2");
    expect(next?.operation).toBe("import");

    expect(
      planVolumePublicationWrite(next, coordinationKey, { operation: "settle", transactionId: "tx-2" }),
    ).toEqual({ _tag: "Remove", result: true });
    expect(planVolumePublicationWrite(next, coordinationKey, { operation: "reconcile" })).toEqual({
      _tag: "Remove",
      result: true,
    });
    expect(
      planVolumePublicationWrite(next, coordinationKey, { operation: "retire", generation: "gen-1" }),
    ).toEqual({ _tag: "Remove", result: true });
    expect(planVolumePublicationWrite(next, coordinationKey, { operation: "retire" })).toEqual({
      _tag: "Remove",
      result: true,
    });
  });

  test("settled edges: settle, reconcile, and retire on absent keep without writing", () => {
    expect(
      planVolumePublicationWrite(null, coordinationKey, { operation: "settle", transactionId: "tx-1" }),
    ).toEqual({ _tag: "Keep", result: true });
    expect(planVolumePublicationWrite(null, coordinationKey, { operation: "reconcile" })).toEqual({
      _tag: "Keep",
      result: true,
    });
    expect(
      planVolumePublicationWrite(null, coordinationKey, { operation: "retire", generation: "gen-1" }),
    ).toEqual({ _tag: "Keep", result: true });
  });

  test("illegal edges: settle with another transaction id, retire with another generation", () => {
    const begun = planVolumePublicationWrite(null, coordinationKey, {
      operation: "begin",
      input: sampleInput({ transactionId: "tx-1", generation: "gen-1" }),
    });
    const active = begun._tag === "Set" ? begun.value : null;

    expect(
      planVolumePublicationWrite(active, coordinationKey, { operation: "settle", transactionId: "tx-other" }),
    ).toEqual({ _tag: "Keep", result: false });
    expect(
      planVolumePublicationWrite(active, coordinationKey, { operation: "retire", generation: "gen-other" }),
    ).toEqual({ _tag: "Keep", result: false });
  });

  test("a different engine or a plain deletion receipt cannot supersede a bound publication", () => {
    const engine = { fingerprint: "original", endpoint: "podman.sock" };
    const begun = planVolumePublicationWrite(null, coordinationKey, {
      operation: "begin",
      input: sampleInput({ operation: "restore-native", engine }),
    });
    if (begun._tag !== "Set") throw new Error("Expected a journal record");
    for (const write of [
      { operation: "begin", input: sampleInput({ transactionId: "new" }) },
      { operation: "reconcile", engine: { ...engine, fingerprint: "replacement" } },
      { operation: "retire", generation: "gen-1" },
    ] as const) {
      expect(planVolumePublicationWrite(begun.value, coordinationKey, write)).toEqual({
        _tag: "Keep",
        result: false,
      });
    }
    expect(
      planVolumePublicationWrite(begun.value, coordinationKey, {
        operation: "retire",
        engine: { ...engine, endpoint: "renamed.sock" },
      }),
    ).toEqual({ _tag: "Remove", result: true });
  });
});

describe("volumePublication store", () => {
  test("persists begin and removes on settle, reconcile, and retire under the exclusive hold", () =>
    isolated(async (store) => {
      expect(await Effect.runPromise(readVolumePublication(store, coordinationKey))).toBeNull();

      await Effect.runPromise(
        underLock(store, coordinationKey, (hold) =>
          Effect.gen(function* () {
            const pub = yield* volumePublication(store, coordinationKey);
            expect(yield* pub.begin(hold, sampleInput({ transactionId: "tx-1" }))).toBe(true);
            const stored = yield* readVolumePublication(store, coordinationKey);
            expect(stored?.transactionId).toBe("tx-1");
            expect(stored?.snapshotId).toBe("snap-1");
            expect(yield* pub.settle(hold, "wrong-tx")).toBe(false);
            expect(yield* pub.settle(hold, "tx-1")).toBe(true);
            expect(yield* readVolumePublication(store, coordinationKey)).toBeNull();

            // Reconcile clears an active record and settles when absent.
            expect(yield* pub.begin(hold, sampleInput({ transactionId: "tx-2" }))).toBe(true);
            expect(yield* pub.reconcile(hold)).toBe(true);
            expect(yield* readVolumePublication(store, coordinationKey)).toBeNull();
            expect(yield* pub.reconcile(hold)).toBe(true);

            // Retire respects generation and removes matching records.
            expect(yield* pub.begin(hold, sampleInput({ transactionId: "tx-3", generation: "gen-2" }))).toBe(
              true,
            );
            expect(yield* pub.retire(hold, { generation: "gen-1" })).toBe(false);
            expect(yield* pub.retire(hold, { generation: "gen-2" })).toBe(true);
            expect(yield* readVolumePublication(store, coordinationKey)).toBeNull();
          }),
        ),
      );
    }));

  test("refuses writes without the exclusive physical volume hold", () =>
    isolated(async (store) => {
      // Requesting a handle without holding the lock fails.
      const unheld = await Effect.runPromise(requireExclusiveVolumeLock(coordinationKey).pipe(Effect.result));
      expect(unheld).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "StateStoreError", reason: "lock", lockFailure: "refused" },
      });

      // Holding only a shared lock also fails.
      const shared = await Effect.runPromise(
        withPhysicalVolumeLock(
          store,
          { key: coordinationKey, name: "lando-demo--database--data", mode: "shared" },
          requireExclusiveVolumeLock(coordinationKey),
        ).pipe(Effect.result),
      );
      expect(shared).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "StateStoreError", reason: "lock", lockFailure: "refused" },
      });

      // A forged object cast as a handle is refused at runtime.
      const forged = {
        coordinationKey,
        nativeName: "lando-demo--database--data",
      } as unknown as ExclusiveVolumeLockHandle;
      const forgedResult = await Effect.runPromise(
        volumePublication(store, coordinationKey).pipe(
          Effect.flatMap((pub) => pub.begin(forged, sampleInput())),
          Effect.result,
        ),
      );
      expect(forgedResult).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "StateStoreError", reason: "lock", lockFailure: "refused" },
      });

      // A handle minted for a different coordination key is refused.
      const wrongKeyResult = await Effect.runPromise(
        underLock(store, otherKey, (otherHold) =>
          volumePublication(store, coordinationKey).pipe(
            Effect.flatMap((pub) => pub.begin(otherHold, sampleInput())),
          ),
        ).pipe(Effect.result),
      );
      expect(wrongKeyResult).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "StateStoreError", reason: "lock", lockFailure: "refused" },
      });

      // A real handle smuggled out of its lock scope is refused once the lock is released.
      const smuggled = await Effect.runPromise(
        underLock(store, coordinationKey, (hold) => Effect.succeed(hold)),
      );
      const afterRelease = await Effect.runPromise(
        volumePublication(store, coordinationKey).pipe(
          Effect.flatMap((pub) => pub.begin(smuggled, sampleInput())),
          Effect.result,
        ),
      );
      expect(afterRelease).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "StateStoreError", reason: "lock", lockFailure: "refused" },
      });
    }));

  test("readVolumePublication performs only one exists check and no read when absent", () =>
    isolated(async (store) => {
      let existsCalls = 0;
      let getCalls = 0;
      const countingStore: StateStoreShape = {
        ...store,
        open: (spec) =>
          store.open(spec).pipe(
            Effect.map((bucket) => ({
              ...bucket,
              exists: Effect.suspend(() => {
                existsCalls += 1;
                return bucket.exists;
              }),
              get: Effect.suspend(() => {
                getCalls += 1;
                return bucket.get;
              }),
            })),
          ),
      };

      expect(await Effect.runPromise(readVolumePublication(countingStore, coordinationKey))).toBeNull();
      expect(existsCalls).toBe(1);
      expect(getCalls).toBe(0);
    }));
});

test.each([1, 2])("reads a version %d publication without inferring its engine", async (version) => {
  await isolated(async (store) => {
    await Effect.runPromise(
      underLock(store, coordinationKey, (hold) =>
        volumePublication(store, coordinationKey).pipe(
          Effect.flatMap((publication) => publication.begin(hold, sampleInput())),
        ),
      ),
    );
    const path = await Effect.runPromise(
      store
        .open({
          root: "userData",
          namespace: "volume-publication",
          key: `${physicalVolumeLockKey(coordinationKey)}.json`,
          schema: Schema.Unknown,
          version: VOLUME_PUBLICATION_VERSION,
          lock: "advisory",
          onCorrupt: "fail",
        })
        .pipe(Effect.map((bucket) => bucket.path)),
    );
    const envelope = await Bun.file(path).json();
    await Bun.write(path, JSON.stringify({ ...envelope, version }));
    const record = await Effect.runPromise(readVolumePublication(store, coordinationKey));
    expect(record).toMatchObject({
      operation: "restore-archive",
      transactionId: "tx-1",
    });
    expect(record?.engine).toBeUndefined();
  });
});
