import { expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { withTree } from "./host-tree-copy-fixture.ts";
import { hostTransfer, moveLocal, runLocal } from "./local-provider-free-fixture.ts";

test("copies a directory through a linked source root", () =>
  withTree(async (source, target, root) => {
    await fs.writeFile(join(source, "marker"), "linked source");
    const alias = join(root, "source-link");
    await fs.symlink(source, alias, "junction");

    const result = await runLocal(root, moveLocal(hostTransfer(alias, target)));

    expect(result.sizeBytes).toBe(13);
    expect(await fs.readFile(join(target, "marker"), "utf8")).toBe("linked source");
  }));

test("refuses a linked destination root even with overwrite enabled", () =>
  withTree(async (source, target, root) => {
    await fs.writeFile(join(source, "marker"), "do not copy");
    const outside = join(root, "outside");
    await fs.mkdir(outside);
    await fs.symlink(outside, target, "junction");

    const result = await runLocal(root, moveLocal(hostTransfer(source, target)).pipe(Effect.result));

    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "DataTransferError", toEndpoint: `hostPath:${target}` },
    });
    expect(await fs.realpath(target)).toBe(outside);
    expect(await fs.readdir(outside)).toEqual([]);
  }));

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "preserves a link whose target cannot be resolved through a locked directory",
  () =>
    withTree(async (source, target, root) => {
      const locked = join(root, "locked");
      const linkText = "../locked/file";
      await fs.mkdir(locked);
      await fs.writeFile(join(locked, "file"), "private");
      await fs.symlink(linkText, join(source, "link"));
      await fs.chmod(locked, 0o000);
      try {
        await expect(fs.realpath(join(source, "link"))).rejects.toHaveProperty("code", "EACCES");

        const result = await runLocal(root, moveLocal(hostTransfer(source, target)));

        expect(result.sizeBytes).toBe(0);
        expect(await fs.readlink(join(target, "link"))).toBe(linkText);
      } finally {
        await fs.chmod(locked, 0o700);
      }
    }),
);
