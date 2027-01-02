import { expect, test } from "bun:test";
import { copyFile } from "node:fs/promises";
import { join } from "node:path";
import {
  admitMemberOn,
  deleteCheckpoint,
  listCheckpoints,
  preflightSnapshotRemovals,
  publishCheckpoint,
  purgeCheckpointManifests,
  resolveCheckpointRemoval,
  verifyCheckpointMember,
} from "@lando/data-mover/checkpoints";
import { StateStoreError, VolumeOperationError } from "@lando/sdk/errors";
import { AbsolutePath, type SnapshotHandle, type VolumeSnapshotRef, snapshotHandle } from "@lando/sdk/schema";
import { DataMover, PathsService, RuntimeProviderRegistry, StateStore } from "@lando/sdk/services";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { DateTime, Effect, Exit } from "effect";
import { readSnapshot } from "../src/snapshot-catalog.ts";
import { runScoped, withCatalog } from "./catalog-fixture.ts";
import { manifest, otherStore } from "./checkpoint-catalog-fixture.ts";

const recording = { fingerprint: `podman-storage-v1:${"a".repeat(64)}`, endpoint: "/run/provider" };
const foreign = { ...recording, fingerprint: `podman-storage-v1:${"b".repeat(64)}` };
const thirdPartyEngine = { ...recording, fingerprint: "third-party-store" };
const legacyEngine = { ...recording, fingerprint: "c".repeat(64) };
type Services = DataMover | PathsService | StateStore | RuntimeProviderRegistry;

const fixture = async (
  f: Parameters<Parameters<typeof withCatalog>[0]>[0],
  scenario:
    | "listing"
    | "bound"
    | "legacy"
    | "no-inspector"
    | "legacy-no-inspector"
    | "third-party"
    | "third-party-podman"
    | "size-mismatch"
    | "digest-mismatch" = "bound",
) => {
  const snapshot = f.info("saved");
  const thirdParty = scenario.startsWith("third-party");
  const native: VolumeSnapshotRef = {
    id: "image",
    provider: scenario === "listing" ? "A" : thirdParty ? "external" : "lando",
    digest: snapshot.digest,
    sizeBytes: snapshot.sizeBytes,
    format: "native",
    ...(scenario === "listing" ||
    scenario === "legacy" ||
    scenario === "legacy-no-inspector" ||
    scenario === "third-party"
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
  const runtime = {
    engine: scenario === "third-party" ? thirdPartyEngine : recording,
    running: true,
    interrupt: false,
    preparations: 0,
    unverifiedStarts: 0,
    listed: true,
  };
  const extraListings: VolumeSnapshotRef[] = [];
  const faults = {
    before: false,
    write: "",
    changeSidecar: false,
    setAttempts: 0,
    reason: "io" as StateStoreError["reason"],
    afterRename: false,
    onWriteFailure: Effect.void,
  };
  const removed: VolumeSnapshotRef[] = [];
  const provider = f.provider({
    id: native.provider,
    ...(scenario === "third-party-podman" ? { readEngineIdentity: Effect.succeed(recording) } : {}),
    ensureReady: Effect.sync(() => {
      runtime.preparations++;
      runtime.running = true;
    }),
    listVolumeSnapshots: () =>
      Effect.sync(() =>
        runtime.listed
          ? [...f.artifacts.values(), ...extraListings].map((ref) => ({
              ref,
              createdAt: info.createdAt,
              labels: {},
            }))
          : [],
      ),
    ...(scenario === "listing" || scenario === "no-inspector" || scenario === "legacy-no-inspector"
      ? {}
      : {
          inspectVolumeSnapshot: (ref: VolumeSnapshotRef) =>
            Effect.sync(() => ({
              engine: runtime.engine,
              status: runtime.running && f.artifacts.has(ref.id) ? ("present" as const) : ("absent" as const),
            })),
        }),
    removeVolumeSnapshot: (ref, options) =>
      Effect.gen(function* () {
        if (scenario === "listing" && options?.startRuntime !== false) runtime.unverifiedStarts++;
        if (faults.before) yield* Effect.interrupt;
        removed.push(ref);
        f.artifacts.delete(ref.id);
        if (faults.changeSidecar) yield* Effect.promise(() => f.put({ ...info, label: "replacement" }));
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
              Effect.gen(function* () {
                const write = yield* update(current);
                if (spec.key !== `${info.id}.json`) return write;
                if (write._tag === "Set") faults.setAttempts++;
                if (write._tag !== faults.write) return write;
                if (faults.afterRename && write._tag === "Set") yield* bucket.set(write.value);
                yield* faults.onWriteFailure;
                return yield* new StateStoreError({
                  reason: faults.reason,
                  operation: write._tag.toLowerCase(),
                  remediation: "Retry.",
                });
              }),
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
  return { run, handle, copy, checkpoint, runtime, removed, journal, faults, extraListings };
};

const interruptedSidecarRemoval = async (f: Parameters<typeof fixture>[0]) => {
  const setup = await fixture(f, "listing");
  const { run, handle, checkpoint, faults, runtime } = setup;
  await run(publishCheckpoint(checkpoint));
  faults.write = "Remove";
  expect(await run(deleteCheckpoint(checkpoint).pipe(Effect.flip))).toMatchObject({
    operation: "remove-sidecar",
  });
  faults.write = "";
  const saved = await run(readSnapshot(f, handle));
  if (!saved?.nativeRemovalProof) throw new Error("Expected a durable receipt.");
  expect(runtime.unverifiedStarts).toBe(0);
  return { ...setup, saved };
};

const unbindNativeMember = async (
  f: Parameters<Parameters<typeof withCatalog>[0]>[0],
  run: <A, E>(body: Effect.Effect<A, E, Services>) => Promise<A>,
  handle: SnapshotHandle,
) => {
  const info = await run(readSnapshot(f, handle));
  if (!info?.native) throw new Error("Expected the pinned native member.");
  const { engine: _engine, ...native } = info.native;
  await f.put({ ...info, native });
};

test.each([
  "bound",
  "no-inspector",
  "legacy",
  "legacy-no-inspector",
  "size-mismatch",
  "digest-mismatch",
] as const)("a matching listing cannot publish a native member with invalid exact evidence: %s", (scenario) =>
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

test.each(["pin", "size", "digest", "unbound storage"] as const)(
  "a broken native sidecar fails before provider selection: %s",
  (field) =>
    withCatalog(async (f) => {
      const { run, checkpoint, handle } = await fixture(f);
      await run(publishCheckpoint(checkpoint));
      if (field === "unbound storage") {
        await unbindNativeMember(f, run, handle);
      } else {
        const info = await run(readSnapshot(f, handle));
        if (!info?.native) throw new Error("Expected the pinned native member.");
        await f.put({
          ...info,
          ...(field === "pin" && { checkpointRefs: [] }),
          ...(field === "size" && { sizeBytes: info.sizeBytes + 1 }),
          ...(field === "digest" && { digest: "sha256:changed" }),
        });
      }

      const member = admitMemberOn(checkpoint, handle, () => Effect.die("Must not select a provider."));
      expect(await run(member.pipe(Effect.flip))).toMatchObject({
        _tag: "AppCheckpointRestoreError",
        reason: "member-integrity",
      });
    }),
);

test.each([
  "foreign duplicate",
  "foreign absence",
  "unbound duplicate",
  "unbound absence",
  "missing bound",
] as const)(
  "retirement retains the manifest and all pins before an unverifiable native member: %s",
  (artifact) =>
    withCatalog(async (f) => {
      const { run, checkpoint, handle, copy, runtime, removed, journal } = await fixture(f);
      await run(publishCheckpoint(checkpoint));
      if (artifact.startsWith("unbound")) await unbindNativeMember(f, run, handle);
      if (artifact.startsWith("foreign")) runtime.engine = foreign;
      if (!artifact.endsWith("duplicate")) f.artifacts.clear();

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
      const { run, checkpoint, handle, journal, runtime } = await fixture(f);
      await run(publishCheckpoint(checkpoint));
      if (scenario === "unbound image") await unbindNativeMember(f, run, handle);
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

test.each(["bound", "third-party"] as const)(
  "interrupted retirement settles a %s member's absence only on the verified engine",
  (scenario) =>
    withCatalog(async (f) => {
      const { run, checkpoint, handle, copy, runtime, removed, journal } = await fixture(f, scenario);
      const expectedEngine = scenario === "bound" ? recording : thirdPartyEngine;
      await run(publishCheckpoint(checkpoint));
      runtime.running = false;
      runtime.interrupt = true;
      const interrupted = await run(deleteCheckpoint(checkpoint).pipe(Effect.exit));
      expect(Exit.hasInterrupts(interrupted)).toBe(true);
      expect(runtime.preparations).toBe(1);
      expect(await run(readSnapshot(f, copy))).toBeUndefined();
      const interruptedRef = (await run(readSnapshot(f, handle)))?.native;

      runtime.interrupt = false;
      runtime.engine = foreign;
      const retry = resolveCheckpointRemoval(f.owner, checkpoint.id).pipe(Effect.flatMap(deleteCheckpoint));
      expect(await run(retry.pipe(Effect.result))).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "DataTransferError" },
      });
      expect(await Bun.file(journal).exists()).toBe(true);
      expect(removed).toHaveLength(1);

      runtime.engine = expectedEngine;
      await run(retry);
      expect(interruptedRef?.engine).toEqual(expectedEngine);
      expect(removed[0]?.engine).toEqual(expectedEngine);
      expect(await Bun.file(journal).exists()).toBe(false);
      expect(await run(readSnapshot(f, handle))).toBeUndefined();
    }),
);

test.each(["third-party-podman", "managed legacy fingerprint"] as const)(
  "retirement keeps the manifest when it cannot safely record an engine: %s",
  (scenario) =>
    withCatalog(async (f) => {
      const setup = scenario === "third-party-podman" ? scenario : "bound";
      const { run, checkpoint, handle, removed, journal, runtime } = await fixture(f, setup);
      await run(publishCheckpoint(checkpoint));
      if (scenario === "third-party-podman") {
        await unbindNativeMember(f, run, handle);
      } else {
        const info = await run(readSnapshot(f, handle));
        if (!info?.native) throw new Error("Expected the native member.");
        await f.put({ ...info, native: { ...info.native, engine: legacyEngine } });
        runtime.engine = legacyEngine;
      }
      const result = await run(deleteCheckpoint(checkpoint).pipe(Effect.result));
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: {
          operation: "inspectVolumeSnapshot",
          remediation: expect.stringContaining("Keep the snapshot and its catalog entry"),
        },
      });
      expect(runtime.preparations).toBe(0);
      expect(removed).toEqual([]);
      expect(await run(listCheckpoints(f.owner))).toEqual([checkpoint]);
      expect(await Bun.file(journal).exists()).toBe(false);
    }),
);

test.each(["failed write", "replaced sidecar"] as const)(
  "retirement keeps the manifest and the artifact if an inspected engine cannot be recorded: %s",
  (scenario) =>
    withCatalog(async (f) => {
      const { run, checkpoint, copy, handle, removed, journal } = await fixture(f, "third-party");
      await run(publishCheckpoint(checkpoint));
      const pinned = await run(readSnapshot(f, handle));
      if (!pinned) throw new Error("Expected the pinned sidecar.");
      const replacement = { ...pinned, label: "replacement" };
      const storage = StateStore.of({
        ...f.stateStore,
        open: (spec) =>
          f.stateStore.open(spec).pipe(
            Effect.map((bucket) => ({
              ...bucket,
              mutate: (update) =>
                scenario === "failed write"
                  ? Effect.fail(
                      new StateStoreError({ reason: "io", operation: "mutate", remediation: "Retry." }),
                    )
                  : Effect.promise(() => f.put(replacement)).pipe(Effect.andThen(bucket.mutate(update))),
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
      expect(await run(readSnapshot(f, handle))).toEqual(
        scenario === "replaced sidecar" ? replacement : pinned,
      );
      expect(f.artifacts.has("image")).toBe(true);
      expect(removed).toEqual([]);
    }),
);

test.each(["unchanged", "already published", "replaced"] as const)(
  "retrying an acknowledged deletion receipt rechecks the %s sidecar without deleting twice",
  (sidecar) =>
    withCatalog(async (f) => {
      const { run, handle, checkpoint, removed, journal, faults } = await fixture(f, "listing");
      await run(publishCheckpoint(checkpoint));
      const original = await run(readSnapshot(f, handle));
      if (!original) throw new Error("Expected a pinned sidecar.");
      const replacement = { ...original, label: "replacement" };
      faults.write = "Set";
      faults.afterRename = sidecar === "already published";
      faults.onWriteFailure = Effect.promise(async () => {
        faults.write = "";
        if (sidecar === "replaced") await f.put(replacement);
      });
      const result = await run(deleteCheckpoint(checkpoint).pipe(Effect.result));
      expect(faults.setAttempts).toBe(sidecar === "replaced" ? 1 : 2);
      expect(removed).toHaveLength(1);
      if (sidecar === "replaced")
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: { operation: "confirm-removal", cause: { operation: "verify-sidecar" } },
        });
      else expect(result._tag).toBe("Success");
      expect(await Bun.file(journal).exists()).toBe(sidecar === "replaced");
      expect(await run(readSnapshot(f, handle))).toEqual(sidecar === "replaced" ? replacement : undefined);
    }),
);

test("receipt encoding errors leave retirement pending without a second write", () =>
  withCatalog(async (f) => {
    const { run, checkpoint, removed, journal, faults } = await fixture(f, "listing");
    await run(publishCheckpoint(checkpoint));
    faults.write = "Set";
    faults.reason = "decode";
    expect(await run(deleteCheckpoint(checkpoint).pipe(Effect.flip))).toMatchObject({
      operation: "confirm-removal",
      cause: { reason: "decode" },
    });
    expect(faults.setAttempts).toBe(1);
    expect(removed).toHaveLength(1);
    expect(await Bun.file(journal).exists()).toBe(true);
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

      if (point === "receipt") {
        expect(faults.setAttempts).toBe(2);
        expect(Exit.findError(result)).toMatchObject({
          success: {
            operation: "confirm-removal",
            message: expect.stringContaining("provider confirmed deletion"),
          },
        });
      }
      faults.before = false;
      runtime.interrupt = false;
      faults.write = "";
      runtime.listed = false;
      const retry = resolveCheckpointRemoval(f.owner, checkpoint.id).pipe(Effect.flatMap(deleteCheckpoint));
      if (point !== "unlink") {
        const resume = deleteCheckpoint(checkpoint, {
          resume: true,
          onRetired: () => expect.unreachable(),
          onComplete: () => expect.unreachable(),
        });
        for (const attempt of [retry, resume]) {
          expect(await run(attempt.pipe(Effect.flip))).toMatchObject({
            operation: "inspectVolumeSnapshot",
            message: expect.stringContaining(checkpoint.id),
            remediation: expect.stringContaining("An empty listing cannot confirm deletion"),
          });
        }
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

test("a newly available inspector cannot prove unbound deletion on an empty engine", () =>
  withCatalog(async (f) => {
    const { run, checkpoint, handle, runtime, removed, journal } = await fixture(f, "listing");
    await run(publishCheckpoint(checkpoint));
    runtime.interrupt = true;
    expect(Exit.hasInterrupts(await run(deleteCheckpoint(checkpoint).pipe(Effect.exit)))).toBe(true);
    const inspector = f.provider({
      inspectVolumeSnapshot: () => Effect.succeed({ status: "absent", engine: thirdPartyEngine }),
    });
    const retry = deleteCheckpoint(checkpoint).pipe(
      Effect.provideService(
        RuntimeProviderRegistry,
        makeTestRuntimeProviderRegistry({ select: () => Effect.succeed(inspector) }),
      ),
    );
    expect(await run(retry.pipe(Effect.flip))).toMatchObject({
      operation: "inspectVolumeSnapshot",
      remediation: expect.stringContaining("no recorded engine"),
    });
    expect(await Bun.file(journal).exists()).toBe(true);
    expect((await run(readSnapshot(f, handle)))?.checkpointRefs).toEqual([checkpoint.id]);
    expect(removed).toHaveLength(1);
  }));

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
    expect(await run(resume.pipe(Effect.flip))).toMatchObject({
      operation: "inspectVolumeSnapshot",
      remediation: expect.stringContaining("Reconnecting cannot repair"),
    });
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

test.each(["direct", "prune"] as const)(
  "%s snapshot removal leaves an interrupted checkpoint retirement to its journal",
  (path) =>
    withCatalog(async (f) => {
      const { run, handle, checkpoint, runtime, removed, journal } = await fixture(f, "listing");
      await run(publishCheckpoint(checkpoint));
      runtime.interrupt = true;
      const interrupted = await run(deleteCheckpoint(checkpoint).pipe(Effect.exit));
      expect(Exit.hasInterrupts(interrupted)).toBe(true);
      expect(removed).toHaveLength(1);
      expect(f.artifacts.has("image")).toBe(false);
      runtime.interrupt = false;

      if (path === "direct") {
        const remove = DataMover.use((mover) => mover.removeSnapshot(handle));
        expect(await run(remove.pipe(Effect.flip))).toMatchObject({ _tag: "DataTransferError" });
      } else {
        expect(await run(DataMover.use((mover) => mover.pruneSnapshots({ keepLatest: 0 })))).toEqual([]);
      }
      expect(removed).toHaveLength(1);
      expect(await Bun.file(journal).exists()).toBe(true);
      const saved = await run(readSnapshot(f, handle));
      expect(saved?.checkpointRefs).toEqual([checkpoint.id]);
      expect(saved?.nativeRemovalProof).toBeUndefined();
    }),
);

test.each(["direct", "checkpoint"] as const)(
  "%s removal of a native snapshot preserves a colocated archive",
  (path) =>
    withCatalog(async (f) => {
      const { run, handle, checkpoint, removed } = await fixture(f, "listing");
      const archive = join(
        f.paths.ownerSnapshotsDir(handle.ownerKey),
        handle.store.store,
        `${handle.id}.tar`,
      );
      await Bun.write(archive, "unrelated archive");
      if (path === "checkpoint") await run(publishCheckpoint(checkpoint));

      await run(
        path === "checkpoint"
          ? deleteCheckpoint(checkpoint)
          : DataMover.use((mover) => mover.removeSnapshot(handle)),
      );

      expect(removed).toHaveLength(1);
      expect(await run(readSnapshot(f, handle))).toBeUndefined();
      expect(await Bun.file(archive).text()).toBe("unrelated archive");
    }),
);

test("a native deletion receipt does not count as a retained usable snapshot", () =>
  withCatalog(async (f) => {
    const { run, journal, handle, removed } = await interruptedSidecarRemoval(f);
    const older = { ...f.info("older"), createdAt: DateTime.makeUnsafe(-1000) };
    await f.put(older);
    if (!older.native) throw new Error("Expected a live native snapshot.");
    f.artifacts.set(older.native.id, older.native);

    expect(await run(DataMover.use((mover) => mover.pruneSnapshots({ keepLatest: 1 })))).toEqual([]);

    expect(f.artifacts.get(older.native.id)).toEqual(older.native);
    expect(await run(readSnapshot(f, snapshotHandle(older)))).toEqual(older);
    expect((await run(readSnapshot(f, handle)))?.nativeRemovalProof).toBeDefined();
    expect(await Bun.file(journal).exists()).toBe(true);
    expect(removed).toHaveLength(1);
  }));

test("a native deletion receipt cannot authorize cleanup in another snapshot store", () =>
  withCatalog(async (f) => {
    const { handle, saved } = await interruptedSidecarRemoval(f);
    const native = saved.native;
    if (!native) throw new Error("Expected the receipt to describe a native image.");
    await withCatalog(async (other) => {
      await other.put(saved);
      other.artifacts.set(native.id, native);
      const result = await Effect.runPromise(other.mover().removeSnapshot(handle).pipe(Effect.result));
      expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "DataTransferError" } });
      expect(await Effect.runPromise(readSnapshot(other, handle))).toEqual(saved);
      expect(other.artifacts.get(native.id)).toEqual(native);
      expect(other.removals).toEqual([]);
    });
  }));

test("whole-owner purge retries a native deletion receipt after removing the checkpoint journal", () =>
  withCatalog(async (f) => {
    const { run, handle, saved, removed, journal, faults } = await interruptedSidecarRemoval(f);
    const preflight = (checkpointRoots: ReadonlyArray<AbsolutePath>) =>
      DataMover.use((mover) => mover.listSnapshots({ ownerKey: f.owner.ownerKey })).pipe(
        Effect.tap((snapshots) =>
          Effect.sync(() => expect(snapshots.map(snapshotHandle)).toContainEqual(handle)),
        ),
        Effect.flatMap((snapshots) =>
          preflightSnapshotRemovals({ snapshots, checkpointRoots, prepare: () => Effect.void }),
        ),
      );
    const other = AbsolutePath.make(join(f.owner.appRoot, "other"));

    expect(await run(preflight([other]).pipe(Effect.flip))).toMatchObject({
      operation: "inspectVolumeSnapshot",
    });
    await run(preflight([f.owner.appRoot]));
    expect(await run(purgeCheckpointManifests(f.owner))).toBe(true);
    expect(await Bun.file(journal).exists()).toBe(false);

    const remove = DataMover.use((mover) => mover.removeSnapshot(handle));
    faults.write = "Remove";
    expect(await run(remove.pipe(Effect.flip))).toMatchObject({ operation: "remove-sidecar" });
    expect(await run(readSnapshot(f, handle))).toEqual(saved);

    faults.write = "";
    await run(preflight([]));
    await run(remove);
    expect(await run(readSnapshot(f, handle))).toBeUndefined();
    expect(removed).toHaveLength(1);
  }));

test("a conflicting listing of the same native ID cannot authorize checkpoint retirement", () =>
  withCatalog(async (f) => {
    const { run, checkpoint, handle, copy, removed, journal, extraListings } = await fixture(f, "listing");
    await run(publishCheckpoint(checkpoint));
    const original = f.artifacts.get("image");
    if (!original) throw new Error("Expected a saved native image.");
    extraListings.push({ ...original, digest: "sha256:conflicting" });

    expect(await run(deleteCheckpoint(checkpoint).pipe(Effect.flip))).toMatchObject({
      operation: "inspectVolumeSnapshot",
    });

    expect(await run(listCheckpoints(f.owner))).toEqual([checkpoint]);
    expect(await Bun.file(journal).exists()).toBe(false);
    for (const member of [copy, handle])
      expect((await run(readSnapshot(f, member)))?.checkpointRefs).toEqual([checkpoint.id]);
    expect(f.artifacts.get(original.id)).toEqual(original);
    expect(removed).toEqual([]);
  }));

test("retirement refuses a native image replaced after preflight and before deletion", () =>
  withCatalog(async (f) => {
    const { run, checkpoint, handle, removed, journal } = await fixture(f, "listing");
    await run(publishCheckpoint(checkpoint));
    const original = f.artifacts.get("image");
    if (!original) throw new Error("Expected a saved native image.");
    const replacement = { ...original, digest: "sha256:replacement" };

    const result = await run(
      deleteCheckpoint(checkpoint, {
        resume: false,
        onRetired: () => f.artifacts.set(original.id, replacement),
        onComplete: () => {
          throw new Error("Retirement must remain pending.");
        },
      }).pipe(Effect.flip),
    );

    expect(result).toMatchObject({ _tag: "DataTransferError" });
    expect(f.artifacts.get(original.id)).toEqual(replacement);
    expect(removed).toEqual([]);
    expect(await Bun.file(journal).exists()).toBe(true);
    const saved = await run(readSnapshot(f, handle));
    expect(saved?.checkpointRefs).toEqual([checkpoint.id]);
    expect(saved?.nativeRemovalProof).toBeUndefined();
  }));

test("a sidecar replaced during native deletion cannot inherit the receipt", () =>
  withCatalog(async (f) => {
    const { run, handle, checkpoint, faults, removed, journal } = await fixture(f, "listing");
    await run(publishCheckpoint(checkpoint));
    faults.changeSidecar = true;
    expect(await run(deleteCheckpoint(checkpoint).pipe(Effect.flip))).toMatchObject({
      operation: "confirm-removal",
    });
    const current = await run(readSnapshot(f, handle));
    expect(current?.label).toBe("replacement");
    expect(current?.nativeRemovalProof).toBeUndefined();
    expect(removed).toHaveLength(1);
    expect(await Bun.file(journal).exists()).toBe(true);
  }));

test("a changed native sidecar and matching replacement listing cannot inherit retirement consent", () =>
  withCatalog(async (f) => {
    const { run, handle, checkpoint, removed, journal } = await fixture(f, "listing");
    await run(publishCheckpoint(checkpoint));
    const original = await run(readSnapshot(f, handle));
    if (!original?.native) throw new Error("Expected native member.");
    const native = { ...original.native, digest: "sha256:replacement" };
    const replacement = { ...original, digest: native.digest, native };
    const result = await run(
      deleteCheckpoint(checkpoint).pipe(
        Effect.updateService(DataMover, (mover) => ({
          ...mover,
          removeSnapshot: (member) =>
            member.id !== handle.id
              ? mover.removeSnapshot(member)
              : Effect.promise(async () => {
                  await f.put(replacement);
                  f.artifacts.set(native.id, native);
                }).pipe(Effect.andThen(mover.removeSnapshot(member))),
        })),
        Effect.result,
      ),
    );
    expect(removed).toEqual([]);
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "DataTransferError" } });
    expect(await run(readSnapshot(f, handle))).toEqual(replacement);
    expect(f.artifacts.get(native.id)).toEqual(native);
    expect(await Bun.file(journal).exists()).toBe(true);
  }));

test.each([true, false])(
  "pruning an abandoned pin can bind a positive third-party inspection (replaced %s)",
  (replace) =>
    withCatalog(async (f) => {
      const info = { ...f.info(), checkpointRefs: [crypto.randomUUID()] };
      await f.put(info);
      const deleted: VolumeSnapshotRef[] = [];
      const provider = f.provider({
        inspectVolumeSnapshot: () => Effect.succeed({ status: "present", engine: thirdPartyEngine }),
        removeVolumeSnapshot: (ref) =>
          Effect.gen(function* () {
            deleted.push(ref);
            if (replace) yield* Effect.promise(() => f.put({ ...info, label: "replacement" }));
          }),
      });
      const registry = makeTestRuntimeProviderRegistry({ select: () => Effect.succeed(provider) });
      const mover = f.mover(provider, f.stateStore, registry);
      const prune = mover.pruneSnapshots({ keepLatest: 0 });
      if (replace) {
        expect(await Effect.runPromise(prune.pipe(Effect.flip))).toMatchObject({
          operation: "remove-sidecar",
        });
        expect(await Effect.runPromise(readSnapshot(f, snapshotHandle(info)))).toEqual({
          ...info,
          label: "replacement",
        });
      } else expect(await Effect.runPromise(prune)).toEqual([info.id]);
      if (!info.native) throw new Error("Expected a native fixture.");
      expect(deleted).toEqual([{ ...info.native, engine: thirdPartyEngine }]);
    }),
);
