import { expect, spyOn, test } from "bun:test";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import { basename, join } from "node:path";
import { AbsolutePath } from "@lando/sdk/schema";
import { Deferred, Effect, Fiber, Logger, Stream } from "effect";
import { stageVerifiedStream } from "../src/staged-stream.ts";
import { withFileTransport } from "./file-transport-fixture.ts";
import { privateFileAccess } from "./private-file-access.ts";

type Fixture = Parameters<Parameters<typeof withFileTransport>[0]>[0];

const abandoned = ".lando-stage-archive-11111111-1111-4111-8111-111111111111";
const linked = ".lando-stage-archive-22222222-2222-4222-8222-222222222222";
const unclaimed = ".lando-stage-archive-33333333-3333-4333-8333-333333333333";

/** Another Lando process holding a stage: still writing it, or finished and using it. */
const stageInChild = async (f: Fixture, phase: "writing" | "staged") => {
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
        import { Effect, Stream } from "effect";
        import { stageVerifiedStream } from ${JSON.stringify(import.meta.resolve("../src/staged-stream.ts"))};
        const noop = async () => {};
        const hang = Effect.sync(() => console.log("ready")).pipe(Effect.andThen(Effect.sleep("1 minute")));
        const bytes = Stream.make(new Uint8Array(4096));
        const writing = process.env.PHASE === "writing";
        await Effect.runPromise(Effect.scoped(stageVerifiedStream({
          body: writing ? Stream.concat(bytes, Stream.drain(Stream.fromEffect(hang))) : bytes,
          transferStagingDir: process.env.STAGE,
          prefix: "archive",
          privateFileAccess: { enforce: noop, verify: noop },
        }).pipe(Effect.andThen(hang))));
      `,
    ],
    {
      cwd: import.meta.dir,
      env: { ...process.env, STAGE: f.paths.transferStagingDir, PHASE: phase },
      stdout: "pipe",
      stderr: "inherit",
    },
  );
  const { value } = await child.stdout.getReader().read();
  expect(new TextDecoder().decode(value)).toBe("ready\n");
  return {
    kill: async () => {
      child.kill("SIGKILL");
      await child.exited;
    },
  };
};

const names = (f: Fixture) => fs.readdir(f.paths.transferStagingDir);

const transfer = async (f: Fixture, name = "out.tar") => {
  const source = join(f.root, "source");
  await fs.writeFile(source, "payload");
  return f.mover().transfer({
    from: { _tag: "hostPath", path: AbsolutePath.make(source) },
    to: { _tag: "hostArchive", path: AbsolutePath.make(join(f.root, name)), format: "tar" },
  });
};

const runTransfer = async (f: Fixture, name?: string) =>
  Effect.runPromise(Effect.scoped(await transfer(f, name)));

const seedAbandoned = async (f: Fixture) => {
  await fs.mkdir(f.paths.transferStagingDir, { recursive: true });
  await fs.writeFile(join(f.paths.transferStagingDir, `${abandoned}.lck`), "", { mode: 0o600 });
  await fs.writeFile(join(f.paths.transferStagingDir, abandoned), "private archive");
};

test.each(["writing", "staged"] as const)(
  "the next transfer removes what a process killed while %s left behind",
  (phase) =>
    withFileTransport(async (f) => {
      const child = await stageInChild(f, phase);
      await child.kill();
      expect((await names(f)).filter((name) => !name.endsWith(".lck"))).toHaveLength(1);

      await runTransfer(f);

      expect(await names(f)).toEqual([]);
    }),
);

test("a transfer still running in another process keeps its file while a killed one loses its own", () =>
  withFileTransport(async (f) => {
    const live = await stageInChild(f, "staged");
    try {
      const kept = await names(f);
      const dead = await stageInChild(f, "writing");
      await dead.kill();

      await runTransfer(f);

      expect((await names(f)).sort()).toEqual(kept.sort());
    } finally {
      await live.kill();
    }
    await runTransfer(f, "again.tar");
    expect(await names(f)).toEqual([]);
  }));

test.each(["the same fiber", "another fiber"] as const)("a stage held by %s survives a later one", (holder) =>
  withFileTransport(async (f) => {
    await seedAbandoned(f);
    const warnings: unknown[] = [];
    const stage = (body: string) =>
      stageVerifiedStream({
        body: Stream.make(new TextEncoder().encode(body)),
        transferStagingDir: f.paths.transferStagingDir,
        prefix: "archive",
        privateFileAccess,
      });
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const first = yield* stage("first");
          const later = Effect.flatMap(stage("second"), ({ path }) =>
            Effect.promise(async () => {
              expect(await fs.readFile(first.path, "utf8")).toBe("first");
              expect(await fs.readFile(path, "utf8")).toBe("second");
            }),
          );
          yield* holder === "the same fiber" ? later : Effect.flatMap(Effect.forkChild(later), Fiber.join);
          expect(yield* Effect.promise(() => fs.readFile(first.path, "utf8"))).toBe("first");
        }),
      ).pipe(Effect.provide(Logger.layer([Logger.make(({ message }) => void warnings.push(message))]))),
    );
    expect(warnings).toEqual([]);
    expect(await names(f)).toEqual([]);
  }),
);

test("cleanup keeps unrelated files, links, and stages that have no claim", () =>
  withFileTransport(async (f) => {
    const directory = f.paths.transferStagingDir;
    await seedAbandoned(f);
    const outside = join(f.root, "outside");
    await fs.writeFile(outside, "not staged");
    await fs.writeFile(join(directory, "notes.lck"), "mine");
    await fs.writeFile(join(directory, `${abandoned}-notes`), "mine");
    await fs.writeFile(join(directory, `${abandoned}.tmp-notes`), "mine");
    await fs.writeFile(join(directory, `${unclaimed}.tmp-44444444-4444-4444-8444-444444444444`), "in use");
    await fs.mkdir(join(directory, "sql-dump-a1b2c3"));
    await fs.writeFile(join(directory, "sql-dump-a1b2c3", "dump"), "in use");
    const kept = [
      "notes.lck",
      `${abandoned}-notes`,
      `${abandoned}.tmp-notes`,
      `${unclaimed}.tmp-44444444-4444-4444-8444-444444444444`,
      "sql-dump-a1b2c3",
    ];
    if (process.platform !== "win32") {
      await fs.writeFile(join(directory, `${linked}.lck`), "", { mode: 0o600 });
      await fs.symlink(outside, join(directory, linked));
      await fs.symlink(outside, join(directory, `${unclaimed}.lck`));
      kept.push(linked, `${unclaimed}.lck`);
    }

    await runTransfer(f);

    expect((await names(f)).sort()).toEqual(kept.sort());
    expect(await fs.readFile(outside, "utf8")).toBe("not staged");
    expect(await fs.readFile(join(directory, "sql-dump-a1b2c3", "dump"), "utf8")).toBe("in use");
  }));

test("files that cannot be deleted do not fail the transfer and keep their claims for a later one", () =>
  withFileTransport(async (f) => {
    const directory = f.paths.transferStagingDir;
    await seedAbandoned(f);
    const isStaged = (path: string) =>
      basename(path).startsWith(".lando-stage-archive-") && !path.endsWith(".lck");
    const unlink = fs.unlink;
    const refused = spyOn(fs, "unlink").mockImplementation(async (path) => {
      if (isStaged(String(path)))
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      return unlink(path);
    });
    // A process killed right after losing such a claim would strand the file.
    const stranded: string[] = [];
    const unlinkSync = nodeFs.unlinkSync;
    const releasing = spyOn(nodeFs, "unlinkSync").mockImplementation((path) => {
      unlinkSync(path);
      const staged = String(path).replace(/\.lck$/u, "");
      if (nodeFs.existsSync(staged)) stranded.push(basename(staged));
    });
    try {
      await runTransfer(f);
    } finally {
      refused.mockRestore();
      releasing.mockRestore();
    }
    expect(await Bun.file(join(f.root, "out.tar")).exists()).toBe(true);
    expect(stranded).toEqual([]);
    const staged = (await names(f)).filter(isStaged).sort();
    expect(staged).toHaveLength(2);
    expect(staged).toContain(abandoned);
    expect((await names(f)).sort()).toEqual(staged.flatMap((name) => [name, `${name}.lck`]).sort());
    if (process.platform !== "win32")
      for (const name of staged)
        expect((await fs.stat(join(directory, `${name}.lck`))).mode & 0o777).toBe(0o600);

    await runTransfer(f, "again.tar");
    expect(await names(f)).toEqual([]);
  }));

test("a disk filled by a leftover has room for the next transfer", () =>
  withFileTransport(async (f) => {
    await seedAbandoned(f);
    const leftover = join(f.paths.transferStagingDir, abandoned);
    const writeSync = nodeFs.writeSync;
    const full = spyOn(nodeFs, "writeSync").mockImplementation(
      (fd: number, data: string | NodeJS.ArrayBufferView) => {
        if (nodeFs.existsSync(leftover))
          throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
        return typeof data === "string" ? writeSync(fd, data) : writeSync(fd, data);
      },
    );
    try {
      await runTransfer(f);
    } finally {
      full.mockRestore();
    }
    expect(await names(f)).toEqual([]);
  }));

test("an interrupted cleanup finishes its deletion before the transfer stops", () =>
  withFileTransport(async (f) => {
    await seedAbandoned(f);
    const deleting = Deferred.makeUnsafe<void>();
    const release = Promise.withResolvers<void>();
    const unlink = fs.unlink;
    const slow = spyOn(fs, "unlink").mockImplementation(async (path) => {
      if (basename(String(path)) === abandoned) {
        Deferred.doneUnsafe(deleting, Effect.void);
        await release.promise;
      }
      return unlink(path);
    });
    try {
      const fiber = Effect.runFork(Effect.scoped(await transfer(f)));
      await Effect.runPromise(Deferred.await(deleting));
      const stopped = Effect.runPromise(Fiber.interrupt(fiber));
      const during = (await names(f)).sort();
      release.resolve();
      await stopped;
      expect(during).toEqual([abandoned, `${abandoned}.lck`]);
      expect(await names(f)).toEqual([]);
    } finally {
      release.resolve();
      slow.mockRestore();
    }
  }));
