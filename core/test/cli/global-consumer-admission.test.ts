import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyGlobalPolicy, globalPolicyBucket, readGlobalPolicy } from "@lando/engine/global-app/catalog";
import { withGlobalMutation } from "@lando/engine/global-app/placement";
import { withGlobalConsumerAdmission } from "@lando/engine/operations/global-ensure";
import { globalDisable } from "@lando/engine/operations/global-policy";
import { rebuildApp } from "@lando/engine/operations/rebuild";
import { restartApp } from "@lando/engine/operations/restart";
import { startApp } from "@lando/engine/operations/start";
import { ScratchRegistry } from "@lando/engine/scratch-app/registry";
import { ScratchResourceScanner } from "@lando/engine/scratch-app/scanner";
import * as Scratch from "@lando/engine/scratch-app/service";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { AbsolutePath, AppId, type AppPlan, ProviderId, ServiceName } from "@lando/sdk/schema";
import {
  AppPlanner,
  BuildOrchestrator,
  DataMover,
  EventService,
  GlobalAppService,
  LandofileService,
  RouterService,
  RuntimeCwd,
  RuntimeProviderRegistry,
  ScratchAppService,
  ShellRunner,
} from "@lando/sdk/services";
import { makeTestRouterService, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { DateTime, Deferred, Effect, Exit, Fiber, Layer, Stream } from "effect";
import { makeHarness } from "../_support/ensure-global-harness.ts";
import { layerTransactionGuard } from "../_support/landofile-layer.ts";

const setEnabled = (enabled: boolean) =>
  Effect.gen(function* () {
    const bucket = yield* globalPolicyBucket();
    yield* bucket.update((previous) => ({
      ...(previous ?? emptyGlobalPolicy()),
      revision: (previous?.revision ?? 0) + 1,
      plugins: {
        ...previous?.plugins,
        "@lando/fake-global-ensure": { contributions: { traefik: { defaultEnabled: true, enabled } } },
      },
    }));
  });

const emptySnapshotsLayer = Layer.succeed(
  DataMover,
  DataMover.of({
    transfer: () => Effect.die("unexpected transfer"),
    transferStream: () => Stream.die("unexpected transferStream"),
    read: () => Stream.die("unexpected read"),
    snapshot: () => Effect.die("unexpected snapshot"),
    restore: () => Effect.die("unexpected restore"),
    listSnapshots: () => Effect.succeed([]),
    resolveSnapshot: () => Effect.die("unexpected resolveSnapshot"),
    removeSnapshot: () => Effect.die("unexpected removeSnapshot"),
    pruneSnapshots: () => Effect.die("unexpected pruneSnapshots"),
    findOrphanedSnapshots: Effect.succeed([]),
    removeOrphanedSnapshot: () => Effect.void,
  }),
);

const withFixture = async (
  body: (fixture: Awaited<ReturnType<typeof fixtureAt>>) => Promise<void>,
  services: ReadonlyArray<string> = ["traefik"],
) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-consumer-admission-")));
  const modules = await mkdtemp(join(process.cwd(), ".lando-consumer-module-"));
  const before = {
    data: process.env.LANDO_USER_DATA_ROOT,
    conf: process.env.LANDO_USER_CONF_ROOT,
    cache: process.env.LANDO_USER_CACHE_ROOT,
  };
  process.env.LANDO_USER_DATA_ROOT = join(root, "data");
  process.env.LANDO_USER_CONF_ROOT = join(root, "conf");
  process.env.LANDO_USER_CACHE_ROOT = join(root, "cache");
  try {
    await mkdir(join(root, "conf"), { recursive: true });
    await writeFile(
      join(root, "conf", "config.yml"),
      "defaultProviderId: docker\nrouter:\n  enabled: false\n",
    );
    await body(await fixtureAt(root, modules, services));
  } finally {
    if (before.data === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_DATA_ROOT");
    else process.env.LANDO_USER_DATA_ROOT = before.data;
    if (before.conf === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_CONF_ROOT");
    else process.env.LANDO_USER_CONF_ROOT = before.conf;
    if (before.cache === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_CACHE_ROOT");
    else process.env.LANDO_USER_CACHE_ROOT = before.cache;
    await rm(root, { recursive: true, force: true });
    await rm(modules, { recursive: true, force: true });
  }
};

const fixtureAt = async (root: string, modules: string, services: ReadonlyArray<string>) => {
  const harness = await makeHarness(join(root, "data"), modules, services);
  const appRoot = AbsolutePath.make(join(root, "app"));
  await mkdir(appRoot);
  const metadata = { resolvedAt: new Date().toISOString(), source: "consumer-admission", runtime: 4 };
  const plan: AppPlan = {
    id: AppId.make("consumer"),
    name: "consumer",
    slug: "consumer",
    root: appRoot,
    provider: ProviderId.make("docker"),
    router: { enabled: false },
    requires: { globalServices: ["traefik"] },
    services: {
      [ServiceName.make("web")]: {
        name: ServiceName.make("web"),
        type: "lando",
        provider: ProviderId.make("docker"),
        artifact: { kind: "ref", ref: "fixture:1" },
        environment: {},
        mounts: [],
        endpoints: [],
        routes: [],
        dependsOn: [],
        hostAliases: [],
        metadata: { ...metadata, resolvedAt: DateTime.nowUnsafe(), runtime: 4 },
        extensions: {},
      },
    },
    routes: [],
    stores: [],
    fileSync: [],
    metadata: { ...metadata, resolvedAt: DateTime.nowUnsafe(), runtime: 4 },
    extensions: {},
  };
  const layer = Layer.mergeAll(
    harness.layer,
    layerTransactionGuard,
    Layer.succeed(RouterService, makeTestRouterService()),
    Layer.succeed(RedactionService, makeRedactionService()),
    Layer.succeed(
      LandofileService,
      LandofileService.of({ discover: Effect.die("explicit target must be used") }),
    ),
    Layer.succeed(
      ShellRunner,
      ShellRunner.of({
        exec: () => Effect.die("no shell execution in admission fixture"),
        run: () => Effect.die("no shell execution"),
        runScript: () => Effect.die("no shell script"),
        interactive: () => Effect.die("no interactive shell"),
      }),
    ),
  );
  return {
    harness,
    root,
    plan,
    layer,
    target: { app: { kind: "user" as const, id: plan.id, root: appRoot }, plan, root: appRoot },
  };
};

const scratchLayerFor = async (f: Awaited<ReturnType<typeof fixtureAt>>) => {
  await writeFile(join(f.plan.root, ".lando.yml"), "name: source\nruntime: 4\nservices: {}\n");
  const planner = await Effect.runPromise(AppPlanner.pipe(Effect.provide(f.layer)));
  const dependencies = Layer.mergeAll(
    f.layer,
    emptySnapshotsLayer,
    Layer.succeed(
      AppPlanner,
      AppPlanner.of({
        plan: (landofile, options) =>
          landofile.document.name === "global"
            ? planner.plan(landofile, options)
            : Effect.succeed({
                ...f.plan,
                id: AppId.make(landofile.document.name ?? "source"),
                name: landofile.document.name ?? "source",
                valueModel: 1 as const,
              }),
      }),
    ),
    Layer.succeed(RuntimeCwd, f.plan.root),
    ScratchRegistry.layer.pipe(Layer.provide(f.layer)),
    ScratchResourceScanner.layer.pipe(Layer.provide(f.layer)),
    Layer.succeed(
      Scratch.ScratchInitAppPort,
      Scratch.ScratchInitAppPort.of({
        initApp: () => Promise.reject(new Error("recipe rendering is not used")),
      }),
    ),
  );
  return Scratch.layer.pipe(Layer.provideMerge(dependencies));
};

test("disable-first admission rejects user activation without provider apply", async () => {
  await withFixture(async (f) => {
    await Effect.runPromise(withGlobalMutation(setEnabled(false)).pipe(Effect.provide(f.layer)));
    const result = await Effect.runPromise(
      withGlobalConsumerAdmission({ plan: f.plan }, Effect.die("consumer must not activate")).pipe(
        Effect.result,
        Effect.provide(f.layer),
      ),
    );
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "GlobalAutoStartError" } });
    expect(f.harness.applyCalls).toEqual([]);
  });
});

test.each(["start", "selected rebuild"] as const)(
  "%s rechecks disabled policy after its build",
  async (operation) => {
    await withFixture(async (f) => {
      const builds = await Effect.runPromise(BuildOrchestrator.pipe(Effect.provide(f.layer)));
      let built = false;
      const program =
        operation === "start"
          ? startApp({}, f.target).pipe(Effect.asVoid)
          : rebuildApp({ services: [ServiceName.make("web")] }, f.target).pipe(Effect.asVoid);
      const result = await Effect.runPromise(
        program.pipe(
          Effect.result,
          Effect.provideService(BuildOrchestrator, {
            ...builds,
            build: (plan, options) =>
              plan.id === f.plan.id
                ? withGlobalMutation(setEnabled(false)).pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        built = true;
                      }),
                    ),
                    Effect.as(plan),
                  )
                : builds.build(plan, options),
          }),
          Effect.provide(f.layer),
        ),
      );
      expect(built).toBe(true);
      expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "GlobalAutoStartError" } });
      expect(f.harness.applyCalls.some((call) => call.plan.id === f.plan.id)).toBe(false);
    });
  },
);

test("selected restart rechecks policy after its pre-restart hook before stopping or applying", async () => {
  await withFixture(async (f) => {
    const registry = await Effect.runPromise(RuntimeProviderRegistry.pipe(Effect.provide(f.layer)));
    const events = await Effect.runPromise(EventService.pipe(Effect.provide(f.layer)));
    let stopped = false;
    let hooked = false;
    const result = await Effect.runPromise(
      restartApp({ services: [ServiceName.make("web")] }, f.target).pipe(
        Effect.result,
        Effect.provideService(
          RuntimeProviderRegistry,
          makeTestRuntimeProviderRegistry({
            ...registry,
            resolveAppliedPlan: (root) =>
              root === f.plan.root ? Effect.succeed(f.plan) : registry.resolveAppliedPlan(root),
            appliedPlansFor: (root, options) =>
              root === f.plan.root ? Effect.succeed([f.plan]) : registry.appliedPlansFor(root, options),
            select: (target) =>
              registry.select(target).pipe(
                Effect.map((provider) => ({
                  ...provider,
                  inspect: (target) =>
                    target.app === f.plan.id
                      ? Effect.succeed({
                          app: f.plan.id,
                          appRoot: f.plan.root,
                          service: target.service,
                          providerId: f.plan.provider,
                          containerId: "owned-web",
                          status: "running",
                          publications: { status: "unknown" as const },
                        })
                      : provider.inspect(target),
                  list: (filter) =>
                    filter.app === f.plan.id
                      ? Effect.succeed([
                          {
                            app: f.plan.id,
                            appRoot: f.plan.identity?.appRoot ?? f.plan.root,
                            service: ServiceName.make("web"),
                            providerId: f.plan.provider,
                            containerId: "owned-web",
                            status: "running" as const,
                            publications: { status: "unknown" as const },
                          },
                        ])
                      : provider.list(filter),
                  bringDownObserved: (observed, containers) =>
                    observed.app === f.plan.id
                      ? Effect.sync(() => {
                          stopped = true;
                          return { service: observed.service, action: "stopped" as const };
                        })
                      : provider.bringDownObserved(observed, containers),
                })),
              ),
          }),
        ),
        Effect.provideService(EventService, {
          ...events,
          publish: (event) =>
            event._tag === "pre-restart"
              ? withGlobalMutation(setEnabled(false)).pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      hooked = true;
                    }),
                  ),
                )
              : events.publish(event),
        }),
        Effect.provide(f.layer),
      ),
    );
    expect(hooked).toBe(true);
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "GlobalAutoStartError" } });
    expect(stopped).toBe(false);
    expect(f.harness.applyCalls.some((call) => call.plan.id === f.plan.id)).toBe(false);
  });
});

test("aborting an admitted consumer releases the global guard and joins body finalizers", async () => {
  await withFixture(async (f) => {
    const entered = Deferred.makeUnsafe<void>();
    const finalized = Deferred.makeUnsafe<void>();
    const controller = new AbortController();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const start = yield* Effect.forkScoped(
            withGlobalConsumerAdmission(
              { plan: f.plan, signal: controller.signal },
              Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.ensuring(Deferred.succeed(finalized, undefined)),
              ),
            ),
          );
          yield* Deferred.await(entered);
          controller.abort();
          expect(Exit.isFailure(yield* Fiber.await(start))).toBe(true);
          yield* Deferred.await(finalized);
          yield* withGlobalMutation(Effect.void);
        }),
      ).pipe(Effect.provide(f.layer), Effect.timeout("3 seconds")),
    );
  });
});

test("nonconsumers bypass global admission entirely", async () => {
  await withFixture(async (f) => {
    const global = await Effect.runPromise(GlobalAppService.pipe(Effect.provide(f.layer)));
    const result = await Effect.runPromise(
      withGlobalConsumerAdmission(
        { plan: { ...f.plan, requires: { globalServices: [] } } },
        Effect.succeed("applied"),
      ).pipe(
        Effect.provideService(GlobalAppService, {
          ...global,
          paths: Effect.die("nonconsumer must not touch global root"),
        }),
        Effect.provide(f.layer),
      ),
    );
    expect(result).toBe("applied");
    expect(f.harness.applyCalls).toEqual([]);
  });
});

test("unrelated nested policy changes remain allowed during activation", async () => {
  await withFixture(
    async (f) => {
      await Effect.runPromise(
        withGlobalConsumerAdmission(
          { plan: f.plan },
          Effect.gen(function* () {
            const result = yield* globalDisable({ selectors: ["other"], allowDisruption: true });
            expect(result.policySaved).toBe(true);
            expect(result.contributions).toEqual(["other"]);
            expect(
              (yield* readGlobalPolicy()).plugins["@lando/fake-global-ensure"]?.contributions.other?.enabled,
            ).toBe(false);
          }),
        ).pipe(Effect.provide(f.layer)),
      );
    },
    ["traefik", "other"],
  );
});

test("bound scratch SDK refuses disabled globals before direct provider activation", async () => {
  await withFixture(async (f) => {
    const layer = await scratchLayerFor(f);
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const scratch = yield* ScratchAppService;
          yield* withGlobalMutation(setEnabled(false));
          return yield* scratch
            .acquire({ source: { kind: "fork" }, isolate: "cwd", detached: true, keepOnFailure: true })
            .pipe(Effect.result);
        }),
      ).pipe(Effect.provide(layer), Effect.timeout("4 seconds")),
    );
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "ScratchAppError", cause: { _tag: "GlobalAutoStartError" } },
    });
    expect(f.harness.applyCalls).toEqual([]);
  });
});
