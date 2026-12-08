import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { definePlugin } from "@lando/sdk/plugins";
import {
  type InlineMountPlan,
  PluginManifest,
  PortablePath,
  type ProviderCapabilities,
  ServiceName,
} from "@lando/sdk/schema";
import {
  AppPlanner,
  PathsService,
  PluginRegistry,
  type ServiceFeatureDefinition,
  type ServiceMountIntent,
  type ServiceType,
} from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { Effect, Result, Schema } from "effect";
import { bundledPluginModules } from "../../src/composition.ts";
import { appConfigLint } from "../../src/operations/app-config-lint.ts";
import * as Plugins from "../../src/plugins/registry.ts";
import { lintLandofileSnapshot } from "../../src/services/landofile-live.ts";
import * as Planner from "../../src/services/planner.ts";

const TARGET = "/etc/example/zzz-settings.ini";
const capabilities: ProviderCapabilities = TestRuntimeProvider.capabilities;
const withoutBinds: ProviderCapabilities = { ...capabilities, bindMounts: false };
const web = ServiceName.make("web");

const inline = (content = "memory_limit = 1G\n"): Omit<InlineMountPlan, "origin"> => ({
  type: "inline",
  target: PortablePath.make(TARGET),
  content,
  mode: 0o444,
  readOnly: true,
});

const registryWith = (mounts: ReadonlyArray<ServiceMountIntent>) => {
  const feature: ServiceFeatureDefinition = {
    id: "test.inline-settings",
    priority: 100,
    apply: (ctx) =>
      Effect.sync(() => {
        for (const mount of mounts) ctx.addMount(mount);
      }),
  };
  const type: ServiceType = {
    id: "test-inline",
    name: "test-inline",
    base: "lando",
    schema: Schema.Unknown,
    resolve: ({ service }) =>
      Effect.succeed({ base: "lando", normalizedConfig: service, features: [{ id: feature.id }] }),
  };
  const plugin = definePlugin({
    name: "@test/inline-mounts",
    manifest: Schema.decodeUnknownSync(PluginManifest)({
      name: "@test/inline-mounts",
      version: "1.0.0",
      api: 4,
      contributes: { serviceTypes: [type.id], serviceFeatures: [feature.id] },
    }),
    serviceTypes: new Map([[type.id, type]]),
    serviceFeatures: new Map([[feature.id, feature]]),
  });
  return Plugins.layerWith({ app: false, user: false }, [...bundledPluginModules(), plugin]);
};

let root = "";
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-inline-plan-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const writeLandofile = (extra = "") =>
  writeFile(
    join(root, ".lando.yml"),
    `name: inline\nservices:\n  web:\n    type: test-inline\n    image: alpine\n    home: false\n    appMount: false\n${extra}`,
  );

const plan = async (mounts: ReadonlyArray<ServiceMountIntent>, caps = capabilities) => {
  const snapshot = await Effect.runPromise(lintLandofileSnapshot({ cwd: root }));
  const landofile = snapshot.resolved;
  if (landofile === undefined) throw new Error("Expected a resolved Landofile");
  return Effect.runPromise(
    Effect.flatMap(AppPlanner, (planner) => planner.plan(landofile, caps)).pipe(
      Effect.result,
      Effect.provide(Planner.layer),
      Effect.provideService(PathsService, makeLandoPaths()),
      Effect.provide(registryWith(mounts)),
    ),
  );
};

const lint = (mounts: ReadonlyArray<ServiceMountIntent>, caps: ProviderCapabilities) =>
  Effect.runPromise(
    Effect.flatMap(PluginRegistry, (original) =>
      appConfigLint({ cwd: root }).pipe(
        Effect.provideService(PluginRegistry, { ...original, declaredProviderCapabilities: () => caps }),
      ),
    ).pipe(Effect.provide(registryWith(mounts))),
  );

describe("inline mounts from service features", () => {
  test("reach the service plan as service-origin inline mounts", async () => {
    // Given
    await writeLandofile();
    // When
    const planned = await plan([inline()]);
    // Then
    if (Result.isFailure(planned)) throw new Error(`planning failed: ${planned.failure.message}`);
    expect(planned.success.services[web]?.mounts.filter((mount) => mount.target === TARGET)).toEqual([
      { ...inline(), origin: "service" },
    ]);
  });

  test("fail planning when two feature mounts claim one target", async () => {
    // Given
    await writeLandofile();
    // When
    const planned = await plan([inline(), inline("other = 1\n")]);
    // Then
    if (Result.isSuccess(planned)) throw new Error("planning must fail");
    expect(planned.failure).toMatchObject({ _tag: "LandofileValidationError" });
    expect(planned.failure.message).toContain(`multiple feature mounts at ${TARGET}`);
  });

  test("yield to an authored mount at the same target", async () => {
    // Given
    await writeFile(join(root, "mine.ini"), "memory_limit = 2G\n");
    await writeLandofile(`    mounts:\n      - ./mine.ini:${TARGET}\n`);
    // When
    const planned = await plan([inline()]);
    // Then
    if (Result.isFailure(planned)) throw new Error(`planning failed: ${planned.failure.message}`);
    const atTarget = planned.success.services[web]?.mounts.filter((mount) => mount.target === TARGET);
    expect(atTarget?.map((mount) => [mount.type, mount.origin])).toEqual([["bind", "authored"]]);
  });

  test("fail planning on a provider without bind mounts", async () => {
    // Given
    await writeLandofile();
    // When
    const planned = await plan([inline()], withoutBinds);
    const control = await plan([], withoutBinds);
    // Then
    expect(Result.isSuccess(control)).toBe(true);
    if (Result.isSuccess(planned)) throw new Error("planning must fail");
    expect(planned.failure).toMatchObject({ _tag: "CapabilityError", capability: "bindMounts" });
  });

  test("are reported by lint on a provider without bind mounts", async () => {
    // Given
    await writeLandofile();
    // When
    const linted = await lint([inline()], withoutBinds);
    const control = await lint([], withoutBinds);
    // Then
    expect(control.valid).toBe(true);
    expect(linted.valid).toBe(false);
    expect(
      linted.violations
        .filter((issue) => issue.rule === "landofile.capability")
        .map((issue) => [issue.severity, issue.message.includes("bindMounts")]),
    ).toEqual([["error", true]]);
  });

  test("never put their content in a planning failure", async () => {
    // Given
    await writeLandofile();
    const secret = "password = hunter2\n";
    // When: a writable mode makes the planned mount invalid.
    const planned = await plan([{ ...inline(secret), mode: 0o644 }]);
    // Then
    if (Result.isSuccess(planned)) throw new Error("planning must fail");
    expect(JSON.stringify(planned.failure)).not.toContain("hunter2");
    expect(planned.failure.message).not.toContain("hunter2");
  });
});
