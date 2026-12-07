import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthorLayout } from "../src/author-dependency-layout.ts";
import { admitLookup, prepareLookup } from "../src/author-dependency-lookup.ts";

test.serial("admits a linked package when its junction exposes a short target spelling", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-author-lookup-")));
  try {
    const app = join(root, "app");
    const longParent = join(root, "linked-packages");
    const shortParent = join(root, "LINKED~1");
    const physical = join(longParent, "package");
    const short = join(shortParent, "package");
    const link = join(app, "node_modules", "linked");
    const target = join(physical, "index.js");
    await mkdir(join(app, "node_modules"), { recursive: true });
    await Bun.write(join(physical, "package.json"), '{"main":"index.js"}');
    await Bun.write(target, "export {};");
    await symlink(longParent, shortParent, "junction");
    await symlink(short, link, "junction");
    const realpathSync = fs.realpathSync;
    // Windows' JS realpath follows the junction but leaves its 8.3 parent component intact.
    const io = spyOn(fs, "realpathSync").mockImplementation(
      new Proxy(realpathSync, {
        apply(original, _receiver, [path, options]: Parameters<typeof realpathSync>) {
          return path === link || path === short ? short : original(path, options);
        },
      }),
    );
    Object.defineProperty(io, "native", { value: realpathSync.native });
    try {
      const edge = { importer: join(app, ".lando.ts"), specifier: "linked", target, mode: "import" } as const;
      const layout = new AuthorLayout(app, { explicitExcludes: [], omittedLayers: [] });
      const slot = prepareLookup(layout, edge);
      admitLookup(layout, edge, { slot, localPackageReference: false });
      layout.addFile(target, edge);
      expect([...layout.packages]).toEqual([[physical, [{ owner: app, relative: "node_modules/linked" }]]]);
    } finally {
      io.mockRestore();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
