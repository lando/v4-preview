import { expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { resolvePluginManifests } from "../../src/plugins/manifest-resolution.ts";
import * as packageRoots from "../../src/plugins/plugin-package-root.ts";

test.each(["removed", "replaced", "unchanged", "corrupt"] as const)(
  "manifest resolution handles a missing package when its registration is %s",
  async (registration) => {
    const root = await mkdtemp(join(tmpdir(), "lando-manifest-race-"));
    const name = "@example/race";
    const version = "1.0.0";
    const oldPath = join(root, "old");
    const replacement = join(root, "new");
    const registry = join(root, "registry.json");
    const record = (path: string) => JSON.stringify({ "registry-key": { name, version, path } });
    const resolveRoot = packageRoots.realPluginPackageRoot;
    const pin = spyOn(packageRoots, "realPluginPackageRoot").mockImplementation(async (path) => {
      if (path === oldPath) {
        if (registration === "removed") await writeFile(registry, "{}");
        if (registration === "replaced") await writeFile(registry, record(replacement));
        if (registration === "corrupt") await writeFile(registry, "{");
        await rm(oldPath, { recursive: true, force: true });
      }
      return resolveRoot(path);
    });
    try {
      for (const [path, id] of [
        [oldPath, "old:run"],
        [replacement, "new:run"],
      ] as const) {
        await mkdir(path);
        await writeFile(
          join(path, "package.json"),
          JSON.stringify({
            landoPlugin: {
              name,
              version,
              api: 4,
              contributes: { commands: [{ id, summary: `Run ${id}.` }] },
            },
          }),
        );
      }
      await writeFile(registry, record(oldPath));

      const selection = await Effect.runPromise(
        resolvePluginManifests({ bundled: [], directories: [{ source: "user", path: root }] }),
      );

      expect(selection.commands.map(({ id }) => id)).toEqual(registration === "replaced" ? ["new:run"] : []);
      if (registration === "unchanged" || registration === "corrupt") {
        expect(selection.diagnostics).toMatchObject([
          { _tag: "PluginManifestError", loser: { pluginName: name, source: "user" } },
        ]);
      } else {
        expect(selection.diagnostics).toEqual([]);
      }
    } finally {
      pin.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  },
);
