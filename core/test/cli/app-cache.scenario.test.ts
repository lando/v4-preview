import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { refreshAppCache, renderAppCacheRefreshResult } from "@lando/core/cli/operations";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type ProviderCapabilities,
  ProviderId,
  ServiceName,
} from "@lando/core/schema";
import { AppPlanner, LandofileService, PluginRegistry, RuntimeProviderRegistry } from "@lando/core/services";
import { appCommandCachePath } from "@lando/engine/cache/paths";
import { attachEffectiveTooling } from "@lando/engine/planner/effective-tooling";
import { CacheError, LandofileValidationError } from "@lando/sdk/errors";
import { ValidationIssue } from "@lando/sdk/schema";
import { makeTestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Cause, DateTime, Effect, Layer, Result, Schema } from "effect";

const repoRoot = resolve(import.meta.dirname, "../../..");
const cliEntry = resolve(repoRoot, "core/bin/lando.ts");
const providerId = ProviderId.make("lando");

interface RunResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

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
  copyMounts: true,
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

const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-05-15T00:00:00Z"),
  source: "app-cache.scenario.test",
  runtime: 4 as const,
};

const withTempCwd = async <T>(run: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lando-app-cache-scenario-")));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

const runCli = async (args: ReadonlyArray<string>, cwd: string): Promise<RunResult> => {
  const proc = Bun.spawn({
    cmd: [process.execPath, cliEntry, ...args],
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });

  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);

  return { exitCode, stdout, stderr };
};

describe("lando app:cache:refresh", () => {
  test("rebuilds app and plugin command index without contacting the provider", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.yml"),
        "name: test-app-cache\nservices:\n  web:\n    type: node\ntooling:\n  hello:\n    cmds: echo hi\n    description: say hi\n",
      );
      const cacheRoot = await realpath(await mkdtemp(join(tmpdir(), "lando-app-cache-root-")));

      try {
        const plan: AppPlan = attachEffectiveTooling(
          {
            id: AppId.make("test-app-cache"),
            name: "test-app-cache",
            slug: "test-app-cache",
            root: AbsolutePath.make(dir),
            provider: providerId,
            services: {
              [ServiceName.make("web")]: {
                name: ServiceName.make("web"),
                type: "node",
                provider: providerId,
                artifact: { kind: "ref", ref: "node:22-alpine", digest: "sha256:abc", origin: "build" },
                command: ["node"],
                environment: {},
                mounts: [],
                endpoints: [],
                routes: [],
                dependsOn: [],
                hostAliases: [],
                metadata,
                extensions: {},
              },
            },
            routes: [],
            stores: [],
            fileSync: [],
            metadata,
            extensions: {},
          },
          {
            hello: { cmds: ["echo hi"], description: "say hi" },
            serviceOnly: { cmd: "service-command", service: "web", description: "from service type" },
          },
        );

        let selectCalls = 0;
        const layer = Layer.mergeAll(
          Layer.succeed(
            LandofileService,
            LandofileService.of({
              discover: Effect.succeed(
                literalLandofile(
                  {
                    name: "test-app-cache",
                    services: {},
                    tooling: { hello: { cmds: ["echo hi"], description: "say hi" } },
                  },
                  dir,
                ),
              ),
            }),
          ),
          Layer.succeed(AppPlanner, AppPlanner.of({ plan: () => Effect.succeed(currentTestPlan(plan)) })),
          Layer.succeed(
            PluginRegistry,
            PluginRegistry.of({
              list: Effect.succeed([]),
              declaredProviderCapabilities: () => capabilities,
              load: () => Effect.die("plugin load must not run"),
              loadServiceType: () => Effect.die("service type load must not run"),
              loadServiceFeature: () => Effect.die("service feature load must not run"),
              loadAppFeature: () => Effect.die("service feature load must not run"),
            }),
          ),
          Layer.succeed(
            RuntimeProviderRegistry,
            makeTestRuntimeProviderRegistry({
              list: Effect.succeed([providerId]),
              capabilities: Effect.die("live provider capabilities must not be read"),
              select: () => {
                selectCalls += 1;
                return Effect.die("provider must not be selected");
              },
            }),
          ),
        );

        const result = await Effect.runPromise(
          refreshAppCache({ cwd: dir, cacheRoot }).pipe(Effect.provide(layer)),
        );

        expect(selectCalls).toBe(0);
        expect(result.app).toBe("test-app-cache");
        expect(result.commandsCompiled).toBe(2);
        expect(result.services).toEqual([
          {
            service: "web",
            type: "node",
            artifact: { kind: "ref", ref: "node:22-alpine", digest: "sha256:abc" },
          },
        ]);
        expect(result.appCommandCachePath).toMatch(/apps\/test-app-cache-[a-f0-9]{12}\/commands\.bin$/u);
        expect(result).not.toHaveProperty("pluginCommandCachePath");
        expect(renderAppCacheRefreshResult(result)).toBe("refreshed: test-app-cache (2 commands)");

        const appStat = await stat(result.appCommandCachePath ?? "");
        expect(appStat.size).toBeGreaterThan(0);
      } finally {
        await rm(cacheRoot, { recursive: true, force: true });
      }
    });
  });

  test("reports Landofile validation instead of reading live provider capabilities", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(join(dir, ".lando.yml"), "name: invalid-cache-refresh\n");
      const cacheRoot = await realpath(await mkdtemp(join(tmpdir(), "lando-app-cache-root-")));
      const validation = new LandofileValidationError({
        message: "Landofile has invalid values.",
        file: join(dir, ".lando.yml"),
        issues: [],
        remediation: "Fix the Landofile and retry.",
      });

      try {
        const layer = Layer.mergeAll(
          Layer.succeed(
            LandofileService,
            LandofileService.of({
              discover: Effect.succeed(
                literalLandofile({ name: "invalid-cache-refresh", services: {} }, dir),
              ),
            }),
          ),
          Layer.succeed(AppPlanner, AppPlanner.of({ plan: () => Effect.fail(validation) })),
          Layer.succeed(
            PluginRegistry,
            PluginRegistry.of({
              list: Effect.succeed([]),
              declaredProviderCapabilities: () => capabilities,
              load: () => Effect.die("plugin load must not run"),
              loadServiceType: () => Effect.die("service type load must not run"),
              loadServiceFeature: () => Effect.die("service feature load must not run"),
              loadAppFeature: () => Effect.die("service feature load must not run"),
            }),
          ),
          Layer.succeed(
            RuntimeProviderRegistry,
            makeTestRuntimeProviderRegistry({
              list: Effect.succeed([providerId]),
              capabilities: Effect.die("live provider capabilities must not be read"),
              select: () => Effect.die("provider must not be selected"),
            }),
          ),
        );

        const failure = await Effect.runPromise(
          Effect.flip(refreshAppCache({ cwd: dir, cacheRoot }).pipe(Effect.provide(layer))),
        );

        expect(failure).toBe(validation);
      } finally {
        await rm(cacheRoot, { recursive: true, force: true });
      }
    });
  });

  test("asks the Landofile's provider, not the host provider, when it declares no capabilities offline", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(join(dir, ".lando.yml"), "name: undeclared-cache-refresh\n");
      const cacheRoot = await realpath(await mkdtemp(join(tmpdir(), "lando-app-cache-root-")));
      const appProvider = ProviderId.make("undeclared-engine");
      const appCapabilities: ProviderCapabilities = { ...capabilities, serviceHealth: "native" };
      const validation = new LandofileValidationError({
        message: "Landofile has invalid values.",
        file: join(dir, ".lando.yml"),
        issues: [],
        remediation: "Fix the Landofile and retry.",
      });
      const declarationsAsked: ProviderId[] = [];
      const selected: Array<ProviderId | undefined> = [];
      let plannedWith: ProviderCapabilities | undefined;

      try {
        const layer = Layer.mergeAll(
          Layer.succeed(
            LandofileService,
            LandofileService.of({
              discover: Effect.succeed(
                literalLandofile(
                  { name: "undeclared-cache-refresh", provider: appProvider, services: {} },
                  dir,
                ),
              ),
            }),
          ),
          Layer.succeed(
            AppPlanner,
            AppPlanner.of({
              plan: (_landofile, planned) => {
                plannedWith = planned;
                return Effect.fail(validation);
              },
            }),
          ),
          Layer.succeed(
            PluginRegistry,
            PluginRegistry.of({
              list: Effect.succeed([]),
              declaredProviderCapabilities: (id) => {
                declarationsAsked.push(id);
                return id === appProvider ? undefined : capabilities;
              },
              load: () => Effect.die("plugin load must not run"),
              loadServiceType: () => Effect.die("service type load must not run"),
              loadServiceFeature: () => Effect.die("service feature load must not run"),
              loadAppFeature: () => Effect.die("service feature load must not run"),
            }),
          ),
          Layer.succeed(
            RuntimeProviderRegistry,
            makeTestRuntimeProviderRegistry({
              list: Effect.succeed([providerId, appProvider]),
              capabilities: Effect.die("the host provider's live capabilities must not be read"),
              select: (target) => {
                selected.push(typeof target === "string" ? target : target?.provider);
                return Effect.succeed({
                  ...makeTestRuntimeProvider(),
                  id: appProvider,
                  capabilities: appCapabilities,
                });
              },
            }),
          ),
        );

        const failure = await Effect.runPromise(
          Effect.flip(refreshAppCache({ cwd: dir, cacheRoot }).pipe(Effect.provide(layer))),
        );

        expect(failure).toBe(validation);
        expect(declarationsAsked).toEqual([appProvider]);
        expect(selected).toEqual([appProvider]);
        expect(plannedWith).toBe(appCapabilities);
      } finally {
        await rm(cacheRoot, { recursive: true, force: true });
      }
    });
  });

  test("fails when app-command cache write fails", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(
        join(dir, ".lando.yml"),
        "name: strict-app-cache\nservices:\n  web:\n    type: node\ntooling:\n  hello:\n    cmds: echo hi\n",
      );
      const cacheRoot = await realpath(await mkdtemp(join(tmpdir(), "lando-app-cache-root-")));

      try {
        const plan: AppPlan = {
          id: AppId.make("strict-app-cache"),
          name: "strict-app-cache",
          slug: "strict-app-cache",
          root: AbsolutePath.make(dir),
          provider: providerId,
          services: {},
          routes: [],
          stores: [],
          fileSync: [],
          metadata,
          extensions: {},
        };
        const layer = Layer.mergeAll(
          Layer.succeed(
            LandofileService,
            LandofileService.of({
              discover: Effect.succeed(
                literalLandofile(
                  {
                    name: "strict-app-cache",
                    services: {},
                    tooling: { hello: { cmds: ["echo hi"] } },
                  },
                  dir,
                ),
              ),
            }),
          ),
          Layer.succeed(AppPlanner, AppPlanner.of({ plan: () => Effect.succeed(currentTestPlan(plan)) })),
          Layer.succeed(
            PluginRegistry,
            PluginRegistry.of({
              list: Effect.succeed([]),
              declaredProviderCapabilities: () => capabilities,
              load: () => Effect.die("plugin load must not run"),
              loadServiceType: () => Effect.die("service type load must not run"),
              loadServiceFeature: () => Effect.die("service feature load must not run"),
              loadAppFeature: () => Effect.die("service feature load must not run"),
            }),
          ),
          Layer.succeed(
            RuntimeProviderRegistry,
            makeTestRuntimeProviderRegistry({
              list: Effect.succeed([providerId]),
              capabilities: Effect.die("live provider capabilities must not be read"),
              select: () => Effect.die("provider must not be selected"),
            }),
          ),
        );

        const blockedPath = dirname(appCommandCachePath(cacheRoot, "strict-app-cache", dir));
        await mkdir(dirname(blockedPath), { recursive: true });
        await writeFile(blockedPath, "not a directory");

        const exit = await Effect.runPromiseExit(
          refreshAppCache({ cwd: dir, cacheRoot }).pipe(Effect.provide(layer)),
        );

        expect(exit._tag).toBe("Failure");
        if (exit._tag !== "Failure") return;
        const failure = Result.getOrThrow(Cause.findError(exit.cause));
        expect(failure).toBeInstanceOf(CacheError);
        expect(failure?.message).toBe("Failed to write app-command cache.");
      } finally {
        await rm(cacheRoot, { recursive: true, force: true });
      }
    });
  });

  test("fails outside an app directory with init remediation", async () => {
    await withTempCwd(async (dir) => {
      const result = await runCli(["app:cache:refresh"], dir);

      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("No .lando.yml or .lando.ts found");
      expect(result.stderr).toContain("lando init");
    });
  });
});

import { currentTestPlan, literalLandofile } from "../_support/value-contracts.ts";

describe("node package-manager planning", () => {
  const landofile = (type: string) =>
    `name: node-package-manager\nprimary: app\nservices:\n  app:\n    type: "${type}"\n    endpoints: []\n`;

  test("refreshes the cache for an explicit Node type with a devEngines-only pin", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(join(dir, ".lando.yml"), landofile("node:lts"));
      await writeFile(
        join(dir, "package.json"),
        JSON.stringify({
          private: true,
          devEngines: { packageManager: { name: "pnpm", version: "9.15.0", onFail: "error" } },
        }),
      );

      const result = await runCli(["app:cache:refresh", "--format=json"], dir);

      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toContain('"ok":true');
      expect(result.stdout).toContain('"app":"node-package-manager"');
    });
  });

  test("names the manifest in the summary when its declaration is invalid", async () => {
    await withTempCwd(async (dir) => {
      await writeFile(join(dir, ".lando.yml"), landofile("node:22"));
      await writeFile(join(dir, "package.json"), JSON.stringify({ packageManager: "pnpm@^9" }));

      const json = await runCli(["app:cache:refresh", "--format=json"], dir);

      expect(json.exitCode).toBe(1);
      expect(json.stdout).toContain("package.json has invalid values");
      expect(json.stdout).not.toContain("Landofile has invalid values");
      expect(json.stdout).toContain("LandofileValidationError");
      expect(json.stdout).toContain(join(dir, "package.json").replaceAll("\\", "\\\\"));
      expect(json.stdout).toContain('"packageManager"');
      expect(json.stdout).toContain("must pin an exact version");
      expect(json.stdout).not.toContain("packageManager in package.json");
    });
  });

  test("attributes a conflicting pnpm global to the authored Landofile key", async () => {
    await withTempCwd(async (dir) => {
      const file = join(dir, ".lando.yml");
      await writeFile(file, `${landofile("node:lts")}    globals:\n      pnpm: "10.19.0"\n`);
      await writeFile(join(dir, "package.json"), JSON.stringify({ packageManager: "pnpm@9.15.0" }));

      const result = await runCli(["app:cache:refresh", "--format=json"], dir);

      expect(result.exitCode).toBe(1);
      const envelope = Schema.decodeUnknownSync(
        Schema.Struct({
          error: Schema.Struct({ message: Schema.String, issues: Schema.Array(ValidationIssue) }),
        }),
      )(JSON.parse(result.stdout));
      expect(envelope.error).toMatchObject({
        issues: [
          {
            path: ["services", "app", "globals", "pnpm"],
            source: { layer: "canonical", file, path: ["services", "app", "globals", "pnpm"] },
          },
        ],
      });
      expect(envelope.error.message).toStartWith("Landofile has invalid values");
      expect(envelope.error.issues[0]?.message).toContain("package.json packageManager pins pnpm@9.15.0");
    });
  });
});
