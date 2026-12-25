import { afterEach, expect, test } from "bun:test";
import { type FileHandle, mkdir, mkdtemp, open, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { readAuxiliaryScaffoldContent } from "../../src/recipes/init-pipeline/files.ts";

const roots: string[] = [];

const temporary = async (): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "lando-init-files-"));
  roots.push(root);
  return root;
};

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("reads a relative template source as bytes from the recipe root", async () => {
  const sourceRoot = await temporary();
  await mkdir(join(sourceRoot, "templates"));
  await Bun.write(join(sourceRoot, "templates", "notice.tmpl"), "app={{ app.name }}\n");

  const content = await readAuxiliaryScaffoldContent({
    file: { src: "templates/notice.tmpl", dest: "notice.txt" },
    sourceRoot,
  });

  expect(content).toEqual(new TextEncoder().encode("app={{ app.name }}\n"));
});

test("rejects a relative auxiliary source that escapes the recipe root", async () => {
  const sourceRoot = await temporary();
  const outside = join(await temporary(), "outside.txt");
  await Bun.write(outside, "outside");

  await expect(
    readAuxiliaryScaffoldContent({
      file: { src: relative(sourceRoot, outside), dest: "outside.txt" },
      sourceRoot,
    }),
  ).rejects.toThrow("inside the recipe root");
});

test("rejects an absolute auxiliary source outside the recipe root", async () => {
  const sourceRoot = await temporary();
  const outside = join(await temporary(), "outside.txt");
  await Bun.write(outside, "outside");

  await expect(
    readAuxiliaryScaffoldContent({
      file: { src: outside, dest: "outside.txt" },
      sourceRoot,
    }),
  ).rejects.toThrow("inside the recipe root");
});

test("rejects a disk auxiliary source without a recipe root or content source", async () => {
  const source = join(await temporary(), "source.txt");
  await Bun.write(source, "source");

  await expect(
    readAuxiliaryScaffoldContent({
      file: { src: source, dest: "source.txt" },
    }),
  ).rejects.toThrow("recipe root or content source");
});

test("does not follow a relative auxiliary source symlink", async () => {
  const sourceRoot = await temporary();
  await Bun.write(join(sourceRoot, "target.txt"), "target");
  await symlink("target.txt", join(sourceRoot, "link.txt"));

  await expect(
    readAuxiliaryScaffoldContent({
      file: { src: "link.txt", dest: "link.txt" },
      sourceRoot,
    }),
  ).rejects.toThrow("symlink");
});

test("rejects a source when its validated parent is replaced before open", async () => {
  // Given a validated source parent and an attacker-controlled replacement.
  const sourceRoot = await temporary();
  const sourceParent = join(sourceRoot, "templates");
  const parkedParent = join(sourceRoot, "templates-original");
  const outsideParent = await temporary();
  await mkdir(sourceParent);
  await Bun.write(join(sourceParent, "notice.txt"), "trusted");
  await Bun.write(join(outsideParent, "notice.txt"), "attacker-controlled");
  let openedHandle: FileHandle | undefined;

  // When the parent is replaced after validation but before the pathname opens.
  const result = readAuxiliaryScaffoldContent({
    file: { src: "templates/notice.txt", dest: "notice.txt" },
    sourceRoot,
    openSource: async (path: string, flags: number) => {
      await rename(sourceParent, parkedParent);
      await symlink(outsideParent, sourceParent);
      openedHandle = await open(path, flags);
      return openedHandle;
    },
  });

  // Then no replacement bytes are accepted and the rejected handle is closed.
  await expect(result).rejects.toThrow("changed during open");
  expect(openedHandle).toBeDefined();
  if (openedHandle === undefined) throw new TypeError("Expected the injected source opener to run.");
  await expect(openedHandle.stat()).rejects.toThrow();
});

test("rejects a source below an in-tree parent symlink", async () => {
  // Given a source reached through an in-tree directory link.
  const sourceRoot = await temporary();
  await mkdir(join(sourceRoot, "real"));
  await Bun.write(join(sourceRoot, "real/asset"), "bytes");
  await symlink(join(sourceRoot, "real"), join(sourceRoot, "linked"));
  // When acquiring its bytes, then the parent link is rejected even inside the root.
  await expect(
    readAuxiliaryScaffoldContent({
      sourceRoot,
      file: { src: "linked/asset", dest: "asset" },
    }),
  ).rejects.toThrow("symlink");
});

test("rejects a regular source replaced between validation and open", async () => {
  // Given a source with a validated inode.
  const sourceRoot = await temporary();
  const path = join(sourceRoot, "asset");
  await Bun.write(path, "trusted");
  // When the pathname is replaced with a different regular file before open.
  await expect(
    readAuxiliaryScaffoldContent({
      sourceRoot,
      file: { src: "asset", dest: "asset" },
      openSource: async (source, flags) => {
        await rename(path, join(sourceRoot, "parked"));
        await Bun.write(path, "replacement");
        return open(source, flags);
      },
    }),
  ).rejects.toThrow("changed during open");
});
