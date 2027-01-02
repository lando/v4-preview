import { expect, expectTypeOf, test } from "bun:test";
import { resolve } from "node:path";
import { makeLandoPathsFromRoots } from "@lando/paths";
import type { HostApprovalRequiredError, LandoRuntimeBootstrapError } from "@lando/sdk/errors";
import { PathsService } from "@lando/sdk/services";
import { Context, Effect, Layer, type Scope } from "effect";
import * as ordinary from "../../src/plugins/contribution-graph.ts";
import * as observations from "../../src/plugins/contribution-observations.ts";

test("the ordinary graph and its readers share one service and detached layer factory", async () => {
  expectTypeOf<ordinary.PluginContributionGraphPolicy>().toEqualTypeOf<observations.PluginContributionGraphPolicy>();
  expectTypeOf<ordinary.PluginContributionSource>().toEqualTypeOf<observations.PluginContributionSource>();
  expectTypeOf<ordinary.CertificateAuthorityAcquisition>().toEqualTypeOf<observations.CertificateAuthorityAcquisition>();
  const tag = ordinary.PluginContributionGraph;
  expect(observations.PluginContributionGraph).toBe(tag);
  expect(observations.installedPluginCommands).toBe(ordinary.installedPluginCommands);
  const detached = tag.layer;
  const root = resolve("inert");
  const paths = makeLandoPathsFromRoots(
    { userConfRoot: root, userCacheRoot: root, userDataRoot: root, systemPluginRoot: root },
    "linux",
  );
  const layer: Layer.Layer<
    ordinary.PluginContributionGraph,
    HostApprovalRequiredError | LandoRuntimeBootstrapError,
    PathsService
  > = detached<Scope.Scope>(
    {
      layers: [],
      manifests: [],
      discovery: { bundled: false, system: false, user: false, app: false, disable: [] },
      externalImports: false,
      cwd: root,
    },
    [],
  );
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const context = yield* Layer.build(layer.pipe(Layer.provide(Layer.succeed(PathsService, paths))));
        const graph = Context.get(context, tag);
        expect(Context.get(context, observations.PluginContributionGraph)).toBe(graph);
        expect(yield* Effect.provide(observations.installedPluginCommands, context)).toEqual(new Set());
      }),
    ),
  );
});

// A fresh process isolates module initialization from the test runner's own imports.
const checkImportOrder = (first: "ordinary" | "reader") => {
  const result = Bun.spawnSync({
    cmd: [
      process.execPath,
      "-e",
      `
      import assert from "node:assert/strict";
      const loaded = () => Object.hasOwn(require.cache, require.resolve("./module-cache.ts"));
      const ordinaryFirst = process.env.FIRST === "ordinary";
      assert.equal(loaded(), false);
      const first = ordinaryFirst
        ? await import("./contribution-graph.ts")
        : await import("./contribution-observations.ts");
      assert.equal(loaded(), ordinaryFirst);
      const layer = first.PluginContributionGraph.layer;
      assert.throws(() => layer({}), /composition inputs/);
      assert.equal(loaded(), ordinaryFirst);
      layer({}, []);
      assert.equal(loaded(), true);
      const ordinary = await import("./contribution-graph.ts");
      const reader = await import("./contribution-observations.ts");
      assert.equal(reader.PluginContributionGraph, ordinary.PluginContributionGraph);
      assert.equal(layer, ordinary.PluginContributionGraph.layer);
      `,
    ],
    cwd: resolve(import.meta.dir, "../../src/plugins"),
    env: { FIRST: first },
  });
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
};

test("the ordinary graph initializes the plugin loader eagerly", () => checkImportOrder("ordinary"));
test("cold graph readers defer the plugin loader until the synchronous factory needs it", () =>
  checkImportOrder("reader"));
