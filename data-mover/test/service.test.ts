import { describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { providerImages } from "@lando/container-runtime/provider-images";
import { __testOnlyEncodeTarOctal, __testOnlyUnarchivePayloadWithCap } from "@lando/data-mover/service";
import { makeTestDataMover } from "@lando/data-mover/testing";
import * as BunProcessRunner from "@lando/engine/services/process-runner";
import { makeLandoPaths } from "@lando/paths";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import {
  ArchiveFormatError,
  DataChecksumMismatchError,
  DataEndpointUnsupportedError,
  DataSourceOutsideRootError,
  DataTargetExistsError,
  DataTransferError,
  ProviderUnavailableError,
  SnapshotNotFoundError,
  SnapshotOwnershipError,
  StateStoreError,
  VolumeOperationError,
} from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  PortablePath,
  type ProviderCapabilities,
  ProviderId,
  ServiceName,
  type VolumeIdentity,
  appIdentityKey,
  snapshotHandle,
} from "@lando/sdk/schema";
import {
  DataMover,
  type EventFor,
  EventService,
  type EventWaitOptions,
  type ExecChunk,
  type LandoEvent,
  PathsService,
  RuntimeProvider,
  StateStore,
} from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProvider } from "@lando/sdk/test";
import { collectVerifiedStream } from "@lando/sdk/verified-stream";
import * as StateStoreLayer from "@lando/state-store/service";
import { volumeInitialization } from "@lando/state-store/volume-initialization";
import {
  Cause,
  Context,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Option,
  Queue,
  Schema,
  type Scope,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";
import { decodeArchiveStream, encodeArchiveStream } from "../src/archive-stream.ts";
import * as BunDataMover from "./support.ts";
import { fixtureOwnerKey, fixtureVolume, writeFixtureVolume } from "./support.ts";
import { concatBytes, importedArchive, parseTarArchive, tarArchive } from "./tar-fixture.ts";

const stateStoreLayer = StateStoreLayer.layer.pipe(Layer.provide(BunProcessRunner.layer));

const app = AppId.make("data-app");
const service = ServiceName.make("web");
const servicePath = PortablePath.make("/data/payload");
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const bytes = (value: string): Uint8Array => encoder.encode(value);
const text = (value: Uint8Array): string => decoder.decode(value);
const absolute = (path: string) => Schema.decodeUnknownSync(AbsolutePath)(path);
const portable = (path: string) => Schema.decodeUnknownSync(PortablePath)(path);
const sha256 = (payload: string | Uint8Array): string => createHash("sha256").update(payload).digest("hex");

const minimalEmptyTar = (): Uint8Array => {
  const header = new Uint8Array(512);
  const write = (offset: number, value: string, length: number) => {
    header.set(encoder.encode(value.slice(0, length)), offset);
  };
  write(0, "empty", 100);
  write(100, "0000644\0", 8);
  write(108, "0000000\0", 8);
  write(116, "0000000\0", 8);
  write(124, "00000000000\0", 12);
  write(136, "00000000000\0", 12);
  header.fill(0x20, 148, 156);
  write(156, "0", 1);
  write(257, "ustar\0", 6);
  write(263, "00", 2);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  write(148, `${checksum.toString(8).padStart(6, "0")}\0 `, 8);
  return header;
};

const invalidSizeTar = (): Uint8Array => {
  const archive = minimalEmptyTar();
  archive.set(encoder.encode("not-octal\0\0\0"), 124);
  return archive;
};

const testTar = (payload: Uint8Array): Uint8Array => {
  const header = new Uint8Array(512);
  const write = (offset: number, value: string, length: number) => {
    header.set(encoder.encode(value.slice(0, length)), offset);
  };
  write(0, "payload", 100);
  write(100, `${__testOnlyEncodeTarOctal(0o644, 8)}\0`, 8);
  write(108, `${__testOnlyEncodeTarOctal(0, 8)}\0`, 8);
  write(116, `${__testOnlyEncodeTarOctal(0, 8)}\0`, 8);
  write(124, `${__testOnlyEncodeTarOctal(payload.byteLength, 12)}\0`, 12);
  write(136, `${__testOnlyEncodeTarOctal(0, 12)}\0`, 12);
  header.fill(0x20, 148, 156);
  write(156, "0", 1);
  write(257, "ustar", 6);
  write(263, "00", 2);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  write(148, `${__testOnlyEncodeTarOctal(checksum, 7)}\0 `, 8);

  const paddedSize = Math.ceil(payload.byteLength / 512) * 512;
  const archive = new Uint8Array(512 + paddedSize + 1024);
  archive.set(header, 0);
  archive.set(payload, 512);
  return archive;
};

const treeFixture = (value: string | Uint8Array): Uint8Array =>
  tarArchive([{ name: "./payload", data: value }]);

const payloadFromTree = (archive: Uint8Array): string => {
  const member = parseTarArchive(archive).find((entry) => entry.name === "./payload");
  return new TextDecoder().decode(member?.data ?? new Uint8Array());
};

const compressedTarFixture = async (
  payload: Uint8Array,
  format: "tar.gz" | "tar.zst",
): Promise<{ readonly archive: Uint8Array; readonly compressed: Uint8Array }> => {
  const archive = testTar(payload);
  const chunks = Array.from(
    await Effect.runPromise(
      encodeArchiveStream({
        body: Stream.make(payload),
        sizeBytes: payload.byteLength,
        format,
        path: "fixture",
      }).pipe(Stream.runCollect),
    ),
  );
  const compressed = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    compressed.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { archive, compressed };
};

const dataPlaneCapabilities = (overrides: Partial<ProviderCapabilities> = {}): ProviderCapabilities => ({
  ...TestRuntimeProvider.capabilities,
  volumeSnapshot: "none",
  ...overrides,
});

const pinnedHelper = providerImages.images.dataHelper;

const verifyingPullArtifact: Context.Service.Shape<typeof RuntimeProvider>["pullArtifact"] = (spec) =>
  Effect.succeed({ providerId: ProviderId.make("test"), ref: spec.ref, digest: pinnedHelper.digest });

const providerLayer = (
  overrides: Partial<Context.Service.Shape<typeof RuntimeProvider>> = {},
  paths = makeLandoPaths(),
) =>
  Layer.mergeAll(
    stateStoreLayer,
    Layer.succeed(PathsService, PathsService.of(paths)),
    Layer.succeed(
      RuntimeProvider,
      RuntimeProvider.of({
        ...TestRuntimeProvider,
        listVolumes: (filter) =>
          Effect.succeed([fixtureVolume({ app: filter.app ?? app, store: filter.store ?? "data" })]),
        pullArtifact: verifyingPullArtifact,
        ...overrides,
        capabilities: overrides.capabilities ?? dataPlaneCapabilities(),
      }),
    ),
  );

const captureEvents = () => {
  const captured: LandoEvent[] = [];
  const serviceLayer = Layer.succeed(
    EventService,
    EventService.of({
      publish: (event) =>
        Effect.sync(() => {
          captured.push(event);
        }),
      subscribe: () => Stream.empty,
      subscribeQueue: Queue.unbounded<LandoEvent>(),
      waitFor: <Name extends string>(name: Name, options?: EventWaitOptions<Name>) =>
        Effect.sync(() => {
          const found = captured.find(
            (event): event is EventFor<Name> =>
              event.eventName === name && (options?.filter?.(event as EventFor<Name>) ?? true),
          );
          if (found === undefined) throw new Error(`missing event ${name}`);
          return found;
        }),
      subscribeWithHistory: () => Effect.never,
      waitForAny: () => Effect.never,
      query: <Name extends string>(name: Name, filter?: (event: EventFor<Name>) => boolean) =>
        Effect.sync(() =>
          captured.filter(
            (event): event is EventFor<Name> =>
              event.eventName === name && (filter?.(event as EventFor<Name>) ?? true),
          ),
        ),
    }),
  );
  return { layer: serviceLayer, events: () => [...captured] };
};

const redactionLayer = Layer.effect(
  RedactionService,
  Effect.gen(function* () {
    const service = makeRedactionService();
    yield* service.registerValues(["secret-token"]);
    return service;
  }),
);

const withTempDir = async <A>(fn: (dir: string) => Promise<A>): Promise<A> => {
  const dir = await mkdtemp(resolve(process.cwd(), ".tmp-data-mover-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

// Containment prefers the cwd's app; run outside any app so only the fixture Landofile counts.
const withCwdOutsideApp = async <A>(fn: () => Promise<A>): Promise<A> => {
  const cwd = spyOn(process, "cwd").mockReturnValue(tmpdir());
  try {
    return await fn();
  } finally {
    cwd.mockRestore();
  }
};

const runDataMover = <A, E>(effect: Effect.Effect<A, E, DataMover | Scope.Scope>) =>
  Effect.runPromise(
    Effect.scoped(effect).pipe(
      Effect.provide(
        BunDataMover.layer.pipe(
          Layer.provide(Layer.mergeAll(providerLayer(), captureEvents().layer, redactionLayer)),
        ),
      ),
    ),
  );

describe("BunDataMover.layer", () => {
  test("preserves provider remediation and cause when wrapping a provider failure", async () => {
    const original = new ProviderUnavailableError({
      providerId: "test",
      operation: "copyFromService",
      message: "Provider copy unavailable",
      remediation: "Start the selected provider and retry the copy.",
    });
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        Effect.gen(function* () {
          const mover = yield* DataMover;
          yield* mover.read({ _tag: "servicePath", app, service, path: servicePath }).pipe(Stream.runDrain);
        }),
      ).pipe(
        Effect.provide(BunDataMover.layer),
        Effect.provide(
          providerLayer({
            capabilities: dataPlaneCapabilities({ serviceFileCopy: "native" }),
            copyFromService: () => Stream.fail(original),
          }),
        ),
        Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
      ),
    );
    if (exit._tag !== "Failure") throw new Error("Expected transfer failure");
    const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
    expect(error).toBeInstanceOf(DataTransferError);
    if (!(error instanceof DataTransferError)) throw new Error("Expected data transfer error");
    expect(error.remediation).toBe(original.remediation);
    expect(error.cause).toBe(original);
  });

  test("dispatches native service file copies and reports accelerated", async () => {
    await withTempDir(async (dir) => {
      const source = join(dir, "payload.txt");
      const target = join(dir, "roundtrip.txt");
      await writeFile(source, "native-payload");

      const mover = Effect.gen(function* () {
        const dataMover = yield* DataMover;
        const copyIn = yield* dataMover.transfer({
          from: { _tag: "hostPath", path: absolute(source) },
          to: { _tag: "servicePath", app, service, path: servicePath },
          overwrite: true,
        });
        const copyOut = yield* dataMover.transfer({
          from: { _tag: "servicePath", app, service, path: servicePath },
          to: { _tag: "hostPath", path: absolute(target) },
          overwrite: true,
        });
        return { copyIn, copyOut };
      });

      const result = await Effect.runPromise(
        Effect.scoped(mover).pipe(
          Effect.provide(BunDataMover.layer),
          Effect.provide(
            providerLayer({ capabilities: dataPlaneCapabilities({ serviceFileCopy: "native" }) }),
          ),
          Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
        ),
      );

      expect(result.copyIn.accelerated).toBe(true);
      expect(result.copyOut.accelerated).toBe(true);
      expect(await readFile(target, "utf8")).toBe("native-payload");
    });
  });

  test("falls back through ephemeral run for volume archive export/import", async () => {
    await withTempDir(async (dir) => {
      const archive = join(dir, "volume.tar");
      const seed = join(dir, "seed.tar");
      const restored = join(dir, "restored.tar");
      const treeTar = tarArchive([
        { name: "./", typeflag: "5" },
        { name: "./database/", typeflag: "5" },
        { name: "./database/app.sql", data: "volume-payload" },
        { name: "./database/nested/", typeflag: "5" },
        { name: "./database/nested/value.txt", data: "nested-payload" },
      ]);
      await writeFile(seed, treeTar);

      const result = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const dataMover = yield* DataMover;
            const importResult = yield* dataMover.transfer({
              from: { _tag: "hostPath", path: absolute(seed) },
              to: { _tag: "volume", app, store: "data" },
              overwrite: true,
            });
            const exportResult = yield* dataMover.transfer({
              from: { _tag: "volume", app, store: "data" },
              to: { _tag: "hostArchive", path: absolute(archive), format: "tar" },
              overwrite: true,
            });
            yield* dataMover.transfer({
              from: { _tag: "hostArchive", path: absolute(archive), format: "tar" },
              to: { _tag: "volume", app, store: "restored" },
            });
            yield* dataMover.transfer({
              from: { _tag: "volume", app, store: "restored" },
              to: { _tag: "hostPath", path: absolute(restored) },
              overwrite: true,
            });
            return { importResult, exportResult };
          }),
        ).pipe(
          Effect.provide(BunDataMover.layer),
          Effect.provide(
            providerLayer({
              listVolumes: ({ store }) =>
                Effect.succeed([{ ref: { app, store: store === "restored" ? "other-store" : "data" } }]),
            }),
          ),
          Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
        ),
      );

      expect(result.importResult.accelerated).toBe(false);
      expect(result.exportResult.accelerated).toBe(false);
      const exportedArchive = parseTarArchive(await readFile(archive));
      expect(exportedArchive.map((member) => member.name)).toEqual(["payload"]);
      expect(Array.from(exportedArchive[0]?.data ?? [])).toEqual(Array.from(treeTar));
      const exportedTree = parseTarArchive(await readFile(restored));
      expect(exportedTree.map((member) => member.name)).toEqual([
        "./",
        "./database/",
        "./database/app.sql",
        "./database/nested/",
        "./database/nested/value.txt",
      ]);
      expect(new TextDecoder().decode(exportedTree[2]?.data)).toBe("volume-payload");
      expect(result.importResult.digest).toBe(sha256(treeTar));
      expect(result.exportResult.digest).toBe(sha256(treeTar));
    });
  });

  test("host archive writes verify and report the payload digest", async () => {
    await withTempDir(async (dir) => {
      const source = join(dir, "payload.txt");
      const archive = join(dir, "payload.tar");
      await writeFile(source, "archive-payload");

      const result = await runDataMover(
        Effect.gen(function* () {
          const dataMover = yield* DataMover;
          return yield* dataMover.transfer({
            from: { _tag: "hostPath", path: absolute(source) },
            to: { _tag: "hostArchive", path: absolute(archive), format: "tar" },
            expectedDigest: sha256("archive-payload"),
            overwrite: true,
          });
        }),
      );

      expect(result.digest).toBe(sha256("archive-payload"));
      expect(result.sizeBytes).toBe(bytes("archive-payload").byteLength);
      expect(await readFile(archive, "utf8")).not.toBe("archive-payload");
    });
  });

  test("rejects tar payload sizes that do not fit the portable header", () => {
    const maxPortableTarSize = 0o77777777777;
    expect(__testOnlyEncodeTarOctal(maxPortableTarSize, 12)).toBe("77777777777");
    expect(() => __testOnlyEncodeTarOctal(maxPortableTarSize + 1, 12)).toThrow(ArchiveFormatError);
  });

  test("rejects tar.gz archives whose decompressed size exceeds the configured cap", async () => {
    // Given: a gzip archive that expands past a tiny injected cap.
    const capBytes = 4096;
    const { compressed } = await compressedTarFixture(new Uint8Array(capBytes + 1), "tar.gz");

    // When: host-side unarchive attempts to decompress the archive.
    const exit = await Effect.runPromiseExit(
      __testOnlyUnarchivePayloadWithCap({
        payload: compressed,
        format: "tar.gz",
        path: "payload.tar.gz",
        maxDecompressedBytes: capBytes,
      }),
    );

    // Then: decompression fails before collecting an unbounded buffer.
    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
      expect(error).toBeInstanceOf(ArchiveFormatError);
      expect(error).toMatchObject({ format: "tar.gz", archivePath: "payload.tar.gz" });
      expect(error.message).toContain("decompressed size exceeded");
      expect(error.message).toContain(String(capBytes));
      expect(error.message).toContain("tar.gz");
      expect(error.remediation).toContain("smaller archive");
    }
  });

  test("rejects tar.zst archives whose decompressed size exceeds the configured cap", async () => {
    // Given: a zstd archive that expands past a tiny injected cap.
    const capBytes = 4096;
    const { compressed } = await compressedTarFixture(new Uint8Array(capBytes + 1), "tar.zst");

    // When: host-side unarchive attempts to decompress the archive.
    const exit = await Effect.runPromiseExit(
      __testOnlyUnarchivePayloadWithCap({
        payload: compressed,
        format: "tar.zst",
        path: "payload.tar.zst",
        maxDecompressedBytes: capBytes,
      }),
    );

    // Then: decompression fails before collecting an unbounded buffer.
    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
      expect(error).toBeInstanceOf(ArchiveFormatError);
      expect(error).toMatchObject({ format: "tar.zst", archivePath: "payload.tar.zst" });
      expect(error.message).toContain("decompressed size exceeded");
      expect(error.message).toContain(String(capBytes));
      expect(error.message).toContain("tar.zst");
      expect(error.remediation).toContain("smaller archive");
    }
  });

  test("round-trips tar.gz archives whose decompressed size stays under the configured cap", async () => {
    // Given: a gzip archive whose decompressed tar bytes are just under the cap.
    const payload = bytes("under-cap-payload");
    const { archive, compressed } = await compressedTarFixture(payload, "tar.gz");

    // When: host-side unarchive runs with a cap one byte larger than the tar archive.
    const result = await Effect.runPromise(
      __testOnlyUnarchivePayloadWithCap({
        payload: compressed,
        format: "tar.gz",
        path: "payload.tar.gz",
        maxDecompressedBytes: archive.byteLength + 1,
      }),
    );

    // Then: the payload is byte-identical to the original input.
    expect(Array.from(result)).toEqual(Array.from(payload));
  });

  test("unreachable volume inventory prevents staging and mutation before import", async () => {
    await withTempDir(async (dir) => {
      const seed = join(dir, "seed.txt");
      const paths = makeLandoPaths({ userCacheRoot: join(dir, "cache") });
      const mutations: string[] = [];
      await writeFile(seed, "unlisted-volume-payload");

      const result = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const dataMover = yield* DataMover;
            yield* dataMover.transfer({
              from: { _tag: "hostPath", path: absolute(seed) },
              to: { _tag: "volume", app, store: "unlisted" },
            });
          }),
        ).pipe(
          Effect.provide(BunDataMover.layer),
          Effect.provide(
            providerLayer(
              {
                runStream: () => {
                  mutations.push("runStream");
                  return Stream.make({ exitCode: 0 });
                },
                copyToService: () =>
                  Effect.sync(() => {
                    mutations.push("copyToService");
                  }),
                copyFromService: () => {
                  mutations.push("copyFromService");
                  return Stream.empty;
                },
                listVolumes: () =>
                  Effect.fail(
                    new ProviderUnavailableError({
                      providerId: "test",
                      operation: "listVolumes",
                      message: "volume listing unavailable",
                      remediation:
                        "Install or start the `test` provider and confirm it can perform `listVolumes`.",
                    }),
                  ),
              },
              paths,
            ),
          ),
          Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
          Effect.result,
        ),
      );

      expect(result).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "DataTransferError",
          operation: "listVolumes",
          cause: { _tag: "ProviderUnavailableError", operation: "listVolumes" },
          remediation: "Install or start the `test` provider and confirm it can perform `listVolumes`.",
        },
      });
      expect(mutations).toEqual([]);
      await expect(lstat(paths.transferStagingDir)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  test("round-trips tar.zst host archives with native compression streams", async () => {
    await withTempDir(async (dir) => {
      const source = join(dir, "payload.txt");
      const archive = join(dir, "payload.tar.zst");
      const target = join(dir, "roundtrip.txt");
      await writeFile(source, "zstd-payload");

      await runDataMover(
        Effect.gen(function* () {
          const dataMover = yield* DataMover;
          yield* dataMover.transfer({
            from: { _tag: "hostPath", path: absolute(source) },
            to: { _tag: "hostArchive", path: absolute(archive), format: "tar.zst" },
            overwrite: true,
          });
          yield* dataMover.transfer({
            from: { _tag: "hostArchive", path: absolute(archive), format: "tar.zst" },
            to: { _tag: "hostPath", path: absolute(target) },
            overwrite: true,
          });
        }),
      );

      expect(await readFile(target, "utf8")).toBe("zstd-payload");
    });
  });

  test("imports a 512-byte valid tar archive with an empty payload", async () => {
    await withTempDir(async (dir) => {
      const archive = join(dir, "empty.tar");
      const target = join(dir, "empty.txt");
      await writeFile(archive, minimalEmptyTar());

      await runDataMover(
        Effect.gen(function* () {
          const dataMover = yield* DataMover;
          yield* dataMover.transfer({
            from: { _tag: "hostArchive", path: absolute(archive), format: "tar" },
            to: { _tag: "hostPath", path: absolute(target) },
            overwrite: true,
          });
        }),
      );

      expect(await readFile(target, "utf8")).toBe("");
    });
  });

  test("rejects tar archives with invalid payload size fields", async () => {
    await withTempDir(async (dir) => {
      const archive = join(dir, "invalid-size.tar");
      const target = join(dir, "target.txt");
      await writeFile(archive, invalidSizeTar());
      await writeFile(target, "old");

      const exit = await Effect.runPromiseExit(
        Effect.scoped(
          Effect.gen(function* () {
            const dataMover = yield* DataMover;
            yield* dataMover.transfer({
              from: { _tag: "hostArchive", path: absolute(archive), format: "tar" },
              to: { _tag: "hostPath", path: absolute(target) },
              overwrite: true,
            });
          }),
        ).pipe(
          Effect.provide(BunDataMover.layer),
          Effect.provide(providerLayer()),
          Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
        ),
      );

      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure") {
        expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toBeInstanceOf(ArchiveFormatError);
      }
      expect(await readFile(target, "utf8")).toBe("old");
    });
  });

  test("writes host targets under missing nested app-root directories", async () => {
    await withTempDir(async (dir) => {
      const source = join(dir, "source.txt");
      const target = join(dir, "missing", "nested", "target.txt");
      await writeFile(source, "nested-target-payload");

      await runDataMover(
        Effect.gen(function* () {
          const dataMover = yield* DataMover;
          yield* dataMover.transfer({
            from: { _tag: "hostPath", path: absolute(source) },
            to: { _tag: "hostPath", path: absolute(target) },
            overwrite: true,
          });
        }),
      );

      expect(await readFile(target, "utf8")).toBe("nested-target-payload");
    });
  });

  test("dispatches serviceCmd through exec APIs while preserving env off argv", async () => {
    await withTempDir(async (dir) => {
      const source = join(dir, "source.txt");
      const target = join(dir, "target.txt");
      await writeFile(source, "service-input");
      let observedEnv: Readonly<Record<string, string>> | undefined;
      let observedCommand: ReadonlyArray<string> | undefined;
      let observedStdin = "";
      let observedStdinMode: "inherit" | "ignore" | undefined;

      const execStreamChunks: ExecChunk[] = [
        { kind: "stdout", chunk: bytes("service-output") },
        { exitCode: 0 },
      ];

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const dataMover = yield* DataMover;
            yield* dataMover.transfer({
              from: { _tag: "hostPath", path: absolute(source) },
              to: {
                _tag: "serviceCmd",
                app,
                service,
                command: ["import-db"],
                env: { DB_PASSWORD: "secret-token" },
              },
              overwrite: true,
            });
            yield* dataMover.transfer({
              from: {
                _tag: "serviceCmd",
                app,
                service,
                command: ["export-db"],
                env: { DB_PASSWORD: "secret-token" },
              },
              to: { _tag: "hostPath", path: absolute(target) },
              overwrite: true,
            });
          }),
        ).pipe(
          Effect.provide(BunDataMover.layer),
          Effect.provide(
            providerLayer({
              exec: () => Effect.die("buffered exec must not be used"),
              execStream: (_target, command) => {
                observedEnv = command.env;
                observedCommand = command.command;
                if (command.stdinStream === undefined) return Stream.fromIterable(execStreamChunks);
                return Stream.fromEffect(
                  Effect.promise(async () => {
                    observedStdinMode = command.stdin;
                    for await (const chunk of command.stdinStream ?? []) observedStdin += text(chunk);
                    return { exitCode: 0 };
                  }),
                );
              },
            }),
          ),
          Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
        ),
      );

      expect(observedEnv).toEqual({ DB_PASSWORD: "secret-token" });
      expect(observedCommand).toEqual(["export-db"]);
      expect(observedCommand?.join(" ")).not.toContain("secret-token");
      expect(observedStdinMode).toBeUndefined();
      expect(observedStdin).toBe("service-input");
      expect(await readFile(target, "utf8")).toBe("service-output");
    });
  });

  test("transfers binary serviceCmd payload bytes unchanged into a serviceCmd target", async () => {
    await withTempDir(async (_dir) => {
      // Given: a dump command streams bytes and a restore command consumes stdin.
      let dumpCommand: ReadonlyArray<string> | undefined;
      let restoreCommand: ReadonlyArray<string> | undefined;
      const restoreChunks: Uint8Array[] = [];
      const payload = new Uint8Array([0, 255, 195, 169, 0, ...bytes("secret-token password=payload\né界")]);
      const dumpChunks: ExecChunk[] = [
        ...Array.from(payload, (byte): ExecChunk => ({ kind: "stdout", chunk: new Uint8Array([byte]) })),
        { exitCode: 0 },
      ];

      // When: DataMover pipes serviceCmd -> serviceCmd.
      const transfer = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const dataMover = yield* DataMover;
            return yield* dataMover.transfer({
              from: { _tag: "serviceCmd", app, service, command: ["export-db"] },
              to: { _tag: "serviceCmd", app, service, command: ["import-db"] },
              overwrite: true,
            });
          }),
        ).pipe(
          Effect.provide(BunDataMover.layer),
          Effect.provide(
            providerLayer({
              exec: () => Effect.die("buffered exec must not be used"),
              execStream: (_target, command) => {
                if (command.stdinStream === undefined) {
                  dumpCommand = command.command;
                  return Stream.fromIterable(dumpChunks);
                }
                return Stream.fromEffect(
                  Effect.promise(async () => {
                    restoreCommand = command.command;
                    for await (const chunk of command.stdinStream ?? []) restoreChunks.push(chunk);
                    return { exitCode: 0 };
                  }),
                );
              },
            }),
          ),
          Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
        ),
      );

      // Then: dump streamed and restore received the same payload off argv.
      expect(dumpCommand).toEqual(["export-db"]);
      expect(restoreCommand).toEqual(["import-db"]);
      expect(new Uint8Array(Buffer.concat(restoreChunks))).toEqual(payload);
      expect(transfer.digest).toBe(sha256(payload));
      expect(transfer.sizeBytes).toBe(payload.byteLength);
    });
  });

  test("streams large host files to service commands in bounded chunks", async () => {
    await withTempDir(async (dir) => {
      const source = join(dir, "large.sql");
      const payload = new Uint8Array(5 * 1024 * 1024);
      payload.fill(97);
      await writeFile(source, payload);
      const chunkSizes: number[] = [];

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const dataMover = yield* DataMover;
            yield* dataMover.transfer({
              from: { _tag: "hostPath", path: absolute(source) },
              to: { _tag: "serviceCmd", app, service, command: ["import-db"] },
              overwrite: true,
            });
          }),
        ).pipe(
          Effect.provide(BunDataMover.layer),
          Effect.provide(
            providerLayer({
              execStream: (_target, command) =>
                Stream.fromEffect(
                  Effect.promise(async () => {
                    for await (const chunk of command.stdinStream ?? []) chunkSizes.push(chunk.byteLength);
                    return { exitCode: 0 };
                  }),
                ),
            }),
          ),
          Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
        ),
      );

      expect(chunkSizes.length).toBeGreaterThan(1);
      expect(Math.max(...chunkSizes)).toBeLessThanOrEqual(1024 * 1024);
      expect(chunkSizes.reduce((total, size) => total + size, 0)).toBe(payload.byteLength);
    });
  });

  test("streams large host files to volume helpers in bounded chunks", async () => {
    await withTempDir(async (dir) => {
      // Given: a host payload larger than the runtime file-stream chunk size.
      const source = join(dir, "large-volume.sql");
      const payload = new Uint8Array(5 * 1024 * 1024);
      payload.fill(98);
      const archive = treeFixture(payload);
      await writeFile(source, archive);
      const chunkSizes: number[] = [];

      // When: the payload is imported through the generic volume helper.
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const dataMover = yield* DataMover;
            yield* dataMover.transfer({
              from: { _tag: "hostPath", path: absolute(source) },
              to: { _tag: "volume", app, store: "bounded-volume" },
              overwrite: true,
            });
          }),
        ).pipe(
          Effect.provide(BunDataMover.layer),
          Effect.provide(
            providerLayer({
              importVolume: (spec) =>
                Effect.gen(function* () {
                  yield* Stream.runForEach(importedArchive(spec), (chunk) =>
                    Effect.sync(() => {
                      chunkSizes.push(chunk.byteLength);
                    }),
                  );
                  yield* spec.beforeCommit;
                }),
            }),
          ),
          Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
        ),
      );

      // Then: backpressure reaches the helper as bounded file-stream chunks.
      expect(chunkSizes.length).toBeGreaterThan(1);
      expect(Math.max(...chunkSizes)).toBeLessThanOrEqual(1024 * 1024);
      expect(chunkSizes.reduce((total, size) => total + size, 0)).toBe(archive.byteLength);
    });
  });

  test("removes a staged volume payload when the helper is interrupted", async () => {
    await withTempDir(async (dir) => {
      // Given: a verified payload staged under transferStagingDir, not scratchDir.
      const source = join(dir, "interrupt-volume.sql");
      const scratchDir = join(dir, "scratch");
      const transferStagingDir = join(dir, "transfer-staging");
      await mkdir(scratchDir, { recursive: true });
      await writeFile(source, treeFixture("interrupt-volume-payload"));
      const helperStarted = await Effect.runPromise(Deferred.make<void>());
      const paths = PathsService.of({ ...makeLandoPaths(), scratchDir, transferStagingDir });
      const transfer = Effect.scoped(
        Effect.gen(function* () {
          const dataMover = yield* DataMover;
          yield* dataMover.transfer({
            from: { _tag: "hostPath", path: absolute(source) },
            to: { _tag: "volume", app, store: "interrupt-volume" },
            overwrite: true,
          });
        }),
      ).pipe(
        Effect.provide(BunDataMover.layer),
        Effect.provide(
          Layer.mergeAll(
            stateStoreLayer,
            Layer.succeed(PathsService, paths),
            Layer.succeed(
              RuntimeProvider,
              RuntimeProvider.of({
                ...TestRuntimeProvider,
                pullArtifact: verifyingPullArtifact,
                importVolume: () =>
                  Effect.gen(function* () {
                    yield* Deferred.succeed(helperStarted, undefined);
                    yield* Effect.never;
                  }),
              }),
            ),
            captureEvents().layer,
            redactionLayer,
          ),
        ),
      );

      // When: the transfer is interrupted after the provider started the import.
      const fiber = Effect.runFork(transfer);
      await Effect.runPromise(Deferred.await(helperStarted));
      expect(await readdir(scratchDir)).toEqual([]);
      await Effect.runPromise(Fiber.interrupt(fiber));

      // Then: nothing was staged on the host and the scratch tree stays clean.
      expect(await readdir(transferStagingDir).catch(() => [])).toEqual([]);
    });
  });

  test("verifies target payload digests before mutating provider targets", async () => {
    await withTempDir(async (dir) => {
      const source = join(dir, "source.txt");
      await writeFile(source, "digest-guard");

      let copyToServiceCalls = 0;
      let runCalls = 0;
      let importArtifactCalls = 0;
      let execCalls = 0;

      const exits = await Promise.all([
        Effect.runPromiseExit(
          Effect.scoped(
            Effect.gen(function* () {
              const dataMover = yield* DataMover;
              yield* dataMover.transfer({
                from: { _tag: "hostPath", path: absolute(source) },
                to: { _tag: "servicePath", app, service, path: servicePath },
                expectedDigest: "not-the-right-digest",
                overwrite: true,
              });
            }),
          ).pipe(
            Effect.provide(BunDataMover.layer),
            Effect.provide(
              providerLayer({
                capabilities: dataPlaneCapabilities({ serviceFileCopy: "native" }),
                copyToService: () =>
                  Effect.sync(() => {
                    copyToServiceCalls += 1;
                  }),
              }),
            ),
            Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
          ),
        ),
        Effect.runPromiseExit(
          Effect.scoped(
            Effect.gen(function* () {
              const dataMover = yield* DataMover;
              yield* dataMover.transfer({
                from: { _tag: "hostPath", path: absolute(source) },
                to: { _tag: "volume", app, store: "digest-guard" },
                expectedDigest: "not-the-right-digest",
                overwrite: true,
              });
            }),
          ).pipe(
            Effect.provide(BunDataMover.layer),
            Effect.provide(
              providerLayer({
                runStream: (spec) =>
                  Stream.unwrap(
                    Effect.sync(() => {
                      runCalls += 1;
                      return TestRuntimeProvider.runStream(spec);
                    }),
                  ),
              }),
            ),
            Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
          ),
        ),
        Effect.runPromiseExit(
          Effect.scoped(
            Effect.gen(function* () {
              const dataMover = yield* DataMover;
              yield* dataMover.transfer({
                from: { _tag: "hostPath", path: absolute(source) },
                to: { _tag: "artifact", ref: "digest-guard" },
                expectedDigest: "not-the-right-digest",
                overwrite: true,
              });
            }),
          ).pipe(
            Effect.provide(BunDataMover.layer),
            Effect.provide(
              providerLayer({
                importArtifact: () =>
                  Effect.sync(() => {
                    importArtifactCalls += 1;
                    return { providerId: ProviderId.make("test"), ref: "digest-guard" };
                  }),
              }),
            ),
            Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
          ),
        ),
        Effect.runPromiseExit(
          Effect.scoped(
            Effect.gen(function* () {
              const dataMover = yield* DataMover;
              yield* dataMover.transfer({
                from: { _tag: "hostPath", path: absolute(source) },
                to: { _tag: "serviceCmd", app, service, command: ["import-db"] },
                expectedDigest: "not-the-right-digest",
                overwrite: true,
              });
            }),
          ).pipe(
            Effect.provide(BunDataMover.layer),
            Effect.provide(
              providerLayer({
                execStream: () =>
                  Stream.fromEffect(
                    Effect.sync(() => {
                      execCalls += 1;
                      return { exitCode: 0 };
                    }),
                  ),
              }),
            ),
            Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
          ),
        ),
      ]);

      for (const exit of exits) {
        expect(exit._tag).toBe("Failure");
        if (exit._tag === "Failure") {
          expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toBeInstanceOf(
            DataChecksumMismatchError,
          );
        }
      }
      expect(copyToServiceCalls).toBe(0);
      expect(runCalls).toBe(0);
      expect(importArtifactCalls).toBe(0);
      expect(execCalls).toBe(0);
    });
  });

  test("rejects unsupported pairs and checksum mismatches without clobbering the destination", async () => {
    await withTempDir(async (dir) => {
      const archive = join(dir, "volume.tar");
      const seed = join(dir, "seed.txt");
      await writeFile(seed, treeFixture("volume-payload"));
      await writeFile(archive, "old");

      const exit = await Effect.runPromiseExit(
        Effect.scoped(
          Effect.gen(function* () {
            const dataMover = yield* DataMover;
            yield* dataMover.transfer({
              from: { _tag: "hostPath", path: absolute(seed) },
              to: { _tag: "volume", app, store: "checksum" },
              overwrite: true,
            });
            yield* dataMover.transfer({
              from: { _tag: "volume", app, store: "checksum" },
              to: { _tag: "hostArchive", path: absolute(archive), format: "tar" },
              expectedDigest: "not-the-right-digest",
              overwrite: true,
            });
          }),
        ).pipe(
          Effect.provide(BunDataMover.layer),
          Effect.provide(providerLayer()),
          Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
        ),
      );

      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure") {
        expect(Cause.hasFails(exit.cause)).toBe(true);
        expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toBeInstanceOf(
          DataChecksumMismatchError,
        );
      }
      expect(await readFile(archive, "utf8")).toBe("old");

      const unsupported = await Effect.runPromiseExit(
        Effect.scoped(
          Effect.gen(function* () {
            const dataMover = yield* DataMover;
            yield* dataMover.transfer({
              from: { _tag: "artifact", ref: "missing" },
              to: { _tag: "serviceCmd", app, service, command: ["sh", "-c", "cat"] },
            });
          }),
        ).pipe(
          Effect.provide(BunDataMover.layer),
          Effect.provide(providerLayer({ capabilities: dataPlaneCapabilities({ artifactExport: false }) })),
          Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
        ),
      );
      expect(unsupported._tag).toBe("Failure");
      if (unsupported._tag === "Failure") {
        expect(Option.getOrThrow(Cause.findErrorOption(unsupported.cause))).toBeInstanceOf(
          DataEndpointUnsupportedError,
        );
      }
    });
  });

  test("rejects host endpoints outside the app root and existing volumes without overwrite", async () => {
    const outsideDir = await mkdtemp(join(tmpdir(), "lando-data-mover-outside-"));
    try {
      await withTempDir(async (dir) => {
        const outside = join(outsideDir, "outside.txt");
        const target = join(dir, "target.txt");
        const inside = join(dir, "inside.txt");
        await writeFile(outside, "outside");
        await writeFile(inside, "inside");

        const outsideExit = await Effect.runPromiseExit(
          Effect.scoped(
            Effect.gen(function* () {
              const dataMover = yield* DataMover;
              yield* dataMover.transfer({
                from: { _tag: "hostPath", path: absolute(outside) },
                to: { _tag: "hostPath", path: absolute(target) },
              });
            }),
          ).pipe(
            Effect.provide(BunDataMover.layer),
            Effect.provide(providerLayer()),
            Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
          ),
        );

        expect(outsideExit._tag).toBe("Failure");
        if (outsideExit._tag === "Failure") {
          expect(Option.getOrThrow(Cause.findErrorOption(outsideExit.cause))).toBeInstanceOf(
            DataSourceOutsideRootError,
          );
        }

        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const dataMover = yield* DataMover;
              yield* dataMover.transfer({
                from: { _tag: "hostPath", path: absolute(outside), trusted: true },
                to: { _tag: "hostPath", path: absolute(target) },
              });
            }),
          ).pipe(
            Effect.provide(BunDataMover.layer),
            Effect.provide(providerLayer()),
            Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
          ),
        );
        expect(await readFile(target, "utf8")).toBe("outside");

        const traversalTarget = `${dir}/missing/../../../host-root-bypass.txt`;
        const escapedTarget = resolve(traversalTarget);
        const traversalExit = await Effect.runPromiseExit(
          Effect.scoped(
            Effect.gen(function* () {
              const dataMover = yield* DataMover;
              yield* dataMover.transfer({
                from: { _tag: "hostPath", path: absolute(inside) },
                to: { _tag: "hostPath", path: absolute(traversalTarget) },
                overwrite: true,
              });
            }),
          ).pipe(
            Effect.provide(BunDataMover.layer),
            Effect.provide(providerLayer()),
            Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
          ),
        );

        expect(traversalExit._tag).toBe("Failure");
        if (traversalExit._tag === "Failure") {
          expect(Option.getOrThrow(Cause.findErrorOption(traversalExit.cause))).toBeInstanceOf(
            DataSourceOutsideRootError,
          );
        }
        const escapedReadExit = await Effect.runPromiseExit(
          Effect.tryPromise(() => readFile(escapedTarget, "utf8")),
        );
        expect(escapedReadExit._tag).toBe("Failure");

        const existsExit = await Effect.runPromiseExit(
          Effect.scoped(
            Effect.gen(function* () {
              const dataMover = yield* DataMover;
              yield* dataMover.transfer({
                from: { _tag: "hostPath", path: absolute(inside) },
                to: { _tag: "volume", app, store: "existing" },
              });
            }),
          ).pipe(
            Effect.provide(BunDataMover.layer),
            Effect.provide(
              providerLayer({
                listVolumes: () => Effect.succeed([{ ref: { app, store: "existing" } }]),
              }),
            ),
            Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
          ),
        );

        expect(existsExit._tag).toBe("Failure");
        if (existsExit._tag === "Failure") {
          expect(Option.getOrThrow(Cause.findErrorOption(existsExit.cause))).toBeInstanceOf(
            DataTargetExistsError,
          );
        }
      });
    } finally {
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  test("uses the discovered app root for host endpoint containment", async () => {
    await withCwdOutsideApp(() =>
      withTempDir(async (dir) => {
        const appRoot = join(dir, "app");
        const siblingRoot = join(dir, "sibling");
        const source = join(appRoot, "nested", "source.txt");
        const allowedTarget = join(appRoot, "nested", "target.txt");
        const outsideTarget = join(siblingRoot, "target.txt");
        await mkdir(dirname(source), { recursive: true });
        await mkdir(siblingRoot, { recursive: true });
        await writeFile(join(appRoot, ".lando.yml"), "name: data-root\n");
        await writeFile(source, "app-root-payload");

        await runDataMover(
          Effect.gen(function* () {
            const dataMover = yield* DataMover;
            yield* dataMover.transfer({
              from: { _tag: "hostPath", path: absolute(source) },
              to: { _tag: "hostPath", path: absolute(allowedTarget) },
              overwrite: true,
            });
          }),
        );
        expect(await readFile(allowedTarget, "utf8")).toBe("app-root-payload");

        const exit = await Effect.runPromiseExit(
          Effect.scoped(
            Effect.gen(function* () {
              const dataMover = yield* DataMover;
              yield* dataMover.transfer({
                from: { _tag: "hostPath", path: absolute(source) },
                to: { _tag: "hostPath", path: absolute(outsideTarget) },
                overwrite: true,
              });
            }),
          ).pipe(
            Effect.provide(BunDataMover.layer),
            Effect.provide(providerLayer()),
            Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
          ),
        );

        expect(exit._tag).toBe("Failure");
        if (exit._tag === "Failure") {
          expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toBeInstanceOf(
            DataSourceOutsideRootError,
          );
        }
      }),
    );
  });

  test("publishes redacted Data lifecycle events", async () => {
    await withTempDir(async (dir) => {
      const source = join(dir, "secret-token.txt");
      const target = join(dir, "target.txt");
      await writeFile(source, "secret-token");
      const capture = captureEvents();

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const dataMover = yield* DataMover;
            yield* dataMover.transfer({
              from: { _tag: "hostPath", path: absolute(source) },
              to: { _tag: "hostPath", path: absolute(target) },
              overwrite: true,
            });
          }),
        ).pipe(
          Effect.provide(BunDataMover.layer),
          Effect.provide(providerLayer()),
          Effect.provide(Layer.merge(capture.layer, redactionLayer)),
        ),
      );

      const payload = JSON.stringify(capture.events());
      expect(capture.events().map((event) => event.eventName)).toEqual([
        "pre-data-transfer",
        "data-transfer-progress",
        "post-data-transfer",
      ]);
      expect(payload).not.toContain("secret-token");
      expect(payload).toContain("[redacted]");
    });
  });

  test("rejects forced native snapshots before provider action when unsupported", async () => {
    const calls: string[] = [];
    const capture = captureEvents();
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const mover = yield* DataMover;
          return yield* mover
            .snapshot(
              { app, store: "data" },
              {
                volumeSnapshot: "native",
                metadata: {
                  volumeInstanceId: "generation",
                  service,
                  family: "mysql",
                  version: "8.0",
                  imageIdentity: "mysql@sha256:source",
                  recoveryReason: "manual",
                },
              },
            )
            .pipe(Effect.result);
        }),
      ).pipe(
        Effect.provide(BunDataMover.layer),
        Effect.provide(
          providerLayer({
            listVolumes: () =>
              Effect.sync(() => {
                calls.push("listVolumes");
                return [];
              }),
            snapshotVolume: (spec) => {
              calls.push("snapshotVolume");
              return TestRuntimeProvider.snapshotVolume(spec);
            },
            run: (spec) => {
              calls.push("run");
              return TestRuntimeProvider.run(spec);
            },
            runStream: (spec) => {
              calls.push("runStream");
              return TestRuntimeProvider.runStream(spec);
            },
          }),
        ),
        Effect.provide(Layer.merge(capture.layer, redactionLayer)),
      ),
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "DataEndpointUnsupportedError",
        fromEndpoint: "volume",
        toEndpoint: "nativeSnapshot",
        remediation: expect.any(String),
      },
    });
    expect(calls).toEqual([]);
    expect(capture.events()).toEqual([]);
  });

  const both = { volumeSnapshot: "native", volumeArchive: true } as const;
  test.each([
    ["an archive on a Linux engine", "linux", both, undefined, "tar.zst"],
    ["an archive on a WSL engine", "wsl", both, undefined, "tar.zst"],
    ["an image on a macOS machine", "darwin", both, undefined, "native"],
    ["an image on a Windows machine", "win32", both, undefined, "native"],
    ["an archive when a machine host asks for a format", "darwin", both, { format: "tar.gz" }, "tar.gz"],
    ["an archive when a machine host asks for a copy", "win32", both, { volumeSnapshot: "copy" }, "tar.zst"],
    ["an image when Linux asks for one", "linux", both, { volumeSnapshot: "native" }, "native"],
    [
      "an image when the provider has no archives",
      "linux",
      { volumeSnapshot: "native", volumeArchive: false },
      undefined,
      "native",
    ],
  ] as const)("stores a snapshot as %s", async (_label, platform, capabilities, options, stored) => {
    await withTempDir(async (dir) => {
      const paths = makeLandoPaths({ userDataRoot: join(dir, "data") });
      const [info] = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const dataMover = yield* DataMover;
            yield* dataMover.snapshot({ app, store: "data" }, options);
            return yield* dataMover.listSnapshots({ app, store: "data" });
          }),
        ).pipe(
          Effect.provide(BunDataMover.layer),
          Effect.provide(
            providerLayer({ platform, capabilities: dataPlaneCapabilities(capabilities) }, paths),
          ),
          Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
        ),
      );
      expect(info?.native?.format ?? info?.format).toBe(stored);
    });
  });

  test("publishes volume snapshot lifecycle events", async () => {
    const capture = captureEvents();

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const dataMover = yield* DataMover;
          yield* dataMover.snapshot({ app, store: "data" }, { format: "tar", label: "snap-one" });
        }),
      ).pipe(
        Effect.provide(BunDataMover.layer),
        Effect.provide(providerLayer()),
        Effect.provide(Layer.merge(capture.layer, redactionLayer)),
      ),
    );

    expect(capture.events().map((event) => event.eventName)).toEqual([
      "pre-volume-snapshot",
      "post-volume-snapshot",
    ]);
    expect(capture.events()[1]).toMatchObject({ eventName: "post-volume-snapshot", outcome: "success" });
    expect(capture.events()[1]?.snapshotId).not.toBe("snap-one");
  });

  test.each([
    ["the default archive format", undefined, "none", "tar.zst"],
    ["a requested archive format", { format: "tar.gz" }, "none", "tar.gz"],
    ["no archive format for a native image", { volumeSnapshot: "native" }, "native", undefined],
  ] as const)("announces %s before a snapshot", async (_label, options, volumeSnapshot, format) => {
    const capture = captureEvents();

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const dataMover = yield* DataMover;
          yield* dataMover.snapshot({ app, store: "data" }, options);
        }),
      ).pipe(
        Effect.provide(BunDataMover.layer),
        Effect.provide(providerLayer({ capabilities: dataPlaneCapabilities({ volumeSnapshot }) })),
        Effect.provide(Layer.merge(capture.layer, redactionLayer)),
      ),
    );

    const [announced] = capture.events();
    expect(announced?.eventName).toBe("pre-volume-snapshot");
    expect(announced?.format).toBe(format);
  });

  test("publishes the generated snapshot id when snapshot creation fails", async () => {
    const capture = captureEvents();
    let providerSnapshotId: string | undefined;

    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        Effect.gen(function* () {
          const dataMover = yield* DataMover;
          yield* dataMover.snapshot({ app, store: "data" }, { volumeSnapshot: "native" });
        }),
      ).pipe(
        Effect.provide(BunDataMover.layer),
        Effect.provide(
          providerLayer({
            capabilities: dataPlaneCapabilities({ volumeSnapshot: "native" }),
            snapshotVolume: (spec) => {
              providerSnapshotId = spec.snapshotId;
              return Effect.fail(
                new ProviderUnavailableError({
                  providerId: "test",
                  operation: "snapshotVolume",
                  message: "snapshot failed",
                  remediation:
                    "Install or start the `test` provider and confirm it can perform `snapshotVolume`.",
                }),
              );
            },
          }),
        ),
        Effect.provide(Layer.merge(capture.layer, redactionLayer)),
      ),
    );

    expect(exit._tag).toBe("Failure");
    expect(providerSnapshotId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(capture.events()[1]).toMatchObject({
      eventName: "post-volume-snapshot",
      outcome: "failure",
      snapshotId: providerSnapshotId,
    });
  });

  test("persists copy-mode snapshots through StateStore and restores by id", async () => {
    await withTempDir(async (dir) => {
      const dataRoot = join(dir, "data");
      const restored = join(dir, "restored.txt");
      await writeFile(join(dir, "seed.txt"), treeFixture("volume-payload"));
      await writeFile(join(dir, "changed.txt"), treeFixture("changed-payload"));
      const previousDataRoot = process.env.LANDO_USER_DATA_ROOT;
      process.env.LANDO_USER_DATA_ROOT = dataRoot;

      try {
        const result = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const dataMover = yield* DataMover;
              yield* dataMover.transfer({
                from: { _tag: "hostPath", path: absolute(join(dir, "seed.txt")) },
                to: { _tag: "volume", app, store: "data" },
                overwrite: true,
              });
              const handle = yield* dataMover.snapshot(
                { app, store: "data" },
                { format: "tar", label: "snap-one" },
              );
              const listed = yield* dataMover.listSnapshots({ app, store: "data" });
              yield* dataMover.transfer({
                from: { _tag: "hostPath", path: absolute(join(dir, "changed.txt")) },
                to: { _tag: "volume", app, store: "data" },
                overwrite: true,
              });
              yield* dataMover.restore(handle, { app, store: "data" });
              yield* dataMover.transfer({
                from: { _tag: "volume", app, store: "data" },
                to: { _tag: "hostPath", path: absolute(restored) },
                overwrite: true,
              });
              return { handle, listed };
            }),
          ).pipe(
            Effect.provide(BunDataMover.layer),
            Effect.provide(providerLayer()),
            Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
          ),
        );

        expect(result.handle.id).not.toBe("snap-one");
        expect(result.listed[0]?.label).toBe("snap-one");
        expect(result.listed).toHaveLength(1);
        const archivePath = join(
          dataRoot,
          "snapshots",
          result.handle.ownerKey,
          "data",
          `${result.handle.id}.tar`,
        );
        const archiveBytes = await readFile(archivePath);
        expect(result.listed[0]?.digest).toBe(sha256(archiveBytes));
        expect(result.listed[0]?.sizeBytes).toBe(archiveBytes.byteLength);
        expect(payloadFromTree(await readFile(restored))).toBe("volume-payload");
        expect(
          await Bun.file(join(dataRoot, "snapshots", result.handle.ownerKey, "index.bin")).exists(),
        ).toBe(false);
        expect(
          await Bun.file(
            join(dataRoot, "snapshots", result.handle.ownerKey, "data", `${result.handle.id}.tar`),
          ).exists(),
        ).toBe(true);
        expect(
          await Bun.file(
            join(dataRoot, "snapshots", result.handle.ownerKey, "data", `${result.handle.id}.json`),
          ).exists(),
        ).toBe(true);
      } finally {
        if (previousDataRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
        else process.env.LANDO_USER_DATA_ROOT = previousDataRoot;
      }
    });
  });

  test("rejects a changed snapshot archive before mutating the target volume", async () => {
    await withTempDir(async (dir) => {
      // Given: a persisted snapshot whose immutable archive bytes are replaced after creation.
      const dataRoot = join(dir, "data");
      const restored = join(dir, "restored.txt");
      const previousDataRoot = process.env.LANDO_USER_DATA_ROOT;
      process.env.LANDO_USER_DATA_ROOT = dataRoot;
      await writeFile(join(dir, "seed.txt"), treeFixture("snapshot-source"));
      await writeFile(join(dir, "changed.txt"), treeFixture("target-must-survive"));
      try {
        const exit = await Effect.runPromiseExit(
          Effect.scoped(
            Effect.gen(function* () {
              const dataMover = yield* DataMover;
              yield* dataMover.transfer({
                from: { _tag: "hostPath", path: absolute(join(dir, "seed.txt")) },
                to: { _tag: "volume", app, store: "tamper" },
                overwrite: true,
              });
              const handle = yield* dataMover.snapshot({ app, store: "tamper" }, { format: "tar" });
              yield* dataMover.transfer({
                from: { _tag: "hostPath", path: absolute(join(dir, "changed.txt")) },
                to: { _tag: "volume", app, store: "tamper" },
                overwrite: true,
              });
              yield* Effect.promise(async () => {
                const archivePath = join(
                  dataRoot,
                  "snapshots",
                  handle.ownerKey,
                  "tamper",
                  `${handle.id}.tar`,
                );
                const changed = new Uint8Array(await Bun.file(archivePath).arrayBuffer());
                const lastIndex = changed.byteLength - 1;
                changed[lastIndex] = (changed[lastIndex] ?? 0) ^ 0xff;
                await writeFile(archivePath, changed);
              });
              yield* dataMover.restore(handle, { app, store: "tamper" });
            }),
          ).pipe(
            Effect.provide(BunDataMover.layer),
            Effect.provide(providerLayer()),
            Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
          ),
        );

        // When: the failed restore is followed by a normal export of the target.
        await runDataMover(
          Effect.gen(function* () {
            const dataMover = yield* DataMover;
            yield* dataMover.transfer({
              from: { _tag: "volume", app, store: "tamper" },
              to: { _tag: "hostPath", path: absolute(restored) },
              overwrite: true,
            });
          }),
        );

        // Then: archive verification fails and the existing target bytes remain unchanged.
        expect(exit._tag).toBe("Failure");
        if (exit._tag === "Failure") {
          expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toBeInstanceOf(
            DataChecksumMismatchError,
          );
        }
        expect(payloadFromTree(await readFile(restored))).toBe("target-must-survive");
      } finally {
        if (previousDataRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
        else process.env.LANDO_USER_DATA_ROOT = previousDataRoot;
      }
    });
  });

  test("creates independently addressable snapshots when labels match", async () => {
    await withTempDir(async (dir) => {
      const previousDataRoot = process.env.LANDO_USER_DATA_ROOT;
      process.env.LANDO_USER_DATA_ROOT = join(dir, "data");
      await writeFile(join(dir, "seed.txt"), treeFixture("same-label-payload"));

      try {
        const result = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const dataMover = yield* DataMover;
              yield* dataMover.transfer({
                from: { _tag: "hostPath", path: absolute(join(dir, "seed.txt")) },
                to: { _tag: "volume", app, store: "data" },
                overwrite: true,
              });
              const first = yield* dataMover.snapshot(
                { app, store: "data" },
                { format: "tar", label: "before-change" },
              );
              const second = yield* dataMover.snapshot(
                { app, store: "data" },
                { format: "tar", label: "before-change" },
              );
              const listed = yield* dataMover.listSnapshots({ app, store: "data", label: "before-change" });
              return { first, second, listed };
            }),
          ).pipe(
            Effect.provide(BunDataMover.layer),
            Effect.provide(providerLayer()),
            Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
          ),
        );

        expect(result.first.id).not.toBe(result.second.id);
        expect(result.listed).toHaveLength(2);
        expect(result.listed.map((entry) => entry.label)).toEqual(["before-change", "before-change"]);
      } finally {
        if (previousDataRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
        else process.env.LANDO_USER_DATA_ROOT = previousDataRoot;
      }
    });
  });

  test("restores copy-mode snapshots from the returned handle and prunes through sidecars", async () => {
    await withTempDir(async (dir) => {
      const dataRoot = join(dir, "data");
      const restored = join(dir, "restored-from-handle.txt");
      await writeFile(join(dir, "seed.txt"), treeFixture("handle-payload"));
      await writeFile(join(dir, "changed.txt"), treeFixture("changed-payload"));
      const previousDataRoot = process.env.LANDO_USER_DATA_ROOT;
      process.env.LANDO_USER_DATA_ROOT = dataRoot;

      try {
        const result = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const dataMover = yield* DataMover;
              yield* dataMover.transfer({
                from: { _tag: "hostPath", path: absolute(join(dir, "seed.txt")) },
                to: { _tag: "volume", app, store: "data" },
                overwrite: true,
              });
              const first = yield* dataMover.snapshot(
                { app, store: "data" },
                { format: "tar", label: "snap-a" },
              );
              const second = yield* dataMover.snapshot(
                { app, store: "data" },
                { format: "tar", label: "snap-b" },
              );
              yield* dataMover.transfer({
                from: { _tag: "hostPath", path: absolute(join(dir, "changed.txt")) },
                to: { _tag: "volume", app, store: "data" },
                overwrite: true,
              });
              yield* dataMover.restore(first, { app, store: "data" });
              yield* dataMover.restore(first, { app, store: "alternate" });
              yield* dataMover.transfer({
                from: { _tag: "volume", app, store: "alternate" },
                to: { _tag: "hostPath", path: absolute(restored) },
                overwrite: true,
              });
              const pruned = yield* dataMover.pruneSnapshots({
                filter: { app, store: "data" },
                keepLatest: 1,
              });
              const listed = yield* dataMover.listSnapshots({ app, store: "data" });
              return { first, second, pruned, listed };
            }),
          ).pipe(
            Effect.provide(BunDataMover.layer),
            Effect.provide(providerLayer()),
            Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
          ),
        );

        expect(payloadFromTree(await readFile(restored))).toBe("handle-payload");
        expect(result.pruned).toEqual([result.first.id]);
        expect(result.listed.map((entry) => entry.id)).toEqual([result.second.id]);
      } finally {
        if (previousDataRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
        else process.env.LANDO_USER_DATA_ROOT = previousDataRoot;
      }
    });
  });

  test("pruneSnapshots with filter only and omitted keepLatest removes nothing", async () => {
    await withTempDir(async (dir) => {
      const dataRoot = join(dir, "data");
      await writeFile(join(dir, "seed.txt"), treeFixture("seed-payload"));
      const previousDataRoot = process.env.LANDO_USER_DATA_ROOT;
      process.env.LANDO_USER_DATA_ROOT = dataRoot;

      try {
        const result = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const dataMover = yield* DataMover;
              yield* dataMover.transfer({
                from: { _tag: "hostPath", path: absolute(join(dir, "seed.txt")) },
                to: { _tag: "volume", app, store: "data" },
                overwrite: true,
              });
              const first = yield* dataMover.snapshot(
                { app, store: "data" },
                { format: "tar", label: "snap-a" },
              );
              const second = yield* dataMover.snapshot(
                { app, store: "data" },
                { format: "tar", label: "snap-b" },
              );
              const pruned = yield* dataMover.pruneSnapshots({
                filter: { app, store: "data" },
              });
              const listed = yield* dataMover.listSnapshots({ app, store: "data" });
              return { first, second, pruned, listed };
            }),
          ).pipe(
            Effect.provide(BunDataMover.layer),
            Effect.provide(providerLayer()),
            Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
          ),
        );

        expect(result.pruned).toEqual([]);
        expect(result.listed.map((entry) => entry.id).sort()).toEqual(
          [result.first.id, result.second.id].sort(),
        );
      } finally {
        if (previousDataRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
        else process.env.LANDO_USER_DATA_ROOT = previousDataRoot;
      }
    });
  });

  test.each([
    { name: "manual by default", recovery: undefined, retainOldest: false },
    { name: "manual when recovery is false", recovery: false, retainOldest: false },
    { name: "automatic when recovery is true", recovery: true, retainOldest: false },
    { name: "automatic with a reserved undo point", recovery: true, retainOldest: true },
  ])("pruneSnapshots selects $name", async ({ recovery: automatic, retainOldest }) => {
    await withTempDir(async (dir) => {
      const dataRoot = join(dir, "data");
      await writeFile(join(dir, "seed.txt"), treeFixture("seed-payload"));
      const previousDataRoot = process.env.LANDO_USER_DATA_ROOT;
      process.env.LANDO_USER_DATA_ROOT = dataRoot;

      try {
        const result = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const dataMover = yield* DataMover;
              yield* TestClock.setTime(1000);
              yield* dataMover.transfer({
                from: { _tag: "hostPath", path: absolute(join(dir, "seed.txt")) },
                to: { _tag: "volume", app, store: "data" },
                overwrite: true,
              });
              const recovery = yield* dataMover.snapshot(
                { app, store: "data" },
                {
                  format: "tar",
                  metadata: {
                    service: ServiceName.make("database"),
                    volumeInstanceId: "00000000-0000-4000-8000-000000000001",
                    family: "mysql",
                    version: "8.0",
                    imageIdentity: "sha256:mysql-runtime",
                    recoveryReason: "reset",
                  },
                },
              );
              const recoveries = [recovery];
              for (const [index, recoveryReason] of (["import", "restore", "seed"] as const).entries()) {
                yield* TestClock.setTime(2000 + index);
                recoveries.push(
                  yield* dataMover.snapshot(
                    { app, store: "data" },
                    {
                      format: "tar",
                      metadata: {
                        service: ServiceName.make("database"),
                        volumeInstanceId: "00000000-0000-4000-8000-000000000001",
                        family: "mysql",
                        version: "8.0",
                        imageIdentity: "sha256:mysql-runtime",
                        recoveryReason,
                      },
                    },
                  ),
                );
              }
              const manual = yield* dataMover.snapshot(
                { app, store: "data" },
                {
                  format: "tar",
                  metadata: {
                    service: ServiceName.make("database"),
                    volumeInstanceId: "00000000-0000-4000-8000-000000000001",
                    family: "mysql",
                    version: "8.0",
                    imageIdentity: "sha256:mysql-runtime",
                    recoveryReason: "manual",
                  },
                },
              );
              const ordinary = yield* dataMover.snapshot(
                { app, store: "data" },
                { format: "tar", label: "ordinary" },
              );
              const pruned = yield* dataMover.pruneSnapshots({
                filter: { app, store: "data" },
                keepLatest: automatic === true ? 1 : 0,
                ...(automatic === undefined ? {} : { recovery: automatic }),
                ...(retainOldest ? { retainSnapshotIds: [recovery.id] } : {}),
              });
              const listed = yield* dataMover.listSnapshots({ app, store: "data" });
              return { recoveries, manual, ordinary, pruned, listed };
            }),
          ).pipe(
            Effect.provide(BunDataMover.layer),
            Effect.provide(
              providerLayer({
                listVolumes: ({ store }) =>
                  Effect.succeed([
                    {
                      ref: { app, store: store ?? "data" },
                      instanceId: "00000000-0000-4000-8000-000000000001",
                      identity: {
                        coordinationKey: "provider:data",
                        nativeName: "data",
                        generation: "00000000-0000-4000-8000-000000000001",
                        ownerRoot: AbsolutePath.make(dir),
                        origin: "created",
                      },
                      provenance: "known",
                    },
                  ]),
              }),
            ),
            Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
            Effect.provide(TestClock.layer()),
          ),
        );

        const automaticIds = result.recoveries.map((snapshot) => snapshot.id);
        const retainedId = retainOldest ? automaticIds[0] : automaticIds[3];
        if (retainedId === undefined) throw new Error("expected automatic snapshot fixture");
        expect([...result.pruned].sort()).toEqual(
          automatic === true
            ? automaticIds.filter((id) => id !== retainedId).sort()
            : [result.manual.id, result.ordinary.id].sort(),
        );
        expect(result.listed.map((entry) => entry.id).sort()).toEqual(
          automatic === true
            ? [retainedId, result.manual.id, result.ordinary.id].sort()
            : automaticIds.sort(),
        );
      } finally {
        if (previousDataRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
        else process.env.LANDO_USER_DATA_ROOT = previousDataRoot;
      }
    });
  });

  test("accepts a validated adoption witness as the physical snapshot source identity", async () => {
    // Given: a physical snapshot request whose source was explicitly adopted rather than created by Lando.
    await withTempDir(async (dir) => {
      const previousDataRoot = process.env.LANDO_USER_DATA_ROOT;
      process.env.LANDO_USER_DATA_ROOT = join(dir, "data");
      const generation = "00000000-0000-4000-8000-000000000009";
      let snapshotLabels: Readonly<Record<string, string>> | undefined;

      try {
        // When: DataMover rechecks the source through the provider's canonical witness projection.
        const handle = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const dataMover = yield* DataMover;
              return yield* dataMover.snapshot(
                { app, store: "data" },
                {
                  volumeSnapshot: "native",
                  metadata: {
                    service,
                    volumeInstanceId: generation,
                    family: "mysql",
                    version: "8.0",
                    imageIdentity: "mysql@sha256:adopted",
                    recoveryReason: "manual",
                  },
                },
              );
            }),
          ).pipe(
            Effect.provide(BunDataMover.layer),
            Effect.provide(
              providerLayer({
                capabilities: dataPlaneCapabilities({ volumeSnapshot: "native" }),
                listVolumes: () =>
                  Effect.succeed([
                    {
                      ref: { app, store: "data" },
                      identity: {
                        coordinationKey: "provider:data",
                        nativeName: "data",
                        generation,
                        ownerRoot: AbsolutePath.make(dir),
                        origin: "adopted",
                      },
                      provenance: "legacy",
                    },
                  ]),
                snapshotVolume: ({ snapshotId, labels }) => {
                  snapshotLabels = labels;
                  return Effect.succeed({
                    provider: ProviderId.make("test"),
                    id: snapshotId ?? "snapshot",
                    digest: sha256("adopted-volume"),
                    sizeBytes: bytes("adopted-volume").byteLength,
                    format: "native",
                  });
                },
              }),
            ),
            Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
          ),
        );

        // Then: snapshot creation proceeds with the witness generation without inventing a creation id.
        expect(handle.store).toEqual({ app, store: "data" });
        expect(snapshotLabels).toMatchObject({
          "dev.lando.app-root": dir,
          "dev.lando.snapshot-store": sha256(join(dir, "data", "snapshots")),
        });
      } finally {
        if (previousDataRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
        else process.env.LANDO_USER_DATA_ROOT = previousDataRoot;
      }
    });
  });

  test("rejects a matching generation without owner-bound source identity", async () => {
    await withTempDir(async (dir) => {
      const previousDataRoot = process.env.LANDO_USER_DATA_ROOT;
      process.env.LANDO_USER_DATA_ROOT = join(dir, "data");
      const generation = "00000000-0000-4000-8000-000000000009";
      let snapshotCalls = 0;

      try {
        const exit = await Effect.runPromiseExit(
          Effect.scoped(
            Effect.gen(function* () {
              const dataMover = yield* DataMover;
              return yield* dataMover.snapshot(
                { app, store: "data" },
                {
                  volumeSnapshot: "native",
                  metadata: {
                    service,
                    volumeInstanceId: generation,
                    family: "mysql",
                    version: "8.0",
                    imageIdentity: "mysql@sha256:unowned",
                    recoveryReason: "manual",
                  },
                },
              );
            }),
          ).pipe(
            Effect.provide(BunDataMover.layer),
            Effect.provide(
              providerLayer({
                capabilities: dataPlaneCapabilities({ volumeSnapshot: "native" }),
                listVolumes: () =>
                  Effect.succeed([
                    {
                      ref: { app, store: "data" },
                      instanceId: generation,
                      provenance: "known",
                    },
                  ]),
                snapshotVolume: () =>
                  Effect.sync(() => {
                    snapshotCalls += 1;
                    return {
                      provider: ProviderId.make("test"),
                      id: "snapshot",
                      digest: sha256("unowned-volume"),
                      sizeBytes: bytes("unowned-volume").byteLength,
                      format: "native" as const,
                    };
                  }),
              }),
            ),
            Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
          ),
        );

        expect(exit._tag).toBe("Failure");
        expect(snapshotCalls).toBe(0);
      } finally {
        if (previousDataRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
        else process.env.LANDO_USER_DATA_ROOT = previousDataRoot;
      }
    });
  });

  test("persists native snapshot refs in the sidecar without writing an archive", async () => {
    await withTempDir(async (dir) => {
      const dataRoot = join(dir, "data");
      const previousDataRoot = process.env.LANDO_USER_DATA_ROOT;
      process.env.LANDO_USER_DATA_ROOT = dataRoot;
      const provider = makeTestRuntimeProvider();
      const store = { app, store: "data" };

      try {
        const { listed, restored } = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const dataMover = yield* DataMover;
              yield* writeFixtureVolume(provider, store, "original snapshot payload");
              const handle = yield* dataMover.snapshot(store, {
                volumeSnapshot: "native",
                label: "native-one",
              });
              yield* writeFixtureVolume(provider, store, "changed payload");
              yield* dataMover.restore(handle, store);
              const restored = yield* provider.exportVolume(store).pipe(Stream.runCollect);
              const listed = yield* dataMover.listSnapshots(store);
              return { listed, restored };
            }),
          ).pipe(
            Effect.provide(BunDataMover.layer),
            Effect.provide(
              providerLayer({
                capabilities: dataPlaneCapabilities({ volumeSnapshot: "native" }),
                listVolumes: provider.listVolumes,
                locateVolume: provider.locateVolume,
                snapshotVolume: provider.snapshotVolume,
                restoreVolume: provider.restoreVolume,
              }),
            ),
            Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
          ),
        );

        expect(payloadFromTree(concatBytes(restored))).toBe("original snapshot payload");
        const info = listed[0];
        if (info === undefined) throw new Error("expected native snapshot metadata");
        expect(info?.label).toBe("native-one");
        expect(info.native).toMatchObject({
          provider: "test",
          id: info.id,
          digest: info.digest,
          sizeBytes: info.sizeBytes,
          format: "native",
        });
        expect(
          await Bun.file(join(dataRoot, "snapshots", info.owner.ownerKey, "data", `${info.id}.tar`)).exists(),
        ).toBe(false);
        expect(
          await Bun.file(
            join(dataRoot, "snapshots", info.owner.ownerKey, "data", `${info.id}.json`),
          ).exists(),
        ).toBe(true);
      } finally {
        if (previousDataRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
        else process.env.LANDO_USER_DATA_ROOT = previousDataRoot;
      }
    });
  });

  for (const mode of ["native", "copy"] as const) {
    for (const scenario of [
      "in-progress",
      "fresh",
      "seeded",
      "failed",
      "absent",
      "foreign-root",
      "foreign-store",
      "cross-store-handle",
      "missing-identity",
      "missing-metadata",
      "restore",
    ] as const) {
      test(`${mode} physical seed checks ${scenario} on a new generation`, async () => {
        // Given: a verified snapshot and a replacement volume in the same app lineage.
        await withTempDir(async (dir) => {
          const sourceStore = scenario === "cross-store-handle" ? "other" : "data";
          const sourceIdentity: VolumeIdentity = {
            coordinationKey: `daemon:${dir}`,
            nativeName: sourceStore,
            generation: "source-generation",
            ownerRoot: absolute(dir),
            origin: "created",
          };
          const targetIdentity: VolumeIdentity = {
            ...sourceIdentity,
            generation: "target-generation",
            ownerRoot: scenario === "foreign-root" ? absolute(join(dir, "other")) : absolute(dir),
            nativeName: scenario === "foreign-store" ? "other" : "data",
          };
          let identity = sourceIdentity;
          let restoring = false;
          let restoredGeneration: string | undefined;
          const paths = makeLandoPaths({ userDataRoot: join(dir, "state") });
          const exit = await Effect.runPromiseExit(
            Effect.scoped(
              Effect.gen(function* () {
                const mover = yield* DataMover;
                const stateStore = yield* StateStore;
                const handle = yield* mover.snapshot(
                  { app, store: sourceStore },
                  {
                    volumeSnapshot: mode,
                    ...(scenario === "missing-metadata"
                      ? {}
                      : {
                          metadata: {
                            service,
                            volumeInstanceId: sourceIdentity.generation,
                            family: "postgres" as const,
                            version: "16",
                            imageIdentity: "postgres:16",
                            recoveryReason: "manual" as const,
                          },
                        }),
                  },
                );
                identity = targetIdentity;
                restoring = true;
                const creation = yield* volumeInitialization(stateStore, targetIdentity);
                if (scenario !== "absent") yield* creation.recordCreation;
                if (scenario !== "fresh" && scenario !== "absent") yield* creation.begin("sql-seed");
                if (scenario === "seeded" || scenario === "failed") {
                  yield* creation.finish({ operationId: "sql-seed", outcome: scenario });
                }
                // When: the public lazy DataMover port restores into the replacement generation.
                yield* mover.restore(
                  handle,
                  { app, store: "data" },
                  scenario === "restore" ? undefined : { mode: "seed" },
                );
              }),
            ).pipe(
              Effect.provide(BunDataMover.layer),
              Effect.provide(
                Layer.mergeAll(
                  stateStoreLayer,
                  Layer.succeed(PathsService, paths),
                  Layer.succeed(
                    RuntimeProvider,
                    RuntimeProvider.of({
                      ...TestRuntimeProvider,
                      pullArtifact: verifyingPullArtifact,
                      capabilities: dataPlaneCapabilities({
                        volumeSnapshot: mode === "native" ? "native" : "none",
                      }),
                      listVolumes: (filter) =>
                        Effect.succeed([
                          {
                            ref: { app, store: filter?.store ?? "data" },
                            ...(restoring && scenario === "missing-identity" ? {} : { identity }),
                          },
                        ]),
                      restoreVolume: (spec) =>
                        Effect.sync(() => {
                          restoredGeneration = spec.expectedTargetGeneration;
                        }),
                    }),
                  ),
                  captureEvents().layer,
                  redactionLayer,
                ),
              ),
            ),
          );
          // Then: only a claimed seed may cross generations; restore remains strict.
          if (scenario === "in-progress") {
            expect(exit._tag).toBe("Success");
            if (mode === "native") expect(restoredGeneration).toBe(targetIdentity.generation);
          } else {
            expect(exit._tag).toBe("Failure");
            if (exit._tag === "Failure") {
              expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toBeInstanceOf(
                SnapshotOwnershipError,
              );
            }
            expect(restoredGeneration).toBeUndefined();
          }
        });
      });
    }
  }

  test("rejects restoring a physical snapshot into a foreign volume instance", async () => {
    await withTempDir(async (dir) => {
      const previousDataRoot = process.env.LANDO_USER_DATA_ROOT;
      process.env.LANDO_USER_DATA_ROOT = join(dir, "data");
      let restoreCalls = 0;

      try {
        const exit = await Effect.runPromiseExit(
          Effect.scoped(
            Effect.gen(function* () {
              const dataMover = yield* DataMover;
              const handle = yield* dataMover.snapshot(
                { app, store: "source" },
                {
                  volumeSnapshot: "native",
                  metadata: {
                    service,
                    volumeInstanceId: "instance-source",
                    family: "mysql",
                    version: "8.0",
                    imageIdentity: "mysql@sha256:source",
                    recoveryReason: "manual",
                  },
                },
              );
              yield* dataMover.restore(handle, { app, store: "target" });
            }),
          ).pipe(
            Effect.provide(BunDataMover.layer),
            Effect.provide(
              providerLayer({
                capabilities: dataPlaneCapabilities({ volumeSnapshot: "native" }),
                listVolumes: ({ store }) =>
                  Effect.succeed([
                    {
                      ref: { app, store: store ?? "target" },
                      instanceId: store === "source" ? "instance-source" : "instance-target",
                      identity: {
                        coordinationKey: "provider:data",
                        nativeName: store ?? "target",
                        generation: store === "source" ? "instance-source" : "instance-target",
                        ownerRoot: absolute(dir),
                        origin: "created",
                      },
                      provenance: "known",
                    },
                  ]),
                restoreVolume: () =>
                  Effect.sync(() => {
                    restoreCalls += 1;
                  }),
              }),
            ),
            Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
          ),
        );

        expect(exit._tag).toBe("Failure");
        expect(restoreCalls).toBe(0);
      } finally {
        if (previousDataRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
        else process.env.LANDO_USER_DATA_ROOT = previousDataRoot;
      }
    });
  });

  test("keeps distinct snapshot sidecars when the same label is used on different stores", async () => {
    await withTempDir(async (dir) => {
      const dataRoot = join(dir, "data");
      const previousDataRoot = process.env.LANDO_USER_DATA_ROOT;
      process.env.LANDO_USER_DATA_ROOT = dataRoot;
      await writeFile(join(dir, "data-a.txt"), treeFixture("data-a-payload"));
      await writeFile(join(dir, "data-b.txt"), treeFixture("data-b-payload"));

      try {
        const listed = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const dataMover = yield* DataMover;
              for (const store of ["data-a", "data-b"] as const) {
                yield* dataMover.transfer({
                  from: { _tag: "hostPath", path: absolute(join(dir, `${store}.txt`)) },
                  to: { _tag: "volume", app, store },
                  overwrite: true,
                });
                yield* dataMover.snapshot({ app, store }, { format: "tar", label: "shared-label" });
              }
              return yield* dataMover.listSnapshots({ app, label: "shared-label" });
            }),
          ).pipe(
            Effect.provide(BunDataMover.layer),
            Effect.provide(providerLayer()),
            Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
          ),
        );

        expect(listed).toHaveLength(2);
        expect(new Set(listed.map((entry) => entry.store.store))).toEqual(new Set(["data-a", "data-b"]));
        for (const info of listed) {
          expect(
            await Bun.file(
              join(dataRoot, "snapshots", info.owner.ownerKey, info.store.store, `${info.id}.tar`),
            ).exists(),
          ).toBe(true);
        }
      } finally {
        if (previousDataRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
        else process.env.LANDO_USER_DATA_ROOT = previousDataRoot;
      }
    });
  });

  test("removes one of two same-label snapshots by its opaque id", async () => {
    await withTempDir(async (dir) => {
      const dataRoot = join(dir, "data");
      const previousDataRoot = process.env.LANDO_USER_DATA_ROOT;
      process.env.LANDO_USER_DATA_ROOT = dataRoot;
      await writeFile(join(dir, "left.txt"), treeFixture("left-payload"));
      await writeFile(join(dir, "right.txt"), treeFixture("right-payload"));

      try {
        const result = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const dataMover = yield* DataMover;
              for (const store of ["left", "right"] as const) {
                yield* dataMover.transfer({
                  from: { _tag: "hostPath", path: absolute(join(dir, `${store}.txt`)) },
                  to: { _tag: "volume", app, store },
                  overwrite: true,
                });
                yield* dataMover.snapshot({ app, store }, { format: "tar", label: "dup-id" });
              }
              const before = yield* dataMover.listSnapshots({ app, label: "dup-id" });
              const selected = before[0];
              if (selected === undefined) return { before, after: before };
              yield* dataMover.removeSnapshot(snapshotHandle(selected));
              const after = yield* dataMover.listSnapshots({ app, label: "dup-id" });
              return { before, after };
            }),
          ).pipe(
            Effect.provide(BunDataMover.layer),
            Effect.provide(providerLayer()),
            Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
          ),
        );

        expect(result.before).toHaveLength(2);
        expect(result.after).toHaveLength(1);
        expect(result.after[0]?.id).not.toBe(result.before[0]?.id);
      } finally {
        if (previousDataRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
        else process.env.LANDO_USER_DATA_ROOT = previousDataRoot;
      }
    });
  });

  test("removeSnapshot with store deletes only the matching volume snapshot", async () => {
    await withTempDir(async (dir) => {
      const dataRoot = join(dir, "data");
      const previousDataRoot = process.env.LANDO_USER_DATA_ROOT;
      process.env.LANDO_USER_DATA_ROOT = dataRoot;
      await writeFile(join(dir, "keep.txt"), treeFixture("keep-payload"));
      await writeFile(join(dir, "drop.txt"), treeFixture("drop-payload"));

      try {
        const listed = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const dataMover = yield* DataMover;
              const handles = [];
              for (const store of ["keep", "drop"] as const) {
                yield* dataMover.transfer({
                  from: { _tag: "hostPath", path: absolute(join(dir, `${store}.txt`)) },
                  to: { _tag: "volume", app, store },
                  overwrite: true,
                });
                handles.push(yield* dataMover.snapshot({ app, store }, { format: "tar", label: "same-id" }));
              }
              const drop = handles.find((handle) => handle.store.store === "drop");
              if (drop !== undefined) yield* dataMover.removeSnapshot(drop);
              return yield* dataMover.listSnapshots({ app, label: "same-id" });
            }),
          ).pipe(
            Effect.provide(BunDataMover.layer),
            Effect.provide(providerLayer()),
            Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
          ),
        );

        expect(listed).toHaveLength(1);
        expect(listed[0]?.store.store).toBe("keep");
        expect(
          await Bun.file(
            join(dataRoot, "snapshots", fixtureOwnerKey, "keep", `${listed[0]?.id}.tar`),
          ).exists(),
        ).toBe(true);
      } finally {
        if (previousDataRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
        else process.env.LANDO_USER_DATA_ROOT = previousDataRoot;
      }
    });
  });

  test("keeps native provider snapshot alive until persistence finishes", async () => {
    await withTempDir(async (dir) => {
      const dataRoot = join(dir, "data");
      let persistedAtRelease: boolean | undefined;
      const previousDataRoot = process.env.LANDO_USER_DATA_ROOT;
      process.env.LANDO_USER_DATA_ROOT = dataRoot;
      await writeFile(join(dir, "payload.txt"), treeFixture("native-persist-payload"));

      try {
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const dataMover = yield* DataMover;
              yield* dataMover.transfer({
                from: { _tag: "hostPath", path: absolute(join(dir, "payload.txt")) },
                to: { _tag: "volume", app, store: "data" },
                overwrite: true,
              });
              yield* dataMover.snapshot(
                { app, store: "data" },
                { volumeSnapshot: "native", label: "scope-hold" },
              );
            }),
          ).pipe(
            Effect.provide(BunDataMover.layer),
            Effect.provide(
              providerLayer({
                capabilities: dataPlaneCapabilities({ volumeSnapshot: "native" }),
                listVolumes: ({ store }) => Effect.succeed([fixtureVolume({ app, store: store ?? "data" })]),
                snapshotVolume: Effect.fn("RuntimeProvider.snapshotVolume")(function* (spec) {
                  const ref = yield* TestRuntimeProvider.snapshotVolume(spec);
                  yield* Effect.addFinalizer(() =>
                    Effect.promise(async () => {
                      const entries = await readdir(join(dataRoot, "snapshots"), { recursive: true });
                      persistedAtRelease = entries.some((entry) => entry.endsWith(`${ref.id}.json`));
                    }).pipe(
                      Effect.andThen(TestRuntimeProvider.removeVolumeSnapshot?.(ref) ?? Effect.void),
                      Effect.catch(() => Effect.void),
                    ),
                  );
                  return ref;
                }),
              }),
            ),
            Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
          ),
        );
      } finally {
        if (previousDataRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
        else process.env.LANDO_USER_DATA_ROOT = previousDataRoot;
      }
      expect(persistedAtRelease).toBe(true);
    });
  });

  test.each([false, true])(
    "removes provider artifacts before persistence (provider fails: %s)",
    async (fails) => {
      await withTempDir(async (dir) => {
        const dataRoot = join(dir, "snapshots-data");
        const paths = makeLandoPaths({ userDataRoot: dataRoot, env: {} });
        let providerSawPersistence = false;
        const result = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const mover = yield* DataMover;
              const handle = yield* mover.snapshot({ app, store: "data" }, { volumeSnapshot: "native" });
              const removal = yield* mover.removeSnapshot(handle).pipe(Effect.result);
              const indexed = yield* mover.listSnapshots({ app });
              return { handle, removal, indexed };
            }),
          ).pipe(
            Effect.provide(BunDataMover.layer),
            Effect.provide(
              providerLayer(
                {
                  capabilities: dataPlaneCapabilities({ volumeSnapshot: "native" }),
                  removeVolumeSnapshot: (snapshot) =>
                    Effect.gen(function* () {
                      providerSawPersistence = yield* Effect.promise(
                        async () =>
                          await Bun.file(
                            join(paths.ownerSnapshotsDir(fixtureOwnerKey), "data", `${snapshot.id}.json`),
                          ).exists(),
                      );
                      if (fails)
                        return yield* Effect.fail(
                          new ProviderUnavailableError({
                            providerId: "test",
                            operation: "removeVolumeSnapshot",
                            message: "provider offline",
                            remediation:
                              "Install or start the `test` provider and confirm it can perform `removeVolumeSnapshot`.",
                          }),
                        );
                    }),
                },
                paths,
              ),
            ),
            Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
          ),
        );
        expect(providerSawPersistence).toBe(true);
        expect(result.removal._tag).toBe(fails ? "Failure" : "Success");
        expect(result.indexed.map((info) => info.id)).toEqual(fails ? [result.handle.id] : []);
        expect(
          await Bun.file(
            join(paths.ownerSnapshotsDir(result.handle.ownerKey), "data", `${result.handle.id}.json`),
          ).exists(),
        ).toBe(fails);
        if (!fails) expect(await readdir(paths.snapshotsDir)).not.toContain(result.handle.ownerKey);
      });
    },
  );

  test("removeSnapshot keeps the snapshot when the provider cannot remove its artifact", async () => {
    await withTempDir(async (dir) => {
      const paths = makeLandoPaths({ userDataRoot: join(dir, "snapshots-data"), env: {} });
      const support = Layer.merge(captureEvents().layer, redactionLayer);
      const handle = await Effect.runPromise(
        Effect.scoped(
          DataMover.pipe(
            Effect.flatMap((mover) => mover.snapshot({ app, store: "data" }, { volumeSnapshot: "native" })),
          ),
        ).pipe(
          Effect.provide(BunDataMover.layer),
          Effect.provide(
            providerLayer({ capabilities: dataPlaneCapabilities({ volumeSnapshot: "native" }) }, paths),
          ),
          Effect.provide(support),
        ),
      );
      const withoutRemoval = {
        ...TestRuntimeProvider,
        removeVolumeSnapshot: () =>
          Effect.fail(
            new VolumeOperationError({
              message: "Snapshot removal is unsupported",
              providerId: "test",
              operation: "removeVolumeSnapshot",
              store: "data",
              remediation: "Use a snapshot-capable provider.",
            }),
          ),
      };
      const result = await Effect.runPromise(
        DataMover.pipe(
          Effect.flatMap((mover) =>
            mover.removeSnapshot(handle).pipe(
              Effect.flip,
              Effect.flatMap((error) =>
                mover.listSnapshots({ app }).pipe(Effect.map((listed) => ({ error, listed }))),
              ),
            ),
          ),
        ).pipe(
          Effect.provide(BunDataMover.layer),
          Effect.provide(
            Layer.mergeAll(
              stateStoreLayer,
              Layer.succeed(PathsService, PathsService.of(paths)),
              Layer.succeed(RuntimeProvider, RuntimeProvider.of(withoutRemoval)),
            ),
          ),
          Effect.provide(support),
        ),
      );
      expect(result.error._tag).toBe("DataTransferError");
      expect(result.listed.map((info) => info.id)).toEqual([handle.id]);
      expect(
        await Bun.file(join(paths.ownerSnapshotsDir(handle.ownerKey), "data", `${handle.id}.json`)).exists(),
      ).toBe(true);
    });
  });

  test("listSnapshots fails when the snapshot root cannot be read", async () => {
    await withTempDir(async (dir) => {
      const paths = makeLandoPaths({ userDataRoot: join(dir, "snapshots-data"), env: {} });
      await mkdir(dirname(paths.snapshotsDir), { recursive: true });
      await writeFile(paths.snapshotsDir, "not a directory");
      const error = await Effect.runPromise(
        DataMover.pipe(
          Effect.flatMap((mover) => mover.listSnapshots({ ownerKey: appIdentityKey("owner", dir) })),
          Effect.flip,
        ).pipe(
          Effect.provide(BunDataMover.layer),
          Effect.provide(providerLayer({}, paths)),
          Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
        ),
      );
      expect(error._tag).toBe("DataTransferError");
    });
  });

  test("removeSnapshot calls removeVolumeSnapshot for native snapshots", async () => {
    await withTempDir(async (dir) => {
      const dataRoot = join(dir, "data");
      const previousDataRoot = process.env.LANDO_USER_DATA_ROOT;
      process.env.LANDO_USER_DATA_ROOT = dataRoot;
      let removeNativeCalls = 0;
      const removedIds: string[] = [];

      try {
        const listed = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const dataMover = yield* DataMover;
              const handle = yield* dataMover.snapshot(
                { app, store: "data" },
                { volumeSnapshot: "native", label: "native-remove" },
              );
              yield* dataMover.removeSnapshot(handle);
              return yield* dataMover.listSnapshots({ app, store: "data" });
            }),
          ).pipe(
            Effect.provide(BunDataMover.layer),
            Effect.provide(
              providerLayer({
                capabilities: dataPlaneCapabilities({ volumeSnapshot: "native" }),
                removeVolumeSnapshot: (snapshot) =>
                  (TestRuntimeProvider.removeVolumeSnapshot?.(snapshot) ?? Effect.void).pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        removeNativeCalls += 1;
                        removedIds.push(snapshot.id);
                      }),
                    ),
                  ),
              }),
            ),
            Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
          ),
        );

        expect(listed).toHaveLength(0);
        expect(removeNativeCalls).toBe(1);
        expect(removedIds).toHaveLength(1);
        expect(removedIds[0]).toMatch(/^[0-9a-f-]{36}$/u);
      } finally {
        if (previousDataRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
        else process.env.LANDO_USER_DATA_ROOT = previousDataRoot;
      }
    });
  });

  test("rolls back the native provider snapshot when the sidecar write fails before writing", async () => {
    await withTempDir(async (dir) => {
      const dataRoot = join(dir, "data");
      const previousDataRoot = process.env.LANDO_USER_DATA_ROOT;
      process.env.LANDO_USER_DATA_ROOT = dataRoot;
      const testStore = Context.get(
        await Effect.runPromise(
          Effect.scoped(
            Layer.build(
              stateStoreLayer.pipe(
                Layer.provide(Layer.succeed(PathsService, PathsService.of(makeLandoPaths()))),
              ),
            ),
          ),
        ),
        StateStore,
      );
      let removeNativeCalls = 0;
      const failingStateStore = StateStore.of({
        ...testStore,
        open: (spec) =>
          testStore.open(spec).pipe(
            Effect.map((bucket) =>
              spec.key.endsWith(".json")
                ? {
                    ...bucket,
                    set: () =>
                      Effect.fail(
                        new StateStoreError({
                          reason: "io",
                          operation: "update",
                          remediation: "injected failure for regression test",
                        }),
                      ),
                  }
                : bucket,
            ),
          ),
      });

      try {
        const exit = await Effect.runPromiseExit(
          Effect.scoped(
            Effect.gen(function* () {
              const dataMover = yield* DataMover;
              yield* dataMover.snapshot(
                { app, store: "data" },
                { volumeSnapshot: "native", label: "leak-test" },
              );
            }),
          ).pipe(
            Effect.provide(BunDataMover.layer),
            Effect.provide(
              Layer.mergeAll(
                Layer.succeed(StateStore, failingStateStore),
                Layer.succeed(PathsService, PathsService.of(makeLandoPaths())),
                Layer.succeed(
                  RuntimeProvider,
                  RuntimeProvider.of({
                    ...TestRuntimeProvider,
                    capabilities: dataPlaneCapabilities({ volumeSnapshot: "native" }),
                    removeVolumeSnapshot: (snapshot) =>
                      (TestRuntimeProvider.removeVolumeSnapshot?.(snapshot) ?? Effect.void).pipe(
                        Effect.tap(() =>
                          Effect.sync(() => {
                            removeNativeCalls += 1;
                          }),
                        ),
                      ),
                  }),
                ),
              ),
            ),
            Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
          ),
        );

        expect(exit._tag).toBe("Failure");
        // Nothing was committed, so the provider image is not left without a catalog entry.
        expect(removeNativeCalls).toBe(1);
        expect(
          await Bun.file(join(dataRoot, "snapshots", fixtureOwnerKey, "data", "leak-test.json")).exists(),
        ).toBe(false);
      } finally {
        if (previousDataRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
        else process.env.LANDO_USER_DATA_ROOT = previousDataRoot;
      }
    });
  });

  test("snapshot lookup operations fail SnapshotNotFoundError for a missing id", async () => {
    await withTempDir(async (dir) => {
      const previousDataRoot = process.env.LANDO_USER_DATA_ROOT;
      process.env.LANDO_USER_DATA_ROOT = join(dir, "data");
      const exit = await (async () => {
        try {
          return await Effect.runPromiseExit(
            Effect.scoped(
              Effect.gen(function* () {
                const dataMover = yield* DataMover;
                yield* dataMover.restore(
                  { id: "missing", store: { app, store: "data" }, ownerKey: appIdentityKey("owner", dir) },
                  { app, store: "data" },
                );
              }),
            ).pipe(
              Effect.provide(BunDataMover.layer),
              Effect.provide(providerLayer()),
              Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
            ),
          );
        } finally {
          if (previousDataRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
          else process.env.LANDO_USER_DATA_ROOT = previousDataRoot;
        }
      })();

      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure") {
        expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toMatchObject({
          _tag: "SnapshotNotFoundError",
          snapshotId: "missing",
        });
      }
    });
  });

  test("resolveSnapshot prefers an exact id over a matching label", async () => {
    await withTempDir(async (dir) => {
      // Given: one snapshot id and another snapshot whose label equals that id.
      const dataRoot = join(dir, "data");
      const previousDataRoot = process.env.LANDO_USER_DATA_ROOT;
      process.env.LANDO_USER_DATA_ROOT = dataRoot;
      await writeFile(join(dir, "seed.txt"), treeFixture("resolve-id-payload"));

      try {
        const result = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const dataMover = yield* DataMover;
              yield* dataMover.transfer({
                from: { _tag: "hostPath", path: absolute(join(dir, "seed.txt")) },
                to: { _tag: "volume", app, store: "data" },
                overwrite: true,
              });
              const byId = yield* dataMover.snapshot(
                { app, store: "data" },
                { format: "tar", label: "other" },
              );
              yield* dataMover.snapshot({ app, store: "data" }, { format: "tar", label: byId.id });
              const resolved = yield* dataMover.resolveSnapshot(byId.id, {
                ownerKey: byId.ownerKey,
                app,
                store: "data",
              });
              return { byId, resolved };
            }),
          ).pipe(
            Effect.provide(BunDataMover.layer),
            Effect.provide(providerLayer()),
            Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
          ),
        );

        // Then: the id match wins over the label collision.
        expect(result.resolved.id).toBe(result.byId.id);
        expect(result.resolved.label).toBe("other");
      } finally {
        if (previousDataRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
        else process.env.LANDO_USER_DATA_ROOT = previousDataRoot;
      }
    });
  });

  test("resolveSnapshot returns a unique label match within scope", async () => {
    await withTempDir(async (dir) => {
      // Given: an unrelated label precedes the single matching snapshot in scope.
      const dataRoot = join(dir, "data");
      const previousDataRoot = process.env.LANDO_USER_DATA_ROOT;
      process.env.LANDO_USER_DATA_ROOT = dataRoot;
      await writeFile(join(dir, "seed.txt"), treeFixture("resolve-unique-payload"));

      try {
        const result = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const dataMover = yield* DataMover;
              yield* dataMover.transfer({
                from: { _tag: "hostPath", path: absolute(join(dir, "seed.txt")) },
                to: { _tag: "volume", app, store: "data" },
                overwrite: true,
              });
              yield* dataMover.snapshot({ app, store: "data" }, { format: "tar", label: "unrelated" });
              const handle = yield* dataMover.snapshot(
                { app, store: "data" },
                { format: "tar", label: "baseline" },
              );
              // When: resolving the label rather than the first indexed snapshot.
              const resolved = yield* dataMover.resolveSnapshot("baseline", { app, store: "data" });
              return { handle, resolved };
            }),
          ).pipe(
            Effect.provide(BunDataMover.layer),
            Effect.provide(providerLayer()),
            Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
          ),
        );

        // Then: the unique label resolves to that snapshot id.
        expect(result.resolved.id).toBe(result.handle.id);
        expect(result.resolved.label).toBe("baseline");
      } finally {
        if (previousDataRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
        else process.env.LANDO_USER_DATA_ROOT = previousDataRoot;
      }
    });
  });

  test("resolveSnapshot resolves a shared label to the newest matching snapshot", async () => {
    await withTempDir(async (dir) => {
      // Given: two independently addressable snapshots sharing a label in scope.
      const dataRoot = join(dir, "data");
      const previousDataRoot = process.env.LANDO_USER_DATA_ROOT;
      process.env.LANDO_USER_DATA_ROOT = dataRoot;
      await writeFile(join(dir, "seed.txt"), treeFixture("resolve-ambiguous-payload"));

      try {
        const expectedIds = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const dataMover = yield* DataMover;
              yield* dataMover.transfer({
                from: { _tag: "hostPath", path: absolute(join(dir, "seed.txt")) },
                to: { _tag: "volume", app, store: "data" },
                overwrite: true,
              });
              yield* TestClock.setTime(1_000);
              const older = yield* dataMover.snapshot(
                { app, store: "data" },
                { format: "tar", label: "baseline" },
              );
              yield* TestClock.setTime(2_000);
              const newer = yield* dataMover.snapshot(
                { app, store: "data" },
                { format: "tar", label: "baseline" },
              );
              return { newer: newer.id, older: older.id };
            }),
          ).pipe(
            Effect.provide(BunDataMover.layer),
            Effect.provide(providerLayer()),
            Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
            Effect.provide(TestClock.layer()),
          ),
        );

        // When: the shared label is resolved.
        const resolved = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const dataMover = yield* DataMover;
              return yield* dataMover.resolveSnapshot("baseline", { app, store: "data" });
            }),
          ).pipe(
            Effect.provide(BunDataMover.layer),
            Effect.provide(providerLayer()),
            Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
          ),
        );

        // Then: the newest snapshot with that label wins.
        expect(expectedIds.newer).not.toBe(expectedIds.older);
        expect(resolved.id).toBe(expectedIds.newer);
      } finally {
        if (previousDataRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
        else process.env.LANDO_USER_DATA_ROOT = previousDataRoot;
      }
    });
  });

  test("resolveSnapshot reports unknown references as not found", async () => {
    await withTempDir(async (dir) => {
      // Given: an empty snapshot store for the app.
      const dataRoot = join(dir, "data");
      const previousDataRoot = process.env.LANDO_USER_DATA_ROOT;
      process.env.LANDO_USER_DATA_ROOT = dataRoot;

      try {
        const exit = await Effect.runPromiseExit(
          Effect.scoped(
            Effect.gen(function* () {
              const dataMover = yield* DataMover;
              return yield* dataMover.resolveSnapshot("no-such-snapshot", { app, store: "data" });
            }),
          ).pipe(
            Effect.provide(BunDataMover.layer),
            Effect.provide(providerLayer()),
            Effect.provide(Layer.merge(captureEvents().layer, redactionLayer)),
          ),
        );

        // Then: the typed failure names the missing reference.
        expect(exit._tag).toBe("Failure");
        if (exit._tag === "Failure") {
          const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
          expect(error).toBeInstanceOf(SnapshotNotFoundError);
          expect(error).toMatchObject({
            snapshotId: "no-such-snapshot",
            remediation: expect.stringContaining("lando db:snapshots"),
          });
        }
      } finally {
        if (previousDataRoot === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
        else process.env.LANDO_USER_DATA_ROOT = previousDataRoot;
      }
    });
  });

  test("exports an in-memory TestDataMover for unit tests", async () => {
    const handle = makeTestDataMover();
    const { result, progress } = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const result = yield* handle.service.transfer({
            from: { _tag: "hostPath", path: absolute(resolve("sample.txt")) },
            to: { _tag: "stream" },
          });
          const progress = yield* handle.service
            .transferWithProgress({ from: { _tag: "stream" }, to: { _tag: "stream" } })
            .pipe(Stream.runCollect);
          return { result, progress };
        }),
      ),
    );

    expect(result.accelerated).toBe(false);
    expect(Array.from(progress)).toEqual([
      { phase: "started", transferredBytes: 0 },
      { phase: "completed", transferredBytes: 0 },
    ]);
    expect(await Effect.runPromise(handle.transfers())).toHaveLength(1);
    expect(await Effect.runPromise(handle.streams())).toHaveLength(1);
  });
});

describe("DataMover helpers", () => {
  test("drains a tar stream after the declared payload ends without yielding trailing bytes", async () => {
    // Given: a complete empty tar followed by producer data that is outside the archive payload.
    let producedChunks = 0;
    const source = Stream.fromAsyncIterable(
      (async function* () {
        producedChunks += 1;
        yield testTar(new Uint8Array());
        producedChunks += 1;
        yield new Uint8Array(1024 * 1024);
        producedChunks += 1;
        yield new Uint8Array(1024 * 1024);
      })(),
      (cause) =>
        new ArchiveFormatError({
          message: "Archive fixture failed.",
          format: "tar",
          remediation: "Recreate fixture.tar as a valid tar archive.",
          cause,
        }),
    );

    // When: the production tar decoder drains the declared payload.
    const chunks = await Effect.runPromise(
      decodeArchiveStream({ body: source, format: "tar", path: "fixture.tar", maxPayloadBytes: 1 }).pipe(
        Stream.runCollect,
      ),
    );

    // Then: upstream is read to EOF so decompressor trailers are verified, and no trailing bytes are yielded.
    expect(producedChunks).toBe(3);
    expect(chunks).toHaveLength(0);
  });

  test("collectVerifiedStream remains the checksum primitive used by archive tests", async () => {
    const verified = await Effect.runPromise(collectVerifiedStream({ body: Stream.make(bytes("payload")) }));

    expect(verified.sizeBytes).toBe(7);
    expect(verified.sha256).toHaveLength(64);
    expect(text(bytes("payload"))).toBe("payload");
    expect(String(portable("/data/payload"))).toBe("/data/payload");
  });

  test("verifies a synthetic stream larger than two GiB without retaining its payload", async () => {
    // Given: 2,049 references to one reusable one-MiB chunk.
    const chunk = new Uint8Array(1024 * 1024);
    chunk.fill(99);
    const chunkCount = 2049;
    const expectedSize = chunk.byteLength * chunkCount;
    const body = Stream.fromIterable(Array.from({ length: chunkCount })).pipe(Stream.map(() => chunk));

    // When: the same incremental verifier used by staged DataMover targets consumes the source.
    const verified = await Effect.runPromise(
      collectVerifiedStream({
        body,
        expectedSha256: "a93bfd141a88143cf07a5e26c3bea7f09b11129fb5584d5319a58e5ca5168ad4",
        expectedSizeBytes: expectedSize,
      }),
    );

    // Then: byte counts exceed the signed 32-bit boundary and the digest is exact.
    expect(verified.sizeBytes).toBe(expectedSize);
    expect(verified.sizeBytes).toBeGreaterThan(2 * 1024 * 1024 * 1024);
    expect(verified.sha256).toBe("a93bfd141a88143cf07a5e26c3bea7f09b11129fb5584d5319a58e5ca5168ad4");
  });
});

describe("BunDataMover.layer hostPath -> hostPath directory transfers", () => {
  const countingProviderLayer = (counters: { pullArtifact: number; run: number; runStream: number }) =>
    Layer.succeed(
      RuntimeProvider,
      RuntimeProvider.of({
        ...TestRuntimeProvider,
        pullArtifact: (spec) =>
          Effect.sync(() => {
            counters.pullArtifact += 1;
            return { providerId: ProviderId.make("lando"), ref: spec.ref };
          }),
        run: (spec) => {
          counters.run += 1;
          return TestRuntimeProvider.run(spec);
        },
        runStream: (spec) => {
          counters.runStream += 1;
          return TestRuntimeProvider.runStream(spec);
        },
      }),
    );

  const runWithScratchDir = <A, E>(
    scratchDir: string,
    counters: { pullArtifact: number; run: number; runStream: number },
    effect: Effect.Effect<A, E, DataMover | Scope.Scope>,
  ) =>
    Effect.runPromiseExit(
      Effect.scoped(effect).pipe(
        Effect.provide(
          BunDataMover.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                stateStoreLayer,
                Layer.succeed(PathsService, PathsService.of({ ...makeLandoPaths(), scratchDir })),
                countingProviderLayer(counters),
                captureEvents().layer,
                redactionLayer,
              ),
            ),
          ),
        ),
      ),
    );

  test("copies a directory tree into a scratch-dir target and never calls the provider", async () => {
    await withTempDir(async (dir) => {
      const appRoot = join(dir, "app");
      const scratchRoot = join(dir, "scratch");
      const source = join(appRoot, "src");
      const target = join(scratchRoot, "inst-1", "root");
      await mkdir(join(source, "nested"), { recursive: true });
      await writeFile(join(appRoot, ".lando.yml"), "name: tree-app\n");
      await writeFile(join(source, "marker.txt"), "source-content");
      await writeFile(join(source, "nested", "deep.txt"), "deep-content");

      const counters = { pullArtifact: 0, run: 0, runStream: 0 };
      const exit = await runWithScratchDir(
        scratchRoot,
        counters,
        Effect.gen(function* () {
          const dataMover = yield* DataMover;
          return yield* dataMover.transfer({
            from: { _tag: "hostPath", path: absolute(source) },
            to: { _tag: "hostPath", path: absolute(target) },
            overwrite: true,
          });
        }),
      );

      expect(exit._tag).toBe("Success");
      if (exit._tag === "Success") {
        expect(exit.value.sizeBytes).toBe(26);
        expect(exit.value.digest).toBeUndefined();
      }
      expect(await readFile(join(target, "marker.txt"), "utf8")).toBe("source-content");
      expect(await readFile(join(target, "nested", "deep.txt"), "utf8")).toBe("deep-content");
      expect(await readFile(join(source, "marker.txt"), "utf8")).toBe("source-content");
      expect(counters).toEqual({ pullArtifact: 0, run: 0, runStream: 0 });
    });
  });

  test("preserves symlinks in the copied tree without dereferencing them", async () => {
    await withTempDir(async (dir) => {
      const appRoot = join(dir, "app");
      const scratchRoot = join(dir, "scratch");
      const source = join(appRoot, "src");
      const target = join(scratchRoot, "inst-2", "root");
      await mkdir(source, { recursive: true });
      await writeFile(join(appRoot, ".lando.yml"), "name: link-app\n");
      await writeFile(join(source, "real.txt"), "real-content");
      await symlink("real.txt", join(source, "link.txt"));

      const counters = { pullArtifact: 0, run: 0, runStream: 0 };
      const exit = await runWithScratchDir(
        scratchRoot,
        counters,
        Effect.gen(function* () {
          const dataMover = yield* DataMover;
          return yield* dataMover.transfer({
            from: { _tag: "hostPath", path: absolute(source) },
            to: { _tag: "hostPath", path: absolute(target) },
            overwrite: true,
          });
        }),
      );

      expect(exit._tag).toBe("Success");
      const linkStat = await lstat(join(target, "link.txt"));
      expect(linkStat.isSymbolicLink()).toBe(true);
      expect(await readlink(join(target, "link.txt"))).toBe("real.txt");
    });
  });

  test("preserves single-file digest behavior for a regular-file host -> host copy", async () => {
    await withTempDir(async (dir) => {
      const appRoot = join(dir, "app");
      const scratchRoot = join(dir, "scratch");
      const source = join(appRoot, "payload.txt");
      const target = join(scratchRoot, "inst-3", "payload.txt");
      await mkdir(appRoot, { recursive: true });
      await writeFile(join(appRoot, ".lando.yml"), "name: file-app\n");
      await writeFile(source, "file-payload");

      const counters = { pullArtifact: 0, run: 0, runStream: 0 };
      const exit = await runWithScratchDir(
        scratchRoot,
        counters,
        Effect.gen(function* () {
          const dataMover = yield* DataMover;
          return yield* dataMover.transfer({
            from: { _tag: "hostPath", path: absolute(source) },
            to: { _tag: "hostPath", path: absolute(target) },
            overwrite: true,
          });
        }),
      );

      expect(exit._tag).toBe("Success");
      if (exit._tag === "Success") {
        expect(exit.value.digest).toHaveLength(64);
      }
      expect(await readFile(target, "utf8")).toBe("file-payload");
      expect(counters).toEqual({ pullArtifact: 0, run: 0, runStream: 0 });
    });
  });

  test("accepts a scratch-dir target built under a configured symlink root", async () => {
    await withTempDir(async (dir) => {
      const appRoot = join(dir, "app");
      const actualScratchRoot = join(dir, "actual-scratch");
      const scratchRoot = join(dir, "scratch-link");
      const source = join(appRoot, "src");
      const target = join(scratchRoot, "inst-symlink", "root");
      await mkdir(source, { recursive: true });
      await mkdir(actualScratchRoot, { recursive: true });
      await symlink(actualScratchRoot, scratchRoot);
      await writeFile(join(appRoot, ".lando.yml"), "name: symlink-scratch-app\n");
      await writeFile(join(source, "marker.txt"), "source-content");

      const counters = { pullArtifact: 0, run: 0, runStream: 0 };
      const exit = await runWithScratchDir(
        scratchRoot,
        counters,
        Effect.gen(function* () {
          const dataMover = yield* DataMover;
          return yield* dataMover.transfer({
            from: { _tag: "hostPath", path: absolute(source) },
            to: { _tag: "hostPath", path: absolute(target) },
            overwrite: true,
          });
        }),
      );

      expect(exit._tag).toBe("Success");
      expect(await readFile(join(target, "marker.txt"), "utf8")).toBe("source-content");
      expect(counters).toEqual({ pullArtifact: 0, run: 0, runStream: 0 });
    });
  });

  test("rejects a host -> host copy whose target escapes both app root and scratch dir", async () => {
    await withCwdOutsideApp(() =>
      withTempDir(async (dir) => {
        const appRoot = join(dir, "app");
        const scratchRoot = join(dir, "scratch");
        const source = join(appRoot, "src");
        const outsideTarget = join(dir, "outside", "root");
        await mkdir(source, { recursive: true });
        await writeFile(join(appRoot, ".lando.yml"), "name: escape-app\n");
        await writeFile(join(source, "marker.txt"), "x");

        const counters = { pullArtifact: 0, run: 0, runStream: 0 };
        const exit = await runWithScratchDir(
          scratchRoot,
          counters,
          Effect.gen(function* () {
            const dataMover = yield* DataMover;
            return yield* dataMover.transfer({
              from: { _tag: "hostPath", path: absolute(source) },
              to: { _tag: "hostPath", path: absolute(outsideTarget) },
              overwrite: true,
            });
          }),
        );

        expect(exit._tag).toBe("Failure");
        if (exit._tag === "Failure") {
          expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toBeInstanceOf(
            DataSourceOutsideRootError,
          );
        }
      }),
    );
  });

  test("rejects a scratch-dir target whose parent escapes via a symlink", async () => {
    await withTempDir(async (dir) => {
      const appRoot = join(dir, "app");
      const scratchRoot = join(dir, "scratch");
      const outsideDir = join(dir, "outside");
      const source = join(appRoot, "src");
      await mkdir(source, { recursive: true });
      await mkdir(scratchRoot, { recursive: true });
      await mkdir(outsideDir, { recursive: true });
      await writeFile(join(appRoot, ".lando.yml"), "name: symlink-escape-app\n");
      await writeFile(join(source, "marker.txt"), "x");
      await symlink(outsideDir, join(scratchRoot, "evil"));
      const target = join(scratchRoot, "evil", "root");

      const counters = { pullArtifact: 0, run: 0, runStream: 0 };
      const exit = await runWithScratchDir(
        scratchRoot,
        counters,
        Effect.gen(function* () {
          const dataMover = yield* DataMover;
          return yield* dataMover.transfer({
            from: { _tag: "hostPath", path: absolute(source) },
            to: { _tag: "hostPath", path: absolute(target) },
            overwrite: true,
          });
        }),
      );

      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure") {
        expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toBeInstanceOf(
          DataSourceOutsideRootError,
        );
      }
    });
  });
});
