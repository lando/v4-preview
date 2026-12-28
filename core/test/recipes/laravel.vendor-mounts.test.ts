import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effectiveToolingForPlan } from "@lando/engine/planner/effective-tooling";
import { FileSyncResolver } from "@lando/engine/plugins/file-sync-resolver";
import * as PluginRegistryLayer from "@lando/engine/plugins/registry";
import * as BunFileSystem from "@lando/engine/services/file-system";
import * as AppPlannerLayer from "@lando/engine/services/planner";
import { loadAuthoredDocuments } from "@lando/landofile/root-compile";
import { makeLandoPaths } from "@lando/paths";
import { LandofileShape, ServiceName, bindSyncIgnores, serviceAppMount } from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { TestFileSyncEngine, TestRuntimeProvider, planWithCapabilities } from "@lando/sdk/test";
import { Effect, Layer, Schema } from "effect";
import { previewBuiltinRecipe } from "../_support/recipe-output.ts";

test.each([
  { worker: false, slow: false },
  { worker: true, slow: false },
  { worker: false, slow: true },
  { worker: true, slow: true },
])("Laravel vendor mounts when %j", async ({ worker, slow }) => {
  // Given the generated Laravel config, not manually authored mount overrides.
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-laravel-vendor-")));
  try {
    const preview = await previewBuiltinRecipe("laravel", "laravel-vendor", { worker });
    const landofile = Schema.decodeUnknownSync(LandofileShape)(Bun.YAML.parse(preview.text));
    const compiled = await Effect.runPromise(
      loadAuthoredDocuments([{ file: join(root, ".lando.yml"), value: Bun.YAML.parse(preview.text) }], {
        appRoot: root,
        file: join(root, ".lando.yml"),
      }),
    );
    const planner = AppPlannerLayer.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          PluginRegistryLayer.layer,
          FileSyncResolver.layerWithEngine(TestFileSyncEngine, { platform: ["linux"] }),
          BunFileSystem.layer,
          Layer.succeed(PathsService, makeLandoPaths({ platform: "linux", home: root, env: {} })),
        ),
      ),
    );

    // When the production planner resolves storage and app binds.
    const plan = await Effect.runPromise(
      planWithCapabilities(compiled, {
        ...TestRuntimeProvider.capabilities,
        bindMountPerformance: slow ? "slow" : "native",
        fileSyncTargets: "prepared-volume",
      }).pipe(Effect.provide(planner)),
    );

    // Then every service that mounts the app shares vendor, with no includes needed.
    for (const name of worker ? ["appserver", "worker", "node"] : ["appserver", "node"]) {
      const service = plan.services[ServiceName.make(name)];
      if (service === undefined) throw new Error("Expected Laravel service");
      expect(service.mounts.filter(({ target }) => target === "/app/vendor")).toEqual([]);
      const appMount = serviceAppMount(service);
      expect(appMount).toMatchObject({
        source: root,
        target: "/app",
        realization: slow ? "accelerated" : "passthrough",
      });
      expect(appMount?.includes ?? []).toEqual([]);
      expect(appMount?.excludes ?? []).not.toContain("vendor");
      expect(
        service.mounts.filter(
          (mount) => mount.type === "bind" && mount.source === root && mount !== appMount,
        ),
      ).toEqual([]);
      if (slow) {
        if (appMount === undefined) throw new Error("Expected Laravel app mount");
        const ignores = plan.fileSync.find(({ session }) => session.service === name)?.session.excludes;
        expect(ignores).toEqual(bindSyncIgnores(service, appMount));
        expect(ignores?.includes("vendor")).toBe(false);
      }
    }

    // Then npm runs in a private Node service on the same project bind in either mode.
    expect(effectiveToolingForPlan(plan)?.npm).toMatchObject({
      service: "node",
      cmd: ["/usr/local/bin/node", "/usr/local/bin/npm"],
    });
    const node = plan.services[ServiceName.make("node")];
    expect(node).toMatchObject({
      type: "node:22",
      artifact: { kind: "ref", ref: "node:22" },
      workingDirectory: "/app",
      endpoints: [],
      routes: [],
    });
    expect(landofile.services?.[ServiceName.make("node")]).toEqual({
      type: "node:22",
      endpoints: [],
    });
    expect(node?.healthcheck).toBeUndefined();
    expect(node?.command).toEqual([
      "/usr/local/bin/node",
      "-e",
      'process.on("SIGTERM",()=>process.exit(0));process.on("SIGINT",()=>process.exit(0));setInterval(()=>{},2147483647);',
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
