import { describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProviderUnavailableError } from "@lando/core/errors";
import {
  type AppPlan,
  type AppPlanBase,
  type ProviderCapabilities,
  ProviderId,
  planAppIdentity,
} from "@lando/core/schema";
import {
  EventService,
  type LandoEvent,
  PathsService,
  RuntimeProvider,
  type RuntimeProviderShape,
  ScratchAppService,
} from "@lando/core/services";
import * as BunDataMover from "@lando/data-mover/service";
import * as AppCacheService from "@lando/engine/cache/service";
import * as PluginRegistryLayer from "@lando/engine/plugins/registry";
import * as ScratchRegistryLayer from "@lando/engine/scratch-app/registry";
import { ScratchRegistry } from "@lando/engine/scratch-app/registry";
import * as ScratchResourceScannerLayer from "@lando/engine/scratch-app/scanner";
import * as ScratchAppServiceLayer from "@lando/engine/scratch-app/service";
import { ScratchInitAppPort } from "@lando/engine/scratch-app/service";
import * as LandoConfigService from "@lando/engine/services/config";
import * as LandoEventService from "@lando/engine/services/event-service";
import * as BunFileSystem from "@lando/engine/services/file-system";
import * as AppPlannerLayer from "@lando/engine/services/planner";
import * as BunProcessRunner from "@lando/engine/services/process-runner";
import type { LandofileRuntimeInputs } from "@lando/landofile/ports";
import { makeLandoPaths } from "@lando/paths";
import { RedactionService } from "@lando/redaction/service";
import { createBufferedRendererIO } from "@lando/renderer/io";
import * as RendererRuntime from "@lando/renderer/runtime";
import { TestRuntimeProvider } from "@lando/sdk/test";
import * as StateStoreLayer from "@lando/state-store/service";
import { DateTime, Deferred, Effect, Exit, Fiber, Layer, Stream } from "effect";

const stateStoreLayer = StateStoreLayer.layer.pipe(Layer.provide(BunProcessRunner.layer));

import { scratchStart } from "../../src/cli/commands/scratch.ts";
import { BUNDLED_PLUGIN_MODULES } from "../../src/plugins/generated/bundled.ts";
import * as TestLandofileServiceLayer from "../_support/landofile-layer.ts";
import { scratchGlobalAdmissionFixture } from "../_support/scratch-global-admission.ts";

const providerId = ProviderId.make("lando");

const landofileRuntimeInputs = {
  ports: {
    resolveUserCacheRoot: () => process.env.LANDO_USER_CACHE_ROOT ?? tmpdir(),
    resolveUserIncludesDir: () => tmpdir(),
    sources: {},
  },
  templates: { modules: BUNDLED_PLUGIN_MODULES },
} satisfies LandofileRuntimeInputs;

const landofileServiceLayer = TestLandofileServiceLayer.layerWithInputs(landofileRuntimeInputs);

const pluginRegistryLive = PluginRegistryLayer.layerWith({}, BUNDLED_PLUGIN_MODULES);
const redactionLive = RedactionService.layer;

const scratchInitAppPortLive = Layer.succeed(
  ScratchInitAppPort,
  ScratchInitAppPort.of({
    initApp: () => Promise.reject(new TypeError("fork scratch fixtures must not initialize recipes")),
  }),
);

const capabilities: ProviderCapabilities = {
  artifactBuild: false,
  artifactPull: false,
  buildSecrets: false,
  buildSsh: false,
  multiServiceApply: true,
  serviceExec: true,
  serviceInit: true,
  serviceLogs: true,
  serviceLogSources: true,
  serviceHealth: "lando",
  hostReachability: "emulated",
  sharedCrossAppNetwork: true,
  persistentStorage: true,
  bindMounts: true,
  bindMountPerformance: "native",
  copyOnWriteAppRoot: false,
  volumeSnapshot: "none",
  serviceFileCopy: "none",
  artifactExport: false,
  artifactImport: false,
  ephemeralMounts: false,
  hostPortPublish: "proxy",
  routeProvider: false,
  tlsCertificates: "lando",
  rootless: true,
  projectUserMapping: "unsupported" as const,
  bindOwnership: "unknown" as const,
  privilegedServices: false,
  architectureEmulation: false,
  composeSpec: "portable",
  providerExtensions: [],
};

const forkLandofile = [
  "name: forkme",
  "provider: lando",
  "primary: appserver",
  "services:",
  "  appserver:",
  "    image: node:20-alpine",
  "    home: false",
  "",
].join("\n");

interface DestroyCall {
  readonly app: string;
  readonly volumes: boolean;
  readonly removeState: boolean | undefined;
}

const withTempProject = async <T>(run: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lando-scratch-final-app-")));
  const cacheRoot = await realpath(await mkdtemp(join(tmpdir(), "lando-scratch-final-cache-")));
  const dataRoot = await realpath(await mkdtemp(join(tmpdir(), "lando-scratch-final-data-")));
  const confRoot = await realpath(await mkdtemp(join(tmpdir(), "lando-scratch-final-conf-")));
  const previousCwd = process.cwd();
  const previousCacheRoot = process.env.LANDO_USER_CACHE_ROOT;
  const previousDataRoot = process.env.LANDO_USER_DATA_ROOT;
  const previousConfRoot = process.env.LANDO_USER_CONF_ROOT;

  try {
    await writeFile(join(dir, ".lando.yml"), forkLandofile);
    process.chdir(dir);
    process.env.LANDO_USER_CACHE_ROOT = cacheRoot;
    process.env.LANDO_USER_DATA_ROOT = dataRoot;
    process.env.LANDO_USER_CONF_ROOT = confRoot;
    return await run(dir);
  } finally {
    process.chdir(previousCwd);
    if (previousCacheRoot === undefined) delete process.env.LANDO_USER_CACHE_ROOT;
    else process.env.LANDO_USER_CACHE_ROOT = previousCacheRoot;
    if (previousDataRoot === undefined) delete process.env.LANDO_USER_DATA_ROOT;
    else process.env.LANDO_USER_DATA_ROOT = previousDataRoot;
    if (previousConfRoot === undefined) delete process.env.LANDO_USER_CONF_ROOT;
    else process.env.LANDO_USER_CONF_ROOT = previousConfRoot;
    await rm(dir, { recursive: true, force: true });
    await rm(cacheRoot, { recursive: true, force: true });
    await rm(dataRoot, { recursive: true, force: true });
    await rm(confRoot, { recursive: true, force: true });
  }
};

const die = (operation: string) =>
  Effect.die(new Error(`scratch finalizer test provider should not call ${operation}`));

const makeRecordingLayer = (
  appliedPlans: AppPlan[],
  destroyCalls: DestroyCall[],
  options: {
    readonly failApply?: boolean;
    readonly apply?: RuntimeProviderShape["apply"];
    readonly inspect?: RuntimeProviderShape["inspect"];
    readonly events?: LandoEvent[];
    readonly cleanedPartial?: string[];
  } = {},
) => {
  let partiallyApplied: AppPlanBase | undefined;
  const beginApply: RuntimeProviderShape["apply"] =
    options.apply ??
    ((plan) =>
      Effect.sync(() => appliedPlans.push(plan)).pipe(
        Effect.andThen(
          options.failApply === true
            ? Effect.fail(
                new ProviderUnavailableError({
                  providerId: String(providerId),
                  operation: "apply",
                  message: "injected apply failure",
                  remediation:
                    "Install or start the selected runtime provider and confirm it can perform `apply`.",
                }),
              )
            : Effect.succeed({ changed: true }),
        ),
      ));
  const provider: RuntimeProviderShape = RuntimeProvider.of({
    ...TestRuntimeProvider,
    id: String(providerId),
    displayName: "Scratch Finalizer Test Provider",
    version: "0.0.0",
    platform: "linux",
    capabilities,
    isAvailable: Effect.succeed(true),
    setup: () => Effect.void,
    getStatus: Effect.succeed({ state: "running" as const, message: "ready" }),
    getVersions: Effect.succeed({ provider: "0.0.0" }),
    buildArtifact: () => die("buildArtifact"),
    pullArtifact: () => die("pullArtifact"),
    removeArtifact: () => Effect.succeed({ kind: "absent" as const }),
    listArtifacts: () => Effect.succeed([]),
    apply: (plan, applyOptions) =>
      Effect.sync(() => {
        partiallyApplied = plan;
      }).pipe(
        Effect.andThen(() => beginApply(plan, applyOptions)),
        Effect.tap(() =>
          Effect.sync(() => {
            partiallyApplied = undefined;
          }),
        ),
      ),
    cleanupOwnedResources: (root, cleanup) =>
      Effect.sync(() => {
        const plan = partiallyApplied;
        if (
          plan === undefined ||
          planAppIdentity(plan).appRoot !== root ||
          !cleanup.appIds?.includes(plan.id) ||
          !cleanup.volumes
        )
          return { servicesRemoved: [], networksRemoved: 0, volumesRemoved: { data: 0, cache: 0 } };
        options.cleanedPartial?.push(plan.id);
        partiallyApplied = undefined;
        return { servicesRemoved: [], networksRemoved: 1, volumesRemoved: { data: 0, cache: 0 } };
      }),
    restart: () => die("restart"),
    waitForExit: () => Effect.succeed({ exitCode: 0 }),
    bringDown: (target, options) =>
      Effect.sync(() => {
        destroyCalls.push({
          app: String(target.app),
          volumes: options.volumes === true,
          removeState: options.removeState,
        });
        return { kind: "removed" as const, containers: [], volumesRemoved: { data: 0, cache: 0 } };
      }),
    exec: () => die("exec"),
    execStream: () => Stream.die("scratch finalizer test provider should not call execStream"),
    run: () => die("run"),
    logs: () => Stream.empty,
    inspect:
      options.inspect ??
      ((target) =>
        Effect.succeed({
          app: target.app,
          service: target.service,
          providerId,
          status: "running",
          publications: { status: "present", bindings: [] },
          lastStartedAt: DateTime.toDate(DateTime.makeUnsafe(0)),
        })),
    list: () => Effect.succeed([]),
  });

  const plannerLive = AppPlannerLayer.layer.pipe(
    Layer.provide(Layer.mergeAll(pluginRegistryLive, AppCacheService.layer, LandoConfigService.layer)),
  );
  const { registryLayer: registryLive, admissionLayer } = scratchGlobalAdmissionFixture(
    provider,
    (id, root) =>
      Effect.sync(() => {
        const plan = partiallyApplied;
        if (plan === undefined || plan.provider !== id) return undefined;
        const identity = planAppIdentity(plan);
        if (identity.appRoot !== root) return undefined;
        return { ...identity, providerId: id, appIds: [plan.id] };
      }),
  );
  const scratchDeps = Layer.mergeAll(
    stateStoreLayer,
    admissionLayer,
    environmentResolverLayer(),
    stateStoreLayer,
    Layer.succeed(PathsService, makeLandoPaths()),
    Layer.effect(
      EventService,
      Effect.map(EventService, (events) =>
        EventService.of({
          ...events,
          publish: (event) =>
            events.publish(event).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  options.events?.push(event);
                }),
              ),
            ),
        }),
      ),
    ).pipe(Layer.provide(LandoEventService.layer)),
    BunFileSystem.layer,
    landofileServiceLayer,
    plannerLive,
    registryLive,
    ScratchRegistryLayer.ScratchRegistry.layer.pipe(Layer.provide(stateStoreLayer)),
    ScratchResourceScannerLayer.ScratchResourceScanner.layer,
    scratchInitAppPortLive,
    BunDataMover.layer.pipe(
      Layer.provide(registryLive),
      Layer.provide(
        Layer.mergeAll(
          stateStoreLayer,
          LandoEventService.layer,
          redactionLive,
          Layer.succeed(PathsService, makeLandoPaths()),
          Layer.succeed(RuntimeProvider, provider),
        ),
      ),
    ),
  );
  return Layer.mergeAll(
    scratchDeps,
    ScratchAppServiceLayer.layerWith(landofileRuntimeInputs).pipe(Layer.provide(scratchDeps)),
  );
};

const directoryExists = async (path: string): Promise<boolean> => {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
};

// Readiness MUST be a post-`acquire` condition: `appliedPlans` is recorded at
// apply-start, before the scope-bound destroy finalizer is registered, so
// interrupting on it races teardown (#244).
const waitUntil = Effect.fnUntraced(function* (predicate: () => boolean) {
  for (let attempt = 0; attempt < 500 && !predicate(); attempt += 1) {
    yield* Effect.sleep("5 millis");
  }
});

const waitForScratchPhase = <A, E>(entered: Deferred.Deferred<void>, fiber: Fiber.Fiber<A, E>) =>
  Effect.raceFirst(
    Deferred.await(entered),
    Fiber.join(fiber).pipe(
      Effect.andThen(Effect.die("Scratch acquisition completed before the expected phase.")),
    ),
  ).pipe(Effect.onExit((exit) => (Exit.isFailure(exit) ? Fiber.interrupt(fiber) : Effect.void)));

describe("ScratchAppServiceLayer.layer scope-bound finalizer", () => {
  test.each([false, true])("apply interrupt obeys scratch keep-on-failure=%s", async (keepOnFailure) => {
    await withTempProject(async () => {
      const appliedPlans: AppPlan[] = [];
      const destroyCalls: DestroyCall[] = [];
      const cleanedPartial: string[] = [];
      const created = Deferred.makeUnsafe<void>();
      const exit = await Effect.runPromise(
        Effect.gen(function* () {
          const service = yield* ScratchAppService;
          const fiber = yield* Effect.forkChild(
            Effect.scoped(service.acquire({ source: { kind: "fork" }, detached: false, keepOnFailure })),
          );
          yield* waitForScratchPhase(created, fiber);
          yield* Fiber.interrupt(fiber);
          return yield* Fiber.await(fiber);
        }).pipe(
          Effect.provide(
            makeRecordingLayer(appliedPlans, destroyCalls, {
              cleanedPartial,
              apply: (plan) =>
                Effect.sync(() => {
                  appliedPlans.push(plan);
                }).pipe(Effect.andThen(Deferred.succeed(created, undefined)), Effect.andThen(Effect.never)),
            }),
          ),
        ),
      );
      expect(Exit.hasInterrupts(exit)).toBe(true);
      expect(appliedPlans).toHaveLength(1);
      const [plan] = appliedPlans;
      if (plan === undefined) throw new TypeError("Expected a partial scratch apply");
      expect(destroyCalls).toEqual([]);
      expect(cleanedPartial).toEqual(keepOnFailure ? [] : [plan.id]);
      expect(await directoryExists(join(process.env.LANDO_USER_DATA_ROOT ?? "", "scratch", plan.id))).toBe(
        keepOnFailure,
      );
    });
  });

  test.each([false, true])("readiness failure obeys keep-on-failure=%s", async (keepOnFailure) => {
    await withTempProject(async () => {
      const appliedPlans: AppPlan[] = [];
      const destroyCalls: DestroyCall[] = [];
      const retained = await Effect.runPromise(
        Effect.gen(function* () {
          const service = yield* ScratchAppService;
          const registry = yield* ScratchRegistry;
          const outcome = yield* Effect.result(
            Effect.scoped(
              service.acquire({
                source: { kind: "fork" },
                detached: true,
                keepOnFailure,
              }),
            ),
          );
          return { outcome, entries: yield* registry.list() };
        }).pipe(
          Effect.provide(
            makeRecordingLayer(appliedPlans, destroyCalls, {
              inspect: (target) =>
                Effect.succeed({
                  app: target.app,
                  service: target.service,
                  providerId,
                  status: "exited" as const,
                  exitCode: 17,
                  publications: { status: "present", bindings: [] },
                }),
            }),
          ),
        ),
      );
      expect(retained.outcome._tag).toBe("Failure");
      expect(retained.entries).toHaveLength(keepOnFailure ? 1 : 0);
      expect(destroyCalls.length).toBe(keepOnFailure ? 0 : 3);
      expect(
        await directoryExists(
          join(process.env.LANDO_USER_DATA_ROOT ?? "", "scratch", String(appliedPlans[0]?.id)),
        ),
      ).toBe(keepOnFailure);
    });
  });

  test.each([false, true])("readiness interrupt obeys scratch keep-on-failure=%s", async (keepOnFailure) => {
    await withTempProject(async () => {
      const appliedPlans: AppPlan[] = [];
      const destroyCalls: DestroyCall[] = [];
      const inspecting = Deferred.makeUnsafe<void>();
      const exit = await Effect.runPromise(
        Effect.gen(function* () {
          const service = yield* ScratchAppService;
          const fiber = yield* Effect.forkChild(
            Effect.scoped(
              service.acquire({
                source: { kind: "fork" },
                detached: false,
                keepOnFailure,
              }),
            ),
          );
          yield* waitForScratchPhase(inspecting, fiber);
          yield* Fiber.interrupt(fiber);
          return yield* Fiber.await(fiber);
        }).pipe(
          Effect.provide(
            makeRecordingLayer(appliedPlans, destroyCalls, {
              inspect: () => Deferred.succeed(inspecting, undefined).pipe(Effect.andThen(Effect.never)),
            }),
          ),
        ),
      );
      expect(Exit.hasInterrupts(exit)).toBe(true);
      expect(destroyCalls).toHaveLength(keepOnFailure ? 0 : 3);
      expect(
        await directoryExists(
          join(process.env.LANDO_USER_DATA_ROOT ?? "", "scratch", String(appliedPlans[0]?.id)),
        ),
      ).toBe(keepOnFailure);
    });
  });
  test.each([false, true])("apply failure obeys scratch keep-on-failure=%s", async (keepOnFailure) => {
    await withTempProject(async () => {
      const appliedPlans: AppPlan[] = [];
      const destroyCalls: DestroyCall[] = [];
      const cleanedPartial: string[] = [];
      const retained = await Effect.runPromise(
        Effect.gen(function* () {
          const service = yield* ScratchAppService;
          const registry = yield* ScratchRegistry;
          const outcome = yield* Effect.scoped(
            service.acquire({
              source: { kind: "fork" },
              detached: true,
              keepOnFailure,
            }),
          ).pipe(Effect.result);
          const entries = yield* registry.list();
          return { outcome, entries };
        }).pipe(
          Effect.provide(makeRecordingLayer(appliedPlans, destroyCalls, { failApply: true, cleanedPartial })),
        ),
      );

      expect(retained.outcome._tag).toBe("Failure");
      expect(retained.entries).toHaveLength(keepOnFailure ? 1 : 0);
      const [plan] = appliedPlans;
      if (plan === undefined) throw new TypeError("Expected a partial scratch apply");
      expect(destroyCalls).toEqual([]);
      expect(cleanedPartial).toEqual(keepOnFailure ? [] : [plan.id]);
      expect(await directoryExists(join(process.env.LANDO_USER_DATA_ROOT ?? "", "scratch", plan.id))).toBe(
        keepOnFailure,
      );
    });
  });

  test("foreground (detached:false) destroys the scratch when the acquire scope closes", async () => {
    await withTempProject(async () => {
      const appliedPlans: AppPlan[] = [];
      const destroyCalls: DestroyCall[] = [];
      const events: LandoEvent[] = [];
      const instanceRoot = await Effect.runPromise(
        Effect.scoped(
          Effect.flatMap(ScratchAppService, (service) =>
            Effect.map(service.acquire({ source: { kind: "fork" }, detached: false }), (handle) => handle.id),
          ),
        )
          .pipe(Effect.provide(makeRecordingLayer(appliedPlans, destroyCalls, { events })))
          .pipe(Effect.map((id) => join(process.env.LANDO_USER_DATA_ROOT ?? "", "scratch", id))),
      );

      expect(appliedPlans).toHaveLength(1);
      const appliedPlan = appliedPlans.at(0);
      if (appliedPlan === undefined) throw new Error("scratch acquire did not apply a plan");
      expect(destroyCalls).toHaveLength(3);
      expect(destroyCalls[0]?.app).toBe(String(appliedPlan.id));
      expect(destroyCalls[0]?.volumes).toBe(false);
      expect(destroyCalls[1]).toMatchObject({ volumes: true, removeState: false });
      expect(destroyCalls[2]).toMatchObject({ volumes: false, removeState: true });
      expect(await directoryExists(instanceRoot)).toBe(false);
      expect(events.filter((event) => !event._tag.startsWith("task.")).map((event) => event._tag)).toEqual([
        "pre-scratch-acquire",
        "pre-scratch-materialize",
        "post-scratch-materialize",
        "pre-scratch-start",
        "pre-app-start",
        "pre-start",
        "pre-global-start",
        "post-global-start",
        "post-app-start",
        "post-start",
        "post-scratch-start",
        "post-scratch-acquire",
        "pre-scratch-destroy",
        "pre-scratch-stop",
        "pre-stop",
        "post-stop",
        "post-scratch-stop",
        "pre-destroy",
        "post-destroy",
        "post-scratch-destroy",
      ]);
      expect(events.find((event) => event._tag === "pre-scratch-destroy")).toMatchObject({
        reason: "scope-close",
        app: { kind: "scratch" },
      });
      expect(events.at(-1)).toMatchObject({ reason: "scope-close", app: { kind: "scratch" } });
    });
  });

  test("scope close reaps a scratch whose registry entry vanished while its root remains", async () => {
    await withTempProject(async () => {
      // Given an attached scratch whose registry entry is lost mid-scope.
      const appliedPlans: AppPlan[] = [];
      const destroyCalls: DestroyCall[] = [];
      const events: LandoEvent[] = [];
      const instanceRoot = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const service = yield* ScratchAppService;
            const handle = yield* service.acquire({ source: { kind: "fork" }, detached: false });
            const registry = yield* ScratchRegistry;
            yield* registry.remove(handle.id);
            return join(process.env.LANDO_USER_DATA_ROOT ?? "", "scratch", handle.id);
          }),
        ).pipe(Effect.provide(makeRecordingLayer(appliedPlans, destroyCalls, { events }))),
      );
      // When the scope closes, then the scope's plan still reaps provider resources and the root.
      expect(destroyCalls).toHaveLength(3);
      expect(await directoryExists(instanceRoot)).toBe(false);
      expect(events.filter((event) => event._tag === "post-scratch-destroy")).toHaveLength(1);
    });
  });

  test("scope close does not reap again after an explicit destroy", async () => {
    await withTempProject(async () => {
      // Given an attached scratch destroyed explicitly inside its scope.
      const appliedPlans: AppPlan[] = [];
      const destroyCalls: DestroyCall[] = [];
      const events: LandoEvent[] = [];
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const service = yield* ScratchAppService;
            const handle = yield* service.acquire({ source: { kind: "fork" }, detached: false });
            yield* service.destroy(handle.id);
          }),
        ).pipe(Effect.provide(makeRecordingLayer(appliedPlans, destroyCalls, { events }))),
      );
      // When the scope closes, then only the explicit destroy bracket was published.
      expect(destroyCalls).toHaveLength(3);
      expect(events.filter((event) => event._tag === "pre-scratch-destroy")).toHaveLength(1);
      expect(events.find((event) => event._tag === "pre-scratch-destroy")).toMatchObject({
        reason: "explicit",
      });
    });
  });

  test("detached (detached:true) skips the finalizer; the scratch survives scope close", async () => {
    await withTempProject(async () => {
      const appliedPlans: AppPlan[] = [];
      const destroyCalls: DestroyCall[] = [];
      const instanceRoot = await Effect.runPromise(
        Effect.scoped(
          Effect.flatMap(ScratchAppService, (service) =>
            Effect.map(service.acquire({ source: { kind: "fork" }, detached: true }), (handle) => handle.id),
          ),
        )
          .pipe(Effect.provide(makeRecordingLayer(appliedPlans, destroyCalls)))
          .pipe(Effect.map((id) => join(process.env.LANDO_USER_DATA_ROOT ?? "", "scratch", id))),
      );

      expect(appliedPlans).toHaveLength(1);
      expect(destroyCalls).toHaveLength(0);
      expect(await directoryExists(instanceRoot)).toBe(true);
    });
  });

  test("interrupt (Ctrl-C) of a blocked foreground acquire runs the destroy finalizer", async () => {
    await withTempProject(async () => {
      const appliedPlans: AppPlan[] = [];
      const destroyCalls: DestroyCall[] = [];
      const exit = await Effect.runPromise(
        Effect.gen(function* () {
          const ready = yield* Deferred.make<void>();
          const fiber = yield* Effect.forkChild(
            Effect.scoped(
              Effect.flatMap(ScratchAppService, (service) =>
                service
                  .acquire({ source: { kind: "fork" }, detached: false })
                  .pipe(Effect.andThen(Deferred.succeed(ready, undefined)), Effect.andThen(Effect.never)),
              ),
            ),
          );
          yield* waitForScratchPhase(ready, fiber);
          yield* Fiber.interrupt(fiber);
          return yield* Fiber.await(fiber);
        }).pipe(Effect.provide(makeRecordingLayer(appliedPlans, destroyCalls))),
      );

      expect(Exit.hasInterrupts(exit)).toBe(true);
      expect(appliedPlans).toHaveLength(1);
      expect(destroyCalls).toHaveLength(3);
      expect(destroyCalls[0]?.app).toBe(String(appliedPlans.at(0)?.id));
    });
  });

  test("CLI scratchStart foreground prints started, blocks on the signal, then destroys on abort", async () => {
    await withTempProject(async () => {
      const appliedPlans: AppPlan[] = [];
      const destroyCalls: DestroyCall[] = [];
      const io = createBufferedRendererIO();
      const controller = new AbortController();
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(scratchStart({ fork: true, signal: controller.signal }));
          yield* waitUntil(() => io.stdout().includes("started:"));
          yield* Effect.sync(() => controller.abort());
          return yield* Fiber.join(fiber);
        }).pipe(
          Effect.provide(
            Layer.merge(
              makeRecordingLayer(appliedPlans, destroyCalls),
              RendererRuntime.layerPlainService(io),
            ),
          ),
        ),
      );

      expect(result.detached).toBe(false);
      expect(result.rendered).toBe(true);
      expect(appliedPlans).toHaveLength(1);
      expect(destroyCalls).toHaveLength(3);
      expect(io.stdout()).toContain(`started: ${result.handle.id}`);
    });
  });

  test("CLI scratchStart --detach returns the id immediately without registering the finalizer", async () => {
    await withTempProject(async () => {
      const appliedPlans: AppPlan[] = [];
      const destroyCalls: DestroyCall[] = [];
      const result = await Effect.runPromise(
        scratchStart({ fork: true, detach: true }).pipe(
          Effect.provide(makeRecordingLayer(appliedPlans, destroyCalls)),
        ),
      );

      expect(result.detached).toBe(true);
      expect(result.rendered).toBeUndefined();
      expect(appliedPlans).toHaveLength(1);
      expect(destroyCalls).toHaveLength(0);
    });
  });
});

import { environmentResolverLayer } from "../_support/value-contracts.ts";
