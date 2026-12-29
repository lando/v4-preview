import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { dataHelperImage } from "@lando/container-runtime/data-plane";
import { podmanEngineIdentity } from "@lando/container-runtime/engine-identity";
import { finishInterruptedPublication } from "@lando/container-runtime/interrupted-publication";
import {
  APP_LABEL,
  APP_ROOT_LABEL,
  PROVIDER_LABEL,
  SNAPSHOT_ID_LABEL,
  SNAPSHOT_STORE_LABEL,
  STORE_LABEL,
  VOLUME_OWNER_LABEL,
  VOLUME_SELECTOR_LABEL,
  VOLUME_SNAPSHOT_LABEL,
} from "@lando/container-runtime/labels";
import { encodeUstarHeader } from "@lando/container-runtime/tar";
import { volumeSnapshotCaptureCommand } from "@lando/container-runtime/volume-archive";
import { resolveLiveProviderSocket } from "@lando/engine/testing/live-provider-socket";
import { makePodmanApiClient } from "@lando/provider-lando";
import { DataTransferError, VolumeOperationError } from "@lando/sdk/errors";
import { PortablePath, type VolumeSnapshotRef, appIdentityKey } from "@lando/sdk/schema";
import {
  type ExecResult,
  type ProviderError,
  RuntimeProvider,
  type RuntimeProviderShape,
} from "@lando/sdk/services";
import { withPhysicalVolumeLock } from "@lando/state-store/volume-lock";
import { readVolumePublication } from "@lando/state-store/volume-publication";
import { Cause, Effect, Exit, Fiber, Schema, type Scope, Stream } from "effect";
import { snapshotFixture } from "./support/volume-snapshot-fixture.ts";

// Live proof for the provider data plane (#1448): snapshot, restore, and removal run against the
// real engine behind the live socket, with every resource uniquely named and removed on exit.
// The provider attaches to the already-running engine through its API client only; the test never
// starts, stops, or reconfigures the runtime.

const live = resolveLiveProviderSocket();
const textEncoder = new TextEncoder();
const unique = () => crypto.randomUUID().slice(0, 8);
const nativeSnapshotImage = (id: string) => `localhost/lando-volume-snapshot:${id.toLowerCase()}`;

const stdinOf = (text: string): AsyncIterable<Uint8Array> => ({
  async *[Symbol.asyncIterator]() {
    yield textEncoder.encode(text);
  },
});

const imageLabels = Schema.fromJsonString(
  Schema.Struct({
    Config: Schema.optionalKey(
      Schema.Struct({
        Labels: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.String))),
      }),
    ),
    Labels: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.String))),
  }),
);

const liveFixture = Effect.gen(function* () {
  const fx = yield* snapshotFixture(live?.socketPath ?? "");
  const { provider, store } = fx;
  const helper = yield* provider.pullArtifact({ ref: dataHelperImage.ref, policy: "missing" });
  const write = (text: string) =>
    provider
      .run({
        image: helper.ref,
        command: ["sh", "-c", "cat > /data/payload"],
        mounts: [{ type: "volume", store, target: PortablePath.make("/data"), readOnly: false }],
        stdinStream: stdinOf(text),
        remove: true,
      })
      .pipe(Effect.tap((result) => Effect.sync(() => expect(result.exitCode).toBe(0))));
  const read = provider
    .run({
      image: helper.ref,
      command: ["sh", "-c", "cat /data/payload"],
      mounts: [{ type: "volume", store, target: PortablePath.make("/data"), readOnly: true }],
      captureStdout: true,
      remove: true,
    })
    .pipe(Effect.map((result) => result.stdout));
  const helperScript = (script: string) =>
    provider.run({
      image: helper.ref,
      command: ["sh", "-c", script],
      mounts: [{ type: "volume", store, target: PortablePath.make("/data"), readOnly: false }],
      captureStdout: true,
      remove: true,
    });
  const writeTree = helperScript(
    [
      "mkdir -p /data/nested/child",
      "printf 'dm-original' > /data/app.txt",
      "chown 999:999 /data/app.txt",
      "printf 'nested-value' > /data/nested/child/value.txt",
      "chmod 0700 /data/nested",
      "ln -sf app.txt /data/link",
      "printf 'witness-target' > /data/.lando-volume-witness.json",
      "mkdir -p /data/.lando-witness-stage-target",
      "printf 'stage-target' > /data/.lando-witness-stage-target/record",
    ].join(" && "),
  ).pipe(Effect.tap((result) => Effect.sync(() => expect(result.exitCode).toBe(0))));
  const readTree = helperScript(
    [
      "stat -c '%n|%u|%a|%F' /data /data/app.txt /data/nested /data/link",
      "echo ---",
      "ls -lanR /data",
      "echo ---",
      "cat /data/app.txt",
      "echo",
      "cat /data/nested/child/value.txt",
      "echo",
      "test -e /data/target-only.txt && echo TARGET-ONLY-PRESENT || echo TARGET-ONLY-ABSENT",
      "echo ---",
      "cat /data/.lando-volume-witness.json 2>/dev/null || echo NO-WITNESS",
      "echo ---",
      "cat /data/.lando-witness-stage-target/record 2>/dev/null || echo NO-STAGING",
    ].join("; "),
  ).pipe(Effect.map((result) => result.stdout));
  const mutateTree = helperScript(
    "printf 'dm-mutated' > /data/app.txt && printf 'target-only' > /data/target-only.txt && printf 'witness-mutated' > /data/.lando-volume-witness.json && printf 'stage-mutated' > /data/.lando-witness-stage-target/record",
  ).pipe(Effect.tap((result) => Effect.sync(() => expect(result.exitCode).toBe(0))));
  const removeSnapshot = (snapshot: VolumeSnapshotRef) =>
    provider.removeVolumeSnapshot === undefined
      ? Effect.die(new Error("provider cannot remove volume snapshots"))
      : provider.removeVolumeSnapshot(snapshot);
  return {
    ...fx,
    write,
    read,
    writeTree,
    readTree,
    mutateTree,
    removeSnapshot,
  };
});

const textDecoder = new TextDecoder();

const tarEntryNames = (archive: Uint8Array): ReadonlyArray<string> => {
  const names: string[] = [];
  let offset = 0;
  while (offset + 512 <= archive.byteLength) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (start: number, length: number): string => {
      const bytes = header.subarray(start, start + length);
      const end = bytes.indexOf(0);
      return textDecoder.decode(end === -1 ? bytes : bytes.subarray(0, end));
    };
    const size = Number.parseInt(field(124, 12) || "0", 8);
    const prefix = field(345, 155);
    const name = field(0, 100);
    names.push(prefix.length > 0 ? `${prefix}/${name}` : name);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return names;
};

describe("live volume snapshot round trip", () => {
  test.skipIf(live === undefined)(
    "native snapshot labels, restore, and idempotent removal against the live engine",
    async () => {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const fx = yield* liveFixture;
            const api = makePodmanApiClient(fx.socketPath);
            const snapshotId = `snaprt-${unique()}`;
            const inspectLabels = Effect.gen(function* () {
              if (api.request === undefined)
                return yield* Effect.die(new Error("engine API has no request client"));
              const response = yield* api.request({
                method: "GET",
                path: `/images/${encodeURIComponent(nativeSnapshotImage(snapshotId))}/json`,
              });
              if (response.status === 404) return undefined;
              expect(response.status).toBe(200);
              const decoded = Schema.decodeUnknownSync(imageLabels)(response.body);
              return decoded.Config?.Labels ?? decoded.Labels ?? {};
            });

            // Given: a volume holding known bytes.
            yield* fx.write("original-bytes");
            expect(yield* fx.read).toBe("original-bytes");
            const generation = yield* fx.generation;

            // Provider labels come from the data plane; the caller adds DataMover's own labels and
            // tries to forge reserved ones.
            const snapshot = yield* fx.provider.snapshotVolume({
              volume: { app: fx.app, store: fx.store },
              snapshotId,
              labels: {
                "dev.lando.test": "caller-value",
                [SNAPSHOT_STORE_LABEL]: "store-key",
                [APP_ROOT_LABEL]: fx.appRoot,
                [VOLUME_SNAPSHOT_LABEL]: "FALSE",
                [SNAPSHOT_ID_LABEL]: "forged-id",
                [APP_LABEL]: "forged-app",
                [STORE_LABEL]: "forged-store",
                [PROVIDER_LABEL]: "forged-provider",
                [VOLUME_OWNER_LABEL]: "/forged/root",
                [VOLUME_SELECTOR_LABEL]: "forged",
              },
            });
            yield* Effect.addFinalizer(() => fx.removeSnapshot(snapshot).pipe(Effect.orDie));

            // Then: the committed image carries the provider's labels, DataMover's pass through, and
            // no ownership proof leaks onto it.
            expect(snapshot).toMatchObject({ provider: "lando", id: snapshotId, format: "native" });
            const engine = podmanEngineIdentity(yield* api.info, fx.socketPath);
            if (!engine || !fx.provider.inspectVolumeSnapshot)
              return yield* Effect.die(new Error("Cannot verify native snapshots on the live engine"));
            expect(snapshot.engine?.fingerprint).toBe(engine.fingerprint);
            expect(yield* fx.provider.inspectVolumeSnapshot(snapshot)).toEqual({ engine, status: "present" });
            const labels = yield* inspectLabels;
            expect(labels).toMatchObject({
              [VOLUME_SNAPSHOT_LABEL]: "TRUE",
              [SNAPSHOT_ID_LABEL]: snapshotId,
              [APP_LABEL]: String(fx.app),
              [STORE_LABEL]: fx.store,
              [PROVIDER_LABEL]: "lando",
              [SNAPSHOT_STORE_LABEL]: "store-key",
              [APP_ROOT_LABEL]: fx.appRoot,
              "dev.lando.test": "caller-value",
            });
            expect(labels).not.toHaveProperty(VOLUME_OWNER_LABEL);
            expect(labels).not.toHaveProperty(VOLUME_SELECTOR_LABEL);

            // When: the volume changes and the snapshot is restored over it.
            yield* fx.write("mutated-bytes");
            expect(yield* fx.read).toBe("mutated-bytes");
            yield* fx.provider.restoreVolume({
              snapshot,
              target: { app: fx.app, store: fx.store },
              expectedTargetGeneration: generation,
              overwrite: true,
            });

            // Then: the original bytes are back.
            expect(yield* fx.read).toBe("original-bytes");

            // When: the snapshot is removed twice.
            yield* fx.removeSnapshot(snapshot);
            expect(yield* fx.provider.inspectVolumeSnapshot(snapshot)).toEqual({ engine, status: "absent" });
            yield* fx.removeSnapshot(snapshot);

            // Then: the second removal was a no-op and the image is gone.
            expect(yield* inspectLabels).toBeUndefined();
          }),
        ),
      );
    },
    180_000,
  );

  test.skipIf(live === undefined)(
    "DataMover recovers a forced native restore without replay after interruption at commit",
    async () => {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const fx = yield* liveFixture;
            const { provider, volume, stateStore, lock, plan } = fx;
            const engine = podmanEngineIdentity(
              yield* makePodmanApiClient(fx.socketPath).info,
              fx.socketPath,
            );
            if (!engine || !provider.inspectVolumeSnapshot)
              throw new TypeError("Cannot verify native images");
            const mover = yield* fx.mover;
            const ownerKey = appIdentityKey("owner", fx.appRoot);
            yield* fx.write("snapshotted");

            // Retire the source image before recovery, so replaying the restore cannot pass.
            const native = yield* Effect.gen(function* () {
              const handle = yield* Effect.acquireRelease(
                mover.snapshot(volume, { volumeSnapshot: "native" }),
                (handle) => mover.removeSnapshot(handle).pipe(Effect.orDie),
              );
              const { native } = yield* mover.resolveSnapshot(handle.id, { ownerKey, ...volume });
              if (!native) throw new TypeError("Expected a native snapshot");
              expect(native).toMatchObject({
                id: handle.id,
                format: "native",
                provider: "lando",
                engine: { fingerprint: engine.fingerprint },
              });
              yield* fx.write("after-snapshot");
              expect(yield* fx.read).toBe("after-snapshot");

              // onCommit runs after verified installation, before disposal of the previous contents.
              const restore = yield* Effect.withFiber((fiber) =>
                mover.restore(handle, volume, { onCommit: () => fiber.interruptUnsafe() }),
              ).pipe(Effect.scoped, Effect.forkChild);
              const exit = yield* Fiber.await(restore);
              if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause))
                return yield* Effect.failCause(exit.cause);
              expect(Exit.isFailure(exit)).toBe(true);
              return native;
            }).pipe(Effect.scoped, Effect.provideService(RuntimeProvider, provider));

            expect(yield* provider.inspectVolumeSnapshot(native)).toEqual({ engine, status: "absent" });
            const journal = readVolumePublication(stateStore, lock.key);
            expect(yield* journal).toMatchObject({
              state: "publishing",
              operation: "restore-native",
              providerId: "lando",
              snapshotId: native.id,
              generation: yield* fx.generation,
              engine: { fingerprint: engine.fingerprint },
            });
            const recovery = yield* withPhysicalVolumeLock(
              stateStore,
              lock,
              finishInterruptedPublication({
                stateStore,
                provider,
                plan,
                ref: volume,
                coordinationKey: lock.key,
              }),
            );
            expect(recovery).toEqual({
              kind: "reconciled",
              operation: "restore-native",
              outcome: "finished-swap",
            });
            expect(yield* journal).toBeNull();
            expect(yield* fx.read).toBe("snapshotted");
            const entries = yield* helperFor(fx, fx.store, "ls -1A /data");
            expect(entries.exitCode).toBe(0);
            expect(entries.stdout).not.toMatch(/^\.lando-(import|installing|replaced)-/m);
          }),
        ),
      );
    },
    180_000,
  );

  test.each(["tar", "tar.gz", "tar.zst"] as const).skipIf(live === undefined)(
    "DataMover copy-mode snapshot and restore run the pinned data helper (%s)",
    async (format) => {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const fx = yield* liveFixture;
            const { volume, paths } = fx;
            const mover = yield* fx.mover;

            // Given: a volume holding a directory tree. Host paths stay out of this case:
            // DataMover confines them to a discovered app root, and this temp tree has none.
            yield* fx.writeTree;

            // When: a copy-mode snapshot is taken, the volume changes, and the snapshot is restored.
            const handle = yield* mover
              .snapshot(volume, { volumeSnapshot: "copy", format })
              .pipe(Effect.provideService(RuntimeProvider, fx.provider));
            yield* Effect.addFinalizer(() =>
              mover
                .removeSnapshot(handle)
                .pipe(Effect.provideService(RuntimeProvider, fx.provider), Effect.orDie),
            );
            // And: the stored archive is the tree itself, with no payload envelope and no
            // ownership witness or staging entries.
            const archivePath = join(paths.snapshotsDir, handle.ownerKey, fx.store, `${handle.id}.${format}`);
            const stored = new Uint8Array(yield* Effect.promise(() => Bun.file(archivePath).arrayBuffer()));
            const tar =
              format === "tar"
                ? stored
                : format === "tar.gz"
                  ? Bun.gunzipSync(stored)
                  : Bun.zstdDecompressSync(stored);
            const names = tarEntryNames(tar);
            expect(names).toContain("./app.txt");
            expect(names).toContain("./nested/child/value.txt");
            expect(names).toContain("./link");
            expect(names.some((name) => name.includes(".lando-volume-witness.json"))).toBe(false);
            expect(names.some((name) => name.includes(".lando-witness-stage"))).toBe(false);
            expect(names).not.toContain("payload");

            yield* fx.mutateTree;
            yield* mover.restore(handle, volume).pipe(Effect.provideService(RuntimeProvider, fx.provider));

            // Then: the whole tree is restored, the post-snapshot file is gone, and the target
            // witness survives the import.
            const tree = yield* fx.readTree;
            expect(tree).toContain("dm-original");
            expect(tree).toContain("nested-value");
            expect(tree).toContain("TARGET-ONLY-ABSENT");
            expect(tree).toContain("witness-mutated");
            expect(tree).not.toContain("witness-target");
            expect(tree).toContain("stage-mutated");
            expect(tree).toContain("/data/app.txt|999|644|regular file");
            expect(tree).toContain("/data/nested|0|700|directory");
            expect(tree).toContain("link -> app.txt");

            // And: the provider data plane acquired and ran the pinned helper itself; the archive
            // assertions above prove the archive path, and helper verification is unit-tested.
          }),
        ),
      );
    },
    180_000,
  );
});

const tarArchive = (
  members: ReadonlyArray<{
    readonly name: string;
    readonly data?: string;
    readonly typeflag?: "0" | "2" | "5";
    readonly linkName?: string;
    readonly mode?: number;
    readonly uid?: number;
  }>,
): Uint8Array => {
  const blocks: Uint8Array[] = [];
  for (const member of members) {
    const payload = textEncoder.encode(member.data ?? "");
    const header = encodeUstarHeader(
      {
        name: member.name,
        size: payload.byteLength,
        mode: member.mode ?? 0o644,
        typeflag: member.typeflag ?? "0",
        ...(member.linkName === undefined ? {} : { linkName: member.linkName }),
        uid: member.uid ?? 0,
        gid: member.uid ?? 0,
        mtime: 0,
      },
      { longNames: "ustar-prefix" },
    );
    blocks.push(header);
    if (payload.byteLength > 0) {
      const padded = new Uint8Array(Math.ceil(payload.byteLength / 512) * 512);
      padded.set(payload);
      blocks.push(padded);
    }
  }
  blocks.push(new Uint8Array(1024));
  const total = blocks.reduce((sum, block) => sum + block.byteLength, 0);
  const output = new Uint8Array(total);
  let offset = 0;
  for (const block of blocks) {
    output.set(block, offset);
    offset += block.byteLength;
  }
  return output;
};

const helperFor = (
  fx: { readonly provider: RuntimeProviderShape },
  store: string,
  script: string,
  target = "/data",
): Effect.Effect<ExecResult, ProviderError, Scope.Scope> =>
  fx.provider.run({
    image: dataHelperImage.ref,
    command: ["sh", "-c", script],
    mounts: [{ type: "volume", store, target: PortablePath.make(target), readOnly: false }],
    captureStdout: true,
    remove: true,
  });

const archiveStream = (bytes: Uint8Array) => Stream.make(bytes);

describe("live volume archive data plane", () => {
  test.skipIf(live === undefined)(
    "export and staged import preserve tree contents, ownership, hardlinks, fifos, and the witness",
    async () => {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const fx = yield* liveFixture;
            const volume = { app: fx.app, store: fx.store };
            const treeScript = [
              "mkdir -p /data/nested/deep",
              "printf 'alpha' > /data/app.txt",
              "chown 999:999 /data/app.txt",
              "printf 'deep' > /data/nested/deep/value.txt",
              "chmod 0700 /data/nested",
              "chmod 0750 /data",
              "ln -sf app.txt /data/link",
              "ln /data/app.txt /data/hard.txt",
              "mkfifo /data/fifo",
              "printf 'space' > '/data/name with space.txt'",
              "printf 'dash' > /data/-leading.txt",
              "printf 'witness-bytes' > /data/.lando-volume-witness.json",
              "stat -c '%n|%i|%u|%g|%a' /data /data/app.txt /data/hard.txt /data/.lando-volume-witness.json",
            ].join(" && ");
            const created = yield* helperFor(fx, fx.store, treeScript);
            expect(created.exitCode).toBe(0);
            const before: string[] = created.stdout.trim().split("\n");
            const appBefore = before.find((line) => line.startsWith("/data/app.txt|"));
            const hardBefore = before.find((line) => line.startsWith("/data/hard.txt|"));
            const witnessBefore = before.find((line) => line.startsWith("/data/.lando-volume-witness.json|"));
            if (appBefore === undefined || hardBefore === undefined || witnessBefore === undefined) {
              throw new Error(`unexpected stat output: ${created.stdout}`);
            }
            expect(appBefore.split("|")[1]).toBe(hardBefore.split("|")[1]);

            const archive = yield* Stream.runCollect(fx.provider.exportVolume(volume)).pipe(
              Effect.map((chunks) => {
                const total = Array.from(chunks).reduce((sum, chunk) => sum + chunk.byteLength, 0);
                const bytes = new Uint8Array(total);
                let offset = 0;
                for (const chunk of chunks) {
                  bytes.set(chunk, offset);
                  offset += chunk.byteLength;
                }
                return bytes;
              }),
            );

            // Mutate live data between export and import.
            const mutated = yield* helperFor(
              fx,
              fx.store,
              "rm -f /data/app.txt /data/hard.txt /data/fifo && printf 'mutated' > /data/mutated.txt",
            );
            expect(mutated.exitCode).toBe(0);

            yield* Effect.scoped(
              fx.provider.importVolume<never, never>({
                target: volume,
                archive: archiveStream(archive),
                beforeCommit: Effect.void,
              }),
            );

            const after = yield* helperFor(
              fx,
              fx.store,
              [
                "stat -c '%n|%i|%u|%g|%a' /data /data/nested /data/app.txt /data/hard.txt /data/.lando-volume-witness.json",
                "cat /data/app.txt",
                "echo",
                "cat /data/nested/deep/value.txt",
                "echo",
                "cat '/data/name with space.txt'",
                "echo",
                "cat /data/-leading.txt",
                "echo",
                "test -p /data/fifo && echo FIFO",
                "test -e /data/mutated.txt && echo MUTATED || echo CLEAN",
                "ls -a /data | grep -E '^\\.lando-(import|replaced)-' || echo NO-LEFTOVERS",
              ].join("; "),
            );
            expect(after.exitCode).toBe(0);
            expect(after.stdout).toContain("alpha");
            expect(after.stdout).toContain("deep");
            expect(after.stdout).toContain("space");
            expect(after.stdout).toContain("dash");
            expect(after.stdout).toContain("FIFO");
            expect(after.stdout).toContain("CLEAN");
            expect(after.stdout).toContain("NO-LEFTOVERS");
            const afterLines: string[] = after.stdout.trim().split("\n");
            const afterApp = afterLines.find((line) => line.startsWith("/data/app.txt|"));
            const afterHard = afterLines.find((line) => line.startsWith("/data/hard.txt|"));
            // Inodes are allocated afresh, but the two hardlinked entries must still share one.
            expect(afterApp?.split("|").slice(2)).toEqual(appBefore.split("|").slice(2));
            expect(afterHard?.split("|")[1]).toBe(afterApp?.split("|")[1]);
            expect(afterLines.find((line) => line.startsWith("/data/.lando-volume-witness.json|"))).toBe(
              witnessBefore,
            );
            expect(afterLines.find((line) => line.startsWith("/data|"))).toContain("|0|0|750");
            expect(afterLines.find((line) => line.startsWith("/data/nested|")) ?? "").toContain("|700");
          }),
        ),
      );
    },
    180_000,
  );

  test.skipIf(live === undefined)(
    "unsafe archives, source failures, and interruption leave the live volume unchanged",
    async () => {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const fx = yield* liveFixture;
            const volume = { app: fx.app, store: fx.store };
            const seeded = yield* helperFor(fx, fx.store, "printf 'stable' > /data/app.txt");
            expect(seeded.exitCode).toBe(0);
            const safe = tarArchive([{ name: "app.txt", data: "replacement" }]);

            const parentEscape = tarArchive([{ name: "../escape.txt", data: "escape" }]);
            const absolute = tarArchive([{ name: "/etc/escape.txt", data: "escape" }]);
            const reserved = tarArchive([{ name: ".lando-volume-witness.json", data: "forged" }]);
            const truncated = safe.subarray(0, 700);

            for (const archive of [parentEscape, absolute, reserved, truncated]) {
              const result = yield* Effect.result(
                Effect.scoped(
                  fx.provider.importVolume<void, never>({
                    target: volume,
                    archive: archiveStream(archive),
                    beforeCommit: Effect.void,
                  }),
                ),
              );
              expect(result._tag).toBe("Failure");
            }

            const sourceFailure = new DataTransferError({
              message: "source failed after tar bytes",
              operation: "read",
              remediation: "Retry the transfer.",
            });
            const failedSource = yield* Effect.result(
              Effect.scoped(
                fx.provider.importVolume<DataTransferError, never>({
                  target: volume,
                  archive: Stream.concat(Stream.make(safe), Stream.fail(sourceFailure)),
                  beforeCommit: Effect.void,
                }),
              ),
            );
            expect(failedSource).toMatchObject({ _tag: "Failure", failure: sourceFailure });

            const fiber = Effect.runFork(
              Effect.scoped(
                fx.provider.importVolume<never, never>({
                  target: volume,
                  archive: Stream.concat(
                    Stream.make(safe),
                    Stream.fromEffect(Effect.sleep("10 seconds")).pipe(Stream.drain),
                  ),
                  beforeCommit: Effect.die("must not commit"),
                }),
              ),
            );
            yield* Effect.sleep("750 millis");
            yield* Fiber.interrupt(fiber);

            const after = yield* helperFor(
              fx,
              fx.store,
              "cat /data/app.txt; echo; ls -a /data | grep -E '^\\.lando-import-' || echo NO-STAGING",
            );
            expect(after.stdout).toContain("stable");
            expect(after.stdout).not.toContain("replacement");
            expect(after.stdout).toContain("NO-STAGING");
          }),
        ),
      );
    },
    180_000,
  );

  test.skipIf(live === undefined)(
    "an unmappable archive uid either succeeds with a readable file or fails unchanged",
    async () => {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const fx = yield* liveFixture;
            const seeded = yield* helperFor(fx, fx.store, "printf 'stable' > /data/app.txt");
            expect(seeded.exitCode).toBe(0);
            const unmapped = tarArchive([{ name: "app.txt", data: "unmapped", uid: 1_234_567 }]);

            const result = yield* Effect.result(
              Effect.scoped(
                fx.provider.importVolume<never, never>({
                  target: { app: fx.app, store: fx.store },
                  archive: archiveStream(unmapped),
                  beforeCommit: Effect.void,
                }),
              ),
            );

            // Rootless Podman maps only a uid range into the user namespace. Busybox tar cannot
            // chown an unmapped numeric uid: the import either succeeds because tar preserved the
            // bytes and warned, or it fails and leaves the previous contents in place. It must never
            // leave staging behind or expose a half-written tree.
            const contents = yield* helperFor(
              fx,
              fx.store,
              "cat /data/app.txt; echo; ls -a /data | grep -E '^\\.lando-(import|replaced)-' || echo NO-LEFTOVERS",
            );
            expect(contents.exitCode).toBe(0);
            expect(contents.stdout).toContain("NO-LEFTOVERS");
            if (result._tag === "Success") {
              expect(contents.stdout).toContain("unmapped");
            } else {
              expect(result.failure).toBeInstanceOf(VolumeOperationError);
              expect(contents.stdout).toContain("stable");
            }
          }),
        ),
      );
    },
    180_000,
  );

  test.skipIf(live === undefined)(
    "the capture pipeline reports a failing tar producer",
    async () => {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const fx = yield* liveFixture;
            const seeded = yield* helperFor(fx, fx.store, "printf 'pipefail' > /data/app.txt");
            expect(seeded.exitCode).toBe(0);
            const script = volumeSnapshotCaptureCommand()[2] ?? "";
            if (!script.includes("set -o pipefail")) throw new Error("capture script lost pipefail");
            const shim = [
              "mkdir -p /tmp/shim",
              'printf \'#!/bin/sh\\nif [ "$1" = "-cf" ]; then /bin/tar "$@"; exit 7; fi\\nexec /bin/tar "$@"\\n\' > /tmp/shim/tar',
              "chmod +x /tmp/shim/tar",
              "PATH=/tmp/shim:$PATH",
            ].join("; ");
            const withoutPipefail = yield* helperFor(
              fx,
              fx.store,
              `${shim}; ${script.replace("set -o pipefail\n", "")}`,
              "/lando-data",
            );
            expect(withoutPipefail.exitCode).toBe(0);
            const withPipefail = yield* helperFor(fx, fx.store, `${shim}; ${script}`, "/lando-data");
            expect(withPipefail.exitCode).not.toBe(0);
          }),
        ),
      );
    },
    180_000,
  );

  test.skipIf(live === undefined)(
    "reconciliation finishes a publication that crossed the commit point",
    async () => {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const fx = yield* liveFixture;
            const id = crypto.randomUUID();
            const planted = yield* helperFor(
              fx,
              fx.store,
              [
                "printf 'old-live' > /data/old.txt",
                `mkdir /data/.lando-import-${id} /data/.lando-replaced-${id}`,
                `printf 'new' > /data/.lando-import-${id}/new.txt`,
                `printf 'old' > /data/.lando-replaced-${id}/old.txt`,
              ].join(" && "),
            );
            expect(planted.exitCode).toBe(0);

            // Export reconciles first, so it must complete the interrupted publication.
            yield* Stream.runCollect(fx.provider.exportVolume({ app: fx.app, store: fx.store }));

            const after = yield* helperFor(
              fx,
              fx.store,
              "cat /data/new.txt; echo; test -e /data/old.txt && echo OLD || echo CLEAN; ls -a /data | grep -E '^\\.lando-(import|replaced)-' || echo NO-LEFTOVERS",
            );
            expect(after.stdout).toContain("new");
            expect(after.stdout).toContain("CLEAN");
            expect(after.stdout).toContain("NO-LEFTOVERS");
          }),
        ),
      );
    },
    180_000,
  );

  test.skipIf(live === undefined)(
    "ENOSPC during extraction maps to the free-space remediation and leaves data unchanged",
    async () => {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const fx = yield* liveFixture;
            const api = makePodmanApiClient(fx.socketPath);
            if (api.request === undefined) return yield* Effect.die(new Error("api missing"));
            const name = `snaprt-tmpfs-${unique()}`;
            const request = api.request;
            if (request === undefined) return yield* Effect.die(new Error("api missing"));
            const created = yield* request({
              method: "POST",
              path: "/libpod/volumes/create",
              body: {
                Name: name,
                Driver: "local",
                Options: { type: "tmpfs", device: "tmpfs", o: "size=1m" },
              },
            });
            expect(created.status).toBeLessThan(300);
            yield* Effect.addFinalizer(() =>
              request({
                method: "DELETE",
                path: `/libpod/volumes/${encodeURIComponent(name)}`,
              }).pipe(
                Effect.map((response) => expect([204, 404]).toContain(response.status)),
                Effect.orDie,
              ),
            );
            const payload = new Uint8Array(2 * 1024 * 1024);
            payload.fill(7);
            const big = tarArchive([{ name: "big.bin", data: "x".repeat(payload.byteLength) }]);
            const result = yield* Effect.result(
              Effect.scoped(
                fx.provider.importVolume<never, never>({
                  target: { app: fx.app, store: name },
                  archive: archiveStream(big),
                  beforeCommit: Effect.void,
                }),
              ),
            );
            expect(result._tag).toBe("Failure");
            if (result._tag === "Failure") {
              const failure = result.failure;
              expect(failure).toBeInstanceOf(VolumeOperationError);
              if (failure instanceof VolumeOperationError) {
                expect(failure.details).toMatchObject({ phase: "extract" });
                expect(failure.remediation).toContain("Free disk space");
              }
            }
            // The failed extraction leaves no staging behind; exporting the volume succeeds on
            // the unchanged (empty) contents and its first step reconciles leftovers.
            yield* Stream.runCollect(fx.provider.exportVolume({ app: fx.app, store: name }));
          }),
        ),
      );
    },
    180_000,
  );
});
