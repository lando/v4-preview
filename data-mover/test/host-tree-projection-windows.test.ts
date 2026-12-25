import { expect, spyOn, test } from "bun:test";
import * as sync from "node:fs";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { Effect } from "effect";
import { copy, withTree } from "./host-tree-copy-fixture.ts";

test.serial("refuses a Windows package entry change before writing the first projected file", () =>
  withTree(async (source, destination, root) => {
    const packageRoot = join(root, "external");
    await fs.mkdir(packageRoot);
    await fs.writeFile(join(packageRoot, "module"), "data");
    const initial = await fs.lstat(packageRoot, { bigint: true });
    const platform = process.platform;
    const lstat = sync.lstatSync;
    // Model Windows' unchanged directory timestamp when running the regression on another host.
    const io =
      platform === "win32"
        ? undefined
        : spyOn(sync, "lstatSync").mockImplementation(
            new Proxy(lstat, {
              apply(target, _receiver, [path, options]: Parameters<typeof lstat>) {
                const info = target(path, options);
                if (path === packageRoot && info !== undefined) {
                  Object.defineProperty(info, "ctimeNs", { value: initial.ctimeNs });
                }
                return info;
              },
            }),
          );
    try {
      if (platform !== "win32") Object.defineProperty(process, "platform", { value: "win32" });
      const result = await Effect.runPromise(
        copy({
          source,
          destination,
          projection: {
            entries: [
              {
                kind: "tree",
                source: packageRoot,
                destination: "package",
                filter: ({ relativePath }) => {
                  if (relativePath === "module") sync.writeFileSync(join(packageRoot, "added"), "new");
                  return true;
                },
              },
            ],
            limits: { entries: 10, bytes: 100, depth: 4 },
            verify: Effect.void,
          },
        }).pipe(Effect.result),
      );
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "DataTransferError",
          fromEndpoint: `hostPath:${packageRoot}`,
          message: "The source directory changed during the copy.",
        },
      });
      expect(await fs.readdir(join(destination, "package"))).toEqual([]);
    } finally {
      if (platform !== "win32") Object.defineProperty(process, "platform", { value: platform });
      io?.mockRestore();
    }
  }),
);
