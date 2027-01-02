import { describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import {
  chmod,
  cp,
  lstat,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { undeletableFolders } from "@lando/git/folder-deletion";
import { createWorkspaceRepository, removeWorkspaceRepository } from "@lando/git/workspace-repository";
import { type GitWorktreePin, pinGitWorktree } from "@lando/git/worktree-pin";
import { Effect, Exit, Fiber } from "effect";
import { hiddenFolderPath } from "../src/placement.ts";
import { withGitFixture } from "./inert-fixture.ts";
import { withMounts } from "./mounts.ts";

setDefaultTimeout(30_000);

const git = Bun.which("git");
const token = "ws_7d1b2e60";
type Fixture = Parameters<Parameters<typeof withGitFixture>[0]>[0];

const place = (pin: GitWorktreePin) => {
  const spaces = dirname(pin.root);
  return {
    pin,
    root: pin.root,
    spaces,
    removal: hiddenFolderPath(pin.root, JSON.stringify(["removal", token])),
    disposable: hiddenFolderPath(pin.root, token),
    file: join(pin.root, "file"),
    remove: (check: Effect.Effect<unknown, unknown> = Effect.void) =>
      Effect.runPromiseExit(removeWorkspaceRepository({ pin, token, check })),
  };
};
type Place = ReturnType<typeof place>;

const withWorkspace = (use: (workspace: Place, f: Fixture) => Promise<void>) =>
  withGitFixture(async (f) => {
    const source = await f.init("source");
    await f.file(source, "file", "base\n");
    const commit = f.commit(source);
    const spaces = join(f.root, "spaces");
    await mkdir(spaces);
    const pin = await Effect.runPromise(
      Effect.flatMap(pinGitWorktree(f.host, source), (pinned) =>
        createWorkspaceRepository({
          host: f.host,
          source: pinned,
          path: join(spaces, "fix-cart"),
          branch: "fix-cart",
          commit,
          token,
        }),
      ),
    );
    await use(place(pin), f);
  });

const failureOf = (exit: Exit.Exit<unknown, unknown>) => {
  if (Exit.isSuccess(exit)) throw new Error("The removal succeeded.");
  const [reason] = exit.cause.reasons;
  if (reason?._tag !== "Fail") throw new Error(`Not a failure: ${String(exit.cause)}`);
  return reason.error;
};

/** Everything below a path, links not followed. */
const contents = async (path: string): Promise<unknown> => {
  const info = await lstat(path);
  if (info.isSymbolicLink()) return ["link", await fs.readlink(path)];
  if (!info.isDirectory()) return (await readFile(path)).toString("base64");
  const names = (await readdir(path)).sort();
  return Promise.all(names.map(async (name) => [name, await contents(join(path, name))]));
};

/** Runs `then` right after a rename to the folder named `target`. */
const afterRenameTo = async <A>(target: string, then: () => Promise<unknown>, use: () => Promise<A>) => {
  const original = fs.rename;
  let done = false;
  const spy = spyOn(fs, "rename").mockImplementation(async (from, to) => {
    await original(from, to);
    if (!done && basename(String(to)) === basename(target)) {
      done = true;
      await then();
    }
  });
  try {
    const result = await use();
    expect(done).toBe(true);
    return result;
  } finally {
    spy.mockRestore();
  }
};

describe.skipIf(git === null)("removing a workspace", () => {
  test("checks it in place, then moves it to the removal name and to the disposable name", () =>
    withWorkspace(async (w) => {
      const steps: string[] = [];
      const { rename: move, rm: remove } = fs;
      const spies = [
        spyOn(fs, "rename").mockImplementation(async (from, to) => {
          steps.push(`${basename(String(from))} > ${basename(String(to))}`);
          await move(from, to);
        }),
        spyOn(fs, "rm").mockImplementation(async (path, options) => {
          steps.push(`delete ${basename(String(path))}`);
          await remove(path, options);
        }),
      ];
      try {
        const exit = await w.remove(
          Effect.promise(async () => {
            expect(await readFile(w.file, "utf8")).toBe("base\n");
            steps.push("check");
          }),
        );
        expect(exit).toEqual(Exit.succeed(undefined));
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
      const [removal, disposable] = [basename(w.removal), basename(w.disposable)];
      expect(removal).not.toBe(disposable);
      expect(steps.slice(-4)).toEqual([
        "check",
        `fix-cart > ${removal}`,
        `${removal} > ${disposable}`,
        `delete ${disposable}`,
      ]);
      expect(await readdir(w.spaces)).toEqual([]);
    }));

  test("leaves the workspace alone when the check refuses", () =>
    withWorkspace(async (w) => {
      const before = await contents(w.spaces);
      expect(failureOf(await w.remove(Effect.fail("refused")))).toBe("refused");
      expect(await contents(w.spaces)).toEqual(before);
    }));

  test.each([
    ["the workspace", async (w: Place) => rm(w.root, { recursive: true })],
    ["the folder it was in", async (w: Place) => rm(w.spaces, { recursive: true })],
  ] as const)("has nothing to do when %s is gone", async (_name, remove) =>
    withWorkspace(async (w) => {
      await remove(w);
      expect(await w.remove(Effect.die("nothing to check"))).toEqual(Exit.succeed(undefined));
    }),
  );
});

const changes = {
  "a new file": async (folder: string) => writeFile(join(folder, "notes"), "work\n"),
  "an edited file": async (folder: string) => writeFile(join(folder, "file"), "work\n"),
  "an edit of the same size": async (folder: string) => writeFile(join(folder, "file"), "BASE\n"),
  "a new ref": async (folder: string) => {
    await mkdir(join(folder, ".git", "refs", "heads"), { recursive: true });
    await writeFile(join(folder, ".git", "refs", "heads", "work"), `${"1".repeat(40)}\n`);
  },
  "a deleted file": async (folder: string) => unlink(join(folder, "file")),
} as const;

describe.skipIf(git === null)("a workspace that changes while it is removed", () => {
  for (const [kind, change] of Object.entries(changes)) {
    test(`stays when ${kind} appears during the check`, () =>
      withWorkspace(async (w) => {
        let changed: unknown;
        const exit = await w.remove(
          Effect.promise(async () => {
            await change(w.root);
            changed = await contents(w.root);
          }),
        );
        expect(failureOf(exit)).toMatchObject({ reason: "unstable", paths: [w.root] });
        expect(await readdir(w.spaces)).toEqual(["fix-cart"]);
        expect(await contents(w.root)).toEqual(changed);
      }));

    test(`goes back to its place when ${kind} appears during the move`, () =>
      withWorkspace(async (w) => {
        let changed: unknown;
        const exit = await afterRenameTo(
          w.removal,
          async () => {
            await change(w.removal);
            changed = await contents(w.removal);
          },
          () => w.remove(),
        );
        expect(failureOf(exit)).toMatchObject({ reason: "unstable", paths: [w.root] });
        expect(await readdir(w.spaces)).toEqual(["fix-cart"]);
        expect(await contents(w.root)).toEqual(changed);
      }));
  }

  test("is named, not deleted, when something else took its place meanwhile", () =>
    withWorkspace(async (w) => {
      const exit = await afterRenameTo(
        w.removal,
        async () => {
          await writeFile(join(w.removal, "notes"), "work\n");
          await mkdir(w.root);
          await writeFile(join(w.root, "other"), "other\n");
        },
        () => w.remove(),
      );
      expect(failureOf(exit)).toMatchObject({ reason: "path-conflict", paths: [w.removal] });
      expect(String((failureOf(exit) as Error).message)).toContain(JSON.stringify(w.removal));
      expect(await readFile(join(w.removal, "notes"), "utf8")).toBe("work\n");
      expect(await contents(w.root)).toEqual([["other", expect.anything()]]);
    }));

  test("goes back to its place when the removal is cancelled", () =>
    withWorkspace(async (w) => {
      const before = await contents(w.spaces);
      let verifying = false;
      const original = fs.lstat;
      const spy = spyOn(fs, "lstat").mockImplementation(((...args: Parameters<typeof fs.lstat>) => {
        if (String(args[0]) !== w.removal) return original(...args);
        verifying = true;
        return Bun.sleep(150).then(() => original(...args));
      }) as typeof fs.lstat);
      try {
        const exit = await Effect.runPromise(
          Effect.gen(function* () {
            const fiber = yield* Effect.forkChild(
              removeWorkspaceRepository({ pin: w.pin, token, check: Effect.void }),
            );
            while (!verifying) yield* Effect.sleep("2 millis");
            yield* Fiber.interrupt(fiber);
            return yield* Fiber.await(fiber);
          }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
      } finally {
        spy.mockRestore();
      }
      expect(await contents(w.spaces)).toEqual(before);
    }));

  test("goes back to its place when it cannot reach the disposable name", () =>
    withWorkspace(async (w) => {
      const before = await contents(w.spaces);
      const original = fs.rename;
      const spy = spyOn(fs, "rename").mockImplementation(async (from, to) => {
        if (basename(String(to)) === basename(w.disposable))
          throw Object.assign(new Error("simulated"), { code: "EIO" });
        await original(from, to);
      });
      try {
        expect(failureOf(await w.remove())).toMatchObject({
          reason: "git-failed",
          message: expect.stringContaining(JSON.stringify(w.root)),
        });
      } finally {
        spy.mockRestore();
      }
      expect(await contents(w.spaces)).toEqual(before);
      expect(await w.remove()).toEqual(Exit.succeed(undefined));
      expect(await readdir(w.spaces)).toEqual([]);
    }));

  test("says why it could not go back to its place", () =>
    withWorkspace(async (w) => {
      const original = fs.rename;
      const spy = spyOn(fs, "rename").mockImplementation(async (from, to) => {
        if (basename(String(from)) === basename(w.removal))
          throw Object.assign(new Error("simulated"), { code: "EIO" });
        await original(from, to);
      });
      try {
        expect(failureOf(await w.remove())).toMatchObject({
          reason: "path-conflict",
          message: expect.stringContaining("(EIO)"),
          paths: [w.removal],
        });
      } finally {
        spy.mockRestore();
      }
      expect(await w.remove()).toEqual(Exit.succeed(undefined));
    }));

  test("is named when it cannot be deleted, and a second run finishes", () =>
    withWorkspace(async (w) => {
      const original = fs.rm;
      const spy = spyOn(fs, "rm").mockImplementation(async (path, options) => {
        if (basename(String(path)) === basename(w.disposable))
          throw Object.assign(new Error("simulated"), { code: "EACCES" });
        await original(path, options);
      });
      try {
        expect(failureOf(await w.remove())).toMatchObject({
          reason: "git-failed",
          message: expect.stringMatching(/^Lando could not delete ".*EACCES/u),
          paths: [w.disposable],
        });
      } finally {
        spy.mockRestore();
      }
      expect(await w.remove()).toEqual(Exit.succeed(undefined));
      expect(await readdir(w.spaces)).toEqual([]);
    }));
});

describe.skipIf(git === null)("a killed removal", () => {
  const kill = async (w: Place, moment: string) => {
    const child = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "workspace-remove-child.ts"),
        JSON.stringify(w.pin),
        token,
        basename(w.removal),
        basename(w.disposable),
        moment,
      ],
      { stdout: "inherit", stderr: "inherit" },
    );
    expect(await child.exited).not.toBe(0);
  };

  test.each([
    ["before the first rename", "fix-cart", true],
    ["after the first rename", "removal", true],
    ["after the second rename", "disposable", false],
    ["halfway through the delete", "disposable", false],
  ] as const)("%s finishes on a second run", async (moment, where, checkedAgain) =>
    withWorkspace(async (w) => {
      await kill(w, moment);
      expect(await readdir(w.spaces)).toEqual([basename(where === "fix-cart" ? w.root : w[where])]);

      let checks = 0;
      const exit = await w.remove(
        Effect.promise(async () => {
          checks += 1;
          expect(await readFile(w.file, "utf8")).toBe("base\n");
          expect(await readdir(w.spaces)).toEqual(["fix-cart"]);
        }),
      );

      expect(exit).toEqual(Exit.succeed(undefined));
      expect(checks).toBe(checkedAgain ? 1 : 0);
      expect(await readdir(w.spaces)).toEqual([]);
    }),
  );

  test("puts work that was never checked back in its place", () =>
    withWorkspace(async (w) => {
      await kill(w, "after the first rename");
      await writeFile(join(w.removal, "notes"), "work\n");
      expect(failureOf(await w.remove(Effect.fail("untracked")))).toBe("untracked");
      expect(await readdir(w.spaces)).toEqual(["fix-cart"]);
      expect(await readFile(join(w.root, "notes"), "utf8")).toBe("work\n");
    }));

  test.each([[], ["other"]])("names the folder it left when its place is taken", (...files) =>
    withWorkspace(async (w) => {
      await kill(w, "after the first rename");
      await mkdir(w.root);
      for (const file of files) await writeFile(join(w.root, file), "other\n");
      const before = await contents(w.spaces);
      expect(failureOf(await w.remove())).toMatchObject({ reason: "path-conflict", paths: [w.removal] });
      expect(await contents(w.spaces)).toEqual(before);
    }),
  );

  test("deletes what it left even when another folder took its place", () =>
    withWorkspace(async (w) => {
      await kill(w, "halfway through the delete");
      await mkdir(w.root);
      await writeFile(join(w.root, "other"), "other\n");
      expect(await w.remove(Effect.die("not ours to check"))).toEqual(Exit.succeed(undefined));
      expect(await readdir(w.spaces)).toEqual(["fix-cart"]);
      expect(await readFile(join(w.root, "other"), "utf8")).toBe("other\n");
    }));
});

describe.skipIf(git === null)("a folder that is not this workspace", () => {
  const moveAway = (w: Place) => rename(w.root, join(w.spaces, "..", "moved"));
  const moved = (w: Place) => join(w.spaces, "..", "moved");

  test.each([
    [
      "another repository",
      async (w: Place, f: Fixture) => {
        await moveAway(w);
        const other = await f.init("other");
        await f.file(other, "file", "other\n");
        f.commit(other);
        await rename(other, w.root);
      },
    ],
    [
      "a file",
      async (w: Place) => {
        await moveAway(w);
        await writeFile(w.root, "other\n");
      },
    ],
    [
      "a link to another repository",
      async (w: Place, f: Fixture) => {
        await moveAway(w);
        await symlink(join(f.root, "source"), w.root, "dir");
      },
    ],
  ] as const)("is left alone, and nothing is left to remove: %s", async (_name, replace) =>
    withWorkspace(async (w, f) => {
      await replace(w, f);
      const before = await contents(f.root);
      expect(await w.remove(Effect.die("not ours to check"))).toEqual(Exit.succeed(undefined));
      expect(await contents(f.root)).toEqual(before);
    }),
  );

  test.each([
    [
      "a copy of the workspace",
      async (w: Place) => {
        await moveAway(w);
        await cp(moved(w), w.root, { recursive: true });
      },
    ],
    [
      "a link to the moved workspace",
      async (w: Place) => {
        await moveAway(w);
        await symlink(moved(w), w.root, "dir");
      },
    ],
    [
      "the workspace with another record in it",
      async (w: Place) => writeFile(join(w.root, ".git", "lando-workspace"), "ws_other\n"),
    ],
    [
      "the workspace with another Git folder",
      async (w: Place) => {
        await cp(join(w.root, ".git"), join(w.root, "git"), { recursive: true });
        await rm(join(w.root, ".git"), { recursive: true });
        await rename(join(w.root, "git"), join(w.root, ".git"));
      },
    ],
    [
      "a link in place of the folder it was in",
      async (w: Place) => {
        await rename(w.spaces, moved(w));
        await symlink(moved(w), w.spaces, "dir");
      },
    ],
  ] as const)("is refused and left alone: %s", async (_name, replace) =>
    withWorkspace(async (w, f) => {
      await replace(w);
      const before = await contents(f.root);
      expect(failureOf(await w.remove(Effect.die("not ours to check")))).toMatchObject({
        _tag: "GitRepositoryError",
        reason: "git-redirected",
      });
      expect(await contents(f.root)).toEqual(before);
    }),
  );

  test.each(["folder", "file", "link"] as const)("is named at the removal name: a %s", async (kind) =>
    withWorkspace(async (w, f) => {
      const other = join(f.root, "source");
      if (kind === "folder") await cp(other, w.removal, { recursive: true });
      if (kind === "file") await writeFile(w.removal, "other\n");
      if (kind === "link") await symlink(other, w.removal, "dir");
      for (const present of [true, false]) {
        if (!present) await moveAway(w);
        const before = await contents(f.root);
        expect(failureOf(await w.remove())).toMatchObject({ reason: "path-conflict", paths: [w.removal] });
        expect(await contents(f.root)).toEqual(before);
      }
    }),
  );

  test("keeps its files when a link to it has the disposable name", () =>
    withWorkspace(async (w, f) => {
      const other = join(f.root, "source");
      const before = await contents(other);
      await symlink(other, w.disposable, "dir");
      expect(await w.remove()).toEqual(Exit.succeed(undefined));
      expect(await readdir(w.spaces)).toEqual([]);
      expect(await contents(other)).toEqual(before);
    }));

  test("is put back when it takes the workspace's place during the check", () =>
    withWorkspace(async (w, f) => {
      const other = await contents(join(f.root, "source"));
      const exit = await w.remove(
        Effect.promise(async () => {
          await moveAway(w);
          await cp(join(f.root, "source"), w.root, { recursive: true });
        }),
      );
      expect(failureOf(exit)).toMatchObject({ reason: "unstable" });
      expect(await readdir(w.spaces)).toEqual(["fix-cart"]);
      expect(await contents(w.root)).toEqual(other);
      expect(await readFile(join(moved(w), "file"), "utf8")).toBe("base\n");
    }));

  // Windows does not rename a folder that is open.
  test.skipIf(process.platform === "win32")(
    "is left alone when a link replaces the parent folder during the check",
    () =>
      withWorkspace(async (w, f) => {
        const elsewhere = join(f.root, "elsewhere");
        await mkdir(elsewhere);
        await cp(join(f.root, "source"), join(elsewhere, "fix-cart"), { recursive: true });
        const before = [await contents(elsewhere), await contents(w.spaces)];
        const exit = await w.remove(
          Effect.promise(async () => {
            await rename(w.spaces, moved(w));
            await symlink(elsewhere, w.spaces, "dir");
          }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect([await contents(elsewhere), await contents(moved(w))]).toEqual(before);
      }),
  );
});

describe.skipIf(git === null || process.platform === "win32" || process.getuid?.() === 0)(
  "folder permissions",
  () => {
    const folderIn = async (w: Place, name: string, mode: number, files: readonly string[] = ["file"]) => {
      const folder = join(w.root, name);
      await mkdir(folder, { recursive: true });
      for (const file of files) await writeFile(join(folder, file), "data\n");
      await chmod(folder, mode);
      return folder;
    };
    /** Runs as if every file belonged to someone else. */
    const asAnotherUser = async <A>(use: () => Promise<A>) => {
      const spy = spyOn(process, "getuid").mockReturnValue((process.getuid?.() ?? 0) + 1);
      try {
        return await use();
      } finally {
        spy.mockRestore();
      }
    };

    test("a workspace with read-only folders of its own is removed", () =>
      withWorkspace(async (w) => {
        await folderIn(w, "sites/default", 0o555);
        await chmod(join(w.root, "sites"), 0o555);
        expect(await Effect.runPromise(undeletableFolders(w.root))).toEqual([]);
        expect(await w.remove()).toEqual(Exit.succeed(undefined));
        expect(await readdir(w.spaces)).toEqual([]);
      }));

    test("a folder of its own that cannot be read is named, and the workspace stays", () =>
      withWorkspace(async (w) => {
        const closed = await folderIn(w, "closed", 0);
        expect(await Effect.runPromise(undeletableFolders(w.root))).toEqual([]);
        expect(failureOf(await w.remove(Effect.die("not read yet")))).toMatchObject({
          reason: "git-failed",
          message: expect.stringContaining(JSON.stringify(closed)),
        });
        expect(await readdir(w.spaces)).toEqual(["fix-cart"]);
        await chmod(closed, 0o755);
      }));

    test("finds another user's folders that cannot be read or emptied, and follows no link", () =>
      withWorkspace(async (w, f) => {
        const outside = join(f.root, "outside");
        await mkdir(outside);
        await writeFile(join(outside, "keep"), "keep\n");
        await chmod(outside, 0o555);
        await symlink(outside, join(w.root, "link"));
        const found = [
          await folderIn(w, "database", 0),
          await folderIn(w, "nested/cache", 0o555),
          await folderIn(w, "sticky", 0o1777),
        ];
        await folderIn(w, "empty", 0o555, []);
        await folderIn(w, "empty-sticky", 0o1777, []);
        await folderIn(w, "shared", 0o777);
        expect(await Effect.runPromise(undeletableFolders(w.root))).toEqual([]);
        const folders = await asAnotherUser(() => Effect.runPromise(undeletableFolders(w.root)));
        expect(folders.toSorted()).toEqual(found);
        const root = spyOn(process, "getuid").mockReturnValue(0);
        try {
          expect(await Effect.runPromise(undeletableFolders(w.root))).toEqual([]);
        } finally {
          root.mockRestore();
        }
        for (const folder of [...found, outside]) await chmod(folder, 0o755);
      }));

    // Only Linux allows these names.
    test.skipIf(process.platform !== "linux")("reads folder names that are not valid UTF-8", () =>
      withWorkspace(async (w) => {
        const bad = Buffer.from([0x63, 0x61, 0x66, 0xe9]);
        const below = (folder: string) => Buffer.concat([Buffer.from(`${folder}/`), bad]);
        const readOnly = below(w.root);
        await mkdir(readOnly);
        await writeFile(Buffer.concat([readOnly, Buffer.from("/file")]), "data\n");
        await chmod(readOnly, 0o555);
        const sticky = await folderIn(w, "sticky", 0o1777, []);
        await writeFile(below(sticky), "data\n");

        const folders = await asAnotherUser(() => Effect.runPromise(undeletableFolders(w.root)));
        expect(folders.toSorted()).toEqual([readOnly.toString(), sticky].sort());

        expect(await w.remove()).toEqual(Exit.succeed(undefined));
        expect(await readdir(w.spaces)).toEqual([]);
      }),
    );

    test("a mounted file system refuses the removal, also when it came while the folder was checked", () =>
      withWorkspace(async (w) => {
        await mkdir(join(w.root, "data"));
        const before = await contents(w.spaces);
        const refused = {
          message: expect.stringContaining(JSON.stringify(join(w.root, "data"))),
          remediation: `umount '${join(w.root, "data")}'`,
          paths: [join(w.root, "data")],
        };
        await withMounts([join(w.root, "data")], async () => {
          expect(failureOf(await w.remove(Effect.die("not checked yet")))).toMatchObject(refused);
        });
        // The mount moves along with the folder.
        await withMounts([join(w.removal, "data")], async () => {
          expect(failureOf(await w.remove())).toMatchObject(refused);
        });
        expect(await contents(w.spaces)).toEqual(before);
      }));

    test("another user's folders refuse the removal before anything moves", () =>
      withWorkspace(async (w) => {
        const folders: string[] = [];
        for (const name of ["a", "b", "c", "d", "e"]) folders.push(await folderIn(w, name, 0o555));
        const before = await contents(w.spaces);
        const failure = failureOf(await asAnotherUser(() => w.remove(Effect.die("nothing to check"))));
        expect(failure).toMatchObject({ reason: "git-failed", paths: folders });
        const { message, remediation } = failure as { message: string; remediation: string };
        expect(folders.filter((folder) => message.includes(JSON.stringify(folder)))).toHaveLength(3);
        expect(message).toContain("2 more");
        const owner = `${(process.getuid?.() ?? 0) + 1}:${process.getgid?.()}`;
        expect(remediation).toContain(`sudo chown -R ${owner} '${w.root}'`);
        expect(await contents(w.spaces)).toEqual(before);
        for (const folder of folders) await chmod(folder, 0o755);
        expect(await w.remove()).toEqual(Exit.succeed(undefined));
      }));
  },
);
