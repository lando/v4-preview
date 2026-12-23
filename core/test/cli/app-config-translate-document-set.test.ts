import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConfigTranslateDocument } from "@lando/sdk/schema";
import { ConfigTranslateSourceId, LandofileLayer, PortablePath } from "@lando/sdk/schema";
import { Cause, Effect, Exit, Option, Schema } from "effect";
import {
  buildDocumentSetShape,
  layerForSourcePath,
  orderSourcePaths,
  readLando4Layers,
} from "../../src/cli/commands/app-config-translate-document-set.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const makeAppDir = async (files: Readonly<Record<string, string>>) => {
  const dir = await mkdtemp(join(tmpdir(), "lando-translate-docset-"));
  dirs.push(dir);
  for (const [path, content] of Object.entries(files)) await Bun.write(join(dir, path), content);
  return dir;
};

const failureValue = <A, E>(exit: Exit.Exit<A, E>): E | undefined =>
  Exit.isFailure(exit) ? Option.getOrUndefined(Cause.findErrorOption(exit.cause)) : undefined;

const yamlDocument = (path: string, content: string): ConfigTranslateDocument => {
  const bytes = new TextEncoder().encode(content);
  return {
    sourceId: ConfigTranslateSourceId.make(path),
    layerId: layerForSourcePath(path),
    path: PortablePath.make(path),
    mediaType: "application/yaml",
    contentDigest: `sha256:${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}`,
    bytes,
  };
};

describe("translate document set", () => {
  test("assigns declared layers by basename and canonical to foreign files", () => {
    // Given
    const paths = [
      ".lando.yml",
      ".lando.local.yml",
      ".lando.local.yaml",
      ".lando.base.yml",
      ".lando.user.yml",
      "docker-compose.yml",
      "sub/dir/.lando.dist.yml",
      ".lando.recipe.yml",
      "sub/dir/.lando.recipe.yaml",
    ];
    // When
    const layers = paths.map(layerForSourcePath);
    // Then
    expect(layers).toEqual([
      "canonical",
      "local",
      "local",
      "base",
      "user",
      "canonical",
      "dist",
      "dist",
      "canonical",
    ]);
  });

  test("orders documents by layer position then path", () => {
    // Given
    const paths = [".lando.local.yml", "docker-compose.yml", ".lando.base.yml", ".lando.yml"].map((path) =>
      PortablePath.make(path),
    );
    const original = [...paths];
    // When
    const ordered = orderSourcePaths(paths);
    // Then
    expect(ordered).toEqual(
      [".lando.base.yml", ".lando.yml", "docker-compose.yml", ".lando.local.yml"].map((path) =>
        PortablePath.make(path),
      ),
    );
    expect(paths).toEqual(original);
  });

  test.each([{ selected: undefined }, { selected: [] }])(
    "full mode exposes every declared layer",
    ({ selected }) => {
      // Given / When
      const shape = buildDocumentSetShape({ sourceIds: [".lando.yml"], selected });
      // Then
      expect(shape).toEqual({
        mode: "full",
        selectedSourceIds: [".lando.yml"],
        writableLayerIds: ["base", "dist", "upstream", "canonical", "local", "user"],
      });
    },
  );

  test("orders all seven source layers with recipe between dist and upstream", () => {
    // Given
    const expected = [
      ".lando.base.yml",
      ".lando.dist.yml",
      ".lando.recipe.yml",
      ".lando.upstream.yml",
      ".lando.yml",
      ".lando.local.yml",
      ".lando.user.yml",
    ].map((path) => PortablePath.make(path));
    // When
    const ordered = orderSourcePaths(expected.toReversed());
    // Then
    expect(ordered).toEqual(expected);
  });

  test.each([
    { selected: undefined },
    { selected: [".lando.recipe.yml"] },
    { selected: [".lando.dist.yml", ".lando.recipe.yml"] },
  ])("keeps recipe and dist sources distinct with only declared writable targets: %j", ({ selected }) => {
    // Given
    const sourceIds = [".lando.dist.yml", ".lando.recipe.yml", ".lando.yml"];
    // When
    const shape = buildDocumentSetShape({ sourceIds, selected });
    // Then
    expect(shape.selectedSourceIds).toEqual(selected ?? sourceIds);
    expect(shape.writableLayerIds).toEqual(
      selected === undefined ? ["base", "dist", "upstream", "canonical", "local", "user"] : ["dist"],
    );
    expect(shape.writableLayerIds.every(Schema.is(LandofileLayer))).toBe(true);
  });

  test("single-layer selection narrows writable layers to the selected closure", () => {
    // Given / When
    const shape = buildDocumentSetShape({
      sourceIds: [".lando.yml", ".lando.local.yml"],
      selected: [".lando.local.yml"],
    });
    // Then
    expect(shape).toEqual({
      mode: "single-layer",
      selectedSourceIds: [".lando.local.yml"],
      writableLayerIds: ["local"],
    });
  });

  test("deduplicates selected layers in position order", () => {
    // Given
    const selected = [".lando.user.yml", "foreign.yml", ".lando.base.yml", ".lando.yml"];
    // When
    const shape = buildDocumentSetShape({ sourceIds: selected, selected });
    // Then
    expect(shape.writableLayerIds).toEqual(["base", "canonical", "user"]);
    expect(shape.selectedSourceIds).toEqual(selected);
    expect(shape.selectedSourceIds).not.toBe(selected);
  });

  test("reads every root layer that is valid Lando 4 by itself, in layer order", async () => {
    const files = {
      ".lando.local.yml": "services:\n  web:\n    environment:\n      A: b\n",
      ".lando.base.yml": "name: demo\n",
      ".lando.yml": "runtime: 4\n",
      ".lando.recipe.yml": "name: demo\n",
    };
    const appRoot = await makeAppDir(files);
    const { fragments, unreadable } = await Effect.runPromise(
      readLando4Layers({
        appRoot,
        documents: Object.entries(files).map(([name, text]) => yamlDocument(name, text)),
      }),
    );
    expect(fragments).toEqual([
      { layerId: "base", fragment: { name: "demo" } },
      { layerId: "canonical", fragment: { runtime: 4 } },
      { layerId: "local", fragment: { services: { web: { environment: { A: "b" } } } } },
    ]);
    expect(unreadable).toEqual([]);
  });

  test.each([
    'recipe: lamp\nconfig:\n  php: "7.4"\n',
    "recipe: lamp\n",
    "runtime: [\n",
    "services:\n  web:\n    routes:\n      - hostname: !override web.test\n",
  ])("names a layer that is not valid Lando 4: %j", async (content) => {
    const appRoot = await makeAppDir({ ".lando.yml": content });
    const { fragments, unreadable } = await Effect.runPromise(
      readLando4Layers({ appRoot, documents: [yamlDocument(".lando.yml", content)] }),
    );
    expect(fragments).toEqual([]);
    expect(unreadable).toMatchObject([{ layer: "canonical", file: ".lando.yml" }]);
  });

  test("surfaces a Landofile form conflict unchanged", async () => {
    // Given
    const appRoot = await makeAppDir({ ".lando.yml": "runtime: 4\n", ".lando.ts": "export default {};" });
    // When
    const exit = await Effect.runPromiseExit(
      readLando4Layers({ appRoot, documents: [yamlDocument(".lando.yml", "runtime: 4\n")] }),
    );
    // Then
    expect(failureValue(exit)).toMatchObject({
      _tag: "LandofileFormConflictError",
      layer: "canonical",
      yamlPath: join(appRoot, ".lando.yml"),
      typescriptPath: join(appRoot, ".lando.ts"),
    });
  });

  test("names an opaque TypeScript layer without executing it", async () => {
    // Given
    const appRoot = await makeAppDir({
      ".lando.ts":
        'await Bun.write(new URL("./executed", import.meta.url), "executed"); export default { runtime: 4 };',
    });
    // When
    const { unreadable } = await Effect.runPromise(readLando4Layers({ appRoot, documents: [] }));
    // Then
    expect(unreadable).toMatchObject([{ layer: "canonical", file: ".lando.ts" }]);
    expect(await Bun.file(join(appRoot, "executed")).exists()).toBe(false);
  });
});
