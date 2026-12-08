import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rename, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deserialize, serialize } from "node:v8";
import { landofileSourceDigest } from "@lando/landofile/source-file";
import { CacheError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type LandofileShape,
  LogSourceId,
  PluginName,
  PortablePath,
  type ProviderCapabilities,
  ProviderId,
  ServiceName,
} from "@lando/sdk/schema";
import { CacheService } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Cause, DateTime, Effect, Exit, Layer, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import {
  APP_PLAN_CACHE_HEADER_BYTES,
  type AppPlanCacheKeyInput,
  deriveAppPlanCacheKey,
  readAppPlanSourceFingerprint,
  readCachedAppPlan,
  writeCachedAppPlan,
} from "../../src/cache/app-plan.ts";
import { writeFileAtomicViaRename } from "../../src/cache/atomic.ts";
import { appPlanCachePath } from "../../src/cache/paths.ts";
import * as AppCacheService from "../../src/cache/service.ts";

const CachedValue = Schema.Struct({
  name: Schema.String,
  count: Schema.Number,
});

const runWithCache = <A>(effect: Effect.Effect<A, CacheError, CacheService>) =>
  Effect.runPromise(effect.pipe(Effect.provide(AppCacheService.layer)));

const expectExitFailure = <A, E>(exit: Exit.Exit<A, E>) => {
  expect(Exit.isFailure(exit)).toBe(true);
  if (!Exit.isFailure(exit)) throw new Error("expected effect to fail");
  const failure = Cause.findErrorOption(exit.cause);
  expect(Option.isSome(failure)).toBe(true);
  if (!Option.isSome(failure)) throw new Error("expected effect to fail with a typed failure");
  return failure.value;
};

const appPlanFixture: AppPlan = {
  valueModel: 1,
  id: AppId.make("cache-plan"),
  name: "cache-plan",
  slug: "cache-plan",
  root: AbsolutePath.make("/workspace/cache-plan"),
  provider: ProviderId.make("lando"),
  services: {},
  routes: [],
  stores: [],
  fileSync: [],
  metadata: {
    resolvedAt: DateTime.makeUnsafe("2026-05-20T00:00:00Z"),
    source: "/workspace/cache-plan/.lando.yml",
    runtime: 4,
  },
  extensions: {},
};

const providerCapabilities: ProviderCapabilities = {
  artifactBuild: true,
  artifactPull: true,
  buildSecrets: true,
  buildSsh: true,
  multiServiceApply: true,
  serviceExec: true,
  serviceInit: true,
  serviceLogs: true,
  serviceLogSources: true,
  serviceHealth: "native",
  hostReachability: "native",
  sharedCrossAppNetwork: true,
  persistentStorage: true,
  bindMounts: true,
  bindMountPerformance: "native",
  copyMounts: true,
  copyOnWriteAppRoot: false,
  volumeSnapshot: "none",
  serviceFileCopy: "none",
  artifactExport: false,
  artifactImport: false,
  ephemeralMounts: false,
  hostPortPublish: "native",
  routeProvider: true,
  tlsCertificates: "lando",
  rootless: true,
  projectUserMapping: "unsupported" as const,
  bindOwnership: "unknown" as const,
  privilegedServices: false,
  architectureEmulation: false,
  composeSpec: "native",
  providerExtensions: ["compose"],
};

describe("AppCacheService.layer", () => {
  test("uses the composed private-file service before publishing an atomic cache file", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-cache-private-access-"));
    const path = join(root, "plan.bin");
    const enforcedPaths: string[] = [];
    const cacheLayer = AppCacheService.layerWithPrivateFileAccess.pipe(
      Layer.provide(
        Layer.succeed(
          PrivateFileAccessService,
          PrivateFileAccessService.of({
            enforce: async (candidate) => {
              enforcedPaths.push(candidate);
            },
            verify: async () => undefined,
          }),
        ),
      ),
    );

    await Effect.runPromise(
      Effect.flatMap(CacheService, (cache) => cache.writeAtomic(path, "private-cache")).pipe(
        Effect.provide(cacheLayer),
      ),
    );

    expect(await readFile(path, "utf8")).toBe("private-cache");
    expect(enforcedPaths).toHaveLength(1);
    expect(enforcedPaths[0]).toStartWith(`${path}.tmp-`);
  });

  test("six-layer source fingerprints are stable and invalidate when any layer changes", async () => {
    const appRoot = await mkdtemp(join(tmpdir(), "lando-layer-fingerprint-"));
    await writeFile(join(appRoot, ".lando.yml"), "name: app\n");
    await writeFile(join(appRoot, ".lando.base.yml"), 'lando: ">=4"\n');

    const first = await Effect.runPromise(readAppPlanSourceFingerprint(appRoot));
    const identical = await Effect.runPromise(readAppPlanSourceFingerprint(appRoot));
    await writeFile(join(appRoot, ".lando.base.yml"), 'lando: ">=5"\n');
    const changed = await Effect.runPromise(readAppPlanSourceFingerprint(appRoot));

    expect(identical).toEqual(first);
    expect(changed).not.toEqual(first);
    expect(first.landofileContentHashes.map(({ source }) => source)).toEqual([
      join(appRoot, ".lando.base.yml"),
      join(appRoot, ".lando.yml"),
    ]);
  });
  test("round-trips cached values through schema decode", async () => {
    const value = await runWithCache(
      Effect.flatMap(CacheService, (cache) =>
        Effect.gen(function* () {
          yield* cache.write("plans:app", { name: "app", count: 1 });
          return yield* cache.read("plans:app", CachedValue);
        }),
      ),
    );

    expect(value).toEqual({ name: "app", count: 1 });
  });

  test("keeps distinct keys isolated", async () => {
    const values = await runWithCache(
      Effect.flatMap(CacheService, (cache) =>
        Effect.gen(function* () {
          yield* cache.write("apps:first", { name: "first", count: 1 });
          yield* cache.write("apps:second", { name: "second", count: 2 });
          const first = yield* cache.read("apps:first", CachedValue);
          const second = yield* cache.read("apps:second", CachedValue);
          return { first, second };
        }),
      ),
    );

    expect(values).toEqual({
      first: { name: "first", count: 1 },
      second: { name: "second", count: 2 },
    });
  });

  test("returns null for missing and expired keys", async () => {
    const values = await Effect.runPromise(
      Effect.flatMap(CacheService, (cache) =>
        Effect.gen(function* () {
          const missing = yield* cache.read("missing", CachedValue);
          yield* cache.write("short-lived", { name: "stale", count: 1 }, 1);
          yield* TestClock.adjust("5 millis");
          const expired = yield* cache.read("short-lived", CachedValue);
          return { expired, missing };
        }),
      ).pipe(Effect.provide(AppCacheService.layer), Effect.provide(TestClock.layer())),
    );

    expect(values).toEqual({ expired: null, missing: null });
  });

  test("fails loudly when stored data no longer matches the requested schema", async () => {
    const exit = await Effect.runPromiseExit(
      Effect.flatMap(CacheService, (cache) =>
        Effect.gen(function* () {
          yield* cache.write("bad", { name: "bad", count: "not-a-number" });
          return yield* cache.read("bad", CachedValue);
        }),
      ).pipe(Effect.provide(AppCacheService.layer)),
    );

    const failure = expectExitFailure(exit);
    expect(failure).toBeInstanceOf(CacheError);
    expect(failure).toMatchObject({
      _tag: "CacheError",
      key: "bad",
    });
    expect(failure.decodeError).toBeDefined();
  });

  test("derives app-plan cache keys from Landofile, plugin, provider, and app-root inputs", () => {
    const base: AppPlanCacheKeyInput = {
      hostProvider: "lando",
      appRoot: "/workspace/cache-plan",
      landofile: { name: "cache-plan", services: { [ServiceName.make("web")]: { type: "node" } } },
      providerCapabilities,
      pluginManifests: [
        {
          name: PluginName.make("@lando/node"),
          version: "1.0.0",
          api: 4 as const,
          bootstrap: "app",
          contributes: { serviceTypes: ["node"] },
        },
      ],
    };

    const key = deriveAppPlanCacheKey(base);

    expect(deriveAppPlanCacheKey(base)).toBe(key);
    expect(
      deriveAppPlanCacheKey({
        ...base,
        landofile: {
          name: "cache-plan",
          services: { [ServiceName.make("web")]: { type: "node", environment: { NODE_ENV: "test" } } },
        } satisfies LandofileShape,
      }),
    ).not.toBe(key);
    expect(
      deriveAppPlanCacheKey({
        ...base,
        landofile: {
          name: "cache-plan",
          services: {
            [ServiceName.make("web")]: {
              type: "node",
              logs: [
                {
                  id: LogSourceId.make("app"),
                  path: AbsolutePath.make("/app/var/log/app.log"),
                  stream: "stderr",
                  required: false,
                  strategy: "follow",
                  timestamps: false,
                },
              ],
            },
          },
        } satisfies LandofileShape,
      }),
    ).not.toBe(key);
    expect(
      deriveAppPlanCacheKey({
        ...base,
        pluginManifests: [
          {
            name: PluginName.make("@lando/node"),
            version: "1.0.1",
            api: 4 as const,
            bootstrap: "app",
            contributes: { serviceTypes: ["node"] },
          },
        ],
      }),
    ).not.toBe(key);
    expect(
      deriveAppPlanCacheKey({
        ...base,
        providerCapabilities: { ...providerCapabilities, bindMounts: false },
      }),
    ).toBe(key);
    expect(
      deriveAppPlanCacheKey({
        ...base,
        landofile: { ...base.landofile, provider: ProviderId.make("docker") },
      }),
    ).not.toBe(key);
    expect(deriveAppPlanCacheKey({ ...base, includedFragmentShas: ["a".repeat(64)] })).not.toBe(key);
    expect(deriveAppPlanCacheKey({ ...base, appRoot: "/workspace/other-root" })).not.toBe(key);
    expect(
      deriveAppPlanCacheKey({
        ...base,
        serviceInputs: {
          landofile: base.landofile.services ?? {},
          composition: { services: [], appFeatures: [] },
        },
      }),
    ).not.toBe(key);
    expect(
      deriveAppPlanCacheKey({
        ...base,
        serviceInputs: {
          landofile: base.landofile.services ?? {},
          composition: { services: [], appFeatures: [] },
        },
      }),
    ).not.toBe(deriveAppPlanCacheKey({ ...base, landofile: { name: "cache-plan", services: {} } }));
    expect(deriveAppPlanCacheKey({ ...base, planningRuntime: "a" })).toBe(
      deriveAppPlanCacheKey({ ...base, planningRuntime: "a" }),
    );
    expect(deriveAppPlanCacheKey({ ...base, planningRuntime: "b" })).not.toBe(
      deriveAppPlanCacheKey({ ...base, planningRuntime: "a" }),
    );
  });

  test("changes app-plan cache key for a toolingDefaults-only Landofile edit", () => {
    // Given — deriveAppPlanCacheKey already fingerprints the whole Landofile
    const base = {
      appRoot: "/workspace/cache-plan-defaults",
      hostProvider: "lando",
      landofile: {
        name: "cache-plan-defaults",
        services: { [ServiceName.make("web")]: { type: "node" } },
        tooling: { hello: { cmd: "echo hi" } },
      },
      pluginManifests: [],
    };
    const withDefaults = {
      ...base,
      landofile: {
        ...base.landofile,
        toolingDefaults: { service: "web", dir: PortablePath.make("/app") },
      },
    };

    // When
    const without = deriveAppPlanCacheKey(base);
    const withKey = deriveAppPlanCacheKey(withDefaults);
    const restored = deriveAppPlanCacheKey(base);

    // Then
    expect(withKey).not.toBe(without);
    expect(restored).toBe(without);
  });

  test("keys referenced files by path size and content but not mtime", () => {
    // Given
    const referencedFile = {
      absolutePath: "/workspace/load-cache/corp.pem",
      size: 4,
      mtimeMs: 1,
      sha256: landofileSourceDigest(new TextEncoder().encode("aaaa")),
    };
    const base = {
      appRoot: "/workspace/load-cache",
      hostProvider: "lando",
      landofile: { name: "load-cache", runtime: 4 as const },
      pluginManifests: [],
      sourceFingerprint: {
        landofileContentHashes: [],
        includeLockfileHash: null,
        includedFragmentShas: [],
        referencedFiles: [referencedFile],
      },
    };

    // When
    const original = deriveAppPlanCacheKey(base);
    const touched = deriveAppPlanCacheKey({
      ...base,
      sourceFingerprint: {
        ...base.sourceFingerprint,
        referencedFiles: [{ ...referencedFile, mtimeMs: 2 }],
      },
    });
    const changed = deriveAppPlanCacheKey({
      ...base,
      sourceFingerprint: {
        ...base.sourceFingerprint,
        referencedFiles: [
          { ...referencedFile, sha256: landofileSourceDigest(new TextEncoder().encode("bbbb")) },
        ],
      },
    });

    // Then
    expect(touched).toBe(original);
    expect(changed).not.toBe(original);
  });

  test("writes and reads app-plan caches through CacheService.writeAtomic", async () => {
    const cacheRoot = await mkdtemp(join(tmpdir(), "lando-app-plan-cache-"));
    const appRoot = "/workspace/cache-plan";
    const key = "app-plan-key";

    const cachePath = await runWithCache(
      writeCachedAppPlan({
        cacheRoot,
        appName: "cache-plan",
        appRoot,
        key,
        plan: appPlanFixture,
        now: () => 1,
      }),
    );
    const read = await Effect.runPromise(
      readCachedAppPlan({ cacheRoot, appName: "cache-plan", appRoot, key }),
    );
    const stale = await Effect.runPromise(
      readCachedAppPlan({ cacheRoot, appName: "cache-plan", appRoot, key: "different" }),
    );

    expect(cachePath).toBe(appPlanCachePath(cacheRoot, "cache-plan", appRoot));
    expect((await stat(cachePath)).size).toBeGreaterThan(44);
    expect(read?.name).toBe("cache-plan");
    expect(stale).toBeNull();
  });

  test("treats app-plan caches without version-constraint provenance as stale", async () => {
    const cacheRoot = await mkdtemp(join(tmpdir(), "lando-app-plan-cache-legacy-"));
    const appRoot = "/workspace/cache-plan";
    const key = "app-plan-key";

    const cachePath = await runWithCache(
      writeCachedAppPlan({
        cacheRoot,
        appName: "cache-plan",
        appRoot,
        key,
        plan: appPlanFixture,
        now: () => 1,
      }),
    );
    const original = Buffer.from(await readFile(cachePath));
    const payload = deserialize(original.subarray(APP_PLAN_CACHE_HEADER_BYTES)) as Record<string, unknown>;
    const { versionConstraints: _discard, ...legacyPayload } = payload;
    const body = Buffer.from(serialize(legacyPayload));
    const header = Buffer.from(original.subarray(0, APP_PLAN_CACHE_HEADER_BYTES));
    createHash("sha256").update(body).digest().copy(header, 12);
    await writeFile(cachePath, Buffer.concat([header, body]));

    const read = await Effect.runPromise(
      readCachedAppPlan({ cacheRoot, appName: "cache-plan", appRoot, key }),
    );

    expect(read).toBeNull();
  });

  test("treats app-plan caches with unsatisfied version constraints as stale", async () => {
    const cacheRoot = await mkdtemp(join(tmpdir(), "lando-app-plan-cache-version-"));
    const appRoot = "/workspace/cache-plan";
    const key = "app-plan-key";

    await runWithCache(
      writeCachedAppPlan({
        cacheRoot,
        appName: "cache-plan",
        appRoot,
        key,
        plan: appPlanFixture,
        versionConstraints: [{ range: ">=99", source: ".lando.yml", layer: "canonical", order: 3 }],
        now: () => 1,
      }),
    );

    const read = await Effect.runPromise(
      readCachedAppPlan({ cacheRoot, appName: "cache-plan", appRoot, key }),
    );

    expect(read).toBeNull();
  });

  test("treats app-plan caches with malformed version-constraint provenance as stale", async () => {
    const cacheRoot = await mkdtemp(join(tmpdir(), "lando-app-plan-cache-malformed-version-"));
    const appRoot = "/workspace/cache-plan";
    const key = "app-plan-key";

    const cachePath = await runWithCache(
      writeCachedAppPlan({
        cacheRoot,
        appName: "cache-plan",
        appRoot,
        key,
        plan: appPlanFixture,
        now: () => 1,
      }),
    );
    const original = Buffer.from(await readFile(cachePath));
    const payload = deserialize(original.subarray(APP_PLAN_CACHE_HEADER_BYTES)) as Record<string, unknown>;
    const body = Buffer.from(serialize({ ...payload, versionConstraints: [{}] }));
    const header = Buffer.from(original.subarray(0, APP_PLAN_CACHE_HEADER_BYTES));
    createHash("sha256").update(body).digest().copy(header, 12);
    await writeFile(cachePath, Buffer.concat([header, body]));

    const read = await Effect.runPromise(
      readCachedAppPlan({ cacheRoot, appName: "cache-plan", appRoot, key }),
    );

    expect(read).toBeNull();
  });

  test("preserves custom router requirements when reading cached app plans", async () => {
    const cacheRoot = await mkdtemp(join(tmpdir(), "lando-app-plan-routed-cache-"));
    const appRoot = "/workspace/routed-cache-plan";
    const key = "app-plan-key";
    const routedPlan = {
      ...appPlanFixture,
      router: { enabled: true, id: "custom-router" },
      requires: { globalServices: ["custom-gateway"] },
      root: AbsolutePath.make(appRoot),
      routes: [
        {
          hostname: "web.cache-plan.lndo.site",
          priority: 2,
          scheme: "https" as const,
          service: ServiceName.make("web"),
          backend: { service: ServiceName.make("web"), protocol: "http" as const, port: 8080 },
        },
      ],
    };

    await runWithCache(
      writeCachedAppPlan({
        cacheRoot,
        appName: "cache-plan",
        appRoot,
        key,
        plan: routedPlan,
        now: () => 1,
      }),
    );

    const read = await Effect.runPromise(
      readCachedAppPlan({ cacheRoot, appName: "cache-plan", appRoot, key }),
    );

    expect(read?.routes).toHaveLength(1);
    expect(read?.requires?.globalServices).toEqual(["custom-gateway"]);
  });

  test("namespaces app-plan caches per app root to prevent cross-project collisions", async () => {
    const cacheRoot = await mkdtemp(join(tmpdir(), "lando-app-plan-cross-"));
    const rootA = "/workspace/proj-a";
    const rootB = "/workspace/proj-b";

    const pathA = await runWithCache(
      writeCachedAppPlan({
        cacheRoot,
        appName: "shared-name",
        appRoot: rootA,
        key: "key-a",
        plan: appPlanFixture,
        now: () => 1,
      }),
    );
    const pathB = await runWithCache(
      writeCachedAppPlan({
        cacheRoot,
        appName: "shared-name",
        appRoot: rootB,
        key: "key-b",
        plan: appPlanFixture,
        now: () => 2,
      }),
    );

    expect(pathA).not.toBe(pathB);
    expect((await stat(pathA)).size).toBeGreaterThan(44);
    expect((await stat(pathB)).size).toBeGreaterThan(44);

    const readA = await Effect.runPromise(
      readCachedAppPlan({ cacheRoot, appName: "shared-name", appRoot: rootA, key: "key-a" }),
    );
    const readB = await Effect.runPromise(
      readCachedAppPlan({ cacheRoot, appName: "shared-name", appRoot: rootB, key: "key-b" }),
    );
    const crossAtoB = await Effect.runPromise(
      readCachedAppPlan({ cacheRoot, appName: "shared-name", appRoot: rootA, key: "key-b" }),
    );

    expect(readA?.name).toBe("cache-plan");
    expect(readB?.name).toBe("cache-plan");
    expect(crossAtoB).toBeNull();
  });

  test("writeFileAtomicViaRename renames the temp file into place", async () => {
    const cacheRoot = await mkdtemp(join(tmpdir(), "lando-atomic-rename-"));
    const target = join(cacheRoot, "apps", "atomic", "plan.bin");
    const renames: Array<{ from: string; to: string }> = [];

    await writeFileAtomicViaRename(target, new Uint8Array([1, 2, 3]), {
      randomId: () => "fixed",
      renameFile: async (from, to) => {
        renames.push({ from, to });
        await rename(from, to);
      },
    });

    expect(renames).toEqual([{ from: `${target}.tmp-fixed`, to: target }]);
    expect(Array.from(await readFile(target))).toEqual([1, 2, 3]);
  });
});
