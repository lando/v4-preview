import { expect, test } from "bun:test";
import { type AppPlan, DEBUGGER_HOST_ALIAS, GlobalConfig, HOST_GATEWAY_TARGET } from "@lando/sdk/schema";
import { ConfigService, EnvironmentValueResolver, StateStore } from "@lando/sdk/services";
import { TestRouterService, makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Layer, Schema } from "effect";
import { prepareServiceCertificates } from "../../src/lifecycle/service-certificates.ts";
import { selectPreparedProvider } from "../../src/providers/prepared.ts";
import { applyScratchStartup } from "../../src/scratch-app/startup.ts";
import { makeHarness, plan, web } from "./start-progress-topology-support.ts";

const desired: AppPlan = makeAppPlanFixture({
  ...plan,
  services: {
    [web.name]: makeServicePlanFixture({
      ...web,
      hostAliases: [{ hostname: DEBUGGER_HOST_ALIAS, ip: HOST_GATEWAY_TARGET }],
    }),
  },
  primaryService: plan.primaryService,
});
const debuggerAlias = (value: AppPlan) => value.services[web.name]?.hostAliases[0]?.ip;
const config = Schema.decodeUnknownSync(GlobalConfig)({ debugger: { host: "192.0.2.40" } });
const configLayer = Layer.succeed(
  ConfigService,
  ConfigService.of({
    load: Effect.succeed(config),
    get: (key) => Effect.succeed(config[key]),
  }),
);

test("scratch startup applies the resolved debugger address without rewriting its input", async () => {
  // Given
  const applied: AppPlan[] = [];
  const harness = makeHarness({
    plannedApp: desired,
    onApply: (value) => {
      applied.push(value);
    },
  });
  // When
  await Effect.runPromise(
    Effect.gen(function* () {
      const provider = yield* selectPreparedProvider(desired);
      const environmentResolver = yield* EnvironmentValueResolver;
      const stateStore = yield* StateStore;
      const { plan, certificates } = yield* prepareServiceCertificates(desired);
      yield* applyScratchStartup(
        { id: "debugger-scratch", plan, certificates },
        { provider, environmentResolver, stateStore, router: TestRouterService },
      );
    }).pipe(Effect.provide(Layer.merge(harness.layer, configLayer))),
  );
  // Then
  expect(applied.map(debuggerAlias)).toEqual(["192.0.2.40"]);
  expect(debuggerAlias(desired)).toBe(HOST_GATEWAY_TARGET);
});
