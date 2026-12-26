import { expect, test } from "bun:test";
import { type EnvironmentValue, ProviderId, ServiceName } from "@lando/sdk/schema";
import type { AppFeatureDefinition } from "@lando/sdk/services";
import { Cause, Effect, Exit, Option } from "effect";
import { type AppFeatureServiceDraft, composeAppFeatures } from "../../src/services/app-feature.ts";

const makeDraft = (): AppFeatureServiceDraft => ({
  serviceName: "web",
  serviceType: "node",
  base: "lando",
  featureIds: [],
  normalizedConfig: {},
  name: ServiceName.make("web"),
  type: "node",
  provider: ProviderId.make("test"),
  primary: true,
  environment: {},
  mounts: [],
  buildSteps: [],
  storage: [],
  endpoints: [],
  dependsOn: [],
  hostAliases: [],
});

const boundText = (text: string): EnvironmentValue => ({ _tag: "BoundText", parts: [text] });

const environmentFeature = (
  index: number,
  value: EnvironmentValue,
): { readonly id: string; readonly definition: AppFeatureDefinition } => {
  const id = `feature-${index}`;
  return {
    id,
    definition: {
      id,
      priority: index,
      apply: (ctx) => Effect.sync(() => ctx.forEachMutable((service) => service.addEnv("SHARED", value))),
    },
  };
};

for (const [first, second, conflict] of [
  [undefined, undefined, false],
  [null, null, false],
  [undefined, null, true],
  [null, undefined, true],
  [{ a: 1, B: 2, "10": 3, "2": 4 }, { "2": 4, "10": 3, B: 2, a: 1 }, false],
  [["one", "two"], ["two", "one"], true],
] as const) {
  test(`preserves mutation equality for ${JSON.stringify(first)} versus ${JSON.stringify(second)}`, async () => {
    const features = [first, second].map((value, index) => {
      const id = `feature-${index}`;
      const definition: AppFeatureDefinition = {
        id,
        priority: index,
        apply: (ctx) =>
          Effect.sync(() =>
            ctx.forEachMutable((service) => {
              Reflect.apply(service.setCommand, service, [value]);
            }),
          ),
      };
      return { id, definition };
    });
    const exit = await Effect.runPromiseExit(
      composeAppFeatures({ appName: "myapp", appRoot: "/app", services: [makeDraft()], features }),
    );
    expect(Exit.isFailure(exit)).toBe(conflict);
    if (Exit.isFailure(exit)) {
      expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))._tag).toBe("MutationConflict");
    }
  });
}

test("re-applying a structurally equal environment descriptor is not a conflict", async () => {
  // Given two features writing equal but distinct descriptor objects to one environment name
  const features = [0, 1].map((index) => environmentFeature(index, boundText("value")));
  // When
  const exit = await Effect.runPromiseExit(
    composeAppFeatures({ appName: "myapp", appRoot: "/app", services: [makeDraft()], features }),
  );
  // Then
  expect(Exit.isSuccess(exit)).toBe(true);
});

test("divergent environment descriptors are a conflict", async () => {
  // Given two features writing different descriptor objects to one environment name
  const features = [environmentFeature(0, boundText("one")), environmentFeature(1, boundText("two"))];
  // When
  const exit = await Effect.runPromiseExit(
    composeAppFeatures({ appName: "myapp", appRoot: "/app", services: [makeDraft()], features }),
  );
  // Then
  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isFailure(exit)) {
    expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))._tag).toBe("MutationConflict");
  }
});
