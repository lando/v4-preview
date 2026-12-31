import { expect, test } from "bun:test";
import { copyFile } from "node:fs/promises";
import { join } from "node:path";
import {
  admitMemberOn,
  deleteCheckpoint,
  listCheckpoints,
  preflightSnapshotRemovals,
  publishCheckpoint,
  resolveCheckpointRemoval,
  verifyCheckpointMember,
} from "@lando/data-mover/checkpoints";
import { StateStoreError, VolumeOperationError } from "@lando/sdk/errors";
import { AbsolutePath, type VolumeSnapshotRef, snapshotHandle } from "@lando/sdk/schema";
import { DataMover, PathsService, RuntimeProviderRegistry, StateStore } from "@lando/sdk/services";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Exit } from "effect";
import { readSnapshot } from "../src/snapshot-catalog.ts";
import { runScoped, withCatalog } from "./catalog-fixture.ts";
import { manifest, otherStore } from "./checkpoint-catalog-fixture.ts";

const recording = { fingerprint: "engine-a", endpoint: "/run/provider" };
const foreign = { ...recording, fingerprint: "engine-b" };
type Services = DataMover | PathsService | StateStore | RuntimeProviderRegistry;

const fixture = async (
  f: Parameters<Parameters<typeof withCatalog>[0]>[0],
  scenario:
    | "listing"
    | "bound"
    | "legacy"
    | "no-inspector"
    | "legacy-no-inspector"
    | "size-mismatch"
    | "digest-mismatch" = "bound",
) => {
  const snapshot = f.info("saved");
  const native: VolumeSnapshotRef = {
    id: "image",
    provider: scenario === "listing" ? "A" : "lando",
    digest: snapshot.digest,
    sizeBytes: snapshot.sizeBytes,
    format: "native",
    ...(scenario === "listing" || scenario === "legacy" || scenario === "legacy-no-inspector"
      ? {}
      : { engine: recording }),
  };
  const info = {
    ...snapshot,
    native,
    sizeBytes: scenario === "size-mismatch" ? 8 : snapshot.sizeBytes,
    digest: scenario === "digest-mismatch" ? "sha256:changed" : snapshot.digest,
  };
  await f.put(info);
  f.artifacts.set(native.id, native);
  const runtime = { engine: recording, running: true, interrupt: false, preparations: 0, listed: true };
  const faults = { before: false, write: "" };
  const removed: VolumeSnapshotRef[] = [];
  const provider = f.provider({
    id: native.provider,
    ensureReady: Effect.sync(() => {
      runtime.preparations++;
      runtime.running = true;
    }),
    listVolumeSnapshots: () =>
      Effect.succeed(runtime.listed ? [{ ref: native, createdAt: info.createdAt, labels: {} }] : []),
    ...(scenario === "listing" || scenario === "no-inspector" || scenario === "legacy-no-inspector"
      ? {}
      : {
          inspectVolumeSnapshot: (ref: VolumeSnapshotRef) =>
            Effect.sync(() => ({
              engine: runtime.engine,
              status: runtime.running && f.artifacts.has(ref.id) ? ("present" as const) : ("absent" as const),
            })),
        }),
    removeVolumeSnapshot: (ref) =>
      Effect.gen(function* () {
        if (faults.before) yield* Effect.interrupt;
        removed.push(ref);
        f.artifacts.delete(ref.id);
        if (runtime.interrupt) yield* Effect.interrupt;
      }),
  });
  const registry = makeTestRuntimeProviderRegistry({ select: () => Effect.succeed(provider) });
  const storage = StateStore.of({
    ...f.stateStore,
    open: (spec) =>
      f.stateStore.open(spec).pipe(
        Effect.map((bucket) => ({
          ...bucket,
          mutate: (update) =>
            bucket.mutate((current) =>
              update(current).pipe(
                Effect.flatMap((write) =>
                  spec.key === `${info.id}.json` && write._tag === faults.write
                    ? Effect.fail(
                        new StateStoreError({
                          reason: "io",
                          operation: write._tag,
                          remediation: "Retry.",
                        }),
                      )
                    : Effect.succeed(write),
                ),
              ),
            ),
        })),
      ),
  });
  const mover = f.mover(f.recording, storage, registry);
  const run = <A, E>(body: Effect.Effect<A, E, Services>) =>
    Effect.runPromise(
      body.pipe(
        Effect.provideService(DataMover, mover),
        Effect.provideService(PathsService, f.paths),
        Effect.provideService(StateStore, f.stateStore),
        Effect.provideService(RuntimeProviderRegistry, registry),
      ),
    );
  const copy = await runScoped(mover.snapshot(otherStore, { volumeSnapshot: "copy" }));
  const handle = snapshotHandle(info);
  const checkpoint = await run(manifest(copy, [handle]));
  const journal = join(f.paths.checkpointsDir, f.owner.ownerKey, `${checkpoint.id}.removing.json`);
  return { run, handle, copy, checkpoint, runtime, removed, journal, faults };
};

test.each(["bound", "no-inspector", "legacy-no-inspector", "size-mismatch", "digest-mismatch"] as const)(
  "a matching listing cannot publish a native member with invalid exact evidence: %s",
  (scenario) =>
    withCatalog(async (f) => {
      const { run, copy, checkpoint, runtime } = await fixture(f, scenario);
      if (scenario === "bound") runtime.engine = foreign;

      const result = await run(publishCheckpoint(checkpoint).pipe(Effect.result));

      expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "member-integrity" } });
      expect(await run(listCheckpoints(f.owner))).toEqual([]);
      expect((await run(readSnapshot(f, copy)))?.checkpointRefs).toBeUndefined();
      expect(runtime.preparations).toBe(0);
    }),
);

test.each(["absent", "foreign"] as const)(
  "restore accepts a new endpoint for the recording engine, but rejects a stale listing: %s",
  (scenario) =>
    withCatalog(async (f) => {
      const { run, checkpoint, handle, runtime } = await fixture(f);
      runtime.engine = { ...recording, endpoint: "/new/socket" };
      runtime.listed = false;
      await run(publishCheckpoint(checkpoint));
      expect((await run(verifyCheckpointMember(checkpoint, handle))).native?.engine).toEqual(recording);
      runtime.listed = true;
      if (scenario === "foreign") runtime.engine = foreign;
      else runtime.running = false;

      const result = await run(verifyCheckpointMember(checkpoint, handle).pipe(Effect.result));
      expect(result).toMatchObject({ _tag: "Failure", failure: { reason: "member-integrity" } });
      expect(runtime.preparations).toBe(0);
    }),
);

test.each(["pin", "size", "digest"] as const)(
  "a broken native sidecar fails before provider selection: %s",
  (field) =>
    withCatalog(async (f) => {
      const { run, checkpoint, handle } = await fixture(f);
      await run(publishCheckpoint(checkpoint));
      const info = await run(readSnapshot(f, handle));
      if (!info?.native) throw new Error("Expected the pinned native member.");
      await f.put({
        ...info,
        ...(field === "pin" && { checkpointRefs: [] }),
        ...(field === "size" && { sizeBytes: info.sizeBytes + 1 }),
        ...(field === "digest" && { digest: "sha256:changed" }),
      });

      const member = admitMemberOn(checkpoint, handle, () => Effect.die("Must not select a provider."));
      expect(await run(member.pipe(Effect.flip))).toMatchObject({
        _tag: "AppCheckpointRestoreError",
        reason: "member-integrity",
      });
    }),
);

test.each(["foreign duplicate", "foreign absence", "missing legacy", "missing bound"] as const)(
  "retirement retains the manifest and all pins before an unverifiable native member: %s",
  (artifact) =>
    withCatalog(async (f) => {
      const { run, checkpoint, handle, copy, runtime, removed, journal } = await fixture(
        f,
        artifact === "missing legacy" ? "legacy" : "bound",
      );
      await run(publishCheckpoint(checkpoint));
      if (artifact.startsWith("foreign")) runtime.engine = foreign;
      if (artifact !== "foreign duplicate") f.artifacts.clear();

      const result = await run(deleteCheckpoint(checkpoint).pipe(Effect.result));

      expect(await run(listCheckpoints(f.owner))).toEqual([checkpoint]);
      expect(await Bun.file(journal).exists()).toBe(false);
      for (const member of [copy, handle])
        expect((await run(readSnapshot(f, member)))?.checkpointRefs).toEqual([checkpoint.id]);
      expect(removed).toEqual([]);
      expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "DataTransferError" } });
    }),
);

test.each(["another owner", "pending retirement", "unbound image", "incomplete inspection"] as const)(
  "purge cannot release a missing native member's pins: %s",
  (scenario) =>
    withCatalog(async (f) => {
      const { run, checkpoint, handle, journal, runtime } = await fixture(
        f,
        scenario === "unbound image" ? "legacy" : "bound",
      );
      await run(publishCheckpoint(checkpoint));
      if (scenario === "pending retirement")
        await copyFile(join(f.paths.checkpointsDir, f.owner.ownerKey, `${checkpoint.id}.json`), journal);
      if (scenario === "incomplete inspection") runtime.engine = { ...recording, endpoint: "" };
      f.artifacts.clear();

      const other = AbsolutePath.make(join(f.owner.appRoot, "other"));
      const snapshots = await run(DataMover.use((mover) => mover.listSnapshots({})));
      const result = await run(
        preflightSnapshotRemovals({
          snapshots,
          checkpointRoots: [scenario === "another owner" ? other : f.owner.appRoot],
          prepare: () => Effect.void,
        }).pipe(Effect.result),
      );

      expect(result).toMatchObject({ _tag: "Failure", failure: { operation: "inspectVolumeSnapshot" } });
      expect(await run(listCheckpoints(f.owner))).toEqual([checkpoint]);
      expect((await run(readSnapshot(f, handle)))?.checkpointRefs).toEqual([checkpoint.id]);
    }),
);

test("inspection refusal passes the provider's recovery instructions through checkpoint operations", () =>
  withCatalog(async (f) => {
    const { run, checkpoint, handle, removed } = await fixture(f);
    const refusal = new VolumeOperationError({
      providerId: "lando",
      operation: "inspectVolumeSnapshot",
      message: "Different engine.",
      remediation: "Reconnect the recording host.",
    });
    const provider = f.provider({ id: "lando", inspectVolumeSnapshot: () => Effect.fail(refusal) });
    const registry = makeTestRuntimeProviderRegistry({ select: () => Effect.succeed(provider) });
    const refused = { cause: refusal, remediation: expect.stringContaining(refusal.remediation) };
    const inspect = <A, E>(effect: Effect.Effect<A, E, Services>) =>
      run(effect.pipe(Effect.provideService(RuntimeProviderRegistry, registry), Effect.flip));

    expect(await inspect(publishCheckpoint(checkpoint))).toMatchObject(refused);
    await run(publishCheckpoint(checkpoint));
    expect(await inspect(verifyCheckpointMember(checkpoint, handle))).toMatchObject(refused);
    expect(await inspect(deleteCheckpoint(checkpoint))).toMatchObject(refused);
    expect(await run(listCheckpoints(f.owner))).toEqual([checkpoint]);
    expect(removed).toEqual([]);
  }));

test("failed legacy binding leaves both pins and the manifest intact before retirement", () =>
  withCatalog(async (f) => {
    const { run, checkpoint, handle, copy, removed, journal } = await fixture(f, "legacy");
    await run(publishCheckpoint(checkpoint));
    const storage = StateStore.of({
      ...f.stateStore,
      open: (spec) =>
        f.stateStore.open(spec).pipe(
          Effect.map((bucket) => ({
            ...bucket,
            set: () =>
              Effect.fail(new StateStoreError({ reason: "io", operation: "set", remediation: "Retry." })),
          })),
        ),
    });

    const result = await run(
      deleteCheckpoint(checkpoint).pipe(Effect.provideService(StateStore, storage), Effect.result),
    );

    expect(result).toMatchObject({ _tag: "Failure", failure: { operation: "bind-snapshot" } });
    expect(await run(listCheckpoints(f.owner))).toEqual([checkpoint]);
    expect(await Bun.file(journal).exists()).toBe(false);
    for (const member of [copy, handle])
      expect((await run(readSnapshot(f, member)))?.checkpointRefs).toEqual([checkpoint.id]);
    expect((await run(readSnapshot(f, handle)))?.native?.engine).toBeUndefined();
    expect(removed).toEqual([]);
  }));

test("retirement binds a legacy member before deletion and settles absence only on that engine", () =>
  withCatalog(async (f) => {
    const { run, checkpoint, handle, copy, runtime, removed, journal } = await fixture(f, "legacy");
    await run(publishCheckpoint(checkpoint));
    runtime.running = false;
    runtime.interrupt = true;
    const interrupted = await run(deleteCheckpoint(checkpoint).pipe(Effect.exit));
    expect(Exit.hasInterrupts(interrupted)).toBe(true);
    expect(runtime.preparations).toBe(1);
    expect(await run(readSnapshot(f, copy))).toBeUndefined();
    expect((await run(readSnapshot(f, handle)))?.native?.engine).toEqual(recording);

    runtime.interrupt = false;
    runtime.engine = foreign;
    const retry = resolveCheckpointRemoval(f.owner, checkpoint.id).pipe(Effect.flatMap(deleteCheckpoint));
    expect(await run(retry.pipe(Effect.result))).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "DataTransferError" },
    });
    expect(await Bun.file(journal).exists()).toBe(true);
    expect(removed).toHaveLength(1);

    runtime.engine = recording;
    await run(retry);
    expect(await Bun.file(journal).exists()).toBe(false);
    expect(await run(readSnapshot(f, handle))).toBeUndefined();
  }));

test.each(["before", "after", "receipt", "unlink"] as const)(
  "listing-only retirement requires an acknowledged deletion after interruption at %s",
  (point) =>
    withCatalog(async (f) => {
      const { run, handle, checkpoint, runtime, removed, journal, faults } = await fixture(f, "listing");
      await run(publishCheckpoint(checkpoint));
      faults.before = point === "before";
      runtime.interrupt = point === "after";
      if (point === "unlink") faults.write = "Remove";
      if (point === "receipt") faults.write = "Set";
      const result = await run(deleteCheckpoint(checkpoint).pipe(Effect.exit));
      expect(Exit.isFailure(result)).toBe(true);
      expect(await Bun.file(journal).exists()).toBe(true);
      expect(removed).toHaveLength(point === "before" ? 0 : 1);

      faults.before = false;
      runtime.interrupt = false;
      faults.write = "";
      runtime.listed = false;
      const retry = resolveCheckpointRemoval(f.owner, checkpoint.id).pipe(Effect.flatMap(deleteCheckpoint));
      if (point !== "unlink") {
        expect(await run(retry.pipe(Effect.flip))).toMatchObject({ operation: "inspectVolumeSnapshot" });
        expect(await Bun.file(journal).exists()).toBe(true);
        expect((await run(readSnapshot(f, handle)))?.checkpointRefs).toEqual([checkpoint.id]);
        expect(removed).toHaveLength(point === "before" ? 0 : 1);
        if (point !== "before") {
          expect((await run(readSnapshot(f, handle)))?.nativeRemovalProof).toBeUndefined();
          return;
        }
        runtime.listed = true;
      } else {
        const original = removed[0];
        if (!original) throw new Error("Expected one deleted image.");
        f.artifacts.set(original.id, { ...original, digest: "replacement" });
      }
      await run(retry);
      expect(removed).toHaveLength(1);
      expect(await Bun.file(journal).exists()).toBe(false);
      expect(await run(readSnapshot(f, handle))).toBeUndefined();
      if (point === "unlink") expect(f.artifacts.get("image")?.digest).toBe("replacement");
    }),
);

test("a changed receipt cannot authorize another delete or a new checkpoint pin", () =>
  withCatalog(async (f) => {
    const { run, handle, checkpoint, removed, faults, journal } = await fixture(f, "listing");
    await run(publishCheckpoint(checkpoint));
    faults.write = "Remove";
    expect(await run(deleteCheckpoint(checkpoint).pipe(Effect.flip))).toMatchObject({
      operation: "remove-sidecar",
    });
    faults.write = "";
    const saved = await run(readSnapshot(f, handle));
    if (!saved?.nativeRemovalProof || !saved.native) throw new Error("Expected a durable receipt.");
    const other = await run(manifest(handle));
    expect(await run(publishCheckpoint(other).pipe(Effect.flip))).toMatchObject({
      reason: "member-integrity",
    });
    await f.put({ ...saved, label: "changed" });
    const resume = deleteCheckpoint(checkpoint, {
      resume: true,
      onRetired: (id) => expect(id).toBe(checkpoint.id),
      onComplete: (id) => expect(id).toBe(checkpoint.id),
    });
    expect(await run(resume.pipe(Effect.flip))).toMatchObject({ operation: "inspectVolumeSnapshot" });
    const direct = DataMover.use((mover) => mover.removeSnapshot(handle));
    expect(await run(direct.pipe(Effect.flip))).toMatchObject({ operation: "verify-sidecar" });
    expect(await Bun.file(journal).exists()).toBe(true);
    expect((await run(readSnapshot(f, handle)))?.label).toBe("changed");

    await f.put({ ...saved, native: { ...saved.native, engine: recording } });
    expect(await run(direct.pipe(Effect.flip))).toMatchObject({ operation: "verify-sidecar" });
    await f.put(saved);
    await run(resume);
    expect(await Bun.file(journal).exists()).toBe(false);
    expect(removed).toHaveLength(1);
  }));

test("retiring a shared listing-only member preserves the other checkpoint and image", () =>
  withCatalog(async (f) => {
    const { run, handle, checkpoint, removed } = await fixture(f, "listing");
    await run(publishCheckpoint(checkpoint));
    const shared = await run(manifest(handle));
    const other = await run(publishCheckpoint(shared));
    await run(deleteCheckpoint(checkpoint));
    expect(await run(listCheckpoints(f.owner))).toEqual([other]);
    expect((await run(readSnapshot(f, handle)))?.checkpointRefs).toEqual([other.id]);
    expect(removed).toEqual([]);
    expect(f.artifacts.has("image")).toBe(true);
  }));
