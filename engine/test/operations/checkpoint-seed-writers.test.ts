import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { markSeedVolumePreparation, seedBarrierFor } from "@lando/container-runtime/seed-volume-preparation";
import { layer as moverLayer } from "@lando/data-mover/service";
import { definePlugin } from "@lando/sdk/plugins";
import {
  type AppPlan,
  type AppPlanBase,
  PluginManifest,
  ServiceName,
  type VolumeIdentity,
  landoServiceStoreName,
} from "@lando/sdk/schema";
import {
  type AppFeatureDefinition,
  BuildOrchestrator,
  type ExecChunk,
  PathsService,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  StateStore,
} from "@lando/sdk/services";
import { makeTestRuntimeProvider } from "@lando/sdk/test";
import { readVolumeInitialization, volumeInitialization } from "@lando/state-store/volume-initialization";
import { Effect, Layer, Schema, Stream } from "effect";
import { bundledPluginModules } from "../../src/composition.ts";
import { createAppCheckpoint } from "../../src/operations/app-checkpoint.ts";
import { startSeededWorktree } from "../../src/operations/checkpoint-seed.ts";
import { runEphemeralEventInvocations } from "../../src/operations/event-ephemeral-step.ts";
import { startApp } from "../../src/operations/start.ts";
import { readProvision } from "../../src/operations/worktree-provision.ts";
import { pinWorktreeTarget } from "../../src/operations/worktree-repository.ts";
import { seedBinding } from "../../src/operations/worktree-request.ts";
import { layerWith } from "../../src/plugins/registry.ts";
import { layer as builds } from "../../src/services/build-orchestrator.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { planApp } from "../plan-app.ts";
import { withApp } from "./checkpoint-fixture.ts";
import { beta, storeB } from "./checkpoint-plan-fixture.ts";
import { worktree } from "./checkpoint-seed-fixture.ts";
import { imageIdOf } from "./data-version-support.ts";
import { harnessCapabilities, makeHarness } from "./start-progress-topology-support.ts";

const writer = ServiceName.make("backup");
const checkpointImage = imageIdOf("16");
const capabilities = {
  ...harnessCapabilities,
  artifactBuild: true,
  artifactPull: true,
  ephemeralServiceRun: true,
};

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

type App = Parameters<Parameters<typeof withApp>[0]>[0];
type Layout = "authored" | "shared" | "built";
const seed = async (app: App, layout: Layout, start: boolean) => {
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
  const store = await Effect.runPromise(app.provide(StateStore));
  const applied: AppPlanBase[] = [source];
  const operations: string[] = [];
  const runtime = makeTestRuntimeProvider();
  const built = new Set<string>();
  const image = (ref: string) => ({
    ref,
    providerId: target.provider,
    imageId: built.has(ref) ? imageIdOf("b") : checkpointImage,
    env: { PG_MAJOR: "16" },
  });
  const providerOverrides: Partial<RuntimeProviderShape> = {
    capabilities,
    buildArtifact: ({ ref, service }) =>
      Effect.sync(() => {
        if (service === writer) built.add(ref);
        return image(ref);
      }),
    pullArtifact: ({ ref }) => Effect.succeed(image(ref)),
    findArtifact: ({ ref }) => Effect.succeed(image(ref)),
    runEphemeralService: ({ plan, service }) => {
      const artifact = plan.services[service]?.artifact;
      operations.push(`one-off:${artifact?.kind === "ref" ? artifact.ref : "unknown"}`);
      return Stream.make<ReadonlyArray<ExecChunk>>({ exitCode: 0 });
    },
    importVolume: (spec) =>
      runtime.importVolume(spec).pipe(Effect.tap(() => Effect.sync(() => operations.push("import")))),
    volumeHolders: () => Effect.succeed([]),
    run: () => Effect.succeed({ exitCode: 0, stdout: "populated\0+16\n\0", stderr: "" }),
  };
  markSeedVolumePreparation(providerOverrides);
  const location = { nativeName: dataStore, coordinationKey: `engine/${dataStore}` };
  let identity: VolumeIdentity | undefined;
  const { baseLayer, runtimeProviderRegistry } = makeHarness({
    plannedApp: target,
    appliedFileSyncState: "ordinary",
    appliedPlans: applied,
    resolveAppliedPlan: (root) => Effect.sync(() => applied.find((plan) => plan.root === root)),
    providerOverrides,
    listVolumes: () =>
      Effect.sync(() =>
        identity === undefined ? [] : [{ ref: { app: target.id, store: dataStore }, identity }],
      ),
    locateVolume: ({ store }) =>
      Effect.sync(() =>
        identity === undefined || store !== dataStore
          ? { nativeName: store, coordinationKey: `engine/${store}`, presence: "absent" as const }
          : { ...location, presence: "present" as const, identity },
      ),
    apply: (actual, options) =>
      Effect.gen(function* () {
        const barrier = yield* seedBarrierFor(actual, actual.provider);
        if (barrier !== undefined) {
          operations.push("create");
          identity = { ...location, generation: crypto.randomUUID(), ownerRoot: root, origin: "created" };
          yield* options.onVolumeCreated?.(identity) ?? Effect.void;
          const receipt = yield* volumeInitialization(store, identity).pipe(Effect.orDie);
          yield* receipt.skipRoot.pipe(Effect.orDie);
          yield* barrier.seed([identity]);
          applied.push(actual);
        } else {
          operations.push("start");
        }
        return { changed: true };
      }),
  });
  const layer = Layer.merge(builds, moverLayer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        baseLayer,
        Layer.succeed(PathsService, app.paths),
        Layer.succeed(StateStore, store),
        Layer.succeed(RuntimeProviderRegistry, {
          ...runtimeProviderRegistry,
          select: (plan) =>
            (typeof plan === "string" ? plan : plan?.provider) === source.provider
              ? Effect.succeed(app.provider)
              : runtimeProviderRegistry.select(plan),
        }),
      ),
    ),
  );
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
    result,
    operations,
    phase: pending?.phase,
    built: built.size,
    receipt: readVolumeInitialization(store, location.coordinationKey),
    replan: plan,
    startDatabase: (plan: AppPlan) =>
      app.provide(
        startApp(
          { services: [beta] },
          {
            app: { kind: "user", id: plan.id, root },
            root,
            plan,
          },
        ).pipe(Effect.provide(layer)),
      ),
    oneOff: (plan: AppPlan = target) =>
      Effect.flatMap(Effect.serviceOption(BuildOrchestrator), (builds) =>
        runEphemeralEventInvocations({
          plan,
          tool: "backup",
          event: "pre-start",
          builds,
          invocations: [{ tool: "backup", service: writer, commands: [["true"]] }],
        }),
      ).pipe(Effect.provide(layer)),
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
