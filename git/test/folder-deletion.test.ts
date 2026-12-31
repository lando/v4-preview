import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mountedFolders } from "@lando/git/folder-deletion";
import { Effect } from "effect";
import { withMounts } from "./mounts.ts";

const mounted = (root: string) => Effect.runPromise(mountedFolders(root));

describe.skipIf(process.platform === "win32")("file systems mounted in a folder", () => {
  test("are read from the kernel's list, the deepest first", async () => {
    const root = "/home/me/shop.workspaces/fix-cart";
    const inside = [`${root}/data`, `${root}/data/my remote\\files`, `${root}/a/b/c`];
    await withMounts([...inside, `${root}-2/data`, "/home/me"], async () => {
      expect(await mounted(root)).toEqual([`${root}/a/b/c`, `${root}/data/my remote\\files`, `${root}/data`]);
    });
    await withMounts([root], async () => expect(await mounted(root)).toEqual([root]));
  });

  test("are found by their device where the kernel has no list, and nothing in them is read", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lando-mounts-")));
    const remote = join(root, "data", "remote");
    await mkdir(join(remote, "below"), { recursive: true });
    const { lstat } = fs;
    const seen: string[] = [];
    const spy = spyOn(fs, "lstat").mockImplementation((async (...args: Parameters<typeof fs.lstat>) => {
      const info = await lstat(...args);
      const path = String(args[0]);
      seen.push(path);
      if (path.startsWith(remote)) Object.defineProperty(info, "dev", { value: 1n });
      return info;
    }) as typeof fs.lstat);
    try {
      await withMounts("no list", async () => expect(await mounted(root)).toEqual([remote]));
      expect(seen).not.toContain(join(remote, "below"));
    } finally {
      spy.mockRestore();
      await rm(root, { recursive: true });
    }
  });
});
