import { describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import type { PrivateFileAccess } from "@lando/state-store/private-file-access";
import { Effect, Exit, Fiber } from "effect";
import { managedStateDirForRoot } from "../src/publish-index.ts";
import {
  type StagedCreateFile,
  type StagedCreateInput,
  createStaged,
  inspectNewDestination,
} from "../src/staged-create.ts";
import { failure, fixture, scoped } from "./batch-fixture.ts";

// Slow Windows and macOS hosts flush files and start processes well past the default 5 seconds.
setDefaultTimeout(30_000);
/** Longer than the minute Windows allows the process that settles file access to start. */
const fileAccessTimeout = 120_000;

const file = (path: string, content = path, extra: Partial<StagedCreateFile> = {}): StagedCreateFile => ({
  path,
  content: new TextEncoder().encode(content),
  ...extra,
});
const project = [
  file(".lando.yml"),
  file("README.md"),
  file("bin/run", "run", { mode: 0o755 }),
  file("docs/deep/a.txt"),
];
const projectPaths = [".lando.yml", "README.md", "bin", "docs"];

const setup = async (state: "missing" | "empty" = "missing") => {
  const { root, dataRoot, fileAccess, spawn, batches } = await fixture();
  const site = join(root, "nested", "site");
  if (state === "empty") await mkdir(site, { recursive: true });
  const create = <E = never, R = never>(input: Partial<StagedCreateInput<E, R>> = {}) =>
    createStaged<E, R>({
      root: site,
      files: project,
      last: ".lando.yml",
      journalRoot: dataRoot,
      privateFileAccess: fileAccess,
      ...input,
    });
  /** The destination is what it was before the run. */
  const expectUntouched = async () => {
    if (state === "empty") expect(await readdir(site)).toEqual([]);
    else await expect(lstat(site)).rejects.toMatchObject({ code: "ENOENT" });
  };
  return { site, dataRoot, fileAccess, spawn, batches, create, expectUntouched };
};

const leaveStage = async (site: string, name = `.lando-create-${randomUUID()}`) => {
  await mkdir(join(site, name, "docs"), { recursive: true });
  await writeFile(join(site, name, "docs", "old.txt"), "old");
  return name;
};

const states = ["missing", "empty"] as const;

test.each(states)("creates a project in a %s destination", async (state) => {
  const { site, dataRoot, create } = await setup(state);
  await scoped(create());
  expect((await readdir(site)).sort()).toEqual(projectPaths);
  for (const { path, content } of project)
    expect(await readFile(join(site, path))).toEqual(Buffer.from(content));
  if (process.platform !== "win32") {
    expect((await stat(join(site, "bin/run"))).mode & 0o777).toBe(0o755);
    expect((await stat(join(site, "README.md"))).mode & 0o777).toBe(0o644);
    const made = join(site, "..", "made");
    await mkdir(made, { mode: 0o755 });
    expect((await stat(join(site, "docs/deep"))).mode).toBe((await stat(made)).mode);
  }
  await expect(lstat(managedStateDirForRoot(site, dataRoot))).rejects.toMatchObject({ code: "ENOENT" });
});

test("writes a read-only file at the top level", async () => {
  const { site, create } = await setup();
  await scoped(create({ files: [file("fixed.txt", "fixed", { mode: 0o444 })] }));
  expect(await readdir(site)).toEqual(["fixed.txt"]);
  expect(await readFile(join(site, "fixed.txt"), "utf8")).toBe("fixed");
  expect((await stat(join(site, "fixed.txt"))).mode & 0o222).toBe(0);
});

describe.each(states)("with a %s destination", (state) => {
  test("a failure while the project is built leaves the destination as it was", async () => {
    const { fileAccess, create, expectUntouched } = await setup(state);
    expect(await failure(create({ fill: () => Effect.fail("stopped") }))).toBe("stopped");
    await expectUntouched();
    const refusing: PrivateFileAccess = {
      ...fileAccess,
      enforce: async () => {
        throw new Error("refused");
      },
    };
    expect(
      await failure(
        create({ files: [...project, file(".env", "key", { secret: true })], privateFileAccess: refusing }),
      ),
    ).toMatchObject({ _tag: "ManagedFileTransactionError", phase: "prepare" });
    await expectUntouched();
  });

  test("an interruption while the project is built leaves the destination as it was", async () => {
    const { create, expectUntouched } = await setup(state);
    const staged = Promise.withResolvers<void>();
    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const running = yield* Effect.forkChild(
          create({
            fill: () =>
              Effect.andThen(
                Effect.sync(() => staged.resolve()),
                Effect.never,
              ),
          }),
        );
        yield* Effect.promise(() => staged.promise);
        yield* Fiber.interrupt(running);
        return yield* Fiber.await(running);
      }),
    );
    expect(Exit.hasInterrupts(exit)).toBe(true);
    await expectUntouched();
  });

  test(
    "an interruption while files are written waits for the writes and removes them",
    async () => {
      const { fileAccess, create, expectUntouched } = await setup(state);
      let ended = false;
      const writing = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const slow: PrivateFileAccess = {
        ...fileAccess,
        enforce: async (path) => {
          writing.resolve();
          await release.promise;
          await fileAccess.enforce(path);
          ended = true;
        },
      };
      await Effect.runPromise(
        Effect.gen(function* () {
          const running = yield* Effect.forkChild(
            create({ files: [file("a/.env", "key", { secret: true }), ...project], privateFileAccess: slow }),
          );
          yield* Effect.promise(() => writing.promise);
          yield* Effect.sync(() => setTimeout(release.resolve, 50));
          yield* Fiber.interrupt(running);
        }),
      );
      expect(ended).toBe(true);
      await expectUntouched();
    },
    fileAccessTimeout,
  );

  test("a killed process leaves only a stage, which the next create removes", async () => {
    const { site, dataRoot, spawn, create } = await setup(state);
    const child = await spawn([
      process.execPath,
      join(import.meta.dir, "staged-create-child.ts"),
      site,
      dataRoot,
    ]);
    child.kill("SIGKILL");
    await child.exited;
    if (process.platform !== "win32") expect(child.signalCode).toBe("SIGKILL");
    const { stages, occupant } = await inspectNewDestination(site);
    expect(stages).toHaveLength(1);
    expect(occupant).toBeUndefined();
    if (process.platform !== "win32")
      expect((await stat(join(site, stages[0] ?? ""))).mode & 0o777).toBe(0o700);

    await scoped(create({ files: [file("other.txt")] }));
    expect(await readdir(site)).toEqual(["other.txt"]);
  });
});

test("keeps and names a file the user adds while the project is built", async () => {
  const { site, create } = await setup();
  const added = join(site, "notes.txt");
  expect(await failure(create({ fill: () => Effect.promise(() => writeFile(added, "mine")) }))).toMatchObject(
    { reason: "conflict", path: added },
  );
  expect(await readdir(site)).toEqual(["notes.txt"]);
  expect(await readFile(added, "utf8")).toBe("mine");
});

test("refuses a destination replaced while the project is built", async () => {
  const { site, create } = await setup("empty");
  const moved = `${site}-moved`;
  const replace = async (stage: string) => {
    await rename(site, moved);
    // Work that makes missing parents can bring the stage back inside the replacement.
    await mkdir(join(stage, "docs"), { recursive: true });
  };
  const replaced = (stage: string) => Effect.promise(() => replace(stage));
  for (const fill of [
    replaced,
    (stage: string) => Effect.andThen(replaced(stage), Effect.fail("a file went missing")),
  ]) {
    expect(await failure(create({ fill }))).toMatchObject({ reason: "conflict", path: site });
    expect(await readdir(site)).toEqual([]);
    await rm(moved, { recursive: true });
  }
});

test("a create under another data root fails the one it cannot see, whose files never go missing", async () => {
  const { site, dataRoot, create } = await setup();
  const other = [file("other.txt"), file("docs/other.txt")];
  const overtake = (stage: string) =>
    Effect.gen(function* () {
      yield* create({ files: other, journalRoot: `${dataRoot}-other` });
      // Work that makes missing parents brings the stage's path back, possibly with the inode just freed.
      yield* Effect.promise(() => mkdir(join(stage, "docs"), { recursive: true }));
    });
  expect(await failure(create({ fill: overtake }))).toMatchObject({ reason: "conflict", path: site });
  expect((await readdir(site)).sort()).toEqual(["docs", "other.txt"]);
  expect(await readdir(join(site, "docs"))).toEqual(["other.txt"]);
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a create whose stage another data root has only partly deleted fails with a conflict",
  async () => {
    const { site, dataRoot, create } = await setup("empty");
    const overtake = async (stage: string) => {
      // Nobody can delete from this folder, so the other create's removal stops halfway.
      await mkdir(join(stage, "locked"));
      await writeFile(join(stage, "locked", "a.txt"), "a");
      await chmod(join(stage, "locked"), 0o555);
      expect(await failure(create({ journalRoot: `${dataRoot}-other` }))).toMatchObject({
        _tag: "FileIoError",
      });
    };
    expect(await failure(create({ fill: (stage) => Effect.promise(() => overtake(stage)) }))).toMatchObject({
      reason: "conflict",
      path: site,
    });
    expect((await inspectNewDestination(site)).occupant).toBeUndefined();
  },
);

test(
  "a batch removes leftover stages from a folder that holds nothing else",
  async () => {
    const { site, batches } = await setup("empty");
    await leaveStage(site);
    await scoped(
      batches.run({ appRoot: site, operations: [{ kind: "create", path: "a.txt", content: "a" }] }),
    );
    expect(await readdir(site)).toEqual(["a.txt"]);

    const stage = await leaveStage(site);
    await scoped(
      batches.run({ appRoot: site, operations: [{ kind: "create", path: "b.txt", content: "b" }] }),
    );
    expect((await readdir(site)).sort()).toEqual([stage, "a.txt", "b.txt"]);
  },
  fileAccessTimeout,
);

test("refuses an occupied destination and removes nothing the user has", async () => {
  const { site, create } = await setup("empty");
  await writeFile(join(site, "keep.txt"), "mine");
  expect(await failure(create())).toMatchObject({ reason: "conflict", path: join(site, "keep.txt") });
  expect(await readdir(site)).toEqual(["keep.txt"]);
});

test.each([
  ["a file with a stage's name", (path: string) => writeFile(path, "mine"), `.lando-create-${randomUUID()}`],
  ["a link with a stage's name", (path: string) => symlink(".", path), `.lando-create-${randomUUID()}`],
  ["a folder with no ID", (path: string) => mkdir(path), ".lando-create-"],
  ["a folder with a longer name", (path: string) => mkdir(path), `.lando-create-${randomUUID()}-mine`],
])("does not take %s for a leftover stage", async (kind, make, name) => {
  if (process.platform === "win32" && kind.startsWith("a link")) return;
  const { site, create } = await setup("empty");
  await make(join(site, name));
  const stage = await leaveStage(site);
  expect(await inspectNewDestination(site)).toEqual({ stages: [stage], occupant: name });
  expect(await failure(create())).toMatchObject({ reason: "conflict", path: join(site, name) });
  expect((await readdir(site)).sort()).toEqual([name, stage].sort());
});

test("removes several leftover stages", async () => {
  const { site, create } = await setup("empty");
  await leaveStage(site);
  await leaveStage(site);
  await scoped(create());
  expect((await readdir(site)).sort()).toEqual(projectPaths);
});

describe.each(["README.md", "docs"])("rollback of %s after a later move fails", (name) => {
  // Adjacent NTFS file indexes can have the same numeric representation.
  const original = { dev: 9_007_199_254_740_996n, ino: 17_169_973_582_805_888n };
  const cases = ["unchanged", "ino", "dev", "unreadable"] as const;

  test.each(cases)("identity change: %s", async (scenario) => {
    const { site, create } = await setup("empty");
    const published = join(site, name);
    const contents = name === "docs" ? join(published, "deep/a.txt") : published;
    const realLstat = fs.lstatSync;
    let stage = "";
    let failed = false;
    const spy = spyOn(fs, "lstatSync").mockImplementation(((
      path: fs.PathLike,
      options?: fs.StatSyncOptions,
    ) => {
      if (path === join(stage, ".lando.yml")) {
        failed = true;
        if (scenario === "ino" || scenario === "dev") {
          fs.renameSync(published, join(site, "..", "original"));
          if (name === "docs") fs.mkdirSync(join(published, "deep"), { recursive: true });
          fs.writeFileSync(contents, "replacement");
        }
        throw Object.assign(new Error("later move failed"), { code: "EIO" });
      }
      const stats = realLstat(path, options);
      const checking = failed && path === published;
      if (!stats || (!checking && path !== join(stage, name))) return stats;
      if (checking && scenario === "unreadable")
        throw Object.assign(new Error("unreadable"), { code: "EACCES" });
      const value = (key: "dev" | "ino") => {
        const id = checking && scenario === key ? original[key] - 1n : original[key];
        return options?.bigint ? id : Number(id);
      };
      return Object.assign(stats, { dev: value("dev"), ino: value("ino") });
    }) as typeof fs.lstatSync);
    try {
      const error = await failure(
        create({
          fill: (path) =>
            Effect.sync(() => {
              stage = path;
            }),
        }),
      );
      expect(failed).toBe(true);
      expect(error).toMatchObject({ path: join(site, ".lando.yml") });
      if (scenario !== "unreadable") expect(error).toMatchObject({ _tag: "FileIoError" });
      if (scenario === "unchanged") {
        expect(await readdir(site)).toEqual([]);
      } else {
        expect(await readdir(site)).toEqual([name]);
        if (scenario === "unreadable") {
          expect(error).toMatchObject({
            phase: "commit",
            applied: [name],
            remediation: expect.stringContaining("Move aside"),
          });
          expect(await readFile(contents, "utf8")).toBe(name === "docs" ? "docs/deep/a.txt" : name);
        } else {
          expect(await readFile(contents, "utf8")).toBe("replacement");
        }
      }
    } finally {
      spy.mockRestore();
    }
  });
});

describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "when an entry cannot be moved",
  () => {
    /** Moving a directory rewrites its parent entry, so one its owner cannot write to does not move. */
    const unmovable = async (stage: string, ...names: readonly string[]) => {
      for (const name of names) {
        await mkdir(join(stage, name), { recursive: true });
        await chmod(join(stage, name), 0o555);
      }
    };

    test.each(states)("undoes the moves before it in a %s destination", async (state) => {
      const { create, site, expectUntouched } = await setup(state);
      expect(
        await failure(create({ fill: (stage) => Effect.promise(() => unmovable(stage, "zz")) })),
      ).toMatchObject({ _tag: "FileIoError", reason: "permission-denied", path: join(site, "zz") });
      await expectUntouched();
      await scoped(create());
      expect((await readdir(site)).sort()).toEqual(projectPaths);
    });

    test("a copy left in the stage fails no move, and its entry is still undone", async () => {
      const { create, site } = await setup("empty");
      const files = [file(".lando.yml"), file("a.txt"), file("b.txt")];
      // Files can be linked out of a folder nobody can write to, but not removed from it.
      const lock = (stage: string) => Effect.promise(() => chmod(stage, 0o555));
      const unlock = async () => {
        for (const name of (await inspectNewDestination(site)).stages) await chmod(join(site, name), 0o700);
      };
      expect(
        await failure(
          create({ files: [...files, file("zz/c.txt")], fill: lock }).pipe(
            Effect.ensuring(Effect.promise(unlock)),
          ),
        ),
      ).toMatchObject({ _tag: "FileIoError", path: join(site, "zz") });
      expect((await inspectNewDestination(site)).occupant).toBeUndefined();

      await scoped(create({ files, fill: lock }));
      await unlock();
      for (const { path } of files) expect(await readFile(join(site, path), "utf8")).toBe(path);
    });

    test.each(["README.md", "aa", "zz"])("moves the root Landofile after %s", async (name) => {
      const { create, site, expectUntouched } = await setup();
      // Neither can be moved, so the error names whichever came first.
      const fill = (stage: string) => Effect.promise(() => unmovable(stage, ".lando.yml", name));
      expect(await failure(create({ files: [file("b.txt")], fill }))).toMatchObject({
        path: join(site, name),
      });
      await expectUntouched();
    });
  },
);

test(
  "nobody else can read a secret file at any point",
  async () => {
    const { site, fileAccess, create } = await setup();
    const observed: string[] = [];
    const verify = async (path: string) => {
      await fileAccess.verify(path);
      observed.push(await readFile(path, "utf8"));
    };
    await scoped(
      create({
        files: [
          file(".env", "key", { secret: true }),
          file("pay/.env", "key", { secret: true, mode: 0o400 }),
          ...project,
        ],
        privateFileAccess: {
          ...fileAccess,
          enforce: async (path) => {
            await fileAccess.enforce(path);
            await verify(path);
          },
        },
        fill: (stage) =>
          Effect.promise(async () => {
            if (process.platform !== "win32") expect((await stat(stage)).mode & 0o777).toBe(0o700);
            for (const path of [".env", "pay/.env"]) await verify(join(stage, path));
          }),
      }),
    );
    // Access is settled while the files are still empty.
    expect(observed).toEqual(["", "", "key", "key"]);
    for (const path of [".env", "pay/.env"]) await verify(join(site, path));
    if (process.platform !== "win32") {
      expect((await stat(join(site, ".env"))).mode & 0o777).toBe(0o600);
      expect((await stat(join(site, "pay/.env"))).mode & 0o777).toBe(0o400);
    }
  },
  fileAccessTimeout,
);

test.each([
  ["a secret mode others can read", [file(".env", "key", { secret: true, mode: 0o640 })], ".env"],
  ["a path outside the project", [file("../outside.txt")], "../outside.txt"],
  ["the same path twice", [file("a.txt"), file("a.txt")], "a.txt"],
])("refuses %s", async (_case, files, path) => {
  const { create, expectUntouched } = await setup();
  expect(await failure(create({ files }))).toMatchObject({ reason: "path", phase: "prepare", path });
  await expectUntouched();
});

test(
  "drops the pending update of a project that is gone, so nothing brings its files back",
  async () => {
    const { site, dataRoot, batches, create } = await setup("empty");
    await writeFile(join(site, "mine.txt"), "mine");
    const child = Bun.spawnSync([
      process.execPath,
      join(import.meta.dir, "batch-crash-child.ts"),
      dataRoot,
      "after-mutation",
      JSON.stringify({
        appRoot: site,
        operations: ["old-a.txt", "old-b.txt"].map((path) => ({ kind: "create", path, content: "old" })),
      }),
    ]);
    expect(child.exitCode).toBe(137);
    await rm(site, { recursive: true });

    await scoped(create());
    expect(await scoped(batches.pending(site))).toBeNull();
    expect(await scoped(batches.recover(site))).toBeNull();
    expect((await readdir(site)).sort()).toEqual(projectPaths);
  },
  fileAccessTimeout,
);

describe.if(process.platform === "win32")("on Windows", () => {
  test("a held undo never retries the rename on a replacement directory", async () => {
    const { site, create } = await setup("empty");
    const published = join(site, "bin");
    const later = join(site, "docs");
    const realRename = fs.renameSync;
    let attempts = 0;
    const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === later) throw Object.assign(new Error("later move failed"), { code: "EIO" });
      if (from === published && ++attempts === 1) {
        realRename(from, join(site, "..", "original"));
        fs.mkdirSync(published);
        fs.writeFileSync(join(published, "keep"), "replacement");
        throw Object.assign(new Error("held open"), { code: "EBUSY" });
      }
      realRename(from, to);
    });
    try {
      expect(await failure(create())).toMatchObject({ _tag: "FileIoError", path: later });
      expect(attempts).toBe(1);
      expect(await readFile(join(published, "keep"), "utf8")).toBe("replacement");
    } finally {
      spy.mockRestore();
    }
  });

  /** A process that runs inside a folder keeps Windows from renaming it. */
  const holdOpen = (spawn: Awaited<ReturnType<typeof setup>>["spawn"], stage: string) =>
    spawn([process.execPath, "-e", "console.log('ready'); setInterval(() => {}, 1000)"], join(stage, "docs"));

  test("waits for a folder another program briefly has open", async () => {
    const { site, spawn, create } = await setup();
    const hold = async (stage: string) => {
      const child = await holdOpen(spawn, stage);
      setTimeout(() => child.kill(), 500);
    };
    await scoped(create({ fill: (stage) => Effect.promise(() => hold(stage)) }));
    expect((await readdir(site)).sort()).toEqual(projectPaths);
  });

  test("waits for a leftover stage another program briefly has open", async () => {
    const { site, spawn, create } = await setup("empty");
    const child = await holdOpen(spawn, join(site, await leaveStage(site)));
    setTimeout(() => child.kill(), 500);
    await scoped(create());
    expect((await readdir(site)).sort()).toEqual(projectPaths);
  });

  test("an interruption while it waits for a held folder never leaves part of a project", async () => {
    const { site, spawn, create } = await setup("empty");
    let child: Awaited<ReturnType<typeof holdOpen>> | undefined;
    const hold = async (stage: string) => {
      child = await holdOpen(spawn, stage);
    };
    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const running = yield* Effect.forkChild(
          create({ fill: (stage) => Effect.promise(() => hold(stage)) }),
        );
        // README.md moves before docs, so it shows that the move has reached the held folder.
        while (
          running.pollUnsafe() === undefined &&
          !(yield* Effect.promise(() => Bun.file(join(site, "README.md")).exists()))
        )
          yield* Effect.sleep(5);
        expect(running.pollUnsafe()).toBeUndefined();
        setTimeout(() => child?.kill(), 300);
        yield* Fiber.interrupt(running);
        return yield* Fiber.await(running);
      }),
    );
    // A folder held past the last retry keeps the stage in place, which the next create removes.
    if ((await inspectNewDestination(site)).occupant === undefined) return;
    expect((await readdir(site)).sort()).toEqual(projectPaths);
    for (const { path, content } of project)
      expect(await readFile(join(site, path))).toEqual(Buffer.from(content));
    expect(Exit.isSuccess(exit) || Exit.hasInterrupts(exit)).toBe(true);
  });

  test(
    "waits for a top-level file another program briefly has open",
    async () => {
      const { site, spawn, create } = await setup();
      const hold = async (stage: string) => {
        const path = join(stage, "README.md").replaceAll("'", "''");
        // FileShare.Read keeps everyone else from renaming or deleting the file. No cmdlet: a parent pwsh can
        // point Windows PowerShell at modules it cannot load.
        await spawn([
          "powershell.exe",
          "-NoProfile",
          "-Command",
          `$ErrorActionPreference = 'Stop'; $f = [IO.File]::Open('${path}', 'Open', 'Read', 'Read'); 'ready'; [Threading.Thread]::Sleep(500); $f.Close()`,
        ]);
      };
      await scoped(create({ fill: (stage) => Effect.promise(() => hold(stage)) }));
      expect((await readdir(site)).sort()).toEqual(projectPaths);
      // A second name for a project file would make every later update refuse it.
      expect((await stat(join(site, "README.md"))).nlink).toBe(1);
    },
    fileAccessTimeout,
  );

  test("gives up on a folder that stays open, undoes the move and says why", async () => {
    const { site, spawn, create } = await setup("empty");
    let child: Awaited<ReturnType<typeof holdOpen>> | undefined;
    const hold = async (stage: string) => {
      child = await holdOpen(spawn, stage);
    };
    const error = await failure(create({ fill: (stage) => Effect.promise(() => hold(stage)) }));
    child?.kill();
    await child?.exited;
    expect(error).toMatchObject({
      reason: "io",
      path: join(site, "docs"),
      remediation: expect.stringMatching(/another program.*open.*run the command again/iu),
    });
    expect((await inspectNewDestination(site)).occupant).toBeUndefined();
    await scoped(create());
    expect((await readdir(site)).sort()).toEqual(projectPaths);
  });
});
