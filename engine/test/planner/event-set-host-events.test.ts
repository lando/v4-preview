import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadLandofileLayers } from "@lando/landofile/service";
import { ConfigError, LandofileValidationError, PluginLoadError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  LANDO_HOST_EVENT_ENV,
  LandofileShape,
  type ProviderCapabilities,
} from "@lando/sdk/schema";
import { ConfigService, FileSystem, HostEnvironment, PluginRegistry } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { Cause, Context, Effect, Exit, Layer, Option, Schema } from "effect";

import { resolveKnownEventSet } from "../../src/planner/event-set.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import { provideRuntime } from "../../src/runtime/observability.ts";
import * as ConfigLayer from "../../src/services/config.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { HostExecutionDefaults } from "../../src/services/host-execution-context.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { placedAs, planApp } from "../plan-app.ts";

const missingPlugin = (id: string) =>
  new PluginLoadError({
    message: `Plugin ${id} is not registered.`,
    pluginName: id,
    remediation: "Install or register the plugin, then retry.",
  });

const pluginRegistry = PluginRegistry.of({
  list: Effect.succeed([]),
  load: (pluginName) => Effect.fail(missingPlugin(pluginName)),
  loadServiceType: (id) => Effect.fail(missingPlugin(id)),
  loadServiceFeature: (id) => Effect.fail(missingPlugin(id)),
  loadAppFeature: (id) => Effect.fail(missingPlugin(id)),
});

describe("event-set global config load failures", () => {
  test("keeps the real issue path instead of blaming network injection", async () => {
    const configLayer = ConfigLayer.layerWith({
      env: {},
      sources: { user: false, env: false },
      host: { hostEvents: { "pre-start": ["echo container"] } },
    });
    const landofile = Schema.decodeUnknownSync(LandofileShape)({
      name: "path-fix",
      services: { web: { type: "node:22", image: "alpine:3", home: false } },
    });
    const capabilities: ProviderCapabilities = TestRuntimeProvider.capabilities;
    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        return yield* planApp(
          {
            purpose: "create",
            landofile: yield* compileTestLandofile(landofile),
            providerCapabilities: capabilities,
          },
          Layer.mergeAll(
            Layer.succeed(PluginRegistry, pluginRegistry),
            Layer.succeed(ConfigService, yield* ConfigService),
          ),
        );
      }).pipe(Effect.provide(configLayer)),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (!Exit.isFailure(exit)) throw new Error("expected planner failure");
    const failure = Option.getOrThrow(Cause.findErrorOption(exit.cause));
    expect(failure).toBeInstanceOf(ConfigError);
    if (!(failure instanceof ConfigError)) throw failure;
    expect(failure.issues?.[0]?.source).toEqual({ layer: "host", path: ["hostEvents", "pre-start", 0] });
    expect(failure.issues?.[0]?.path).toEqual(["hostEvents", "pre-start", 0]);
    expect(failure.remediation).toContain("host config");
    expect(failure.message).toContain("1 validation issue.");
  });
});

describe("planning host shell dialect", () => {
  test("lifecycle host step fails planning; broken tooling does not", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-plan-host-shell-"));
    try {
      await writeFile(
        join(root, ".lando.yml"),
        [
          "name: planhost",
          "services:",
          "  web:",
          "    type: node:22",
          "    image: alpine:3",
          "    home: false",
          "tooling:",
          "  broken:",
          '    service: ":host"',
          '    cmd: "echo $${NOPE}"',
          "events:",
          "  post-start:",
          '    - service: ":host"',
          '      cmd: "echo $${NOPE}"',
          "",
        ].join("\n"),
      );
      const exit = await Effect.runPromiseExit(
        Effect.gen(function* () {
          const landofile = yield* loadLandofileLayers(root, join(root, ".lando.yml"));
          return yield* resolveKnownEventSet({
            landofile,
            pluginRegistry: yield* PluginRegistry,
            configService: undefined,
            fileSystem: yield* FileSystem,
            pathsService: undefined,
            placement: placedAs(TestRuntimeProvider.capabilities),
            appRoot: AbsolutePath.make(root),
            file: join(root, ".lando.yml"),
          });
        }).pipe(Effect.provide(PluginRegistryLayer.layer), Effect.provide(BunFileSystem.layer)),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (!Exit.isFailure(exit)) throw new Error("expected failure");
      const failure = Option.getOrThrow(Cause.findErrorOption(exit.cause));
      expect(failure).toBeInstanceOf(LandofileValidationError);
      if (!(failure instanceof LandofileValidationError)) throw failure;
      const paths = failure.issues.map((i) => JSON.stringify(i.path));
      expect(paths).toContain(JSON.stringify(["events", "post-start", 0, "cmd"]));
      expect(paths.some((p) => p.includes('"tooling"'))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

test.each(["invocation", "retained", "runtime", "caller", "ancestor", "unmarked"])(
  "planning respects the host event marker (%s)",
  async (source) => {
    const marker = { [LANDO_HOST_EVENT_ENV]: "1" };
    const config = ConfigLayer.layerWith({
      env: {},
      sources: { user: false, env: false },
      host: { hostEvents: { "pre-start": [{ cmd: "echo fixture", service: ":host" }] } },
    });
    const assemble = Effect.gen(function* () {
      const landofile = yield* compileTestLandofile({
        name: "hostguard",
        services: { web: { image: "nginx:1.27" } },
        events: { "pre-start": ["echo project"] },
      });
      return yield* planApp(
        { purpose: "create", landofile, providerCapabilities: TestRuntimeProvider.capabilities },
        Layer.mergeAll(
          PluginRegistryLayer.layer,
          BunFileSystem.layer,
          Layer.succeed(ConfigService, yield* ConfigService),
        ),
      );
    }).pipe(Effect.provide(config));
    const captured = { PROBE: "runtime", ...(source === "runtime" ? marker : {}) };
    const delegated = provideRuntime(
      Effect.gen(function* () {
        expect(yield* HostEnvironment).toBe(captured);
        return yield* assemble.pipe(
          Effect.provideService(
            HostEnvironment,
            source === "invocation" ? marker : { [LANDO_HOST_EVENT_ENV]: "0" },
          ),
        );
      }),
      Context.make(HostEnvironment, captured),
    );
    const plan = await Effect.runPromise(
      provideRuntime(delegated, Context.make(HostEnvironment, source === "caller" ? marker : {})).pipe(
        Effect.provideService(HostEnvironment, source === "ancestor" ? marker : {}),
        Effect.provideService(HostExecutionDefaults, {
          cwd: "/fixture",
          platform: "linux",
          env: source === "retained" ? marker : {},
        }),
      ),
    );
    expect(plan.events?.["pre-start"]).toMatchObject([
      source === "unmarked" && process.env[LANDO_HOST_EVENT_ENV] !== "1"
        ? { source: "host", status: "active" }
        : { source: "host", status: "skipped", skipReason: `${LANDO_HOST_EVENT_ENV}=1` },
      { source: "project", status: "active" },
    ]);
  },
);
