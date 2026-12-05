import { describe, expect, test } from "bun:test";
import { AppPlanner, RuntimeProvider, RuntimeProviderRegistry, makeLandoRuntime } from "@lando/core";
import { type LandofileShape, ProviderId, ServiceName } from "@lando/core/schema";
import { TestRuntimeProvider } from "@lando/core/testing";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import { withEnvVar } from "../_support/temp-cwd.ts";
import { literalLandofile } from "../_support/value-contracts.ts";

describe("library makeLandoRuntime app bootstrap", () => {
  test("runs a simple app operation with TestRuntimeProvider", () =>
    withEnvVar("LANDO_PROVIDER", TestRuntimeProvider.id, async () => {
      const service = ServiceName.make("web");
      const landofile: LandofileShape = {
        name: "embedded-app",
        runtime: 4,
        provider: ProviderId.make(TestRuntimeProvider.id),
        services: {
          [service]: { image: "node:lts", home: false },
        },
      };

      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const planner = yield* AppPlanner;
          const plan = yield* planner.plan(
            literalLandofile(landofile, process.cwd()),
            TestRuntimeProvider.capabilities,
          );
          const registry = yield* RuntimeProviderRegistry;
          const provider = yield* registry.select(plan);
          const apply = yield* provider.apply(plan, { reconcile: false });
          const exec = yield* provider.exec({ app: plan.id, service, plan }, { command: ["echo", "ok"] });

          return {
            apply,
            exec,
            stores: plan.stores.map((store) => store.name),
            planProvider: String(plan.provider),
            providerId: provider.id,
          };
        }).pipe(
          Effect.provide(
            makeLandoRuntime({
              bootstrap: "app",
              plugins: {
                policy: "bundled-only",
                layers: [
                  Layer.succeed(RuntimeProvider, RuntimeProvider.of(TestRuntimeProvider)),
                  Layer.succeed(
                    RuntimeProviderRegistry,
                    makeTestRuntimeProviderRegistry({
                      list: Effect.succeed([ProviderId.make(TestRuntimeProvider.id)]),
                    }),
                  ),
                ],
              },
            }),
          ),
          Effect.scoped,
        ),
      );

      expect(result.providerId).toBe(TestRuntimeProvider.id);
      expect(result.planProvider).toBe(TestRuntimeProvider.id);
      expect(result.apply.changed).toBe(true);
      expect(result.apply.createdVolumes?.map((fact) => fact.nativeName)).toEqual(result.stores);
      expect(result.exec).toEqual({ exitCode: 0, stdout: "echo ok\n", stderr: "" });
    }));
});
