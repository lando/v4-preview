import { expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { PathsService } from "@lando/sdk/services";
import { Effect, Layer } from "effect";
import { AppPluginRoot } from "../../src/plugins/app-plugin-root.ts";
import { PluginContributionGraph } from "../../src/plugins/contribution-graph.ts";
import { PluginManifestResolution, resolvePluginManifests } from "../../src/plugins/manifest-resolution.ts";
import * as packageRoots from "../../src/plugins/plugin-package-root.ts";
import { approveProjectPlugins, projectPluginServices } from "../../src/testing/project-plugins.ts";

test.each(["removed", "replaced", "reinstalled", "unchanged", "corrupt"] as const)(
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
    let changed = false;
    const pin = spyOn(packageRoots, "realPluginPackageRoot").mockImplementation(async (path) => {
      if (path === oldPath && !changed) {
        changed = true;
        if (registration === "removed") await writeFile(registry, "{}");
        if (registration === "replaced") await writeFile(registry, record(replacement));
        if (registration === "corrupt") await writeFile(registry, "{");
        await rm(oldPath, { recursive: true, force: true });
        if (registration === "reinstalled") {
          return resolveRoot(path).catch(async (cause: unknown) => {
            await mkdir(oldPath);
            await writeFile(
              join(oldPath, "package.json"),
              await Bun.file(join(replacement, "package.json")).text(),
            );
            throw cause;
          });
        }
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

      expect(selection.commands.map(({ id }) => id)).toEqual(
        registration === "replaced" || registration === "reinstalled" ? ["new:run"] : [],
      );
      if (registration === "corrupt") {
        expect(selection.diagnostics).toMatchObject([
          { _tag: "PluginManifestError", loser: { pluginName: "registry", source: "user" } },
        ]);
      } else if (registration === "unchanged") {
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

test.each(["removed", "removed-beside-broken", "reinstalled", "same-manifest", "broken"] as const)(
  "the contribution graph handles a plugin %s after its manifest was selected",
  async (change) => {
    const root = await mkdtemp(join(tmpdir(), "lando-import-race-"));
    const name = "@example/race";
    const version = "1.0.0";
    const path = join(root, "package");
    const registry = join(root, "registry.json");
    const removed = change === "removed" || change === "removed-beside-broken";
    const neighbors =
      change === "removed-beside-broken"
        ? { "@example/broken": { name: "@example/broken", version, path: join(root, "missing") } }
        : {};
    const publish = async (entry: string, command: string, implementation: string) => {
      await mkdir(path, { recursive: true });
      await writeFile(
        join(path, "package.json"),
        JSON.stringify({
          landoPlugin: {
            name,
            version,
            api: 4,
            entry,
            contributes: { commands: [{ id: command, summary: command }] },
          },
        }),
      );
      await writeFile(join(path, entry), implementation);
      await writeFile(registry, JSON.stringify({ ...neighbors, [name]: { name, version, path } }));
    };
    try {
      const replacement = join(root, "replacement.js");
      const entry = join(path, "old.js");
      const broken = 'throw new Error("broken implementation");';
      const failOnce = `import { existsSync, writeFileSync } from "node:fs";
const marker = ${JSON.stringify(join(root, "attempted"))};
if (!existsSync(marker)) { writeFileSync(marker, ""); ${broken} }
export const commands = new Map([["old:run", async () => ({ id: "old:run" })]]);`;
      await publish(
        "old.js",
        "old:run",
        change === "same-manifest"
          ? `import { rename } from "node:fs/promises";
await rename(${JSON.stringify(replacement)}, ${JSON.stringify(entry)});
${broken}`
          : change === "broken"
            ? failOnce
            : broken,
      );
      if (change === "same-manifest")
        await writeFile(
          replacement,
          'export const commands = new Map([["old:run", async () => ({ id: "old:run" })]]);',
        );
      const selection = await Effect.runPromise(
        resolvePluginManifests({ bundled: [], directories: [{ source: "user", path: root }] }),
      );
      expect(selection.commands.map(({ id }) => id)).toEqual(["old:run"]);
      if (removed || change === "reinstalled") {
        await writeFile(registry, JSON.stringify(neighbors));
        await rm(path, { recursive: true });
        if (change === "reinstalled") {
          await publish(
            "new.js",
            "new:run",
            'export const commands = new Map([["new:run", async () => ({ id: "new:run" })]]);',
          );
        }
      }

      const layer = PluginContributionGraph.layer<never>(
        {
          cwd: root,
          layers: [],
          manifests: [],
          externalImports: true,
          discovery: { bundled: false, system: false, user: true, app: false, disable: [] },
        },
        [],
      ).pipe(
        Layer.provide(
          Layer.merge(
            Layer.succeed(PathsService, makeLandoPaths()),
            Layer.succeed(PluginManifestResolution, selection),
          ),
        ),
      );
      const graph = await Effect.runPromise(
        Effect.scoped(PluginContributionGraph.pipe(Effect.provide(layer))),
      );

      if (removed) {
        expect(graph.plugins).toEqual([]);
        expect(graph.globalPlugins).toEqual([]);
        expect(graph.commands).toEqual([]);
        expect(graph.diagnostics?.map(({ loser }) => loser?.pluginName)).toEqual(Object.keys(neighbors));
      } else if (change === "reinstalled") {
        expect(graph.commands.map(({ id }) => id)).toEqual(["new:run"]);
        expect(graph.diagnostics).toEqual([]);
      } else if (change === "same-manifest") {
        expect(await graph.commands[0]?.load()).toMatchObject({ id: "old:run" });
        expect(graph.diagnostics).toEqual([]);
      } else {
        expect(graph.diagnostics).toMatchObject([
          { _tag: "PluginLoadError", loser: { pluginName: name, source: "user" } },
        ]);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("a retry never imports app plugins once the admitted app root is gone", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-import-pinned-"));
  try {
    const name = "@example/app-plugin";
    const version = "1.0.0";
    const plugins = join(root, ".lando", "plugins");
    const path = join(plugins, name, version);
    const attempted = join(root, "attempted");
    const reimported = join(root, "reimported");
    await mkdir(path, { recursive: true });
    await writeFile(
      join(path, "package.json"),
      JSON.stringify({ landoPlugin: { name, version, api: 4, entry: "index.js" } }),
    );
    await writeFile(join(plugins, "registry.json"), JSON.stringify({ [name]: { name, version, path } }));
    const replacement = `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(reimported)}, "");`;
    await writeFile(
      join(path, "index.js"),
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(attempted)}, "");
writeFileSync(import.meta.path, ${JSON.stringify(replacement)});
throw new Error("replaced while loading");`,
    );
    const paths = makeLandoPaths({ userDataRoot: join(root, "data"), userConfRoot: join(root, "conf") });
    await approveProjectPlugins(root, paths);
    const layer = PluginContributionGraph.layer<never>(
      {
        cwd: root,
        layers: [
          Layer.succeed(AppPluginRoot, {
            current: Effect.sync(() => (existsSync(attempted) ? undefined : root)),
          }),
        ],
        manifests: [],
        externalImports: true,
        discovery: { bundled: false, system: false, user: false, app: true, disable: [] },
      },
      [],
    ).pipe(Layer.provide(projectPluginServices(paths)));

    const graph = await Effect.runPromise(Effect.scoped(PluginContributionGraph.pipe(Effect.provide(layer))));

    expect(existsSync(attempted)).toBe(true);
    expect(existsSync(reimported)).toBe(false);
    expect(graph.plugins).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
