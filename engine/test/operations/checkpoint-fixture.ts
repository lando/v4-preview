import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { layer as moverLayer } from "@lando/data-mover/service";
import { makeLandoPaths } from "@lando/paths";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { DataTransferError, ServiceNotReadyError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, planAppIdentity } from "@lando/sdk/schema";
import {
  AppPlanner,
  DataMover,
  EnvironmentValueResolver,
  LandofileService,
  PathsService,
  ProcessRunner,
  RouterService,
  RuntimeProviderRegistry,
  ServiceReadiness,
  UserAppResolver,
} from "@lando/sdk/services";
import {
  makeAppPlanFixture,
  makeExecutableAppPlanFixture,
  makeTestRouterService,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { layerAt as stateStoreAt } from "@lando/state-store/service";
import { Effect, Layer, Stream } from "effect";
import { withResolvedCwd } from "../../src/landofile/app-resolution.ts";
import { routeOwnerFromPlan } from "../../src/lifecycle/route-owner.ts";
import { createAppCheckpoint, listAppCheckpoints } from "../../src/operations/app-checkpoint.ts";
import { SCRATCH_EXTENSION_KEY } from "../../src/scratch-app/identity.ts";
import { layer as events } from "../../src/services/event-service.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";
import {
  type CheckpointLayout,
  alpha,
  checkpointPlan,
  checkpointProvider as providerId,
} from "./checkpoint-plan-fixture.ts";
import { checkpointRuntime } from "./checkpoint-runtime-fixture.ts";
import { unstamped } from "./data-version-support.ts";

export const withApp = async <A>(
  use: (app: Awaited<ReturnType<typeof fixture>>) => Promise<A>,
  layout: CheckpointLayout = "volumes",
) => {
  const directory = await mkdtemp(join(tmpdir(), "lando-checkpoint-test-"));
  try {
    return await use(await fixture(await realpath(directory), layout));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const fixture = async (directory: string, layout: CheckpointLayout) => {
  const root = AbsolutePath.make(join(directory, "app"));
  await mkdir(root);
  await writeFile(join(root, ".lando.yml"), "name: checkpoint-test\n");
  const paths = makeLandoPaths({
    userDataRoot: join(directory, "data"),
    userCacheRoot: join(directory, "cache"),
    userConfRoot: join(directory, "config"),
    systemPluginRoot: join(directory, "system"),
  });
  const applied = checkpointPlan(root, layout);
  const plan = makeAppPlanFixture(applied);
  const router = makeTestRouterService();
  const routeOwner = routeOwnerFromPlan(plan);
  await Effect.runPromise(router.applyRoutes(plan.routes, routeOwner));
  const { base, provider, faults, runtimes, stop, exports } = checkpointRuntime(plan, layout);
  const registry = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([providerId]),
    appliedPlansFor: () => Effect.succeed([applied]),
    select: () => Effect.succeed(provider),
    resolveAppliedPlan: () =>
      Effect.sync(() => {
        switch (faults.ownerKind) {
          case "user":
            return applied;
          case "global":
            return { ...applied, id: AppId.make("global") };
          case "scratch":
            return { ...applied, extensions: { ...applied.extensions, [SCRATCH_EXTENSION_KEY]: {} } };
        }
      }),
    appliedStateInventory: () => Effect.succeed({ plans: [applied], unreadable: [] }),
    readAppliedPlanStrict: () => Effect.succeed(applied),
  });
  const runtime = Layer.mergeAll(
    Layer.succeed(PathsService, paths),
    Layer.succeed(LandofileService, {
      discover: Effect.succeed(literalTestLandofile({ name: plan.name }, root)),
    }),
    Layer.succeed(AppPlanner, { plan: () => Effect.succeed(makeExecutableAppPlanFixture(unstamped(plan))) }),
    Layer.succeed(RuntimeProviderRegistry, registry),
    Layer.succeed(ProcessRunner, {
      run: () => Effect.succeed({ exitCode: 128, stdout: "", stderr: "Not a git repository." }),
      stream: () => Stream.die("The fixture does not run Git subprocesses."),
      streamWithExit: () => Stream.die("The fixture does not run Git subprocesses."),
    }),
    events,
    Layer.succeed(RouterService, router),
    Layer.succeed(RedactionService, makeRedactionService()),
    Layer.succeed(EnvironmentValueResolver, {
      openSession: () =>
        Effect.succeed({
          resolveEnvironment: () => Effect.succeed({ PGPASSWORD: "test" }),
          resolveSecretFiles: () => Effect.succeed([]),
          resolveBuildSecrets: () => Effect.succeed([]),
        }),
    }),
    Layer.succeed(ServiceReadiness, {
      wait: ({ plan, services }) =>
        faults.notReady && services.includes(alpha)
          ? Effect.fail(
              new ServiceNotReadyError({
                app: plan.name,
                service: alpha,
                providerId,
                reason: "healthcheck-failed",
                message: "Fixture healthcheck failed.",
                remediation: "Check the service logs.",
              }),
            )
          : Effect.void,
    }),
    Layer.succeed(UserAppResolver, {
      current: Effect.succeed(literalTestLandofile({ name: plan.name }, root)),
      load: () => Effect.die("The applied plan is already available in this fixture."),
    }),
    PrivateFileAccessService.layer,
    stateStoreAt(paths.roots),
  );
  const moverWithFault = Layer.effect(
    DataMover,
    Effect.map(DataMover, (mover) => ({
      ...mover,
      removeSnapshot: (handle) =>
        faults.remove
          ? Effect.fail(
              new DataTransferError({
                message: "The fixture snapshot removal was interrupted.",
                remediation: "Retry removing the checkpoint.",
                operation: "removeSnapshot",
              }),
            )
          : mover.removeSnapshot(handle),
    })),
  ).pipe(Layer.provide(moverLayer), Layer.provide(runtime));
  const layer = Layer.merge(runtime, moverWithFault);
  await Effect.runPromise(
    Effect.scoped(
      base.apply(plan, { reconcile: false }).pipe(
        Effect.andThen(
          Effect.forEach(
            plan.stores,
            ({ name, scope }) =>
              base.importVolume({
                target: { app: plan.id, store: name, scope },
                archive: Stream.make(new Uint8Array(1024)), // Empty tar: two end-of-archive blocks.
                beforeCommit: Effect.void,
              }),
            { discard: true },
          ),
        ),
      ),
    ),
  );
  const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    withResolvedCwd(root, effect).pipe(Effect.provide(layer));
  const snapshots = () =>
    Effect.runPromise(
      provide(
        Effect.flatMap(DataMover, (mover) =>
          mover.listSnapshots({ ownerKey: planAppIdentity(plan).ownerKey }),
        ),
      ),
    );
  const list = () => Effect.runPromise(provide(listAppCheckpoints()));
  const capture = () => Effect.runPromise(provide(createAppCheckpoint()));
  const routes = () => Effect.runPromise(router.readRoutes(routeOwner));
  return {
    applied,
    provider,
    faults,
    paths,
    provide,
    runtimes,
    snapshots,
    list,
    capture,
    routes,
    stop,
    exports,
  };
};
