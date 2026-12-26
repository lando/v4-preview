import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AppPlan, type ProviderCapabilities, ProviderId } from "@lando/core/schema";
import {
  PathsService,
  RuntimeProvider,
  type RuntimeProviderShape,
  ScratchAppService,
} from "@lando/core/services";
import * as BunDataMover from "@lando/data-mover/service";
import * as AppCacheService from "@lando/engine/cache/service";
import * as PluginRegistryLayer from "@lando/engine/plugins/registry";
import * as ScratchRegistryLayer from "@lando/engine/scratch-app/registry";
import * as ScratchResourceScannerLayer from "@lando/engine/scratch-app/scanner";
import * as ScratchAppServiceLayer from "@lando/engine/scratch-app/service";
import * as LandoConfigService from "@lando/engine/services/config";
import * as LandoEventService from "@lando/engine/services/event-service";
import * as BunFileSystem from "@lando/engine/services/file-system";
import * as AppPlannerLayer from "@lando/engine/services/planner";
import * as BunProcessRunner from "@lando/engine/services/process-runner";
import type { LandofileRuntimeInputs } from "@lando/landofile/ports";
import { makeLandoPaths } from "@lando/paths";
import { RedactionService } from "@lando/redaction/service";
import { InteractionService } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import * as StateStoreLayer from "@lando/state-store/service";
import { DateTime, Effect, Layer, Stream } from "effect";
import { DEFAULT_PHP_VERSION } from "../../src/recipes/builtin/source-php.ts";

const stateStoreLayer = StateStoreLayer.layer.pipe(
  Layer.provide(Layer.mergeAll(BunProcessRunner.layer, PrivateFileAccessService.layer)),
);

import { makeInteractionService } from "../../src/interaction/service.ts";
import { BUNDLED_PLUGIN_MODULES } from "../../src/plugins/generated/bundled.ts";
import * as ScratchInitAppPortLayer from "../../src/runtime/scratch-init-port.ts";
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

const withTempEnv = async <T>(
  run: (roots: { readonly dataRoot: string; readonly cacheRoot: string; readonly cwd: string }) => Promise<T>,
): Promise<T> => {
  const cacheRoot = await realpath(await mkdtemp(join(tmpdir(), "lando-scratch-recipe-cache-")));
  const dataRoot = await realpath(await mkdtemp(join(tmpdir(), "lando-scratch-recipe-data-")));
  const confRoot = await realpath(await mkdtemp(join(tmpdir(), "lando-scratch-recipe-conf-")));
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "lando-scratch-recipe-cwd-")));
  const previousCwd = process.cwd();
  const previousCacheRoot = process.env.LANDO_USER_CACHE_ROOT;
  const previousDataRoot = process.env.LANDO_USER_DATA_ROOT;
  const previousConfRoot = process.env.LANDO_USER_CONF_ROOT;
  try {
    process.chdir(cwd);
    process.env.LANDO_USER_CACHE_ROOT = cacheRoot;
    process.env.LANDO_USER_DATA_ROOT = dataRoot;
    process.env.LANDO_USER_CONF_ROOT = confRoot;
    return await run({ dataRoot, cacheRoot, cwd });
  } finally {
    process.chdir(previousCwd);
    if (previousCacheRoot === undefined) delete process.env.LANDO_USER_CACHE_ROOT;
    else process.env.LANDO_USER_CACHE_ROOT = previousCacheRoot;
    if (previousDataRoot === undefined) delete process.env.LANDO_USER_DATA_ROOT;
    else process.env.LANDO_USER_DATA_ROOT = previousDataRoot;
    if (previousConfRoot === undefined) delete process.env.LANDO_USER_CONF_ROOT;
    else process.env.LANDO_USER_CONF_ROOT = previousConfRoot;
    await rm(cacheRoot, { recursive: true, force: true });
    await rm(dataRoot, { recursive: true, force: true });
    await rm(confRoot, { recursive: true, force: true });
    await rm(cwd, { recursive: true, force: true });
  }
};

const die = (operation: string) =>
  Effect.die(new Error(`scratch recipe test provider should not call ${operation}`));

const makeScratchRecipeLayer = (appliedPlans: AppPlan[], layerInteraction?: TestInteraction) => {
  const provider: RuntimeProviderShape = RuntimeProvider.of({
    ...TestRuntimeProvider,
    id: String(providerId),
    displayName: "Scratch Recipe Test Provider",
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
    apply: (plan) =>
      Effect.sync(() => {
        appliedPlans.push(plan);
        return { changed: true };
      }),
    restart: () => die("restart"),
    waitForExit: () => Effect.succeed({ exitCode: 0 }),
    bringDown: () => die("destroy"),
    exec: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
    execStream: () => Stream.die("scratch recipe test provider should not call execStream"),
    run: () => die("run"),
    logs: () => Stream.empty,
    inspect: (target) =>
      Effect.succeed({
        app: target.app,
        service: target.service,
        providerId,
        status: "running",
        lastStartedAt: DateTime.toDate(DateTime.makeUnsafe(0)),
        publications: { status: "present", bindings: [] },
      }),
    list: () => Effect.succeed([]),
  });

  const plannerLive = AppPlannerLayer.layer.pipe(
    Layer.provide(Layer.mergeAll(pluginRegistryLive, AppCacheService.layer, LandoConfigService.layer)),
  );
  const { registryLayer: registryLive, admissionLayer } = scratchGlobalAdmissionFixture(provider);
  const initPortLive = ScratchInitAppPortLayer.layer.pipe(
    Layer.provide(Layer.mergeAll(stateStoreLayer, PrivateFileAccessService.layer, BunProcessRunner.layer)),
  );
  const scratchDeps = Layer.mergeAll(
    stateStoreLayer,
    admissionLayer,
    environmentResolverLayer(),
    LandoEventService.layer,
    BunFileSystem.layer,
    PrivateFileAccessService.layer,
    stateStoreLayer,
    Layer.succeed(PathsService, makeLandoPaths()),
    landofileServiceLayer,
    plannerLive,
    registryLive,
    ScratchRegistryLayer.ScratchRegistry.layer.pipe(Layer.provide(stateStoreLayer)),
    ScratchResourceScannerLayer.ScratchResourceScanner.layer,
    initPortLive,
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
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        PrivateFileAccessService.layer,
        BunProcessRunner.layer,
        layerInteraction === undefined ? Layer.empty : Layer.succeed(InteractionService, layerInteraction),
      ),
    ),
  );
};

const fileExists = async (path: string): Promise<boolean> => {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
};

describe("ScratchAppServiceLayer.layer recipe acquire", () => {
  test("renders a bundled recipe into the scratch root and plans under a fresh identity", async () => {
    await withTempEnv(async () => {
      const appliedPlans: AppPlan[] = [];
      const handle = await Effect.runPromise(
        Effect.flatMap(ScratchAppService, (service) =>
          Effect.scoped(
            service.acquire({
              source: { kind: "recipe", ref: "empty" },
              detached: true,
              nonInteractive: true,
            }),
          ),
        ).pipe(Effect.provide(makeScratchRecipeLayer(appliedPlans))),
      );

      expect(handle.id).toMatch(/^scratch-empty-[0-9a-f]{6}$/u);
      expect(appliedPlans).toHaveLength(1);
      const appliedPlan = appliedPlans.at(0);
      if (appliedPlan === undefined) throw new Error("scratch recipe acquire did not apply a plan");
      expect(String(appliedPlan.id)).toBe(handle.id);
      expect(appliedPlan.slug).toBe(handle.id);
      expect(appliedPlan.name).toBe(handle.id);
      expect(appliedPlan.root.endsWith(join("scratch", handle.id, "root"))).toBe(true);
      expect(handle.app).toEqual({ kind: "scratch", id: handle.id, root: appliedPlan.root });
      expect(await fileExists(join(appliedPlan.root, ".lando.yml"))).toBe(true);
      const rendered = await readFile(join(appliedPlan.root, ".lando.yml"), "utf8");
      expect(rendered).toContain(`name: ${handle.id}`);
    });
  });

  test("auto-answers recipe prompts from the answers map", async () => {
    await withTempEnv(async () => {
      const appliedPlans: AppPlan[] = [];
      await Effect.runPromise(
        Effect.flatMap(ScratchAppService, (service) =>
          Effect.scoped(
            service.acquire({
              source: { kind: "recipe", ref: "lamp" },
              detached: true,
              nonInteractive: true,
              answers: { php: "8.2" },
            }),
          ),
        ).pipe(Effect.provide(makeScratchRecipeLayer(appliedPlans))),
      );

      const appliedPlan = appliedPlans.at(0);
      if (appliedPlan === undefined) throw new Error("scratch recipe acquire did not apply a plan");
      const rendered = await readFile(join(appliedPlan.root, ".lando.yml"), "utf8");
      expect(rendered).toContain('    php: "8.2"');
      expect(rendered).not.toContain(`    php: "${DEFAULT_PHP_VERSION}"`);
      expect(rendered).toContain('    type: "php:{{ recipe.php }}"');
    });
  });

  test("--yes accepts recipe prompt defaults", async () => {
    await withTempEnv(async () => {
      const appliedPlans: AppPlan[] = [];
      await Effect.runPromise(
        Effect.flatMap(ScratchAppService, (service) =>
          Effect.scoped(
            service.acquire({ source: { kind: "recipe", ref: "lamp" }, detached: true, yes: true }),
          ),
        ).pipe(Effect.provide(makeScratchRecipeLayer(appliedPlans))),
      );

      const appliedPlan = appliedPlans.at(0);
      if (appliedPlan === undefined) throw new Error("scratch recipe acquire did not apply a plan");
      const rendered = await readFile(join(appliedPlan.root, ".lando.yml"), "utf8");
      expect(rendered).toContain(`    php: "${DEFAULT_PHP_VERSION}"`);
      expect(rendered).toContain('    type: "php:{{ recipe.php }}"');
    });
  });

  test("surfaces recipe prompt failures with answer remediation", async () => {
    await withTempEnv(async ({ dataRoot }) => {
      const outcome = await Effect.runPromise(
        Effect.flatMap(ScratchAppService, (service) =>
          Effect.scoped(
            service.acquire({
              source: { kind: "recipe", ref: "lamp" },
              detached: true,
              nonInteractive: true,
              answers: { php: "9.0" },
            }),
          ),
        ).pipe(Effect.provide(makeScratchRecipeLayer([])), Effect.result),
      );

      expect(outcome._tag).toBe("Failure");
      if (outcome._tag === "Failure") {
        expect(outcome.failure._tag).toBe("ScratchAppError");
        expect(outcome.failure.message).toContain('recipe prompt "php"');
        expect(outcome.failure.message).toContain("Invalid answer for recipe option php.");
        expect(outcome.failure.message).not.toContain(
          "Unable to render the recipe into the scratch app root",
        );
        expect(outcome.failure.remediation).toBe(
          "Provide it with --answer php=<value> or --option php=<value>.",
        );
      }
      expect((await readdir(join(dataRoot, "scratch"))).filter((entry) => entry !== "registry.bin")).toEqual(
        [],
      );
    });
  });

  test("maps an unknown recipe reference to ScratchSourceUnresolvedError", async () => {
    await withTempEnv(async ({ dataRoot }) => {
      const outcome = await Effect.runPromise(
        Effect.flatMap(ScratchAppService, (service) =>
          Effect.scoped(
            service.acquire({
              source: { kind: "recipe", ref: "definitely-not-a-recipe" },
              detached: true,
              nonInteractive: true,
            }),
          ),
        ).pipe(Effect.provide(makeScratchRecipeLayer([])), Effect.result),
      );

      expect(outcome._tag).toBe("Failure");
      if (outcome._tag === "Failure") {
        expect(outcome.failure._tag).toBe("ScratchSourceUnresolvedError");
        expect(outcome.failure.remediation).toBe(
          "Verify the recipe reference and try again, e.g. `lando apps:scratch:start --from empty`.",
        );
      }
      expect((await readdir(join(dataRoot, "scratch"))).filter((entry) => entry !== "registry.bin")).toEqual(
        [],
      );
    });
  });
});

const toolsConfig = {
  runtime: 4,
  services: { tools: { type: "lando", image: "busybox:1.37", command: "sleep infinity" } },
};

const writeLocalRecipe = async (cwd: string, id: string, format: "yml" | "ts") => {
  await mkdir(join(cwd, id));
  const metadata = { id, title: id, description: `Local ${id} recipe.`, version: "1.0.0" };
  await writeFile(
    join(cwd, id, `recipe.${format}`),
    format === "ts"
      ? `export default ${JSON.stringify({ ...metadata, config: toolsConfig })};\n`
      : [
          ...Object.entries(metadata).map(([key, value]) => `${key}: ${value}`),
          "config:",
          "  runtime: 4",
          "  services:",
          "    tools:",
          "      type: lando",
          "      image: busybox:1.37",
          "      command: sleep infinity",
          "",
        ].join("\n"),
  );
};

type TestInteraction = typeof InteractionService.Service;

const nonInteractiveEngine = makeInteractionService({ defaultMode: "non-interactive" });

// A terminal that records each question and answers it; `interactive: false` refuses to prompt.
const terminal = (options: {
  readonly interactive: boolean;
  readonly answer: boolean;
  readonly asked?: string[];
}) =>
  InteractionService.of({
    id: "test",
    isInteractive: Effect.succeed(options.interactive),
    prompt: () => Effect.die("unexpected prompt"),
    // `initApp` validates pre-answered recipe options through `promptAll`; refuse any unanswered prompt.
    promptAll: (specs, batchOptions) =>
      nonInteractiveEngine.promptAll(specs, { ...batchOptions, interactive: false, mode: "non-interactive" }),
    confirm: (spec) =>
      Effect.sync(() => {
        options.asked?.push(spec.message);
        return options.answer;
      }),
    select: () => Effect.die("unexpected select"),
    secret: () => Effect.die("unexpected secret"),
  });

const acquireLocal = (input: {
  readonly ref: string;
  readonly recipeTsConsent?: "granted" | "ask";
  readonly nonInteractive?: boolean;
  /** The acquiring fiber's interaction service. */
  readonly interaction?: TestInteraction;
  /** A service visible only while the scratch layers are built. */
  readonly layerInteraction?: TestInteraction;
}) => {
  const appliedPlans: AppPlan[] = [];
  const acquire = Effect.flatMap(ScratchAppService, (service) =>
    Effect.scoped(
      service.acquire({
        source: { kind: "recipe", ref: input.ref },
        detached: true,
        nonInteractive: input.nonInteractive ?? true,
        ...(input.recipeTsConsent === undefined ? {} : { recipeTsConsent: input.recipeTsConsent }),
      }),
    ),
  );
  return (
    input.interaction === undefined
      ? acquire
      : acquire.pipe(Effect.provideService(InteractionService, input.interaction))
  ).pipe(
    Effect.provide(makeScratchRecipeLayer(appliedPlans, input.layerInteraction)),
    Effect.result,
    Effect.map((outcome) => ({ outcome, appliedPlans })),
  );
};

describe("ScratchAppServiceLayer.layer local recipe acquire", () => {
  test("resolves a relative local recipe against the invocation directory", async () => {
    await withTempEnv(async ({ cwd }) => {
      await writeLocalRecipe(cwd, "tool-runner", "yml");
      const { outcome, appliedPlans } = await Effect.runPromise(acquireLocal({ ref: "./tool-runner" }));
      expect(outcome._tag).toBe("Success");
      const appliedPlan = appliedPlans.at(0);
      if (appliedPlan === undefined) throw new Error("scratch recipe acquire did not apply a plan");
      expect(await readFile(join(appliedPlan.root, ".lando.yml"), "utf8")).toContain("image: busybox:1.37");
    });
  });

  test("refuses a caller without authority as caller-not-authorized without asking anyone", async () => {
    await withTempEnv(async ({ cwd, dataRoot }) => {
      // Given an MCP tool or Landofile event step: no authority, yet an interactive service in reach
      await writeLocalRecipe(cwd, "tool-runner-ts", "ts");
      const asked: string[] = [];
      // When
      const { outcome } = await Effect.runPromise(
        acquireLocal({
          ref: "./tool-runner-ts",
          nonInteractive: false,
          interaction: terminal({ interactive: true, answer: true, asked }),
        }),
      );
      // Then
      expect(outcome).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "ScratchAppError",
          cause: { _tag: "RecipeTrustRequiredError", reason: "caller-not-authorized" },
        },
      });
      expect(asked).toEqual([]);
      expect((await readdir(join(dataRoot, "scratch"))).filter((entry) => entry !== "registry.bin")).toEqual(
        [],
      );
    });
  });

  test.each([
    ["--no-interactive", { recipeTsConsent: "ask", nonInteractive: true }, "non-interactive"],
    [
      "a calling fiber that cannot prompt, even when the layer was built beside a terminal",
      {
        recipeTsConsent: "ask",
        nonInteractive: false,
        interaction: terminal({ interactive: false, answer: true }),
        layerInteraction: terminal({ interactive: true, answer: true }),
      },
      "non-interactive",
    ],
    [
      "a declined confirmation",
      {
        recipeTsConsent: "ask",
        nonInteractive: false,
        interaction: terminal({ interactive: true, answer: false }),
      },
      "declined",
    ],
  ] as const)(
    "refuses a local recipe.ts after %s, with the trust remediation",
    async (_case, options, reason) => {
      await withTempEnv(async ({ cwd, dataRoot }) => {
        await writeLocalRecipe(cwd, "tool-runner-ts", "ts");
        const { outcome } = await Effect.runPromise(acquireLocal({ ref: "./tool-runner-ts", ...options }));
        expect(outcome._tag).toBe("Failure");
        if (outcome._tag === "Failure") {
          expect(outcome.failure).toMatchObject({
            _tag: "ScratchAppError",
            operation: "materialize",
            cause: { _tag: "RecipeTrustRequiredError", reason },
          });
          expect(outcome.failure.remediation).toContain("--trust");
          expect(outcome.failure.remediation).not.toContain("--answer");
        }
        expect(
          (await readdir(join(dataRoot, "scratch"))).filter((entry) => entry !== "registry.bin"),
        ).toEqual([]);
      });
    },
  );

  test.each([
    ["an explicit grant", { recipeTsConsent: "granted" }],
    [
      "an accepted confirmation in the calling fiber",
      {
        recipeTsConsent: "ask",
        nonInteractive: false,
        interaction: terminal({ interactive: true, answer: true }),
      },
    ],
  ] as const)("materializes a local recipe.ts after %s", async (_case, options) => {
    await withTempEnv(async ({ cwd }) => {
      await writeLocalRecipe(cwd, "tool-runner-ts", "ts");
      const { outcome, appliedPlans } = await Effect.runPromise(
        acquireLocal({ ref: "./tool-runner-ts", ...options }),
      );
      expect(outcome._tag).toBe("Success");
      const appliedPlan = appliedPlans.at(0);
      if (appliedPlan === undefined) throw new Error("scratch recipe acquire did not apply a plan");
      expect(await readFile(join(appliedPlan.root, ".lando.yml"), "utf8")).toContain("image: busybox:1.37");
    });
  });
});

import { environmentResolverLayer } from "../_support/value-contracts.ts";
