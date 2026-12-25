import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LandofileValidationError } from "@lando/sdk/errors";
import { ServiceName } from "@lando/sdk/schema";
import { PluginRegistry, type ServiceFeatureDefinition, type ServiceType } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { Effect, Layer, Schema } from "effect";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { planApp } from "../plan-app.ts";

const planWithFeatureEnv = async (environment: Readonly<Record<string, string>>) => {
  const feature: ServiceFeatureDefinition = {
    id: "environment-names.feature",
    priority: 100,
    apply: (ctx) =>
      Effect.sync(() => {
        for (const [name, value] of Object.entries(environment)) ctx.addEnv(name, value);
      }),
  };
  const serviceType: ServiceType = {
    id: "environment-names",
    name: "environment-names",
    base: "l337",
    schema: Schema.Unknown,
    resolve: (input) =>
      Effect.succeed({
        base: "l337" as const,
        normalizedConfig: input.service,
        features: [{ id: feature.id }],
      }),
  };
  const root = await mkdtemp(join(tmpdir(), "lando-environment-names-"));
  try {
    const landofile = await Effect.runPromise(
      compileTestLandofile(
        { name: "env-names", services: { web: { type: serviceType.id, image: "nginx" } } },
        root,
      ),
    );
    return await Effect.runPromise(
      Effect.gen(function* () {
        const registry = yield* PluginRegistry;
        return yield* planApp(
          {
            purpose: "create",
            landofile,
            providerCapabilities: TestRuntimeProvider.capabilities,
            appRoot: root,
          },
          Layer.succeed(PluginRegistry, {
            ...registry,
            loadServiceType: () => Effect.succeed(serviceType),
            loadServiceFeature: () => Effect.succeed({ definition: feature, pluginId: "test" }),
          }),
        );
      }).pipe(Effect.result, Effect.provide(Layer.mergeAll(PluginRegistryLayer.layer, BunFileSystem.layer))),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

test("refuses a feature-contributed environment name containing = at the final plan, without its value", async () => {
  // When
  const result = await planWithFeatureEnv({ "EXAMPLE=": "value-canary" });
  // Then
  if (result._tag === "Success") throw new Error("expected planning to fail");
  expect(result.failure).toBeInstanceOf(LandofileValidationError);
  expect(result.failure).toMatchObject({
    issues: [{ path: ["services", "web", "environment", "EXAMPLE="], reason: "environment.equals-in-name" }],
  });
  expect(JSON.stringify(result.failure)).not.toContain("value-canary");
});

test("plans feature-contributed dotted and hyphenated names whose values contain =", async () => {
  // When
  const result = await planWithFeatureEnv({ "app.mode-name": "a=b" });
  // Then
  if (result._tag === "Failure") throw result.failure;
  expect(result.success.services[ServiceName.make("web")]?.environment["app.mode-name"]).toBe("a=b");
});
