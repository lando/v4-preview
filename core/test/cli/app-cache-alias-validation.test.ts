import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AppCacheRefreshResult, refreshAppCache } from "@lando/core/cli/operations";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  PluginName,
  type ProviderCapabilities,
  ProviderId,
} from "@lando/core/schema";
import {
  AppPlanner,
  ConfigService,
  LandofileService,
  PluginRegistry,
  RuntimeProviderRegistry,
} from "@lando/core/services";
import { readFreshAppCommandCacheForCwd } from "@lando/engine/cache/command-index-writer";
import { appCommandCachePath, appToolingCompilationCachePath } from "@lando/engine/cache/paths";
import { attachEffectiveTooling } from "@lando/engine/planner/effective-tooling";
import { commandWarningFromEvent } from "@lando/engine/services/command-warnings";
import * as LandoEventService from "@lando/engine/services/event-service";
import { CommandAliasConflictError, CommandAliasTargetError } from "@lando/sdk/errors";
import { type EventStep, GlobalConfig, type LandofileShape, ServiceName } from "@lando/sdk/schema";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { DateTime, Effect, Layer, Schema } from "effect";
import { resolveToolingRoute } from "../../src/cli/tooling-router.ts";

const providerId = ProviderId.make("lando");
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

const withRefreshFixture = async <T>(
  commandAliases: NonNullable<LandofileShape["commandAliases"]>,
  run: (fixture: {
    readonly cachePath: string;
    readonly toolingCachePath: string;
    readonly root: string;
    readonly cacheRoot: string;
    readonly refresh: Effect.Effect<AppCacheRefreshResult, unknown>;
  }) => Promise<T>,
  scripts: ReadonlyArray<string> = [],
  options: {
    readonly tooling?: NonNullable<LandofileShape["tooling"]>;
    /** Global `commandAliases`, under which the app's policy layers. */
    readonly global?: GlobalConfig["commandAliases"];
    readonly plan?: Partial<Pick<AppPlan, "events" | "routes">>;
  } = {},
): Promise<T> => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-app-cache-aliases-")));
  const cacheRoot = join(root, "cache");
  const landofile = {
    name: "alias-refresh",
    services: {},
    tooling: options.tooling ?? { hello: { cmds: ["echo hi"] } },
    commandAliases,
  } satisfies LandofileShape;
  const plan: AppPlan = attachEffectiveTooling(
    {
      events: {},
      id: AppId.make("alias-refresh"),
      name: "alias-refresh",
      slug: "alias-refresh",
      root: AbsolutePath.make(root),
      provider: providerId,
      services: {},
      routes: [],
      stores: [],
      fileSync: [],
      metadata: {
        resolvedAt: DateTime.makeUnsafe("2026-08-15T00:00:00Z"),
        source: "app-cache-alias-validation.test",
        runtime: 4,
      },
      extensions: {},
      ...options.plan,
    },
    landofile.tooling,
  );
  const globalConfig = Effect.succeed(
    Schema.decodeUnknownSync(GlobalConfig)(
      options.global === undefined ? {} : { commandAliases: options.global },
    ),
  );
  const layer = Layer.mergeAll(
    Layer.succeed(
      ConfigService,
      ConfigService.of({
        load: globalConfig,
        get: <K extends keyof GlobalConfig>(key: K) =>
          Effect.map(globalConfig, (config): GlobalConfig[K] => config[key]),
      }),
    ),
    Layer.succeed(
      LandofileService,
      LandofileService.of({ discover: Effect.succeed(literalLandofile(landofile, root)) }),
    ),
    Layer.succeed(AppPlanner, AppPlanner.of({ plan: () => Effect.succeed(currentTestPlan(plan)) })),
    Layer.succeed(
      PluginRegistry,
      PluginRegistry.of({
        list: Effect.succeed([
          {
            name: PluginName.make("@lando/seed"),
            version: "0.0.0",
            api: 4,
            bootstrap: "app",
            contributes: { commands: [{ id: "db:seed", summary: "Seed database." }] },
          },
        ]),
        declaredProviderCapabilities: () => capabilities,
        load: () => Effect.die("plugin load must not run"),
        loadServiceType: () => Effect.die("service type load must not run"),
        loadServiceFeature: () => Effect.die("service feature load must not run"),
        loadAppFeature: () => Effect.die("app feature load must not run"),
      }),
    ),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        list: Effect.succeed([providerId]),
        select: () => Effect.die("provider must not be selected"),
      }),
    ),
  );

  try {
    await mkdir(cacheRoot, { recursive: true });
    await writeFile(join(root, ".lando.yml"), "name: alias-refresh\n");
    for (const script of scripts) {
      const path = join(root, ".lando/scripts", script);
      await mkdir(join(path, ".."), { recursive: true });
      await writeFile(path, "# ---\n# desc: Script task\n# ---\necho script\n");
    }
    const refresh = refreshAppCache({
      capabilities: "declared-first",
      purpose: "create",
      cwd: root,
      cacheRoot,
    }).pipe(Effect.provide(layer));
    return await run({
      cachePath: appCommandCachePath(cacheRoot, landofile.name, root),
      toolingCachePath: appToolingCompilationCachePath(cacheRoot, root),
      root,
      cacheRoot,
      refresh,
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

test("app cache refresh rejects canonical alias collisions before writing", async () => {
  await withRefreshFixture({ custom: { "app:hello": "app:start" } }, async ({ cachePath, refresh }) => {
    // Given / When
    const error = await Effect.runPromise(Effect.flip(refresh));

    // Then
    expect(error).toBeInstanceOf(CommandAliasConflictError);
    expect(error).toMatchObject({ alias: "app:hello", reservedFor: "app:hello" });
    expect(await Bun.file(cachePath).exists()).toBe(false);
  });
});

// Only an ordinary built-in alias (version) can be handed to the script through commandAliases.
test.each([
  { name: "info", aliasFixes: false },
  { name: "version", aliasFixes: true },
  { name: "help", aliasFixes: false },
  { name: "cache/refresh", aliasFixes: false },
])(
  "app cache refresh rejects the script $name before writing command caches",
  async ({ name, aliasFixes }) => {
    // Given
    await withRefreshFixture(
      {},
      async ({ cachePath, toolingCachePath, refresh }) => {
        // When
        const error = await Effect.runPromise(Effect.flip(refresh));
        // Then
        expect(error).toBeInstanceOf(CommandAliasConflictError);
        const remediation = error instanceof CommandAliasConflictError ? error.remediation : "";
        expect(remediation.includes("commandAliases.disabled")).toBe(aliasFixes);
        expect(remediation.includes("commandAliases.custom")).toBe(aliasFixes);
        expect(await Bun.file(cachePath).exists()).toBe(false);
        expect(await Bun.file(toolingCachePath).exists()).toBe(false);
      },
      [`${name}.bun.sh`],
    );
  },
);

// A reserved scratch name breaks only its own script: invocation refuses it, siblings keep working.
// No alias policy may name a reserved name (planning rejects one), so only `enabled` can vary here.
test.each([{}, { enabled: false }])(
  "reserved scratch-name scripts index beside their siblings under alias policy %j",
  async (policy) => {
    // Given
    await withRefreshFixture(
      policy,
      async ({ refresh, root, cacheRoot }) => {
        // When
        await Effect.runPromise(refresh);
        const cache = await Effect.runPromise(readFreshAppCommandCacheForCwd({ cwd: root, cacheRoot }));
        // Then
        expect(cache?.entries.map(({ id }) => id)).toEqual([
          "app:hello",
          "app:run",
          "app:scratch",
          "app:scratch:clean",
        ]);
      },
      ["run.bun.sh", "scratch.bun.sh", "scratch/clean.bun.sh"],
    );
  },
);

test("the built-in keeps a reserved name a script also claims", async () => {
  // Given
  await withRefreshFixture(
    {},
    async ({ refresh, root, cacheRoot }) => {
      await Effect.runPromise(refresh);
      // When
      const [bare, canonical] = await Promise.all(
        ["run", "app:run"].map((token) =>
          Effect.runPromise(resolveToolingRoute(token, { cwd: root, cacheRoot })),
        ),
      );
      // Then
      expect(bare).toMatchObject({ _tag: "built-in", commandId: "apps:scratch:run" });
      expect(canonical).toMatchObject({ _tag: "bun-script", commandId: "app:run" });
    },
    ["run.bun.sh"],
  );
});

// No policy may name `info`, a fixed alias (planning rejects one), so only `enabled` can vary here.
test.each([{}, { enabled: false }])(
  "canonical script collisions still fail under alias policy %j",
  async (policy) => {
    // Given
    await withRefreshFixture(
      policy,
      async ({ refresh }) => {
        // When
        const error = await Effect.runPromise(Effect.flip(refresh));
        // Then
        expect(error).toMatchObject({
          _tag: "CommandAliasConflictError",
          alias: "app:info",
          reservedFor: "app:info",
        });
      },
      ["info.bun.sh"],
    );
  },
);

test("valid nested scripts and Landofile precedence survive refresh", async () => {
  // Given
  await withRefreshFixture(
    {},
    async ({ refresh, root, cacheRoot }) => {
      // When
      const result = await Effect.runPromise(refresh);
      const cache = await Effect.runPromise(readFreshAppCommandCacheForCwd({ cwd: root, cacheRoot }));
      const route = await Effect.runPromise(resolveToolingRoute("app:db:seed", { cwd: root, cacheRoot }));
      // A nested script claims no top-level name (bare db:seed is the bundled SQL plugin's id).
      const bare = await Effect.runPromise(resolveToolingRoute("env:init", { cwd: root, cacheRoot }));
      // Then
      expect(result.commandsCompiled).toBe(4);
      expect(cache?.entries.map(({ id }) => id)).toEqual([
        "app:build",
        "app:db:seed",
        "app:env:init",
        "app:hello",
      ]);
      expect(cache?.entries.find(({ id }) => id === "app:hello")?.sourceKind).toBe("tooling");
      expect(route).toMatchObject({ _tag: "bun-script", commandId: "app:db:seed" });
      expect(bare).toEqual({ _tag: "not-tooling" });
    },
    ["build.bun.sh", "db/seed.bun.sh", "env/init.bun.sh", "hello.bun.sh"],
  );
});

test.each([{ enabled: false }, { disabled: ["version"] }, { custom: { version: "app:version" } }])(
  "noncanonical script alias respects alias policy %j",
  async (policy) => {
    // Given
    await withRefreshFixture(
      policy,
      async ({ refresh, root, cacheRoot }) => {
        // When
        const result = await Effect.runPromise(refresh);
        const route = await Effect.runPromise(resolveToolingRoute("app:version", { cwd: root, cacheRoot }));
        // Then
        expect(result.commandsCompiled).toBe(2);
        expect(route).toMatchObject({ _tag: "bun-script", commandId: "app:version" });
      },
      ["version.bun.sh"],
    );
  },
);

test("app cache refresh rejects unknown alias targets before writing", async () => {
  await withRefreshFixture({ custom: { hi: "app:missing" } }, async ({ cachePath, refresh }) => {
    // Given / When
    const error = await Effect.runPromise(Effect.flip(refresh));

    // Then
    expect(error).toBeInstanceOf(CommandAliasTargetError);
    expect(error).toMatchObject({ alias: "hi", target: "app:missing" });
    expect(await Bun.file(cachePath).exists()).toBe(false);
  });
});

test.each([
  ["unknown targets", { hi: "app:missing" }],
  ["canonical collisions", { "app:hello": "app:start" }],
] as const)("app cache refresh ignores dormant %s when aliases are disabled", async (_case, custom) => {
  await withRefreshFixture({ enabled: false, custom }, async ({ cachePath, refresh }) => {
    // Given / When
    const result = await Effect.runPromise(refresh);

    // Then
    expect(result.commandsCompiled).toBe(1);
    expect(await Bun.file(cachePath).exists()).toBe(true);
  });
});

test("app cache refresh accepts built-in and compiled tooling alias targets", async () => {
  await withRefreshFixture(
    { custom: { launch: "app:start", greet: "app:hello" } },
    async ({ cachePath, refresh }) => {
      // Given / When
      const result = await Effect.runPromise(refresh);

      // Then
      expect(result.commandsCompiled).toBe(1);
      expect(await Bun.file(cachePath).exists()).toBe(true);
    },
  );
});

import { currentTestPlan, literalLandofile } from "../_support/value-contracts.ts";

/** The tasks refresh warns about as shadowed, as the warning events it publishes report them. */
const shadowWarnings = async (
  tooling: NonNullable<LandofileShape["tooling"]>,
  global: GlobalConfig["commandAliases"],
) =>
  withRefreshFixture(
    {},
    async ({ refresh }) => {
      const shadows: Array<{ readonly task: string | undefined; readonly reason: string | undefined }> = [];
      await Effect.runPromise(
        refresh.pipe(
          Effect.provide(LandoEventService.layer),
          Effect.provideService(LandoEventService.EventPublicationObserver, (event) =>
            Effect.sync(() => {
              const warning = commandWarningFromEvent(event);
              if (warning?.code === "LANDO_TOOLING_SHADOWED")
                shadows.push({ task: warning.context?.task, reason: warning.context?.reason });
            }),
          ),
        ),
      );
      return shadows;
    },
    [],
    { tooling, global },
  );

interface ShadowRow {
  readonly label: string;
  readonly global: GlobalConfig["commandAliases"];
  readonly expected: Array<{ readonly task: string | undefined; readonly reason: string | undefined }>;
}

const shadowRows: ShadowRow[] = [
  { label: "no global policy", global: undefined, expected: [{ task: "version", reason: "built-in-alias" }] },
  { label: "a global disabled entry", global: { disabled: ["version"] }, expected: [] },
  { label: "global aliases switched off", global: { enabled: false }, expected: [] },
];

test.each(shadowRows)(
  "refresh warns about the task a built-in alias takes under $label",
  async ({ global, expected }) => {
    // Given a task named version, which the built-in alias takes unless a policy frees the name
    // When
    const warnings = await shadowWarnings({ version: { cmds: ["echo task"] } }, global);
    // Then
    expect(warnings).toEqual(expected);
  },
);

test("refresh warns about a task whose bare name a global custom binding takes", async () => {
  // When
  const warnings = await shadowWarnings(
    { hello: { cmds: ["echo hi"] } },
    { custom: { hello: "meta:version" } },
  );
  // Then
  expect(warnings).toEqual([{ task: "hello", reason: "custom-alias" }]);
});

/** The warnings one refresh publishes under `code`. */
const refreshWarnings = async (code: string, plan: Partial<Pick<AppPlan, "events" | "routes">>) =>
  withRefreshFixture(
    {},
    async ({ refresh }) => {
      const warnings: NonNullable<ReturnType<typeof commandWarningFromEvent>>[] = [];
      await Effect.runPromise(
        refresh.pipe(
          Effect.provide(LandoEventService.layer),
          Effect.provideService(LandoEventService.EventPublicationObserver, (event) =>
            Effect.sync(() => {
              const warning = commandWarningFromEvent(event);
              if (warning?.code === code) warnings.push(warning);
            }),
          ),
        ),
      );
      return warnings;
    },
    ["report.bun.sh"],
    { plan },
  );

test("refresh warns about project event targets a run would refuse and still writes its caches", async () => {
  // Given
  const project = (sourceIndex: number, step: EventStep) =>
    ({ source: "project", sourceIndex, step, status: "active" }) as const;
  // When
  const warnings = await refreshWarnings("LANDO_EVENT_TARGET_INVALID", {
    events: {
      "post-start": [
        project(0, { cmd: "echo hi", service: "nosuch" }),
        project(1, { task: "hello" }),
        project(2, { task: "helo" }),
        project(3, { command: "start" }),
        project(4, { command: "db:seed" }),
        project(5, { task: "app:report" }),
        project(6, { task: "app:hello" }),
        project(7, { task: "helo", ignoreError: true }),
        { source: "host", status: "active", sourceIndex: 0, step: { cmd: "echo hi", service: "nosuch" } },
      ],
    },
  });
  // Then
  expect(
    warnings.map(({ context }) => [context?.event, context?.index, context?.target, context?.reason]),
  ).toEqual([
    ["post-start", "0", "nosuch", "unknown-service"],
    ["post-start", "2", "helo", "unknown-task"],
    ["post-start", "3", "start", "unknown-command"],
    ["post-start", "6", "app:hello", "unknown-task"],
    ["post-start", "7", "helo", "unknown-task"],
  ]);
  expect(warnings[1]?.message).not.toContain("ignoreError");
  expect(warnings[4]?.message).toEndWith("`ignoreError: true` hides the failure.");
  expect(warnings[2]?.remediation).toBe('Did you mean "app:start"?');
});

test("refresh warns about tied wildcard routes", async () => {
  // Given
  const route = (hostname: string, name: string) => {
    const service = ServiceName.make(name);
    return {
      hostname,
      scheme: "https" as const,
      priority: 3,
      service,
      backend: { service, protocol: "http" as const, port: 80 },
    };
  };
  // When
  const warnings = await refreshWarnings("LANDO_ROUTE_WILDCARD_TIE", {
    routes: [route("*.app.lndo.site", "web"), route("w*.app.lndo.site", "docs")],
  });
  // Then
  expect(warnings).toHaveLength(1);
  expect(warnings[0]?.message).toContain("*.app.lndo.site (service web) and w*.app.lndo.site (service docs)");
});
