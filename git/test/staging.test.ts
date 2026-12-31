import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { type StageDirectory, prepareStageDirectory } from "@lando/state-store/stage-claims";
import { Effect } from "effect";
import { gitStages, removeGitFolder } from "../src/staging.ts";

setDefaultTimeout(30_000);

const access = { enforce: async () => {}, verify: async () => {} };
const uuid = "11111111-1111-4111-8111-111111111111";

const withStaging = async (body: (staging: StageDirectory, root: string) => Promise<void>) => {
  const root = await fs.mkdtemp(join(await fs.realpath(tmpdir()), "lando-git-staging-"));
  try {
    await body(await prepareStageDirectory(access, join(root, "stages")), root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
};

const session = (staging: StageDirectory, use: (path: string) => Promise<unknown>) =>
  Effect.runPromise(
    gitStages.reserve(staging, "git-session").pipe(
      Effect.tap((path) => Effect.promise(() => use(path))),
      Effect.scoped,
    ),
  );

/** Git leaves its objects read-only. */
const writeObject = async (path: string) => {
  await fs.mkdir(join(path, "objects"), { recursive: true, mode: 0o700 });
  await fs.writeFile(join(path, "objects", "pack"), "object");
  await fs.chmod(join(path, "objects", "pack"), 0o444);
};

test("a finished operation removes its Git directory without following links out of it", () =>
  withStaging(async (staging, root) => {
    const outside = join(root, "outside");
    await fs.mkdir(outside);
    await fs.writeFile(join(outside, "keep"), "keep");
    if (process.platform !== "win32") await fs.chmod(join(outside, "keep"), 0o444);

    await session(staging, async (path) => {
      await writeObject(path);
      await fs.symlink(outside, join(path, "link"), "junction");
    });

    expect(await fs.readdir(staging.path)).toEqual([]);
    expect(await fs.readFile(join(outside, "keep"), "utf8")).toBe("keep");
  }));

test.skipIf(process.platform === "win32")(
  "a finished operation removes folders without write or read permission, and changes none outside",
  () =>
    withStaging(async (staging, root) => {
      const outside = join(root, "outside");
      await fs.mkdir(outside);
      await fs.writeFile(join(outside, "keep"), "keep");
      await fs.chmod(outside, 0o555);

      await session(staging, async (path) => {
        for (const mode of [0o555, 0o400, 0]) {
          const folder = join(path, `mode-${mode}`);
          await fs.mkdir(join(folder, "nested"), { recursive: true });
          await fs.writeFile(join(folder, "nested", "file"), "file");
          await fs.symlink(outside, join(folder, "link"));
          await fs.chmod(join(folder, "nested"), mode);
          await fs.chmod(folder, mode);
        }
        await fs.chmod(path, 0o555);
      });

      expect(await fs.readdir(staging.path)).toEqual([]);
      expect((await fs.stat(outside)).mode & 0o777).toBe(0o555);
      await fs.chmod(outside, 0o755);
    }),
);

test.skipIf(process.platform === "win32")(
  "a link that cannot be removed leaves the folder it leads to unchanged",
  () =>
    withStaging(async (staging, root) => {
      const outside = join(root, "outside");
      await fs.mkdir(outside, { mode: 0o755 });
      const link = join(staging.path, "link");
      await fs.symlink(outside, link);
      const refused = spyOn(fs, "rm").mockRejectedValue(
        Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" }),
      );
      try {
        await expect(removeGitFolder(link)).rejects.toMatchObject({ code: "EACCES" });
      } finally {
        refused.mockRestore();
      }
      expect((await fs.stat(outside)).mode & 0o777).toBe(0o755);
    }),
);

test.skipIf(process.platform === "win32")(
  "a link that replaces a folder while it is cleaned leaves what it leads to unchanged",
  () =>
    withStaging(async (staging, root) => {
      const outside = join(root, "outside");
      await fs.mkdir(join(outside, "nested"), { recursive: true, mode: 0o755 });
      const stage = join(staging.path, "stage");
      const swapped = join(stage, "swapped");
      await fs.mkdir(swapped, { recursive: true });
      await fs.writeFile(join(swapped, "file"), "file");
      await fs.chmod(swapped, 0o555);
      const { chmod, open } = fs;
      let done = false;
      const swap = async (path: unknown) => {
        if (done || String(path) !== swapped) return;
        done = true;
        await chmod(swapped, 0o755);
        await fs.rename(swapped, join(root, "moved"));
        await fs.symlink(outside, swapped);
      };
      const spies = [
        spyOn(fs, "chmod").mockImplementation(async (path, mode) => {
          await swap(path);
          return chmod(path, mode);
        }),
        spyOn(fs, "open").mockImplementation(async (path, flags, mode) => {
          await swap(path);
          return open(path, flags, mode);
        }),
      ];
      try {
        await removeGitFolder(stage);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
      expect(done).toBe(true);
      expect(await fs.readdir(staging.path)).toEqual([]);
      for (const folder of [outside, join(outside, "nested")])
        expect((await fs.stat(folder)).mode & 0o777).toBe(0o755);
    }),
);

test("a sweep removes a dead process's Git directory and keeps live and foreign stages", () =>
  withStaging(async (staging) => {
    // A killed process leaves its claim unlocked.
    const dead = `git-session-${uuid}`;
    await writeObject(join(staging.path, dead));
    await fs.writeFile(join(staging.path, `${dead}.lck`), "", { mode: 0o600 });
    const foreign = [`.lando-stage-archive-${uuid}`, `bundle-${uuid}`, `run-${uuid}`];
    for (const name of foreign) {
      await fs.writeFile(join(staging.path, name), "someone else's");
      await fs.writeFile(join(staging.path, `${name}.lck`), "", { mode: 0o600 });
    }
    const kept = foreign.flatMap((name) => [name, `${name}.lck`]);

    await session(staging, async (path) => {
      await writeObject(path);
      await Effect.runPromise(gitStages.sweep(staging));
      const live = basename(path);
      expect((await fs.readdir(staging.path)).sort()).toEqual([...kept, live, `${live}.lck`].sort());
    });

    expect((await fs.readdir(staging.path)).sort()).toEqual(kept.sort());
  }));

test("a Git directory that cannot be removed keeps its claim for the next sweep", () =>
  withStaging(async (staging) => {
    const rm = fs.rm;
    const refused = spyOn(fs, "rm").mockImplementation(async (path, options) => {
      if (basename(String(path)).startsWith("git-session-"))
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      return rm(path, options);
    });
    await session(staging, writeObject).finally(() => refused.mockRestore());
    expect((await fs.readdir(staging.path)).length).toBe(2);

    await Effect.runPromise(gitStages.sweep(staging));

    expect(await fs.readdir(staging.path)).toEqual([]);
  }));
