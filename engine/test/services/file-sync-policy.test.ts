import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { FileSyncSelectionError } from "@lando/sdk/errors";
import {
  GlobalConfig,
  LandofileShape,
  type ProviderCapabilities,
  ServiceName,
  serviceAppMount,
} from "@lando/sdk/schema";
import { ConfigService, PathsService, PluginRegistry } from "@lando/sdk/services";
import { TestRuntimeProvider, planWithCapabilities } from "@lando/sdk/test";
import { Effect, Layer, Result, Schema } from "effect";
import * as Cache from "../../src/cache/service.ts";
import { normalizeFileSyncBundle } from "../../src/operations/file-sync-bundle.ts";
import {
  type FileSyncCandidateDefinition,
  FileSyncResolver,
  selectFileSyncCandidate,
} from "../../src/plugins/file-sync-resolver.ts";
import * as Registry from "../../src/plugins/registry.ts";
import { scratchPathsFor } from "../../src/scratch-app/identity.ts";
import * as FileSystem from "../../src/services/file-system.ts";
import * as Planner from "../../src/services/planner.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";
import { pathsServiceLayer } from "../paths-service.ts";

const slow = {
  ...TestRuntimeProvider.capabilities,
  bindMountPerformance: "slow" as const,
  fileSyncTargets: "prepared-volume" as const,
  ephemeralMounts: true,
};
const candidate: FileSyncCandidateDefinition = {
  id: "alternative",
  pluginName: "@test/sync",
  source: "explicit",
  supports: { platform: ["linux", "darwin", "win32"] },
  capabilities: {
    modes: ["two-way-safe"],
    remoteAgentDeployment: "none",
    exclusionPatterns: true,
    conflictReporting: false,
    progressReporting: false,
  },
};

interface PolicyInput {
  readonly defaultFileSyncEngine: string | undefined;
  readonly capabilities: ProviderCapabilities;
}
const config = (defaultFileSyncEngine: string | undefined) =>
  Schema.decodeUnknownSync(GlobalConfig)(
    defaultFileSyncEngine === undefined ? {} : { defaultFileSyncEngine },
  );

const withPlanner = async (run: (input: { readonly root: string }) => Promise<void>) => {
  const root = await mkdtemp(join(tmpdir(), "lando-sync-policy-"));
  try {
    await run({ root });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

test("plans exact transport filtering while retaining nested includes and tmpfs", async () => {
  await withPlanner(async ({ root }) => {
    await mkdir(join(root, "vendor/subdir"), { recursive: true });
    await writeFile(join(root, "secret.txt"), "private");
    const document = Schema.decodeUnknownSync(LandofileShape)({
      name: "Policy App",
      router: { enabled: false },
      services: {
        web: {
          type: "compose",
          image: "alpine",
          home: false,
          appMount: {
            target: "/app",
            excludes: ["secret.txt", "vendor"],
            includes: ["vendor/subdir"],
          },
          mounts: [{ type: "tmpfs", target: "/app/memory" }],
        },
      },
    });
    const resolver = FileSyncResolver.of({
      candidates: [candidate],
      select: (policy) =>
        Result.match(selectFileSyncCandidate([candidate], policy), {
          onFailure: Effect.fail,
          onSuccess: Effect.succeed,
        }),
      acquire: () => Effect.die("Planning must not acquire an engine"),
    });
    const result = await Effect.runPromise(
      planWithCapabilities(literalTestLandofile(document, root), slow).pipe(
        Effect.provide(
          Planner.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Registry.layer,
                FileSystem.layer,
                Layer.succeed(FileSyncResolver, resolver),
                pathsServiceLayer(),
              ),
            ),
          ),
        ),
      ),
    );
    expect(result.fileSync).toHaveLength(1);
    expect(Result.isSuccess(normalizeFileSyncBundle(result))).toBe(true);
    expect(result.fileSync[0]).toMatchObject({
      engineId: "alternative",
      session: {
        excludes: ["secret.txt", "vendor", "/memory", "vendor/subdir", ".git"],
      },
    });
    const mounts = result.services[ServiceName.make("web")]?.mounts;
    expect(mounts).toContainEqual(expect.objectContaining({ type: "volume", target: "/app/vendor" }));
    expect(mounts).toContainEqual(
      expect.objectContaining({ type: "bind", target: "/app/vendor/subdir", realization: "passthrough" }),
    );
    expect(mounts).toContainEqual(expect.objectContaining({ type: "tmpfs", target: "/app/memory" }));
  });
});

test("invalidates cached engine strategy and global passthrough policy", async () => {
  await withPlanner(async ({ root }) => {
    let current = candidate;
    let config = Schema.decodeUnknownSync(GlobalConfig)({});
    let featureCalls = 0;
    const registry = Layer.effect(
      PluginRegistry,
      Effect.gen(function* () {
        const base = yield* PluginRegistry;
        return PluginRegistry.of({
          ...base,
          loadServiceFeature: (id, requestedBy) =>
            base.loadServiceFeature(id, requestedBy).pipe(
              Effect.map(({ definition, pluginId }) => ({
                pluginId,
                definition: {
                  ...definition,
                  apply: (ctx) =>
                    Effect.suspend(() => {
                      featureCalls += 1;
                      return definition.apply(ctx);
                    }),
                },
              })),
            ),
        });
      }),
    ).pipe(Layer.provide(Registry.layer));
    const resolver = FileSyncResolver.of({
      get candidates() {
        return [current];
      },
      select: (policy) =>
        Result.match(selectFileSyncCandidate([current], policy), {
          onFailure: Effect.fail,
          onSuccess: Effect.succeed,
        }),
      acquire: () => Effect.die("Planning must not acquire an engine"),
    });
    const layer = Planner.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          registry,
          Cache.layer,
          FileSystem.layer,
          Layer.succeed(FileSyncResolver, resolver),
          Layer.succeed(
            ConfigService,
            ConfigService.of({
              load: Effect.sync(() => config),
              get: (key) => Effect.sync(() => config[key]),
            }),
          ),
          pathsServiceLayer(),
        ),
      ),
    );
    const document = Schema.decodeUnknownSync(LandofileShape)({
      name: "cached-sync-policy",
      router: { enabled: false },
      services: { web: { type: "compose", image: "alpine", home: false } },
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        const plan = () => planWithCapabilities(literalTestLandofile(document, root), slow);
        expect((yield* plan()).fileSync).toHaveLength(1);
        const firstCalls = featureCalls;
        expect((yield* plan()).fileSync).toHaveLength(1);
        expect(featureCalls).toBe(firstCalls);
        current = { ...candidate, capabilities: { ...candidate.capabilities, exclusionPatterns: false } };
        const noEligibleEngine = yield* plan();
        expect(noEligibleEngine.fileSync).toHaveLength(0);
        expect(
          serviceAppMount(noEligibleEngine.services[ServiceName.make("web")] ?? { mounts: [] })?.excludes,
        ).toEqual([]);
        expect(featureCalls).toBeGreaterThan(firstCalls);
        config = { ...config, defaultFileSyncEngine: "passthrough" };
        const ordinary = yield* plan();
        expect(ordinary.fileSync).toEqual([]);
        expect(serviceAppMount(ordinary.services[ServiceName.make("web")] ?? { mounts: [] })).toMatchObject({
          realization: "passthrough",
          excludes: [],
        });
        const unsupportedBind = yield* Effect.result(
          planWithCapabilities(literalTestLandofile(document, root), {
            ...slow,
            bindMounts: false,
            bindMountPerformance: "none",
          }),
        );
        expect(Result.isFailure(unsupportedBind) && unsupportedBind.failure._tag).toBe("CapabilityError");
        config = { ...config, defaultFileSyncEngine: "alternative" };
        current = { ...candidate, capabilities: { ...candidate.capabilities, modes: ["one-way-safe"] } };
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const failure = yield* Effect.result(plan());
          expect(Result.isFailure(failure) && failure.failure instanceof FileSyncSelectionError).toBe(true);
        }
      }).pipe(Effect.provide(layer)),
    );
  });
});

test("records one engine with separate accelerated, opted-out and absent service policies", async () => {
  await withPlanner(async ({ root }) => {
    const resolver = FileSyncResolver.of({
      candidates: [candidate],
      select: (policy) =>
        Result.match(selectFileSyncCandidate([candidate], policy), {
          onFailure: Effect.fail,
          onSuccess: Effect.succeed,
        }),
      acquire: () => Effect.die("Planning must not acquire engines"),
    });
    const document = Schema.decodeUnknownSync(LandofileShape)({
      name: "mixed-policy",
      router: { enabled: false },
      services: {
        web: {
          type: "compose",
          image: "alpine",
          home: false,
          appMount: { target: "/app", accelerate: false },
        },
        worker: { type: "compose", image: "alpine", home: false },
        database: { type: "compose", image: "alpine", home: false, appMount: false },
      },
    });
    const result = await Effect.runPromise(
      planWithCapabilities(literalTestLandofile(document, root), slow).pipe(
        Effect.provide(
          Planner.layer.pipe(
            Layer.provide(
              Layer.mergeAll(Registry.layer, Layer.succeed(FileSyncResolver, resolver), pathsServiceLayer()),
            ),
          ),
        ),
      ),
    );
    expect(result.fileSyncPolicy).toEqual({
      engineId: "alternative",
      reason: "sole-engine",
      services: {
        web: { mode: "ordinary", reason: "service-opt-out" },
        worker: { mode: "accelerated", reason: "sole-engine" },
        database: { mode: "absent", reason: "absent-app-mount" },
      },
    });
    expect(result.fileSync).toHaveLength(1);
    expect(Result.isSuccess(normalizeFileSyncBundle(result))).toBe(true);
  });
});

test.each(["host", "provider"] as const)(
  "an unsupported %s produces explained ordinary plans without acquisition",
  async (unsupportedBy) => {
    await withPlanner(async ({ root }) => {
      const unsupported =
        unsupportedBy === "host" ? { ...candidate, supports: { platform: ["win32" as const] } } : candidate;
      const { fileSyncTargets: _fileSyncTargets, ...withoutPreparedVolumes } = slow;
      const capabilities = unsupportedBy === "host" ? slow : withoutPreparedVolumes;
      const resolver = FileSyncResolver.of({
        candidates: [unsupported],
        select: () => Effect.die("Planner policy must use metadata"),
        acquire: () => Effect.die("Ordinary planning must not acquire engines"),
      });
      const document = Schema.decodeUnknownSync(LandofileShape)({
        name: "ordinary-policy",
        router: { enabled: false },
        services: { web: { type: "compose", image: "alpine", home: false } },
      });
      const result = await Effect.runPromise(
        planWithCapabilities(literalTestLandofile(document, root), capabilities).pipe(
          Effect.provide(
            Planner.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Registry.layer,
                  Layer.succeed(FileSyncResolver, resolver),
                  Layer.succeed(PathsService, makeLandoPaths({ platform: "linux" })),
                ),
              ),
            ),
          ),
        ),
      );
      expect(result.fileSyncPolicy).toEqual({
        reason: "no-compatible-engine",
        services: { web: { mode: "ordinary", reason: "no-compatible-engine" } },
      });
      expect(result.fileSync).toEqual([]);
    });
  },
);

test("a scratch app binds its files directly where the same project accelerates as a user app", async () => {
  await withPlanner(async ({ root }) => {
    const paths = makeLandoPaths({ platform: "linux", home: root, env: {} });
    await mkdir(scratchPathsFor(paths.scratchDir, "scratch-policy-a1b2c3").root, { recursive: true });
    // Given a slow provider with an eligible engine, and a service that excludes a directory.
    const document = Schema.decodeUnknownSync(LandofileShape)({
      name: "scratch-policy-a1b2c3",
      router: { enabled: false },
      services: {
        web: {
          type: "compose",
          image: "alpine",
          home: false,
          appMount: { target: "/app", excludes: ["node_modules"] },
        },
        optout: {
          type: "compose",
          image: "alpine",
          home: false,
          appMount: { target: "/app", accelerate: false },
        },
        database: { type: "compose", image: "alpine", home: false, appMount: false },
      },
    });
    const planAs = (
      kind: "user" | "scratch",
      { defaultFileSyncEngine, capabilities = slow }: Partial<PolicyInput> = {},
    ) =>
      Effect.runPromise(
        planWithCapabilities(literalTestLandofile(document, root), capabilities, { kind }).pipe(
          Effect.provide(
            Planner.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Registry.layer,
                  Cache.layer,
                  FileSystem.layer,
                  Layer.succeed(
                    FileSyncResolver,
                    FileSyncResolver.of({
                      candidates: [candidate],
                      select: () => Effect.die("Planner policy must use metadata"),
                      acquire: () => Effect.die("Planning must not acquire an engine"),
                    }),
                  ),
                  Layer.succeed(
                    ConfigService,
                    ConfigService.of({
                      load: Effect.succeed(config(defaultFileSyncEngine)),
                      get: (key) => Effect.succeed(config(defaultFileSyncEngine)[key]),
                    }),
                  ),
                  Layer.succeed(PathsService, paths),
                ),
              ),
            ),
          ),
          Effect.result,
        ),
      );
    const planned = async (...input: Parameters<typeof planAs>) => Result.getOrThrow(await planAs(...input));
    // When it is planned as a user app, then as a scratch with the same identity and cache.
    const user = await planned("user");
    const scratch = await planned("scratch");
    // Then only the user app syncs, and the scratch keeps the project bind and its directory overlay.
    expect(user.fileSync).toHaveLength(1);
    expect(user.fileSyncPolicy?.services.web?.mode).toBe("accelerated");
    expect(scratch.fileSync).toEqual([]);
    expect(scratch.fileSyncPolicy).toEqual({
      reason: "scratch-app",
      services: {
        web: { mode: "ordinary", reason: "scratch-app" },
        optout: { mode: "ordinary", reason: "service-opt-out" },
        database: { mode: "absent", reason: "absent-app-mount" },
      },
    });
    expect(Result.isSuccess(normalizeFileSyncBundle(scratch))).toBe(true);
    const web = scratch.services[ServiceName.make("web")];
    const appMount = serviceAppMount(web ?? { mounts: [] });
    expect(appMount).toMatchObject({ source: root, realization: "passthrough" });
    expect(appMount?.mountKey).toBeUndefined();
    expect(web?.mounts.filter(({ type }) => type === "volume")).toMatchObject([
      { target: "/app/node_modules", origin: "derived" },
    ]);
    // And an engine named in global config is validated as for a user app, but never accelerates a scratch.
    expect((await planned("scratch", { defaultFileSyncEngine: candidate.id })).fileSyncPolicy?.reason).toBe(
      "scratch-app",
    );
    for (const kind of ["user", "scratch"] as const) {
      const refused = await planAs(kind, { defaultFileSyncEngine: "not-installed" });
      expect(Result.isFailure(refused) && refused.failure).toBeInstanceOf(FileSyncSelectionError);
    }
    // And a policy that already rules acceleration out keeps its own reason.
    expect((await planned("scratch", { defaultFileSyncEngine: "passthrough" })).fileSyncPolicy?.reason).toBe(
      "global-passthrough",
    );
    expect(
      (await planned("scratch", { capabilities: { ...slow, bindMountPerformance: "native" } })).fileSyncPolicy
        ?.reason,
    ).toBe("native-provider");
  });
});
