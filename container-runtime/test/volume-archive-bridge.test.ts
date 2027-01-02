import { describe, expect, test } from "bun:test";
import type { DataPlaneHttpRequest } from "@lando/container-runtime/data-plane";
import { dataHelperImage, makeProviderDataPlane } from "@lando/container-runtime/data-plane";
import { createStandaloneRedactor } from "@lando/redaction/service";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import { DataTransferError, ProviderUnavailableError, VolumeOperationError } from "@lando/sdk/errors";
import { AppId, ProviderId } from "@lando/sdk/schema";
import type { VolumeFill, VolumeImportSpec } from "@lando/sdk/services";
import { Deferred, Effect, Exit, Fiber, Option, Stream } from "effect";
import { ContainerTransportError } from "../src/transport-error.ts";
import { classifyVolumeArchiveCommand } from "../src/volume-archive.ts";
import { fakeEngineIdentity } from "./support/fake-engine.ts";
import { fakeStorageUuid, storageMarker, storageMarkerName } from "./support/fake-engine-assets.ts";

const app = AppId.make("bridge-app");
const store = "data";
const target = { app, store };

const encoder = new TextEncoder();

/** A minimal one-member tar that the inline validator accepts. */
const safeArchive = (): Uint8Array => {
  const payload = encoder.encode("bridge");
  const header = new Uint8Array(512);
  const field = (offset: number, length: number, value: string) => {
    header.set(encoder.encode(value).subarray(0, length), offset);
  };
  field(0, 100, "payload");
  field(100, 8, "0000644\0");
  field(108, 8, "0000000\0");
  field(116, 8, "0000000\0");
  field(124, 12, `${payload.byteLength.toString(8).padStart(11, "0")}\0`);
  field(136, 12, "00000000000\0");
  header.fill(0x20, 148, 156);
  header[156] = 0x30;
  field(257, 6, "ustar\0");
  field(263, 2, "00");
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  field(148, 8, `${checksum.toString(8).padStart(6, "0")}\0 `);
  const padded = new Uint8Array(Math.ceil(payload.byteLength / 512) * 512);
  padded.set(payload);
  return new Uint8Array([...header, ...padded, ...new Uint8Array(1024)]);
};

interface BridgeFake {
  readonly commands: ReadonlyArray<ReadonlyArray<string>>;
  readonly deletions: number;
  readonly api: Parameters<typeof makeProviderDataPlane>[0]["api"];
  readonly exitCode: (code: number) => void;
  readonly waitForever: () => void;
  readonly setExit: (kind: string, code: number) => void;
  readonly failDelete: (kind: string) => void;
  /** The helper prints `stderr`, then its connection breaks because it stopped reading. */
  readonly breakConnection: (kind: string, stderr: string) => void;
}

const makeBridgeFake = (): BridgeFake => {
  const commands: Array<ReadonlyArray<string>> = [];
  const containers = new Map<string, { command: ReadonlyArray<string>; exitCode: number }>();
  const exits = new Map<string, number>();
  const failedDeletes = new Set<string>();
  const broken = new Map<string, string>();
  let exitCode = 0;
  let hangExtract = false;
  let deletions = 0;
  const nameOf = (path: string, suffix: string) =>
    decodeURIComponent(path.slice("/containers/".length, -suffix.length));
  const request = (input: DataPlaneHttpRequest) => {
    if (input.path.startsWith("/containers/create?name=")) {
      const name = decodeURIComponent(input.path.slice("/containers/create?name=".length));
      const body = input.body as { Cmd?: ReadonlyArray<string> } | undefined;
      const command = body?.Cmd ?? [];
      commands.push(command);
      containers.set(name, { command, exitCode: 0 });
      return Effect.succeed({ status: 201, body: JSON.stringify({ Id: `${name}-id` }) });
    }
    if (input.path.startsWith("/containers/") && input.path.endsWith("/start")) {
      return Effect.succeed({ status: 204, body: "" });
    }
    if (input.path.startsWith("/containers/") && input.path.endsWith("/wait")) {
      const name = nameOf(input.path, "/wait");
      const container = containers.get(name);
      const kind = container === undefined ? "unknown" : classifyVolumeArchiveCommand(container.command).kind;
      const resolved = exits.get(kind) ?? exitCode;
      if (container !== undefined) container.exitCode = resolved;
      return hangExtract && kind === "extract"
        ? Effect.never
        : Effect.succeed({ status: 200, body: JSON.stringify({ StatusCode: resolved }) });
    }
    if (input.path.startsWith("/containers/") && input.path.endsWith("/json")) {
      const name = nameOf(input.path, "/json");
      return Effect.succeed({
        status: 200,
        body: JSON.stringify({ State: { ExitCode: containers.get(name)?.exitCode ?? exitCode } }),
      });
    }
    if (input.path.startsWith("/containers/") && input.method === "DELETE") {
      deletions += 1;
      const name = decodeURIComponent(input.path.slice("/containers/".length).split("?")[0] ?? "");
      const container = containers.get(name);
      const kind = container === undefined ? "unknown" : classifyVolumeArchiveCommand(container.command).kind;
      if (failedDeletes.has(kind)) {
        return Effect.succeed({ status: 500, body: "delete failed" });
      }
      return Effect.succeed({ status: 204, body: "" });
    }
    return Effect.succeed({ status: 200, body: "{}" });
  };
  const stream = (input: DataPlaneHttpRequest) => {
    if (!input.path.includes("/attach?")) return Stream.empty;
    input.onResponseHead?.();
    const name = nameOf(input.path.split("?")[0] ?? "", "/attach");
    const stderr = broken.get(classifyVolumeArchiveCommand(containers.get(name)?.command ?? []).kind);
    if (stderr === undefined) return Stream.empty;
    const payload = encoder.encode(stderr);
    const frame = new Uint8Array(8 + payload.byteLength);
    new DataView(frame.buffer).setUint32(4, payload.byteLength);
    frame[0] = 2;
    frame.set(payload, 8);
    return Stream.concat(
      payload.byteLength === 0 ? Stream.empty : Stream.make(frame),
      Stream.fail(
        new ProviderUnavailableError({
          providerId: "bridge",
          operation: "run.attach",
          message: "read ECONNRESET",
          remediation: "Run `lando doctor`.",
          cause: new ContainerTransportError({
            kind: "read",
            operation: "run.attach",
            message: "read ECONNRESET",
            systemCode: "ECONNRESET",
          }),
        }),
      ),
    );
  };
  return {
    commands,
    get deletions() {
      return deletions;
    },
    api: { request, stream },
    exitCode: (code) => {
      exitCode = code;
    },
    waitForever: () => {
      hangExtract = true;
    },
    setExit: (kind: string, code: number) => {
      exits.set(kind, code);
    },
    failDelete: (kind: string) => {
      failedDeletes.add(kind);
    },
    breakConnection: (kind: string, stderr: string) => {
      broken.set(kind, stderr);
    },
  };
};

const makePlane = (fake: BridgeFake) =>
  makeProviderDataPlane({
    providerId: "bridge",
    api: fake.api,
    capabilities: { volumeSnapshot: "none", volumeArchive: true, volumeSubpath: true },
    redactor: createStandaloneRedactor("secrets", { hostEnv: {} }),
    pullHelperImage: (ref) => Effect.succeed({ ref, digest: dataHelperImage.digest }),
  });

const runImport = <E>(fake: BridgeFake, spec: VolumeImportSpec<E, never>, timeoutMs = 3000) =>
  Effect.runPromise(
    Effect.exit(Effect.scoped(makePlane(fake).importVolume(spec))).pipe(
      Effect.timeoutOption(`${timeoutMs} millis`),
    ),
  );

describe("volume archive bridge", () => {
  test("a source failure after valid tar bytes prevents publication and keeps the caller's error", async () => {
    const fake = makeBridgeFake();
    const sourceFailure = new DataTransferError({
      message: "source failed after the tar end markers",
      operation: "read",
      remediation: "Retry the transfer from a trusted source.",
    });
    let beforeCommit = 0;
    const outcome = await runImport(fake, {
      target,
      archive: Stream.concat(Stream.make(safeArchive()), Stream.fail(sourceFailure)),
      beforeCommit: Effect.sync(() => {
        beforeCommit += 1;
      }),
    });

    expect(
      Option.isSome(outcome) && Exit.isFailure(outcome.value) ? outcome.value.cause : undefined,
    ).toBeDefined();
    const failure =
      Option.isSome(outcome) && Exit.isFailure(outcome.value)
        ? outcome.value.cause.reasons.find((reason) => reason._tag === "Fail")
        : undefined;
    expect(failure?._tag === "Fail" ? failure.error : undefined).toBe(sourceFailure);
    expect(beforeCommit).toBe(0);
    const publishScript = fake.commands.some((command) =>
      command.join(" ").includes("lando-volume-helper:publish"),
    );
    expect(publishScript).toBe(false);
  });

  test("an unsafe archive is rejected before tar sees it", async () => {
    const fake = makeBridgeFake();
    const unsafe = safeArchive();
    encoder.encode("/absolute").forEach((byte, index) => {
      unsafe[512 - 512 + index] = byte;
    });
    // Rewrite the header with a valid checksum so only the path rule rejects it.
    const header = unsafe.subarray(0, 512);
    header.fill(0x20, 148, 156);
    const checksum = header.reduce((sum, byte) => sum + byte, 0);
    header.set(encoder.encode(`${checksum.toString(8).padStart(6, "0")}\0 `), 148);

    const outcome = await runImport(fake, {
      target,
      archive: Stream.make(unsafe),
      beforeCommit: Effect.void,
    });

    const failure =
      Option.isSome(outcome) && Exit.isFailure(outcome.value)
        ? outcome.value.cause.reasons.find((reason) => reason._tag === "Fail")
        : undefined;
    expect(failure?._tag === "Fail" ? failure.error : undefined).toBeInstanceOf(VolumeOperationError);
    expect(fake.commands.some((command) => command.join(" ").includes("lando-volume-helper:publish"))).toBe(
      false,
    );
  });

  test("an extractor that exits before reading does not hang the producer", async () => {
    const fake = makeBridgeFake();
    fake.exitCode(1);
    const endless = Stream.forever(Stream.make(new Uint8Array(4096)));
    const outcome = await runImport(
      fake,
      { target, archive: endless, beforeCommit: Effect.die("must not commit") },
      3000,
    );

    expect(Option.isSome(outcome)).toBe(true);
    const failure =
      Option.isSome(outcome) && Exit.isFailure(outcome.value)
        ? outcome.value.cause.reasons.find((reason) => reason._tag === "Fail")
        : undefined;
    expect(failure?._tag === "Fail" ? failure.error : undefined).toBeInstanceOf(VolumeOperationError);
    expect(fake.deletions).toBeGreaterThan(0);
  });

  test("interrupting a stalled extractor completes instead of hanging", async () => {
    const fake = makeBridgeFake();
    fake.waitForever();
    const outcome = await runImport(
      fake,
      {
        target,
        archive: Stream.forever(Stream.make(new Uint8Array(4096))),
        beforeCommit: Effect.die("must not commit"),
      },
      3000,
    );

    expect(outcome).toEqual(Option.none());
  });

  test("waits for a slow source to finish after tar accepted the archive", async () => {
    const fake = makeBridgeFake();
    let committed = false;
    const outcome = await runImport(fake, {
      target,
      archive: Stream.concat(
        Stream.make(safeArchive()),
        Stream.fromEffect(Effect.sleep("50 millis")).pipe(Stream.drain),
      ),
      beforeCommit: Effect.sync(() => {
        committed = true;
      }),
    });

    expect(Option.isSome(outcome) && Exit.isSuccess(outcome.value)).toBe(true);
    expect(committed).toBe(true);
    expect(fake.commands.some((command) => command.join(" ").includes("lando-volume-helper:publish"))).toBe(
      true,
    );
  });
});

describe("volume archive commit ordering", () => {
  test("a failed publication keeps the previous copy and never disposes it", async () => {
    const fake = makeBridgeFake();
    fake.setExit("publish", 1);
    let committed = 0;
    const outcome = await runImport(fake, {
      target,
      archive: Stream.make(safeArchive()),
      beforeCommit: Effect.sync(() => {
        committed += 1;
      }),
    });

    expect(Option.isSome(outcome) && Exit.isFailure(outcome.value)).toBe(true);
    expect(committed).toBe(1);
    const kinds = fake.commands.map((command) => classifyVolumeArchiveCommand(command).kind);
    expect(kinds).toContain("publish");
    expect(kinds).not.toContain("dispose");
  });
});

describe("staged archive discard (#3997)", () => {
  test("successful import skips the discard helper", async () => {
    const fake = makeBridgeFake();
    const outcome = await runImport(fake, {
      target,
      archive: Stream.make(safeArchive()),
      beforeCommit: Effect.void,
    });

    expect(Option.isSome(outcome) && Exit.isSuccess(outcome.value)).toBe(true);
    const kinds = fake.commands.map((command) => classifyVolumeArchiveCommand(command).kind);
    expect(kinds).toEqual(["extract", "publish", "dispose"]);
  });

  test("pre-publication failure still runs the discard helper", async () => {
    const fake = makeBridgeFake();
    const outcome = await runImport(fake, {
      target,
      archive: Stream.make(safeArchive()),
      beforeCommit: Effect.fail(
        new DataTransferError({
          message: "beforeCommit refused",
          operation: "import",
          remediation: "Retry.",
        }),
      ),
    });

    expect(Option.isSome(outcome) && Exit.isFailure(outcome.value)).toBe(true);
    const kinds = fake.commands.map((command) => classifyVolumeArchiveCommand(command).kind);
    expect(kinds).toEqual(["extract", "discard"]);
  });

  test("interruption before publication still runs the discard helper", async () => {
    const fake = makeBridgeFake();
    const entered = Deferred.makeUnsafe<void>();
    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          Effect.scoped(
            makePlane(fake).importVolume({
              target,
              archive: Stream.make(safeArchive()),
              beforeCommit: Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
            }),
          ),
        );
        yield* Deferred.await(entered);
        yield* Fiber.interrupt(fiber);
      }),
    );

    const kinds = fake.commands.map((command) => classifyVolumeArchiveCommand(command).kind);
    expect(kinds).toEqual(["extract", "discard"]);
  });

  test.each(["publish", "dispose"] as const)(
    "reports the commit once the contents are in place, not before (%s fails)",
    async (kind) => {
      const fake = makeBridgeFake();
      fake.setExit(kind, 1);
      const seen: number[] = [];
      await runImport(fake, {
        target,
        archive: Stream.make(safeArchive()),
        beforeCommit: Effect.void,
        onCommit: () => {
          seen.push(fake.commands.length);
        },
      });
      // Extract and publish ran; the old copy was not disposed yet.
      expect(seen).toEqual(kind === "publish" ? [] : [2]);
    },
  );

  test("failed disposal after publication skips the discard helper", async () => {
    const fake = makeBridgeFake();
    fake.setExit("dispose", 1);
    const outcome = await runImport(fake, {
      target,
      archive: Stream.make(safeArchive()),
      beforeCommit: Effect.void,
    });

    expect(Option.isSome(outcome) && Exit.isFailure(outcome.value)).toBe(true);
    const kinds = fake.commands.map((command) => classifyVolumeArchiveCommand(command).kind);
    expect(kinds).toEqual(["extract", "publish", "dispose"]);
  });

  test("failed DELETE of the publish helper after zero exit reports the cleanup failure and skips discard", async () => {
    const fake = makeBridgeFake();
    fake.failDelete("publish");
    const outcome = await runImport(fake, {
      target,
      archive: Stream.make(safeArchive()),
      beforeCommit: Effect.void,
    });

    expect(Option.isSome(outcome) && Exit.isFailure(outcome.value)).toBe(true);
    const kinds = fake.commands.map((command) => classifyVolumeArchiveCommand(command).kind);
    expect(kinds).toEqual(["extract", "publish"]);
  });
});

describe("new contents that the caller builds in the volume", () => {
  const refused = new DataTransferError({ message: "no", operation: "fill", remediation: "Retry." });
  const kindsOf = (fake: BridgeFake) =>
    fake.commands.map((command) => classifyVolumeArchiveCommand(command).kind);
  const errorOf = (outcome: Awaited<ReturnType<typeof runImport>>) =>
    Option.isSome(outcome) && Exit.isFailure(outcome.value)
      ? failureOutcomeFromCause(outcome.value.cause).error
      : undefined;

  test("are published from the directory that the caller was given, after its last check", async () => {
    const fake = makeBridgeFake();
    const steps: string[] = [];
    let staging: Parameters<VolumeFill<never, never>>[0] | undefined;
    await runImport(fake, {
      target,
      fill: (mount) =>
        Effect.sync(() => {
          staging = mount;
          steps.push(`fill after ${kindsOf(fake).join(",")}`);
        }),
      beforeCommit: Effect.sync(() => {
        steps.push(`check after ${kindsOf(fake).join(",")}`);
      }),
    });

    const stage = classifyVolumeArchiveCommand(fake.commands[0] ?? []);
    const id = "id" in stage ? stage.id : undefined;
    expect(staging).toEqual({ type: "volume", store, subpath: `.lando-import-${id}`, readOnly: false });
    expect(classifyVolumeArchiveCommand(fake.commands[1] ?? [])).toEqual({ kind: "publish", id: `${id}` });
    expect(steps).toEqual(["fill after stage", "check after stage"]);
    expect(kindsOf(fake)).toEqual(["stage", "publish", "dispose"]);
  });

  test.each([
    ["the caller fails", { fill: () => Effect.fail(refused), beforeCommit: Effect.die("must not run") }],
    ["the last check refuses", { fill: () => Effect.void, beforeCommit: Effect.fail(refused) }],
  ])("are discarded when %s", async (_name, spec) => {
    const fake = makeBridgeFake();
    const outcome = await runImport(fake, { target, ...spec });
    expect(errorOf(outcome)).toBe(refused);
    expect(kindsOf(fake)).toEqual(["stage", "discard"]);
  });

  test("are discarded only after an interrupted caller cleaned up", async () => {
    const fake = makeBridgeFake();
    const entered = Deferred.makeUnsafe<void>();
    let cleanedAfter: readonly string[] = [];
    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          Effect.scoped(
            makePlane(fake).importVolume({
              target,
              fill: () =>
                Deferred.succeed(entered, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.ensuring(
                    Effect.sync(() => {
                      cleanedAfter = kindsOf(fake);
                    }),
                  ),
                ),
              beforeCommit: Effect.die("must not run"),
            }),
          ),
        );
        yield* Deferred.await(entered);
        yield* Fiber.interrupt(fiber);
      }),
    );
    expect(cleanedAfter).toEqual(["stage"]);
    expect(kindsOf(fake)).toEqual(["stage", "discard"]);
  });

  test("are never started when the staging directory could not be made", async () => {
    const fake = makeBridgeFake();
    fake.setExit("stage", 1);
    const outcome = await runImport(fake, {
      target,
      fill: () => Effect.die("must not run"),
      beforeCommit: Effect.die("must not run"),
    });
    expect(errorOf(outcome)).toMatchObject({ _tag: "VolumeOperationError", operation: "importVolume" });
    expect(kindsOf(fake)).not.toContain("publish");
  });

  test("are refused before anything runs on an engine that could mount the live root instead", async () => {
    const fake = makeBridgeFake();
    const plane = makeProviderDataPlane({
      providerId: "bridge",
      api: fake.api,
      capabilities: { volumeSnapshot: "none", volumeArchive: true },
      redactor: createStandaloneRedactor("secrets", { hostEnv: {} }),
      pullHelperImage: (ref) => Effect.succeed({ ref, digest: dataHelperImage.digest }),
    });
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        plane.importVolume({
          target,
          fill: () => Effect.die("must not run"),
          beforeCommit: Effect.die("must not run"),
        }),
      ),
    );
    expect(Exit.isFailure(exit) ? failureOutcomeFromCause(exit.cause).error : undefined).toMatchObject({
      _tag: "ProviderCapabilityError",
      capability: "volumeSubpath",
    });
    expect(fake.commands).toEqual([]);
  });
});

describe("beforeCommit boundary ordering and helper removal", () => {
  const makeOrderedPlane = (
    input: { readonly failExtractDelete?: boolean; readonly failHelperPull?: boolean } = {},
  ) => {
    const events: string[] = [];
    const liveContainers = new Set<string>();
    const containers = new Map<string, string>();
    const snapshot = {
      provider: ProviderId.make("bridge"),
      engine: fakeEngineIdentity,
      id: "snap-1",
      format: "native",
      digest: `sha256:${"b".repeat(64)}`,
      sizeBytes: 128,
    } as const;
    const generation = "vol-gen-1";

    const request = (req: DataPlaneHttpRequest) => {
      if (req.method === "GET" && req.path === `/volumes/${storageMarkerName}`)
        return Effect.succeed({ status: 200, body: JSON.stringify(storageMarker(fakeStorageUuid)) });
      if (req.path.startsWith("/images/") && req.path.endsWith("/json")) {
        return Effect.succeed({
          status: 200,
          body: JSON.stringify({
            Id: snapshot.digest,
            Size: snapshot.sizeBytes,
            RepoTags: ["localhost/lando-volume-snapshot:snap-1"],
          }),
        });
      }
      if (req.path === `/volumes/${store}`) {
        return Effect.succeed({
          status: 200,
          body: JSON.stringify({
            Name: store,
            Labels: {
              "dev.lando.volume-instance": generation,
              "dev.lando.volume-owner": "/srv/app",
            },
          }),
        });
      }
      if (req.path.startsWith("/containers/create?name=")) {
        const name = decodeURIComponent(req.path.slice("/containers/create?name=".length));
        const body = req.body as { Cmd?: ReadonlyArray<string> } | undefined;
        const kind = classifyVolumeArchiveCommand(body?.Cmd ?? []).kind;
        containers.set(name, kind);
        liveContainers.add(name);
        events.push(`create:${kind}`);
        return Effect.succeed({ status: 201, body: JSON.stringify({ Id: `${name}-id` }) });
      }
      if (req.path.startsWith("/containers/") && req.path.endsWith("/start")) {
        return Effect.succeed({ status: 204, body: "" });
      }
      if (req.path.startsWith("/containers/") && req.path.endsWith("/wait")) {
        return Effect.succeed({ status: 200, body: JSON.stringify({ StatusCode: 0 }) });
      }
      if (req.path.startsWith("/containers/") && req.path.endsWith("/json")) {
        return Effect.succeed({ status: 200, body: JSON.stringify({ State: { ExitCode: 0 } }) });
      }
      if (req.path.startsWith("/containers/") && req.method === "DELETE") {
        const name = decodeURIComponent(req.path.slice("/containers/".length).split("?")[0] ?? "");
        const kind = containers.get(name) ?? "unknown";
        if (input.failExtractDelete === true && (kind === "extract" || kind === "snapshot-extract")) {
          events.push(`delete-failed:${kind}`);
          return Effect.succeed({ status: 500, body: "delete failed" });
        }
        liveContainers.delete(name);
        events.push(`delete:${kind}`);
        return Effect.succeed({ status: 204, body: "" });
      }
      return Effect.succeed({ status: 200, body: "{}" });
    };

    const stream = (req: DataPlaneHttpRequest) => {
      if (req.path.includes("/attach?")) req.onResponseHead?.();
      return Stream.empty;
    };

    const plane = makeProviderDataPlane({
      providerId: "bridge",
      api: {
        request,
        stream,
        info: Effect.succeed({ host: { hostname: "bridge" }, store: { graphRoot: "/storage" } }),
      },
      capabilities: { volumeSnapshot: "native", volumeArchive: true },
      redactor: createStandaloneRedactor("secrets", { hostEnv: {} }),
      pullHelperImage: (ref) =>
        Effect.suspend(() => {
          events.push("pull-helper");
          return input.failHelperPull === true
            ? Effect.fail(
                new ProviderUnavailableError({
                  providerId: "bridge",
                  operation: "pull",
                  message: "registry unreachable",
                  remediation: "Retry.",
                }),
              )
            : Effect.succeed({ ref, digest: dataHelperImage.digest });
        }),
    });

    return { plane, events, liveContainers, snapshot, generation };
  };

  test("importVolume verifies helper image and removes extract helper before beforeCommit", async () => {
    const f = makeOrderedPlane();
    let liveAtBeforeCommit = -1;

    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        f.plane.importVolume({
          target,
          archive: Stream.make(safeArchive()),
          beforeCommit: Effect.sync(() => {
            liveAtBeforeCommit = f.liveContainers.size;
            f.events.push("beforeCommit");
          }),
        }),
      ),
    );

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(liveAtBeforeCommit).toBe(0);
    const beforeIdx = f.events.indexOf("beforeCommit");
    const lastPullIdx = f.events.lastIndexOf("pull-helper");
    const extractDeleteIdx = f.events.indexOf("delete:extract");
    expect(lastPullIdx).toBeGreaterThanOrEqual(0);
    expect(lastPullIdx).toBeLessThan(beforeIdx);
    expect(extractDeleteIdx).toBeGreaterThanOrEqual(0);
    expect(extractDeleteIdx).toBeLessThan(beforeIdx);
  });

  test("restoreVolume verifies helper image and removes staging helper before beforeCommit", async () => {
    const f = makeOrderedPlane();
    let liveAtBeforeCommit = -1;

    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        f.plane.restoreVolume(
          {
            snapshot: f.snapshot,
            target,
            expectedTargetGeneration: f.generation,
            overwrite: true,
          },
          {
            beforeCommit: Effect.sync(() => {
              liveAtBeforeCommit = f.liveContainers.size;
              f.events.push("beforeCommit");
            }),
            onCommit: () => {
              f.events.push("commit");
            },
          },
        ),
      ),
    );

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(f.events.filter((event) => event === "beforeCommit" || event === "commit")).toEqual([
      "beforeCommit",
      "commit",
    ]);
    expect(liveAtBeforeCommit).toBe(0);
    const beforeIdx = f.events.indexOf("beforeCommit");
    const lastPullIdx = f.events.lastIndexOf("pull-helper");
    const extractDeleteIdx = f.events.indexOf("delete:snapshot-extract");
    expect(lastPullIdx).toBeGreaterThanOrEqual(0);
    expect(lastPullIdx).toBeLessThan(beforeIdx);
    expect(extractDeleteIdx).toBeGreaterThanOrEqual(0);
    expect(extractDeleteIdx).toBeLessThan(beforeIdx);
  });

  test("a native restore whose helper image cannot be pulled never touches the volume", async () => {
    const f = makeOrderedPlane({ failHelperPull: true });
    const error = await Effect.runPromise(
      Effect.scoped(
        f.plane.restoreVolume(
          {
            snapshot: f.snapshot,
            target,
            expectedTargetGeneration: f.generation,
            overwrite: true,
          },
          { beforeCommit: Effect.sync(() => f.events.push("beforeCommit")) },
        ),
      ).pipe(Effect.flip),
    );

    expect(error).toMatchObject({ _tag: "ProviderUnavailableError" });
    expect(f.events).toEqual(["pull-helper"]);
  });

  test("a failed extract helper DELETE aborts before beforeCommit in both copy and native paths", async () => {
    const copy = makeOrderedPlane({ failExtractDelete: true });
    let copyBeforeCommit = 0;
    const copyExit = await Effect.runPromiseExit(
      Effect.scoped(
        copy.plane.importVolume({
          target,
          archive: Stream.make(safeArchive()),
          beforeCommit: Effect.sync(() => {
            copyBeforeCommit += 1;
          }),
        }),
      ),
    );
    expect(Exit.isFailure(copyExit)).toBe(true);
    expect(copyBeforeCommit).toBe(0);

    const native = makeOrderedPlane({ failExtractDelete: true });
    let nativeBeforeCommit = 0;
    const nativeExit = await Effect.runPromiseExit(
      Effect.scoped(
        native.plane.restoreVolume(
          {
            snapshot: native.snapshot,
            target,
            expectedTargetGeneration: native.generation,
            overwrite: true,
          },
          {
            beforeCommit: Effect.sync(() => {
              nativeBeforeCommit += 1;
            }),
          },
        ),
      ),
    );
    expect(Exit.isFailure(nativeExit)).toBe(true);
    expect(native.events).toContain("delete-failed:snapshot-extract");
    expect(nativeBeforeCommit).toBe(0);
  });
});

describe("a failed replacement names one next step", () => {
  const failureOf = async (fake: BridgeFake) => {
    const outcome = await runImport(fake, {
      target,
      archive: Stream.make(safeArchive()),
      beforeCommit: Effect.void,
    });
    if (Option.isNone(outcome) || Exit.isSuccess(outcome.value)) throw new Error("expected a failure");
    const error = failureOutcomeFromCause(outcome.value.cause).error;
    if (!(error instanceof VolumeOperationError)) throw error;
    return error;
  };
  const FULL = "tar: ibdata1: Cannot write: No space left on device";

  test("a full disk is the reason, not the connection it broke", async () => {
    const fake = makeBridgeFake();
    fake.breakConnection("extract", FULL);
    const error = await failureOf(fake);
    expect(error.message).toBe(
      "The disk filled up while Lando unpacked the archive, so the volume's data is unchanged.",
    );
    expect(error.remediation).toStartWith("Free disk space and retry");
    expect(error.cause).toBeUndefined();
    expect(JSON.stringify(error)).not.toMatch(/ECONNRESET|doctor/u);
  });

  test("a broken connection without a reason names the doctor once", async () => {
    const fake = makeBridgeFake();
    fake.breakConnection("extract", "");
    const error = await failureOf(fake);
    expect(error.message).toEndWith("so the volume's data is unchanged.");
    expect(error.remediation).toBe(
      "The disk may be full. Free disk space, then retry. If it isn't full, run `lando doctor`.",
    );
  });

  test.each([
    ["publish", "Run `lando start` to finish the swap."],
    [
      "dispose",
      "The new contents are installed, so do not repeat the restore. The next `lando start` removes the previous copy.",
    ],
  ])("%s", async (kind, remediation) => {
    const fake = makeBridgeFake();
    fake.setExit(kind, 1);
    expect((await failureOf(fake)).remediation).toBe(remediation);
  });
});
