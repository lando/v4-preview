import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { definePlugin } from "@lando/sdk/plugins";
import { PluginManifest, landoServiceStoreName } from "@lando/sdk/schema";
import type { AppFeatureDefinition } from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { bundledPluginModules } from "../../src/composition.ts";
import { createAppCheckpoint } from "../../src/operations/app-checkpoint.ts";
import { startSeededWorktree } from "../../src/operations/checkpoint-seed.ts";
import { readProvision } from "../../src/operations/worktree-provision.ts";
import { pinWorktreeTarget } from "../../src/operations/worktree-repository.ts";
import { seedBinding } from "../../src/operations/worktree-request.ts";
import { layerWith } from "../../src/plugins/registry.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { planApp } from "../plan-app.ts";
import { withApp } from "./checkpoint-fixture.ts";
import { beta, storeB } from "./checkpoint-plan-fixture.ts";
import { worktree } from "./checkpoint-seed-fixture.ts";
import {
  type WriterApp,
  capabilities,
  checkpointImage,
  writer,
  writerRuntime,
} from "./checkpoint-seed-writer-runtime.ts";

const backupPlugin = (image: "shared" | "built") => {
  const companion: AppFeatureDefinition = {
    id: "test.backup",
    priority: 500,
    selectors: { names: [beta] },
    apply: (ctx) =>
      Effect.sync(() => {
        ctx.addClonedService({
          from: beta,
          name: writer,
          command: ["sleep", "infinity"],
          extraBuildSteps:
            image === "built"
              ? [{ id: "backup.install", phase: "build", command: ["touch", "/backup"] }]
              : [],
        });
      }),
  };
  return definePlugin({
    name: "@example/backup",
    manifest: Schema.decodeUnknownSync(PluginManifest)({
      name: "@example/backup",
      version: "1.0.0",
      api: 4,
      entry: "index.js",
      contributes: { appFeatures: [companion.id] },
    }),
    appFeatures: new Map([[companion.id, companion]]),
  });
};

type Layout = "authored" | "shared" | "built";
const seed = async (app: WriterApp, layout: Layout, start: boolean) => {
  app.faults.databaseImage = checkpointImage;
  const source = app.applied;
  const checkpoint = await Effect.runPromise(app.provide(createAppCheckpoint({ stores: [storeB] })));
  const { root, name } = worktree(source);
  await mkdir(root);
  const dataStore = landoServiceStoreName(name, beta, "postgresql-data");
  const storage = [{ store: dataStore, target: "/data" }];
  const plan = async (layout: Layout | "repurposed") => {
    const services = {
      [beta]:
        layout === "repurposed"
          ? { type: "lando", image: "postgres:16", command: ["sleep", "infinity"], home: false, storage }
          : { type: "postgres:16", home: false },
      ...(layout === "authored" ? { [writer]: { image: "alpine", storage } } : {}),
    };
    const plugins = layout === "shared" || layout === "built" ? [backupPlugin(layout)] : [];
    return Effect.runPromise(
      planApp(
        {
          purpose: "create",
          landofile: await Effect.runPromise(compileTestLandofile({ name, services }, root)),
          providerCapabilities: capabilities,
        },
        layerWith({ app: false, user: false }, [...bundledPluginModules(), ...plugins]),
      ),
    );
  };
  const target = await plan(layout);
  const { layer, built, ...runtime } = await writerRuntime(app, target, dataStore);
  const request = "a".repeat(64);
  const result = await Effect.runPromise(
    app.provide(
      startSeededWorktree({
        ...(await Effect.runPromise(pinWorktreeTarget(source.root, root))),
        name,
        start,
        source: seedBinding(source),
        fromCheckpoint: checkpoint.id,
        request,
        verifyRequest: Effect.succeed(request),
        pending: null,
      }).pipe(Effect.provide(layer), Effect.result),
    ),
  );
  const pending = await Effect.runPromise(app.provide(readProvision(root)));
  return {
    ...runtime,
    result,
    phase: pending?.phase,
    built: built.size,
    replan: plan,
  };
};

test("an authored writer still fails SQL volume exclusion before seeding", () =>
  withApp(async (source) => {
    const app = await seed(source, "authored", true);
    expect(app.result).toMatchObject({
      _tag: "Failure",
      failure: { cause: { _tag: "SqlRecoveryUnavailableError" } },
    });
    expect(app.phase).toBe("staged");
    expect(app.operations).toEqual([]);
  }, "postgres"));

test("a generated writer using the checkpoint image can start with its database", () =>
  withApp(async (source) => {
    const app = await seed(source, "shared", true);
    expect(app.result._tag).toBe("Success");
    expect(app.operations).toEqual(["create", "import", "start"]);
    expect(app.phase).toBeUndefined();
    const state = (await Effect.runPromise(app.receipt))?.state;
    expect(state?._tag).toBe("seeded");
    expect(state).not.toHaveProperty("checkpointImage");
  }, "postgres"));

test.each([true, false])(
  "a generated writer with another built image is refused before seeding (start: %p)",
  (start) =>
    withApp(async (source) => {
      const app = await seed(source, "built", start);
      expect(app.built).toBeGreaterThan(0);
      expect(app.operations).toEqual([]);
      expect(app.phase).toBe("staged");
      expect(app.result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "AppWorktreeError", reason: "seed-writer-image" },
      });
    }, "postgres"),
);

test("a deferred first start checks a changed companion even on a database-only start and a one-off", () =>
  withApp(async (source) => {
    const app = await seed(source, "shared", false);
    expect(app.result._tag).toBe("Success");
    await Effect.runPromise(app.oneOff());
    const changed = await app.replan("built");
    expect(await Effect.runPromise(Effect.flip(app.oneOff(changed)))).toMatchObject({
      operation: "activate-checkpoint-seed",
    });
    expect(await Effect.runPromise(Effect.flip(app.startDatabase(changed)))).toMatchObject({
      operation: "activate-checkpoint-seed",
    });
    expect(app.operations).toEqual(["create", "import", `one-off:${checkpointImage}`]);
    expect((await Effect.runPromise(app.receipt))?.state).toMatchObject({
      checkpointImage: { service: beta, imageId: checkpointImage },
    });
  }, "postgres"));

test("a non-database service reusing the database name, image and volume cannot settle the guard", () =>
  withApp(async (source) => {
    const app = await seed(source, "shared", false);
    expect(app.result._tag).toBe("Success");
    const replan = await app.replan("repurposed");
    expect(replan.services[beta]?.connection).toBeUndefined();
    expect((await Effect.runPromise(app.receipt))?.state).toHaveProperty("checkpointImage");
    await Effect.runPromise(app.startDatabase(replan));
    expect(app.operations).toEqual(["create", "import", "start"]);
    expect((await Effect.runPromise(app.receipt))?.state).toMatchObject({
      checkpointImage: { service: beta, imageId: checkpointImage },
    });
  }, "postgres"));
