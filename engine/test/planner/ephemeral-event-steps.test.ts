import { expect, spyOn, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderCapabilities } from "@lando/sdk/schema";
import { PluginRegistry } from "@lando/sdk/services";
import { TestRuntimeProvider, planWithCapabilities } from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import * as AppCacheService from "../../src/cache/service.ts";
import { appConfigLint } from "../../src/operations/app-config-lint.ts";
import * as resourceCapabilities from "../../src/planner/resource-capabilities.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import * as AppPlannerLayer from "../../src/services/planner.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { pathsServiceLayer } from "../paths-service.ts";

const document = {
  name: "ephemeral-steps",
  runtime: 4,
  services: { web: { type: "compose", image: "node:22-alpine" } },
  events: { "pre-start": [{ cmd: "npm ci", service: "web", ephemeral: true }] },
};
const { ephemeralServiceRun: _omitted, ...withoutEphemeralRun } = TestRuntimeProvider.capabilities;
const plan = (capabilities: ProviderCapabilities, root = process.cwd()) =>
  compileTestLandofile(document, root).pipe(
    Effect.flatMap((compiled) => planWithCapabilities(compiled, capabilities)),
    Effect.provide(
      AppPlannerLayer.layer.pipe(
        Layer.provide(Layer.mergeAll(PluginRegistryLayer.layer, AppCacheService.layer, pathsServiceLayer())),
      ),
    ),
  );

test("plans an ephemeral step and keeps it on the compiled event", async () => {
  // Given / When
  const planned = await Effect.runPromise(plan(TestRuntimeProvider.capabilities));
  // Then
  expect(planned.events?.["pre-start"]).toMatchObject([
    { step: { cmd: "npm ci", service: "web", ephemeral: true }, status: "active" },
  ]);
});

test.each([false, undefined])(
  "refuses an ephemeral step when the provider's ephemeralServiceRun is %s",
  async (supported) => {
    // Given
    const capabilities =
      supported === undefined
        ? withoutEphemeralRun
        : { ...withoutEphemeralRun, ephemeralServiceRun: supported };
    // When
    const error = await Effect.runPromise(Effect.flip(plan(capabilities)));
    // Then
    expect(error).toMatchObject({
      _tag: "CapabilityError",
      capability: "ephemeralServiceRun",
      feature: "ephemeral event steps",
    });
  },
);

test("refuses an ephemeral step on a warmed plan cache too", async () => {
  // Given: a cached plan for this exact Landofile and provider, written while the check was bypassed.
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-ephemeral-cache-")));
  const previous = process.env.LANDO_USER_CACHE_ROOT;
  process.env.LANDO_USER_CACHE_ROOT = join(root, "cache");
  try {
    const bypass = spyOn(resourceCapabilities, "assertEphemeralStepsSupported").mockReturnValue(Effect.void);
    try {
      await Effect.runPromise(plan(withoutEphemeralRun, root));
    } finally {
      bypass.mockRestore();
    }
    // When
    const error = await Effect.runPromise(Effect.flip(plan(withoutEphemeralRun, root)));
    // Then
    expect(error).toMatchObject({ _tag: "CapabilityError", capability: "ephemeralServiceRun" });
  } finally {
    if (previous === undefined) Reflect.deleteProperty(process.env, "LANDO_USER_CACHE_ROOT");
    else process.env.LANDO_USER_CACHE_ROOT = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test("lint reports a provider without one-off service containers", async () => {
  // Given
  const root = await mkdtemp(join(tmpdir(), "lando-ephemeral-lint-"));
  try {
    await writeFile(
      join(root, ".lando.yml"),
      [
        "name: ephemeral-lint",
        "services:",
        "  web:",
        "    type: nginx",
        "events:",
        "  pre-start:",
        "    - cmd: echo hi",
        "      service: web",
        "      ephemeral: true",
        "",
      ].join("\n"),
    );
    // When
    const result = await Effect.runPromise(
      Effect.flatMap(PluginRegistry, (registry) =>
        appConfigLint({ cwd: root }).pipe(
          Effect.provideService(PluginRegistry, {
            ...registry,
            declaredProviderCapabilities: () => withoutEphemeralRun,
          }),
        ),
      ).pipe(Effect.provide(PluginRegistryLayer.layer)),
    );
    // Then
    expect(result.violations.filter(({ rule }) => rule === "landofile.capability")).toMatchObject([
      { message: expect.stringContaining("ephemeralServiceRun") },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
