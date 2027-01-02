import { expect, test } from "bun:test";
import { rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { deserialize } from "node:v8";
import { APP_PLAN_CACHE_HEADER_BYTES } from "@lando/engine/cache/app-plan";
import { writeAtomicCacheFile } from "@lando/engine/cache/atomic";
import { appPlanCachePath } from "@lando/engine/cache/paths";
import { PluginContributionGraph } from "@lando/engine/plugins/contribution-graph";
import { withAppDiscovery } from "@lando/landofile/operation-discovery";
import { makeMcpAllowPolicy } from "@lando/mcp/catalog";
import { LandofileValidationError } from "@lando/sdk/errors";
import { AbsolutePath, LoadScopedLandofile, NamedLandofile } from "@lando/sdk/schema";
import { AppPlanner, CacheService, PathsService } from "@lando/sdk/services";
import { TestRuntimeProvider, planWithCapabilities } from "@lando/sdk/test";
import { Context, Effect, Layer, Queue, Result, Schema } from "effect";
import { TestClock } from "effect/testing";

import "../../src/runtime/bundled-plugins";
import { makeMcpAppGenerations } from "../../src/cli/commands/meta/mcp-app-generations";
import { makeLandoGenerationRuntime } from "../../src/runtime/layer";
import { fixtureRoot, writeFixtureApp } from "./app-fixture";

const policy = makeMcpAllowPolicy({ defaults: [] });

const planIn = (context: Context.Context<unknown>, root: string) =>
  planWithCapabilities(
    LoadScopedLandofile.make({
      stage: "load-scoped",
      document: Schema.decodeUnknownSync(NamedLandofile)({
        name: "implementation-cache",
        router: { enabled: false },
        services: { web: { type: "implementation-type", image: "alpine", home: false } },
      }),
      pendingSites: [],
      context: { appRoot: AbsolutePath.make(root), env: {} },
    }),
    TestRuntimeProvider.capabilities,
  ).pipe(Effect.provideService(AppPlanner, Context.get(context, AppPlanner)));

test("#2105 a transitive plugin edit changes the plan cache key, but a warm plan never rewrites the cache", async () => {
  const parent = await fixtureRoot("plan-reload");
  try {
    const app = await writeFixtureApp(parent, "a", { commands: [], serviceType: "implementation-type" });
    const original = await Bun.file(app.entry).text();
    const child = join(dirname(app.entry), "implementation.ts");
    await writeFile(child, "export const version = 1;");
    await writeFile(app.entry, `import "./implementation.ts";\n${original}`);
    await app.approve();
    const { cache, beforeWarm, writes } = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const runtime = Result.getOrThrow(
            makeLandoGenerationRuntime({
              cwd: app.root,
              interaction: "non-interactive",
              plugins: { policy: "discovery" },
            }),
          );
          const host = yield* Layer.build(runtime.host);
          const cache = appPlanCachePath(
            Context.get(host, PathsService).roots.userCacheRoot,
            "implementation-cache",
            app.root,
          );
          const writes = yield* Queue.unbounded<void>();
          const awaitWrite = TestClock.withLive(Queue.take(writes).pipe(Effect.timeout("10 seconds")));
          const cacheService = Context.get(host, CacheService);
          const observedHost = Context.add(host, CacheService, {
            ...cacheService,
            // Exercise disk publication deterministically without starting a Windows ACL worker.
            writeAtomic: (path, bytes) =>
              writeAtomicCacheFile(path, bytes).pipe(
                Effect.tap(() => (path === cache ? Queue.offer(writes, undefined) : Effect.void)),
              ),
          });
          const apps = yield* makeMcpAppGenerations({ runtime, host: observedHost, policy });
          const plan = Effect.scoped(
            withAppDiscovery(
              app.root,
              Effect.gen(function* () {
                const generation = yield* apps.acquire(app.root);
                return yield* planIn(generation.context, app.root);
              }),
            ),
          );
          yield* plan;
          yield* awaitWrite;
          const before = yield* Effect.promise(() => Bun.file(cache).bytes());
          yield* Effect.promise(() => writeFile(child, "export const version = 2;"));
          yield* Effect.promise(app.approve);
          const edited = yield* plan;
          yield* awaitWrite;
          const beforeWarm = yield* Effect.promise(() => Bun.file(cache).bytes());
          const cacheKey = (bytes: Uint8Array) =>
            Schema.decodeUnknownSync(Schema.Struct({ key: Schema.String }))(
              deserialize(bytes.subarray(APP_PLAN_CACHE_HEADER_BYTES)),
            ).key;
          expect(cacheKey(beforeWarm)).not.toBe(cacheKey(before));

          yield* TestClock.adjust("1 second");
          const warm = yield* plan;
          expect(warm.metadata.resolvedAt).toEqual(edited.metadata.resolvedAt);
          return { cache, beforeWarm, writes };
        }),
      ).pipe(Effect.provide(TestClock.layer())),
    );
    // The host scope has drained the writer, so even a queued rewrite would now be visible.
    expect(await Bun.file(cache).bytes()).toEqual(beforeWarm);
    expect(await Effect.runPromise(Queue.clear(writes))).toEqual([]);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
}, 30_000);

test("one-shot app planning skips persistent writes when plugin code changes during import", async () => {
  const parent = await fixtureRoot("plan-import-churn");
  try {
    const app = await writeFixtureApp(parent, "a", { commands: [], serviceType: "implementation-type" });
    await writeFile(
      app.entry,
      `${await Bun.file(app.entry).text()}\nawait Bun.write(new URL("./generated.ts", import.meta.url), "export const generated = 1;");\n`,
    );
    await app.approve();
    const cache = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const runtime = Result.getOrThrow(
            makeLandoGenerationRuntime({
              cwd: app.root,
              interaction: "non-interactive",
              plugins: { policy: "discovery" },
            }),
          );
          const host = yield* Layer.build(runtime.host);
          const context = yield* Layer.build(runtime.generation({ cwd: app.root, host })).pipe(
            Effect.provide(Context.makeUnsafe<unknown>(host.mapUnsafe)),
          );
          const graph = Context.get(context, PluginContributionGraph);
          expect(graph.plugins.find((plugin) => plugin.source === "app")?.implementationStable).toBe(false);
          const planned = yield* planIn(Context.makeUnsafe<unknown>(context.mapUnsafe), app.root);
          return appPlanCachePath(
            Context.get(host, PathsService).roots.userCacheRoot,
            planned.slug,
            planned.root,
          );
        }),
      ),
    );
    expect(await Bun.file(cache).exists()).toBe(false);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
}, 30_000);

test("planning a service whose plugin failed to import reports that import error and caches nothing", async () => {
  const parent = await fixtureRoot("plan-broken-plugin");
  try {
    const app = await writeFixtureApp(parent, "a", { commands: [], serviceType: "implementation-type" });
    await writeFile(app.entry, "export const broken = ;");
    await app.approve();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const runtime = Result.getOrThrow(
            makeLandoGenerationRuntime({
              cwd: app.root,
              interaction: "non-interactive",
              plugins: { policy: "discovery" },
            }),
          );
          const host = yield* Layer.build(runtime.host);
          const apps = yield* makeMcpAppGenerations({ runtime, host, policy });
          const planned = yield* Effect.scoped(
            withAppDiscovery(
              app.root,
              Effect.gen(function* () {
                const generation = yield* apps.acquire(app.root);
                return yield* planIn(generation.context, app.root);
              }),
            ),
          ).pipe(Effect.flip);
          expect(planned._tag).toBe("LandofileValidationError");
          // The service issue carries the plugin's own import error and its repair step.
          if (!(planned instanceof LandofileValidationError)) throw planned;
          expect(planned.issues[0]?.path).toEqual(["services", "web"]);
          expect(planned.issues[0]?.message).toContain(
            "Failed to import plugin @example/app-a entry index.ts: BuildMessage: Unexpected ;",
          );
          expect(planned.issues[0]?.suggestion).toContain(`Repair ${app.entry} for plugin @example/app-a.`);
          expect(planned.issues[0]?.message).not.toContain("Unsupported service type");
          const cache = appPlanCachePath(
            Context.get(host, PathsService).roots.userCacheRoot,
            "implementation-cache",
            app.root,
          );
          expect(yield* Effect.promise(() => Bun.file(cache).exists())).toBe(false);
        }),
      ),
    );
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
}, 30_000);
