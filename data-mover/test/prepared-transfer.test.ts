import { describe, expect, test } from "bun:test";
import { appendFile, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sha256Hex } from "@lando/sdk/digest";
import { DataTransferError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, PortablePath, ServiceName } from "@lando/sdk/schema";
import type { DataMoverShape, ExecChunk, LandoEvent, RuntimeProviderShape } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { Deferred, Effect, Fiber, Stream } from "effect";
import { TestClock } from "effect/testing";
import { makeTestDataMover } from "../src/testing.ts";
import { withFileTransport } from "./file-transport-fixture.ts";

const app = AppId.make("data-app");
const service = ServiceName.make("database");
const command = { _tag: "serviceCmd", app, service, command: ["load"] } as const;
const encode = (text: string) => new TextEncoder().encode(text);
const PAYLOAD = "INSERT INTO t VALUES (1);\n".repeat(4000);

/** Staged payloads, without the lock file that claims each one. */
const stagedNames = async (directory: string): Promise<ReadonlyArray<string>> =>
  (await readdir(directory).catch(() => [])).filter((name) => !name.endsWith(".lck"));

const stagedBytes = async (directory: string): Promise<number> => {
  const names = await stagedNames(directory);
  const sizes = await Promise.all(names.map(async (name) => (await stat(join(directory, name))).size));
  return sizes.reduce((total, size) => total + size, 0);
};

/**
 * A client that runs `onStart`, reads its whole stdin, then runs `whileOpen` before it exits.
 * `starts` counts commands the provider was asked to run, whether or not they got any input.
 */
const loadClient = (
  whileOpen: () => Promise<void> = async () => undefined,
  onStart: () => Promise<void> = async () => undefined,
) => {
  const received: string[] = [];
  let starts = 0;
  const provider: RuntimeProviderShape = {
    ...TestRuntimeProvider,
    execStream: (_target, spec) => {
      starts += 1;
      return Stream.fromEffect(
        Effect.promise(async (): Promise<ExecChunk> => {
          await onStart();
          const decoder = new TextDecoder();
          let text = "";
          for await (const chunk of spec.stdinStream ?? []) text += decoder.decode(chunk, { stream: true });
          await whileOpen();
          received.push(text);
          return { exitCode: 0 };
        }),
      );
    },
  };
  return { provider, received, starts: () => starts };
};

test("a prepared command payload is on disk once until the client exits, then gone", async () => {
  await withFileTransport(async ({ root, paths, mover }) => {
    const source = join(root, "dump.sql");
    await writeFile(source, PAYLOAD);
    const onDisk: number[] = [];
    const { provider, received } = loadClient(async () => {
      onDisk.push(await stagedBytes(paths.transferStagingDir));
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const prepared = yield* mover(provider).prepareServiceTransfer({
            from: { _tag: "hostPath", path: AbsolutePath.make(source) },
            body: Stream.fromReadableStream({
              evaluate: () => Bun.file(source).stream(),
              onError: (cause) => cause,
            }),
            to: command,
          });
          // The authored file is not read again, so replacing it now cannot reach the service.
          yield* Effect.promise(() => writeFile(source, "DROP DATABASE app;"));
          yield* prepared.deliver;
        }),
      ),
    );

    expect(received).toEqual([PAYLOAD]);
    expect(onDisk).toEqual([PAYLOAD.length]);
    expect(await readdir(paths.transferStagingDir)).toEqual([]);
  });
});

test("a prepared file payload is copied into the service from the owned stage", async () => {
  await withFileTransport(async ({ paths, mover }) => {
    const copies: Array<{ readonly text: string; readonly target: string; readonly overwrite: unknown }> = [];
    const provider: RuntimeProviderShape = {
      ...TestRuntimeProvider,
      capabilities: { ...TestRuntimeProvider.capabilities, serviceFileCopy: "native" },
      copyToService: (_target, spec) =>
        Effect.promise(async () => {
          expect(spec.sourcePath.startsWith(paths.transferStagingDir)).toBe(true);
          copies.push({
            text: await readFile(spec.sourcePath, "utf8"),
            target: spec.targetPath,
            overwrite: spec.overwrite,
          });
        }),
    };
    await Effect.runPromise(
      Effect.scoped(
        mover(provider)
          .prepareServiceTransfer({
            from: { _tag: "stream" },
            body: Stream.make(encode("backup")),
            to: { _tag: "servicePath", app, service, path: PortablePath.make("/backup/app.bak") },
            overwrite: true,
          })
          .pipe(Effect.flatMap((prepared) => prepared.deliver)),
      ),
    );
    expect(copies).toEqual([{ text: "backup", target: "/backup/app.bak", overwrite: true }]);
    expect(await readdir(paths.transferStagingDir)).toEqual([]);
  });
});

test("a provider without native copy refuses a file destination before the body is read", async () => {
  await withFileTransport(async ({ mover }) => {
    let read = false;
    const provider: RuntimeProviderShape = {
      ...TestRuntimeProvider,
      capabilities: { ...TestRuntimeProvider.capabilities, serviceFileCopy: "none" },
    };
    const error = await Effect.runPromise(
      mover(provider)
        .prepareServiceTransfer({
          from: { _tag: "stream" },
          body: Stream.sync(() => {
            read = true;
            return encode("backup");
          }),
          to: { _tag: "servicePath", app, service, path: PortablePath.make("/backup/app.bak") },
        })
        .pipe(Effect.scoped, Effect.flip),
    );
    expect(error._tag).toBe("DataEndpointUnsupportedError");
    expect(read).toBe(false);
  });
});

type StageChange = (path: string) => Promise<void>;
const changes: ReadonlyArray<readonly [string, StageChange]> = [
  ["grew", (path) => appendFile(path, "DROP TABLE t;")],
  [
    "was replaced by a file of the same size",
    async (path) => {
      await writeFile(`${path}.new`, PAYLOAD);
      await rename(`${path}.new`, path);
    },
  ],
  ["is gone", (path) => rm(path)],
];
const onlyStage = async (directory: string) => join(directory, (await stagedNames(directory))[0] ?? "");

describe.each([
  ["command", command],
  ["file", { _tag: "servicePath", app, service, path: PortablePath.make("/backup/app.bak") }],
] as const)("a staged %s payload", (_kind, to) => {
  test.each(changes)("that %s never reaches the provider", async (_label, change) => {
    await withFileTransport(async ({ paths, mover }) => {
      const { provider, starts } = loadClient();
      let copies = 0;
      const counting: RuntimeProviderShape = {
        ...provider,
        capabilities: { ...provider.capabilities, serviceFileCopy: "native" },
        copyToService: () =>
          Effect.sync(() => {
            copies += 1;
          }),
      };
      const error = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const prepared = yield* mover(counting).prepareServiceTransfer({
              from: { _tag: "stream" },
              body: Stream.make(encode(PAYLOAD)),
              to,
            });
            yield* Effect.promise(async () => change(await onlyStage(paths.transferStagingDir)));
            return yield* Effect.flip(prepared.deliver);
          }),
        ),
      );
      expect(error._tag).toBe("DataTransferError");
      expect({ starts: starts(), copies }).toEqual({ starts: 0, copies: 0 });
    });
  });
});

test("a client that already started reads the file that was checked", async () => {
  await withFileTransport(async ({ paths, mover }) => {
    const { provider, received } = loadClient(undefined, async () => {
      const path = await onlyStage(paths.transferStagingDir);
      await writeFile(`${path}.new`, "DROP TABLE t;".padEnd(PAYLOAD.length));
      await rename(`${path}.new`, path);
    });
    await Effect.runPromise(
      Effect.scoped(
        mover(provider)
          .prepareServiceTransfer({
            from: { _tag: "stream" },
            body: Stream.make(encode(PAYLOAD)),
            to: command,
          })
          .pipe(Effect.flatMap((prepared) => prepared.deliver)),
      ),
    );
    expect(received).toEqual([PAYLOAD]);
  });
});

// Whatever stands in for the mover in a test has to refuse what the mover refuses.
describe.each(["DataMover", "TestDataMover"] as const)("the prepared transfer contract of %s", (kind) => {
  const withMover = (
    body: (subject: {
      readonly mover: DataMoverShape;
      readonly loads: () => Promise<number>;
    }) => Promise<void>,
  ) =>
    withFileTransport(async ({ mover }) => {
      const { provider, starts } = loadClient();
      const double = makeTestDataMover();
      await body(
        kind === "DataMover"
          ? { mover: mover(provider), loads: async () => starts() }
          : {
              mover: double.service,
              loads: async () => (await Effect.runPromise(double.transfers())).length,
            },
      );
    });
  const prepare = (mover: DataMoverShape) =>
    mover.prepareServiceTransfer({
      from: { _tag: "stream" },
      body: Stream.make(encode(PAYLOAD)),
      to: command,
    });
  const refused = { _tag: "DataTransferError", operation: "deliver" };

  test("delivers once and refuses a second delivery", async () => {
    await withMover(async ({ mover, loads }) => {
      const { prepared, result, second } = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const prepared = yield* prepare(mover);
            const result = yield* prepared.deliver;
            return { prepared, result, second: yield* Effect.flip(prepared.deliver) };
          }),
        ),
      );
      const payload = { sizeBytes: PAYLOAD.length, digest: sha256Hex(PAYLOAD) };
      expect(prepared).toMatchObject(payload);
      expect(result).toEqual({ accelerated: true, ...payload });
      expect(second).toMatchObject(refused);
      expect(await loads()).toBe(1);
    });
  });

  test("refuses a delivery after its scope closed", async () => {
    await withMover(async ({ mover, loads }) => {
      const prepared = await Effect.runPromise(Effect.scoped(prepare(mover)));
      expect(await Effect.runPromise(Effect.flip(prepared.deliver))).toMatchObject(refused);
      expect(await loads()).toBe(0);
    });
  });
});

test("a failing body keeps its own error and leaves nothing staged", async () => {
  await withFileTransport(async ({ paths, mover }) => {
    const { provider, received } = loadClient();
    const failure = new DataTransferError({
      message: "source ended",
      operation: "read",
      remediation: "Retry.",
    });
    const error = await Effect.runPromise(
      mover(provider)
        .prepareServiceTransfer({
          from: { _tag: "stream" },
          body: Stream.concat(Stream.make(encode("partial")), Stream.fail(failure)),
          to: command,
        })
        .pipe(Effect.scoped, Effect.flip),
    );
    expect(error).toBe(failure);
    expect(received).toEqual([]);
    expect(await readdir(paths.transferStagingDir)).toEqual([]);
  });
});

describe.each(["deliver", "transfer"] as const)("interrupting %s", (kind) => {
  /** Runs a load, interrupts it at `reached`, and lets time pass until the interruption is done. */
  const interruptedEvents = async (load: {
    readonly client: (reached: Effect.Effect<unknown>) => Effect.Effect<never>;
    readonly subscriber?: (event: LandoEvent, reached: Effect.Effect<unknown>) => Effect.Effect<void>;
    /** What `publish` does before the event is recorded. */
    readonly beforeCommit?: (event: LandoEvent, reached: Effect.Effect<unknown>) => Effect.Effect<void>;
  }) => {
    const events: LandoEvent[] = [];
    await withFileTransport(async ({ root, paths, mover }) => {
      const source = join(root, "dump.sql");
      await writeFile(source, PAYLOAD);
      await Effect.runPromise(
        Effect.gen(function* () {
          const deferred = yield* Deferred.make<void>();
          const reached = Deferred.succeed(deferred, undefined);
          const data = mover(
            { ...TestRuntimeProvider, execStream: () => Stream.fromEffect(load.client(reached)) },
            undefined,
            (event) =>
              (load.beforeCommit?.(event, reached) ?? Effect.void).pipe(
                Effect.andThen(Effect.sync(() => void events.push(event))),
                Effect.andThen(load.subscriber?.(event, reached) ?? Effect.void),
              ),
          );
          const from = { _tag: "hostPath", path: AbsolutePath.make(source), trusted: true } as const;
          const run =
            kind === "transfer"
              ? data.transfer({ from, to: command })
              : data
                  .prepareServiceTransfer({ from, body: Stream.make(encode(PAYLOAD)), to: command })
                  .pipe(Effect.flatMap((prepared) => prepared.deliver));
          const fiber = yield* Effect.forkChild(Effect.scoped(run));
          yield* Deferred.await(deferred);
          const interruption = yield* Effect.forkChild(Fiber.interrupt(fiber));
          for (let seconds = 0; seconds < 10 && interruption.pollUnsafe() === undefined; seconds += 1) {
            yield* Effect.promise(() => Bun.sleep(5));
            yield* TestClock.adjust("1 second");
          }
          expect(interruption.pollUnsafe()).toBeDefined();
        }).pipe(Effect.provide(TestClock.layer())),
      );
      expect(await readdir(paths.transferStagingDir).catch(() => [])).toEqual([]);
    });
    return events;
  };
  const pair = [
    { _tag: "pre-data-transfer" },
    { _tag: "post-data-transfer", outcome: "failure", failureDetail: "interrupted" },
  ];
  const loading = (reached: Effect.Effect<unknown>) => Effect.andThen(reached, Effect.never);
  const unreached = () => Effect.die("the client started after the interruption");

  test("during the load publishes its outcome and removes the stage", async () => {
    expect(await interruptedEvents({ client: loading })).toMatchObject(pair);
  });

  test("while the first event is being published still publishes both", async () => {
    const beforeCommit = (event: LandoEvent, reached: Effect.Effect<unknown>) =>
      event._tag === "pre-data-transfer"
        ? reached.pipe(Effect.andThen(Effect.sleep("10 millis")))
        : Effect.void;
    expect(await interruptedEvents({ client: unreached, beforeCommit })).toMatchObject(pair);
  });

  test("does not wait for subscribers that never finish", async () => {
    const subscriber = (_event: LandoEvent, reached: Effect.Effect<unknown>) => loading(reached);
    expect(await interruptedEvents({ client: unreached, subscriber })).toMatchObject(pair);
  });
});
