import { markSeedVolumePreparation, seedBarrierFor } from "@lando/container-runtime/seed-volume-preparation";
import { layer as moverLayer } from "@lando/data-mover/service";
import { type AppPlan, type AppPlanBase, ServiceName, type VolumeIdentity } from "@lando/sdk/schema";
import {
  BuildOrchestrator,
  type ExecChunk,
  PathsService,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  StateStore,
} from "@lando/sdk/services";
import { makeTestRuntimeProvider } from "@lando/sdk/test";
import { readVolumeInitialization, volumeInitialization } from "@lando/state-store/volume-initialization";
import { Effect, Layer, Stream } from "effect";
import { runEphemeralEventInvocations } from "../../src/operations/event-ephemeral-step.ts";
import { startApp } from "../../src/operations/start.ts";
import { layer as builds } from "../../src/services/build-orchestrator.ts";
import type { withApp } from "./checkpoint-fixture.ts";
import { beta } from "./checkpoint-plan-fixture.ts";
import { imageIdOf } from "./data-version-support.ts";
import { harnessCapabilities, makeHarness } from "./start-progress-topology-support.ts";

export type WriterApp = Parameters<Parameters<typeof withApp>[0]>[0];
export const writer = ServiceName.make("backup");
export const checkpointImage = imageIdOf("16");
export const capabilities = {
  ...harnessCapabilities,
  artifactBuild: true,
  artifactPull: true,
  ephemeralServiceRun: true,
};

export const writerRuntime = async (app: WriterApp, target: AppPlan, dataStore: string) => {
  const source = app.applied;
  const { root } = target;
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
  return {
    layer,
    built,
    operations,
    receipt: readVolumeInitialization(store, location.coordinationKey),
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
