import { describe, expect, test } from "bun:test";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type PublishedEntry,
  publishPreparedStage,
  rollbackPublication,
} from "../../src/cli/commands/plugin-new-publish.ts";
import { copyExclusive, witnessOf } from "../../src/plugins/authoring-kit/exclusive.ts";

const temporary = async (body: (root: string) => Promise<void>): Promise<void> => {
  const root = await mkdtemp(join(tmpdir(), "lando-stage-publish-"));
  try {
    await body(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const writeFileAt = async (root: string, path: string, content: string): Promise<void> => {
  const target = join(root, path);
  await mkdir(join(target, ".."), { recursive: true });
  await writeFile(target, content);
};

const modeOf = async (path: string): Promise<number> => (await lstat(path)).mode & 0o777;

describe("prepared stage publication", () => {
  test("takes back the entries it created when a later destination entry conflicts", async () => {
    await temporary(async (root) => {
      // Given: a stage with an early file, a directory, and a later file the destination holds.
      const stage = join(root, "stage");
      await writeFileAt(stage, "package.json", '{"name":"fixture"}\n');
      await writeFileAt(stage, "src/index.ts", "export const ok = true;\n");
      await writeFileAt(stage, "z-last.txt", "from the stage\n");
      const destination = join(root, "destination");
      await writeFileAt(destination, "z-last.txt", "the user's file\n");

      // When
      const failure = await publishPreparedStage(stage, destination).catch((cause: unknown) => cause);

      // Then: the earlier entries are gone, the conflicting one is untouched, nothing else exists.
      expect(failure).toBeInstanceOf(Error);
      expect(String((failure as Error).message)).toContain("z-last.txt");
      expect(await readdir(destination)).toEqual(["z-last.txt"]);
      expect(await readFile(join(destination, "z-last.txt"), "utf8")).toBe("the user's file\n");
      await expect(lstat(join(destination, "src"))).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  test("never deletes a destination directory it did not create", async () => {
    await temporary(async (root) => {
      // Given: the destination already holds a directory with a user file.
      const stage = join(root, "stage");
      await writeFileAt(stage, "package.json", '{"name":"fixture"}\n');
      await writeFileAt(stage, "src/index.ts", "export const ok = true;\n");
      const destination = join(root, "destination");
      await writeFileAt(destination, "src/user.txt", "the user's file\n");

      // When
      const failure = await publishPreparedStage(stage, destination).catch((cause: unknown) => cause);

      // Then: the early file went, the existing directory and its file survived.
      expect(failure).toBeInstanceOf(Error);
      expect(await readdir(destination)).toEqual(["src"]);
      expect(await readFile(join(destination, "src/user.txt"), "utf8")).toBe("the user's file\n");
      expect(await readdir(join(destination, "src"))).toEqual(["user.txt"]);
    });
  });

  test("keeps the executable mode of a published file", async () => {
    await temporary(async (root) => {
      // Given: a stage holding an executable script.
      const stage = join(root, "stage");
      await writeFileAt(stage, "bin/run.sh", "#!/bin/sh\nexit 0\n");
      if (process.platform !== "win32") await chmod(join(stage, "bin/run.sh"), 0o755);
      const destination = join(root, "destination");
      await mkdir(destination);

      // When
      await publishPreparedStage(stage, destination);

      // Then
      if (process.platform === "win32")
        expect(await readFile(join(destination, "bin/run.sh"), "utf8")).toContain("exit 0");
      else expect(await modeOf(join(destination, "bin/run.sh"))).toBe(0o755);
    });
  });

  test("refuses a stage that holds a linked directory before publishing anything", async () => {
    await temporary(async (root) => {
      // Given: a staged scaffold with a directory link, which Lando cannot publish exclusively.
      const external = await mkdtemp(join(tmpdir(), "lando-stage-external-"));
      try {
        const stage = join(root, "stage");
        await writeFileAt(stage, "package.json", '{"name":"fixture"}\n');
        await symlink(external, join(stage, "linked"), "junction");
        const destination = join(root, "destination");
        await mkdir(destination);

        // When
        const failure = await publishPreparedStage(stage, destination).catch((cause: unknown) => cause);

        // Then
        expect(failure).toBeInstanceOf(Error);
        expect(String((failure as Error).message)).toContain("not a regular file or directory");
        expect(await readdir(destination)).toEqual([]);
      } finally {
        await rm(external, { recursive: true, force: true });
      }
    });
  });
});

describe("publication rollback", () => {
  test("takes back a completed file published through the exclusive-copy fallback", async () => {
    await temporary(async (root) => {
      const stage = join(root, "stage");
      await writeFileAt(stage, "asset.txt", "prepared contents\n");
      const destination = join(root, "destination");
      await mkdir(destination);
      const rootWitness = await witnessOf(destination, "dir");
      if (rootWitness === undefined) throw new Error("Expected destination directory");
      const created: PublishedEntry[] = [];
      await copyExclusive(join(stage, "asset.txt"), join(destination, "asset.txt"), ({ witness }) =>
        created.push({ kind: "file", witness }),
      );

      const preserved = await rollbackPublication(created, new Map([[destination, rootWitness]]));

      expect(preserved).toEqual([]);
      expect(await readdir(destination)).toEqual([]);
      expect(await readFile(join(stage, "asset.txt"), "utf8")).toBe("prepared contents\n");
    });
  });

  test("removes unchanged entries and preserves a file edited in place", async () => {
    await temporary(async (root) => {
      // Given: two published files, one of them rewritten after publication.
      const destination = join(root, "destination");
      await mkdir(destination);
      await writeFileAt(destination, "untouched.txt", "as published\n");
      await writeFileAt(destination, "edited.txt", "as published\n");
      const rootWitness = await witnessOf(destination, "dir");
      const untouched = await witnessOf(join(destination, "untouched.txt"));
      const edited = await witnessOf(join(destination, "edited.txt"));
      if (rootWitness === undefined || untouched === undefined || edited === undefined)
        throw new Error("Expected witnesses for the published entries.");
      await writeFile(join(destination, "edited.txt"), "the user changed this, and it is longer\n");

      // When
      const preserved = await rollbackPublication(
        [
          { kind: "file", witness: untouched },
          { kind: "file", witness: edited },
        ],
        new Map([[destination, rootWitness]]),
      );

      // Then: only the file nobody touched is removed, and the edit is reported.
      expect(await readdir(destination)).toEqual(["edited.txt"]);
      expect(await readFile(join(destination, "edited.txt"), "utf8")).toBe(
        "the user changed this, and it is longer\n",
      );
      expect(preserved).toEqual([join(destination, "edited.txt")]);
    });
  });

  test("never deletes through a directory that was replaced", async () => {
    await temporary(async (root) => {
      // Given: a published entry whose parent directory was replaced while the entry itself
      // was moved into the replacement, so only the parent tells the two apart.
      const destination = join(root, "destination");
      const parent = join(destination, "src");
      await mkdir(parent, { recursive: true });
      await writeFileAt(destination, "src/index.ts", "as published\n");
      const rootWitness = await witnessOf(destination, "dir");
      const parentWitness = await witnessOf(parent, "dir");
      const child = await witnessOf(join(parent, "index.ts"));
      if (rootWitness === undefined || parentWitness === undefined || child === undefined)
        throw new Error("Expected witnesses for the published entries.");
      await rename(parent, join(destination, "src-old"));
      await mkdir(parent);
      await rename(join(destination, "src-old", "index.ts"), join(parent, "index.ts"));
      await rm(join(destination, "src-old"), { recursive: true, force: true });

      // When
      const preserved = await rollbackPublication(
        [{ kind: "file", witness: child }],
        new Map([
          [destination, rootWitness],
          [parent, parentWitness],
        ]),
      );

      // Then: the replacement survives and is reported.
      expect(await readFile(join(parent, "index.ts"), "utf8")).toBe("as published\n");
      expect(preserved).toEqual([join(parent, "index.ts")]);
    });
  });

  test("keeps a created directory that gained an entry", async () => {
    await temporary(async (root) => {
      // Given: a created directory holding a file Lando did not publish.
      const destination = join(root, "destination");
      await mkdir(destination);
      const directory = join(destination, "docs");
      await mkdir(directory);
      const rootWitness = await witnessOf(destination, "dir");
      const directoryWitness = await witnessOf(directory, "dir");
      if (rootWitness === undefined || directoryWitness === undefined)
        throw new Error("Expected witnesses for the published directories.");
      await writeFile(join(directory, "user.txt"), "the user's file\n");

      // When
      const preserved = await rollbackPublication(
        [{ kind: "dir", witness: directoryWitness }],
        new Map([
          [destination, rootWitness],
          [directory, directoryWitness],
        ]),
      );

      // Then
      expect(await readFile(join(directory, "user.txt"), "utf8")).toBe("the user's file\n");
      expect(preserved).toEqual([directory]);
    });
  });
});
