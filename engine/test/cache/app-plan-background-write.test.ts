import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CacheError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, type CurrentExecutableAppPlan, ProviderId } from "@lando/sdk/schema";
import { CacheService } from "@lando/sdk/services";
import { TestRuntimeProvider, makeExecutableAppPlanFixture, planWithCapabilities } from "@lando/sdk/test";
import { PrivateFileAccessError, PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Context, Deferred, Effect, Exit, Layer, Logger, ManagedRuntime, References, Scope } from "effect";
import { TestClock } from "effect/testing";
import { readCachedAppPlan } from "../../src/cache/app-plan.ts";
import { AppPlanCacheWriter, publishAppPlanCache } from "../../src/cache/app-plan-writer.ts";
import { appPlanCachePath } from "../../src/cache/paths.ts";
import * as AppCacheService from "../../src/cache/service.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import * as AppPlannerLayer from "../../src/services/planner.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { pathsServiceLayer } from "../paths-service.ts";

const plan = (name: string, root: string) =>
  Effect.gen(function* () {
    const landofile = yield* compileTestLandofile({ name }, root);
    return yield* planWithCapabilities(landofile, TestRuntimeProvider.capabilities);
  });

const cacheRuntime = AppCacheService.layerWithPrivateFileAccess.pipe(
  Layer.provide(PrivateFileAccessService.layerWithOptions({ platform: "linux" })),
);

test("a burst of writes to one plan file publishes only the in-flight plan and the latest queued plan", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-coalesced-plan-")));
  const location = { cacheRoot: join(root, "cache"), appRoot: root, appName: "coalesced" };
  const plan: CurrentExecutableAppPlan = makeExecutableAppPlanFixture({
    id: AppId.make(location.appName),
    name: location.appName,
    slug: location.appName,
    root: AbsolutePath.make(root),
    provider: ProviderId.make("lando"),
    services: {},
  });
  const started = Deferred.makeUnsafe<void>();
  const release = Deferred.makeUnsafe<void>();
  let writes = 0;
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const base = yield* CacheService;
        const cache = CacheService.of({
          ...base,
          writeAtomic: (path, bytes) =>
            Effect.gen(function* () {
              writes += 1;
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(release);
              yield* base.writeAtomic(path, bytes);
            }),
        });
        yield* Effect.gen(function* () {
          yield* publishAppPlanCache(cache, { ...location, key: "first", plan });
          yield* Deferred.await(started).pipe(Effect.timeout("2 seconds"));
          for (const key of ["obsolete-a", "obsolete-b", "obsolete-c", "latest"])
            yield* publishAppPlanCache(cache, { ...location, key, plan });
          expect(writes).toBe(1);
        }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
      }).pipe(Effect.provide(cacheRuntime)),
    );
    expect(writes).toBe(2);
    expect(await Effect.runPromise(readCachedAppPlan({ ...location, key: "latest" }))).toEqual(plan);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test.each(["success", "failure"] as const)(
  "cold planning returns before a pending cache write (%s), and runtime shutdown waits for it",
  async (outcome) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lando-background-plan-")));
    const cacheRoot = join(root, "cache");
    const name = "background-cache";
    const started = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    let settled = false;
    const cache = Layer.effect(
      CacheService,
      Effect.map(CacheService, (base) =>
        CacheService.of({
          ...base,
          writeAtomic: (path, bytes) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(release);
              if (outcome === "failure")
                return yield* new CacheError({
                  message: "Cache file is not writable.",
                  key: path,
                  path,
                  remediation: "Fix the cache directory permissions.",
                });
              yield* base.writeAtomic(path, bytes);
            }).pipe(
              Effect.onExit((exit) =>
                Effect.sync(() => {
                  settled = !Exit.hasInterrupts(exit);
                }),
              ),
            ),
        }),
      ),
    ).pipe(Layer.provideMerge(cacheRuntime));
    const runtime = ManagedRuntime.make(
      AppPlannerLayer.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            cache,
            PluginRegistryLayer.layerWith({ user: false, app: false }, []),
            pathsServiceLayer({ userCacheRoot: cacheRoot }),
          ),
        ),
      ),
    );
    try {
      const result = await runtime.runPromise(plan(name, root).pipe(Effect.timeout("2 seconds")));
      expect(result.name).toBe(name);
      await Effect.runPromise(Deferred.await(started).pipe(Effect.timeout("2 seconds")));
      expect(settled).toBe(false);
      const closed = runtime.dispose().then(() => expect(settled).toBe(true));
      await Effect.runPromise(Deferred.succeed(release, undefined));
      await closed;
      expect(await Bun.file(appPlanCachePath(cacheRoot, name, root)).exists()).toBe(outcome === "success");
    } finally {
      await Effect.runPromise(Deferred.succeed(release, undefined));
      await runtime.dispose();
      await rm(root, { force: true, recursive: true });
    }
  },
);

test.each([
  ["interrupted", Exit.interrupt(1)],
  ["failed", Exit.fail(new Error("command failed"))],
] as const)("%s runtime shutdown cancels pending cache writes before the drain deadline", async (_, exit) => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const writer = Context.get(
        yield* Layer.buildWithScope(AppPlanCacheWriter.layer, scope),
        AppPlanCacheWriter,
      );
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const finished = yield* Deferred.make<Exit.Exit<void>>();
      yield* writer.submit(
        "plan.bin",
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.onExit((exit) => Deferred.succeed(finished, exit)),
        ),
      );
      yield* Deferred.await(started);

      const closing = yield* Scope.close(scope, exit).pipe(Effect.forkChild({ startImmediately: true }));
      try {
        yield* TestClock.adjust("1 second");
        expect(closing.pollUnsafe()).toEqual(Exit.void);
        expect(Exit.hasInterrupts(yield* Deferred.await(finished))).toBe(true);
      } finally {
        yield* Deferred.succeed(release, undefined);
      }
    }).pipe(Effect.provide(TestClock.layer())),
  );
});

const helperTimeout = new CacheError({
  message: "Cache file is not writable.",
  key: "plan.bin",
  path: "plan.bin",
  cause: new PrivateFileAccessError("plan.bin", new DOMException("No answer.", "TimeoutError")),
  remediation: "Retry.",
});

test.each([
  ["never answers", Effect.never, "Stopped waiting for the app plan cache write"],
  ["times out", Effect.fail(helperTimeout), "helper did not answer in time"],
] as const)(
  "a permissions helper that %s holds a finished command for two seconds at most and is logged",
  async (_, writeAtomic, expected) => {
    const messages: string[] = [];
    const logger = Logger.make(({ message }) => {
      messages.push(String(message));
    });
    const plan: CurrentExecutableAppPlan = makeExecutableAppPlanFixture({
      id: AppId.make("stalled"),
      name: "stalled",
      slug: "stalled",
      root: AbsolutePath.make("/stalled"),
      provider: ProviderId.make("lando"),
      services: {},
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const context = yield* Layer.buildWithScope(cacheRuntime, scope);
        const cache = CacheService.of({
          ...Context.get(context, CacheService),
          writeAtomic: () => writeAtomic,
        });
        yield* publishAppPlanCache(cache, {
          cacheRoot: "/cache",
          appName: "stalled",
          appRoot: "/stalled",
          key: "stalled",
          plan,
        }).pipe(
          Effect.provide(context),
          // Only the command that plans has loggers; the runtime scope closes without them.
          Effect.provide(Logger.layer([logger])),
          Effect.provideService(References.MinimumLogLevel, "Debug"),
        );
        const closing = yield* Scope.close(scope, Exit.void).pipe(
          Effect.forkChild({ startImmediately: true }),
        );
        yield* TestClock.adjust("2 seconds");
        expect(closing.pollUnsafe()).toEqual(Exit.void);
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(messages).toEqual([expect.stringContaining(expected)]);
  },
);

test("planning without the runtime writer still writes the cache inline", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-inline-plan-")));
  const cacheRoot = join(root, "cache");
  const name = "inline-cache";
  try {
    await Effect.runPromise(
      plan(name, root).pipe(
        Effect.provide(
          AppPlannerLayer.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.effect(CacheService, CacheService).pipe(Layer.provide(cacheRuntime)),
                PluginRegistryLayer.layerWith({ user: false, app: false }, []),
                pathsServiceLayer({ userCacheRoot: cacheRoot }),
              ),
            ),
          ),
        ),
      ),
    );
    expect(await Bun.file(appPlanCachePath(cacheRoot, name, root)).exists()).toBe(true);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
