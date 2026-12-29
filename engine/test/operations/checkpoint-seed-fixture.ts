import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { markSeedVolumePreparation } from "@lando/container-runtime/seed-volume-preparation";
import { publishCheckpoint } from "@lando/data-mover/checkpoints";
import { discoveryCwd } from "@lando/landofile/operation-discovery";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type AppliedAppPlan,
  landoAppStoreName,
  planAppIdentity,
} from "@lando/sdk/schema";
import {
  AppPlanner,
  BuildOrchestrator,
  DataMover,
  FileSystem,
  GlobalAppService,
  LandofileService,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import {
  makeAppliedAppPlanFixture,
  makeExecutableAppPlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { DateTime, Effect, Exit, Layer } from "effect";
import { makeGlobalAppServiceForRoot } from "../../src/global-app/service.ts";
import { startSeededWorktree } from "../../src/operations/checkpoint-seed.ts";
import { pinWorktreeTarget } from "../../src/operations/worktree-repository.ts";
import { seedBinding } from "../../src/operations/worktree-request.ts";
import { layerWith, layer as pluginRegistryLayer } from "../../src/plugins/registry.ts";
import { projectApprovalLayer } from "../../src/project-approval/authorize.ts";
import { admitProjectHostCode } from "../../src/project-approval/host-code.ts";
import { layer as eventLayer } from "../../src/services/event-service.ts";
import { layer as fileSystemLayer } from "../../src/services/file-system.ts";
import { layer as hostToolingLayer } from "../../src/services/host-tooling-engine.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";
import { layer as shellRunnerLayer } from "../shell-runner.ts";
import type { withApp } from "./checkpoint-fixture.ts";
import { alpha, peer, storeA } from "./checkpoint-plan-fixture.ts";

type App = Parameters<Parameters<typeof withApp>[0]>[0];

export const hostStartLayer = Layer.mergeAll(eventLayer, hostToolingLayer, projectApprovalLayer());

const cmd = "pwd >> hook-cwd; test -f allow-start || exit 73";
export const startGate = { "pre-start": [{ service: ":host", cmd }] } as const;

export const approveStartGate = (target: Pick<AppPlan, "name" | "root">) =>
  admitProjectHostCode(literalTestLandofile({ name: target.name, events: startGate }, target.root)).pipe(
    Effect.provide(pluginRegistryLayer),
  );

export const worktree = (
  source: AppliedAppPlan,
  storeName = (name: string) => landoAppStoreName("worktree", name),
) => {
  const root = AbsolutePath.make(join(source.root, "..", "worktree"));
  return makeAppliedAppPlanFixture({
    ...source,
    root,
    id: AppId.make("worktree"),
    name: "worktree",
    slug: "worktree",
    identity: planAppIdentity({ root }),
    stores: source.stores.map((store) => ({ ...store, name: storeName(store.name) })),
    services: Object.fromEntries(
      Object.entries(source.services).map(([name, service]) => [
        name,
        {
          ...service,
          mounts: service.mounts.map((mount) =>
            mount.type === "volume" ? { ...mount, store: storeName(mount.store) } : mount,
          ),
        },
      ]),
    ),
  });
};

export const serverCheckpoint = async (
  { applied, provide, provider, stop }: App,
  family: "mysql" | "mssql",
) => {
  await stop(alpha);
  await stop(peer);
  const capture = Effect.gen(function* () {
    const ref = { app: applied.id, store: storeA, scope: "app" } as const;
    const { identity } = yield* provider.locateVolume(ref);
    if (identity === undefined) throw new Error("Missing fixture volume.");
    const handle = yield* (yield* DataMover).snapshot(ref, {
      metadata: {
        family,
        service: alpha,
        volumeInstanceId: identity.generation,
        version: family === "mssql" ? "16.0.4185.3" : "8.0.46",
        imageIdentity: `sha256:${"1".repeat(64)}`,
        recoveryReason: "manual",
      },
    });
    return yield* publishCheckpoint({
      id: crypto.randomUUID(),
      owner: planAppIdentity(applied),
      dataName: applied.id,
      createdAt: yield* DateTime.now,
      recoveryReason: "manual",
      members: [{ service: alpha, store: storeA, handle }],
    });
  });
  return Effect.runPromise(provide(Effect.scoped(capture)));
};

type SeedPlans = {
  readonly source: AppliedAppPlan;
  readonly target: AppliedAppPlan;
  readonly sourceSync?: "ordinary" | "planned" | "pending" | "unknown" | "cold";
};

export const seedBuildFixture = ({ provider, paths }: App, input: SeedPlans) => {
  const { source, sourceSync } = input;
  const target = makeExecutableAppPlanFixture(input.target);
  const planAt = (root: string) => (root === source.root ? makeExecutableAppPlanFixture(source) : target);
  const preparation: string[] = [];
  const selected = {
    ...provider,
    id: target.provider,
    ensureReady: Effect.gen(function* () {
      yield* provider.ensureReady ?? Effect.void;
      preparation.push("provider");
    }),
    inspectAppliedFileSync: () =>
      Effect.sync(() => {
        const ready = preparation.includes("provider");
        preparation.push("inspect");
        return {
          status: sourceSync === "unknown" || (sourceSync === "cold" && !ready) ? "unknown" : "ordinary",
        } as const;
      }),
  };
  markSeedVolumePreparation(selected);
  const buildFailure = new ProviderUnavailableError({
    providerId: target.provider,
    operation: "fixture-build",
    message: "The test stops when a build would begin.",
    remediation: "No fixture build is needed.",
  });
  const runtime = Layer.mergeAll(
    fileSystemLayer,
    layerWith({ app: false, user: false }, []),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        select: (plan) =>
          Effect.succeed(typeof plan === "object" && plan.root === target.root ? selected : provider),
        resolveAppliedPlan: (root) => Effect.succeed(root === source.root ? source : undefined),
      }),
    ),
    Layer.succeed(AppPlanner, { plan: ({ context }) => Effect.succeed(planAt(context.appRoot)) }),
    Layer.succeed(LandofileService, {
      discover: Effect.map(discoveryCwd(), (root) => literalTestLandofile({ name: planAt(root).name }, root)),
    }),
    Layer.succeed(BuildOrchestrator, {
      build: () =>
        Effect.sync(() => {
          preparation.push("build");
        }).pipe(Effect.andThen(Effect.fail(buildFailure))),
      buildApp: () => Effect.die("Unexpected app build."),
    }),
    Layer.effect(
      GlobalAppService,
      Effect.map(FileSystem, (files) =>
        makeGlobalAppServiceForRoot(Effect.succeed(AbsolutePath.make(paths.globalAppRoot)), files),
      ),
    ).pipe(Layer.provide(fileSystemLayer)),
    shellRunnerLayer(() => {
      throw new Error("Interactive shell is not available during seed preflight.");
    }),
  );
  return { runtime, preparation };
};

export const seedUntilBuild = async (
  app: App,
  input: SeedPlans & { readonly checkpoint?: string; readonly sourceBinding?: string },
) => {
  const { source, target, checkpoint } = input;
  const { runtime, preparation } = seedBuildFixture(app, input);
  await mkdir(target.root);
  await writeFile(join(target.root, ".lando.yml"), "name: worktree\n");
  const request = "f".repeat(64);
  const selection = await Effect.runPromise(pinWorktreeTarget(source.root, target.root));
  const result = await Effect.runPromiseExit(
    app.provide(
      startSeededWorktree({
        ...selection,
        name: target.name,
        source: input.sourceBinding ?? seedBinding(source),
        request,
        verifyRequest: Effect.succeed(request),
        pending: null,
        start: false,
        ...(checkpoint === undefined ? {} : { fromCheckpoint: checkpoint }),
      }).pipe(Effect.provide(runtime)),
    ),
  );
  if (!Exit.isFailure(result)) throw new Error("Fixture expected seed to fail before building.");
  const { error } = failureOutcomeFromCause(result.cause);
  return { error, preparation };
};
