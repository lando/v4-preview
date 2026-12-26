import { describe, expect, test } from "bun:test";
import { ServiceFeatureError } from "@lando/sdk/errors";
import { PortablePath, ProviderId, ServiceName } from "@lando/sdk/schema";
import type { ServiceFeatureDefinition } from "@lando/sdk/services";
import { Cause, Effect, Option } from "effect";
import type { PreFinalizationServicePlan } from "../../src/services/draft.ts";
import { type BaseSeed, type ComposeServiceInput, composeService } from "../../src/services/feature.ts";

const base: BaseSeed = {
  name: ServiceName.make("appserver"),
  type: "node",
  provider: ProviderId.make("test"),
  primary: true,
  environment: { FROM_BASE: "yes" },
  defaultFeatures: [],
};

const inputFor = (features: ReadonlyArray<ServiceFeatureDefinition>): ComposeServiceInput => ({
  appName: "myapp",
  base: { ...base, defaultFeatures: [] },
  baseKind: "lando",
  appRoot: "/tmp/lando-app",
  appSlug: "lando-app",
  normalizedConfig: {},
  features: features.map((definition) => ({ id: definition.id, definition })),
});

const composeOnce = (
  features: ReadonlyArray<ServiceFeatureDefinition>,
): Promise<PreFinalizationServicePlan> => Effect.runPromise(composeService(inputFor(features)));

describe("composeService", () => {
  test("rejects a feature that claims an authored build step id", async () => {
    await expect(
      composeOnce([
        {
          id: "test.seed",
          priority: 100,
          apply: (ctx) =>
            Effect.sync(() =>
              ctx.addBuildStep({ id: "authored-artifact:1", phase: "build", command: ["true"] }),
            ),
        },
      ]),
    ).rejects.toMatchObject({
      _tag: "ServiceFeatureError",
      feature: "test.seed",
      remediation: expect.stringContaining("feature-specific prefix"),
    });
  });
  test.each(["lando", "l337"] as const)("keeps the %s base init default", async (baseKind) => {
    // Given / When
    const plan = await Effect.runPromise(composeService({ ...inputFor([]), baseKind }));
    // Then
    expect(plan.init).toBe(baseKind === "lando" ? true : undefined);
  });
  test.each([true, false])("finalizes feature init %s over the Lando default", async (init) => {
    // Given
    const feature: ServiceFeatureDefinition = {
      id: "feature.init",
      priority: 100,
      apply: (ctx) => Effect.sync(() => ctx.setInit(init)),
    };
    // When
    const plan = await composeOnce([feature]);
    // Then
    expect(plan.init).toBe(init);
  });

  test("applies features in stable ascending priority order", async () => {
    const calls: string[] = [];
    const later: ServiceFeatureDefinition = {
      id: "feature.later",
      priority: 200,
      apply: (ctx) =>
        Effect.sync(() => {
          calls.push("later");
          ctx.addEnv("ORDER", `${ctx.config.label}`);
        }),
    };
    const earlier: ServiceFeatureDefinition = {
      id: "feature.earlier",
      priority: 100,
      apply: (ctx) =>
        Effect.sync(() => {
          calls.push("earlier");
          ctx.addEnv("FIRST", `${ctx.serviceName}:${ctx.serviceType}:${ctx.base}`);
        }),
    };

    const plan = await Effect.runPromise(
      composeService({
        ...inputFor([]),
        features: [
          { id: later.id, config: { label: "second" }, definition: later },
          { id: earlier.id, definition: earlier },
        ],
      }),
    );

    expect(calls).toEqual(["earlier", "later"]);
    expect(plan.environment).toEqual({ FIRST: "appserver:node:lando", FROM_BASE: "yes", ORDER: "second" });
  });

  test("emits feature env, mounts, and build-step intent", async () => {
    const feature: ServiceFeatureDefinition = {
      id: "feature.plan-intent",
      priority: 100,
      apply: (ctx) =>
        Effect.sync(() => {
          ctx.addEnv("NODE_ENV", "development");
          ctx.addMount({
            type: "bind",
            source: "/host/cache",
            target: PortablePath.make("/cache"),
            readOnly: false,
          });
          ctx.addBuildStep({
            id: "install",
            phase: "build",
            command: ["bun", "install"],
            dependsOn: ["prepare"],
          });
        }),
    };

    const plan = await composeOnce([feature]);

    expect(plan.environment).toEqual({ FROM_BASE: "yes", NODE_ENV: "development" });
    expect(plan.mounts).toEqual([
      {
        origin: "service",
        type: "bind",
        source: "/host/cache",
        target: PortablePath.make("/cache"),
        readOnly: false,
        realization: "passthrough",
      },
    ]);
    expect(plan.mounts.every((mount) => mount.type !== "bind" || mount.realization === "passthrough")).toBe(
      true,
    );
    expect(plan.extensions).toEqual({
      "@lando/core/service-features": {
        featureIds: ["feature.plan-intent"],
        buildSteps: [{ id: "install", phase: "build", command: ["bun", "install"], dependsOn: ["prepare"] }],
      },
    });
  });

  test("emits feature extensions alongside build-step extension intent", async () => {
    const feature: ServiceFeatureDefinition = {
      id: "feature.extension-intent",
      priority: 100,
      apply: (ctx) =>
        Effect.sync(() => {
          ctx.addExtension("lando-service-php", { framework: "drupal" });
          ctx.addBuildStep({
            id: "install-php-extension",
            phase: "build",
            command: ["install-php-extension"],
          });
        }),
    };

    const plan = await composeOnce([feature]);

    expect(plan.extensions["lando-service-php"]).toEqual({ framework: "drupal" });
    expect(plan.extensions["@lando/core/service-features"]).toEqual({
      featureIds: ["feature.extension-intent"],
      buildSteps: [{ id: "install-php-extension", phase: "build", command: ["install-php-extension"] }],
    });
  });

  test("is byte-identical when replayed with identical inputs", async () => {
    const feature: ServiceFeatureDefinition = {
      id: "feature.deterministic",
      priority: 100,
      declareEndpoints: () =>
        Effect.succeed([{ kind: "internal", name: "http", protocol: "http", port: 80 }]),
      apply: (ctx) =>
        Effect.sync(() => {
          ctx.addEnv("B", "2");
          ctx.addEnv("A", "1");
        }),
    };

    const first = JSON.stringify(await composeOnce([feature]));
    const second = JSON.stringify(await composeOnce([feature]));

    expect(first).toBe(second);
  });

  test("fails with the feature's ServiceFeatureError", async () => {
    const feature: ServiceFeatureDefinition = {
      id: "feature.fail",
      priority: 100,
      apply: () =>
        Effect.fail(
          new ServiceFeatureError({
            message: "boom",
            feature: "feature.fail",
            remediation: "Correct the `feature.fail` feature configuration in the Landofile, then re-run.",
          }),
        ),
    };

    const exit = await Effect.runPromiseExit(composeService(inputFor([feature])));

    expect(exit._tag).toBe("Failure");
    if (exit._tag === "Failure") {
      const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
      expect(error._tag).toBe("ServiceFeatureError");
      expect(error.feature).toBe("feature.fail");
    }
  });
});
