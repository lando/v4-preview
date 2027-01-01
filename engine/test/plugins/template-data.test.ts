import { expect, test } from "bun:test";
import { link, mkdir, realpath, rename, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { inspectInstalledTemplateData } from "@lando/engine/plugins/template-data";
import { makeLandoPathsFromRoots, normalizeHostPlatform } from "@lando/paths";
import { PluginManifest } from "@lando/sdk/schema";
import { PathsService, PluginTrustStore } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { makeProcessTestDir } from "../../../scripts/test-preload-teardown.ts";
import { PluginManifestResolution, resolvePluginManifests } from "../../src/plugins/manifest-resolution.ts";
import { makePluginTrustStore } from "../../src/plugins/trust-store.ts";

const name = "@fixture/catalog";
const version = "1.2.3";
const manifest = { name, version, api: 4 };
const template = { id: "starter", path: "templates/starter", summary: "Starter project" };
const recipe = { id: "database", path: "recipes/database", summary: "Example database" };
const contributes = { templates: [template], recipes: [recipe] };

const fixture = async (trusted = true) => {
  const root = await realpath(makeProcessTestDir("template-data-"));
  const pluginsDir = join(root, "plugins");
  const path = join(pluginsDir, name, version);
  const templateFile = join(path, template.path, "template.yml");
  const recipeFile = join(path, recipe.path, "recipe.yml");
  const registryFile = join(pluginsDir, "registry.json");
  const row = { name, version, path, source: "installed", requestedSelector: version };
  const writeRegistry = (rows: unknown) => Bun.write(registryFile, JSON.stringify(rows));
  const writePackage = (landoPlugin: unknown) =>
    Bun.write(join(path, "package.json"), JSON.stringify({ name, version, landoPlugin }));
  await mkdir(join(path, template.path), { recursive: true });
  await mkdir(join(path, recipe.path), { recursive: true });
  await Promise.all([
    writeRegistry({ [name]: row }),
    writePackage({ ...manifest, contributes }),
    Bun.write(templateFile, "id: starter\n"),
    Bun.write(recipeFile, "id: database\n"),
  ]);
  const trust = makePluginTrustStore(join(root, "plugin-trust.yml"));
  if (trusted) await Effect.runPromise(trust.trustPlugin(name));
  const paths = makeLandoPathsFromRoots(
    {
      userDataRoot: root,
      userCacheRoot: join(root, "cache"),
      userConfRoot: join(root, "config"),
      systemPluginRoot: join(root, "system"),
    },
    normalizeHostPlatform(),
  );
  const select = (disable: readonly string[] = [], shadow = false) =>
    Effect.runPromise(
      resolvePluginManifests({
        bundled: shadow
          ? [{ manifest: Schema.decodeUnknownSync(PluginManifest)(manifest), source: "bundled" }]
          : [],
        directories: [
          { source: "system", path: join(root, "system") },
          { source: "user", path: pluginsDir },
        ],
        disable,
      }),
    );
  const selected = await select();
  const inspect = (selection = selected, requestedVersion = version) =>
    inspectInstalledTemplateData({ name, version: requestedVersion }).pipe(
      Effect.provideService(PluginManifestResolution, selection),
      Effect.provideService(PathsService, paths),
      Effect.provideService(PluginTrustStore, trust),
    );
  return {
    select,
    root,
    path,
    recipeFile,
    templateFile,
    registryFile,
    row,
    writeRegistry,
    writePackage,
    inspect,
  };
};

type Fixture = Awaited<ReturnType<typeof fixture>>;

const expectRefusal = async (inspect: ReturnType<Fixture["inspect"]>) => {
  expect(await Effect.runPromise(Effect.flip(inspect))).toMatchObject({ _tag: "PluginManifestError" });
};

test("returns inert installed contributions with provenance and changing manifest digests", async () => {
  const f = await fixture();
  const result = await Effect.runPromise(f.inspect());
  expect(result).toHaveLength(2);
  for (const [kind, declaration] of [
    ["template", template],
    ["recipe", recipe],
  ] as const) {
    expect(result.find((item) => item.kind === kind)).toEqual({
      kind,
      pluginName: name,
      version,
      id: declaration.id,
      summary: declaration.summary,
      locator: `plugin:${name}/${declaration.id}`,
      manifestDigest: expect.any(String),
    });
  }
  await Bun.write(f.templateFile, "id: starter\n# changed\n");
  const updated = await Effect.runPromise(f.inspect());
  expect(updated.find((item) => item.kind === "template")?.manifestDigest).not.toBe(
    result.find((item) => item.kind === "template")?.manifestDigest,
  );
  expect(updated.find((item) => item.kind === "recipe")).toEqual(
    result.find((item) => item.kind === "recipe"),
  );
});

test("refuses disabled, shadowed, stale-version, and untrusted selections", async () => {
  const f = await fixture();
  await expectRefusal(f.inspect(await f.select([name])));
  await expectRefusal(f.inspect(await f.select([], true)));
  await expectRefusal(f.inspect(undefined, "1.2.2"));
  await expectRefusal((await fixture(false)).inspect());
});

test.each([
  [
    "repeated registry key",
    async (f: Fixture) =>
      Bun.write(f.registryFile, `{"@fixture/catalog":{},"@fixture/catalog":${JSON.stringify(f.row)}}`),
  ],
  ["conflicting registry identity", async (f: Fixture) => f.writeRegistry({ [name]: f.row, other: f.row })],
  [
    "linked registry entry",
    async (f: Fixture) => f.writeRegistry({ [name]: { ...f.row, source: "linked", linkedPath: f.path } }),
  ],
  [
    "repeated package key",
    async (f: Fixture) =>
      Bun.write(
        join(f.path, "package.json"),
        `{"name":"bad","n\\u0061me":"${name}","version":"${version}","landoPlugin":${JSON.stringify({ ...manifest, contributes })}}`,
      ),
  ],
  [
    "consistent package with the wrong registry name",
    async (f: Fixture) =>
      Bun.write(
        join(f.path, "package.json"),
        JSON.stringify({ name: "other", version, landoPlugin: { ...manifest, name: "other", contributes } }),
      ),
  ],
  [
    "package root replaced with a link",
    async (f: Fixture) => {
      const moved = join(f.root, "moved");
      await rename(f.path, moved);
      await symlink(moved, f.path, "junction");
    },
  ],
  ["duplicate YAML id", async (f: Fixture) => Bun.write(f.templateFile, "id: wrong\nid: starter\n")],
  [
    "ambiguous data directory",
    async (f: Fixture) => Bun.write(join(f.path, recipe.path, "template.yml"), "id: database\n"),
  ],
  [
    "owner registered after selection",
    async (f: Fixture) =>
      Bun.write(join(f.root, "system", "registry.json"), JSON.stringify({ [name]: f.row })),
  ],
  [
    "changed selection provenance",
    async (f: Fixture) => f.writeRegistry({ [name]: { ...f.row, requestedSelector: "next" } }),
  ],
  ["missing registry row", async (f: Fixture) => f.writeRegistry({})],
  ["wrong registry identity", async (f: Fixture) => f.writeRegistry({ [name]: { ...f.row, name: "other" } })],
  ["retargeted registry row", async (f: Fixture) => f.writeRegistry({ [name]: { ...f.row, path: f.root } })],
  [
    "wrong package identity",
    async (f: Fixture) => f.writePackage({ ...manifest, name: "other", contributes }),
  ],
  ["disabled manifest", async (f: Fixture) => f.writePackage({ ...manifest, enabled: false, contributes })],
  ["bundled manifest", async (f: Fixture) => f.writePackage({ ...manifest, bundled: true, contributes })],
  ["declared entry", async (f: Fixture) => f.writePackage({ ...manifest, entry: "missing.ts", contributes })],
  [
    "unsafe contribution path",
    async (f: Fixture) =>
      f.writePackage({ ...manifest, contributes: { templates: [{ ...template, path: "../starter" }] } }),
  ],
  [
    "duplicate declaration",
    async (f: Fixture) => f.writePackage({ ...manifest, contributes: { templates: [template, template] } }),
  ],
  ["missing template manifest", async (f: Fixture) => rm(f.templateFile)],
  ["wrong template ID", async (f: Fixture) => Bun.write(f.templateFile, "id: other\n")],
  ["wrong recipe ID", async (f: Fixture) => Bun.write(f.recipeFile, "id: other\n")],
  [
    "recipe module",
    async (f: Fixture) => Bun.write(join(f.path, recipe.path, "recipe.ts"), "throw new Error();"),
  ],
  ["hardlinked manifest", async (f: Fixture) => link(f.templateFile, join(f.root, "template-link.yml"))],
  [
    "symlinked manifest",
    async (f: Fixture) => {
      const moved = join(f.root, "template.yml");
      await rename(f.templateFile, moved);
      await symlink(moved, f.templateFile, "file");
    },
  ],
  [
    "symlinked registry",
    async (f: Fixture) => {
      const moved = join(f.root, "registry.json");
      await rename(f.registryFile, moved);
      await symlink(moved, f.registryFile, "file");
    },
  ],
  [
    "linked contribution directory",
    async (f: Fixture) => {
      const directory = join(f.path, template.path);
      const moved = join(f.root, "starter");
      await rename(directory, moved);
      await symlink(moved, directory, "junction");
    },
  ],
] as const)("refuses %s", async (_label, mutate) => {
  const f = await fixture();
  await mutate(f);
  await expectRefusal(f.inspect());
});
