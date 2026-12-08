import { expect, test } from "bun:test";
import { makeLandoPaths } from "@lando/paths";
import { CapabilityError, NotImplementedError, ProviderUnavailableError } from "@lando/sdk/errors";
import { CurrentExecutableAppPlan, type ProviderCapabilities, ProviderId } from "@lando/sdk/schema";
import {
  AppPlanner,
  LandofileService,
  PathsService,
  PluginRegistry,
  RuntimeProviderRegistry,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeTestRuntimeProvider,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { Effect, Layer, Result } from "effect";
import { planDesiredApp, resolveDesiredAppTarget } from "../../src/landofile/app-resolution.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";
import { plan as observedPlan } from "../subsystems/gpg-agent/fixture.ts";

const plan = CurrentExecutableAppPlan.make({ ...observedPlan, valueModel: 1 });
const landofile = literalTestLandofile({ name: "desired", services: {} });
const failure = new NotImplementedError({
  message: "planning failed",
  commandId: "test",
  remediation: "test",
});
const registry = Layer.succeed(
  RuntimeProviderRegistry,
  makeTestRuntimeProviderRegistry({
    list: Effect.succeed([plan.provider]),
    select: () => Effect.die("Provider selection is not part of planning"),
  }),
);

test("resolves a user target when the desired Landofile is planned", async () => {
  // Given
  const calls: string[] = [];
  const layer = Layer.mergeAll(
    Layer.succeed(LandofileService, {
      discover: Effect.sync(() => {
        calls.push("load");
        return landofile;
      }),
    }),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        list: Effect.succeed([plan.provider]),
        capabilities: Effect.sync(() => {
          calls.push("capabilities");
          return TestRuntimeProvider.capabilities;
        }),
        select: () => Effect.die("Unexpected selection"),
      }),
    ),
    Layer.succeed(AppPlanner, {
      plan: (input, capabilities) =>
        Effect.sync(() => {
          expect(input).toBe(landofile);
          expect(capabilities).toBe(TestRuntimeProvider.capabilities);
          calls.push("plan");
          return plan;
        }),
    }),
  );
  // When
  const target = await Effect.runPromise(resolveDesiredAppTarget.pipe(Effect.provide(layer)));
  // Then
  expect(target).toEqual({
    plan,
    root: plan.root,
    app: { kind: "user", id: plan.id, root: plan.root },
    landofile,
  });
  expect(calls).toEqual(["load", "capabilities", "plan"]);
});

test("preserves the planner failure when desired planning fails", async () => {
  // Given
  const layer = Layer.mergeAll(
    registry,
    Layer.succeed(LandofileService, { discover: Effect.succeed(landofile) }),
    Layer.succeed(AppPlanner, { plan: () => Effect.fail(failure) }),
  );
  // When
  const result = await Effect.runPromise(resolveDesiredAppTarget.pipe(Effect.provide(layer), Effect.result));
  // Then
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) expect(result.failure).toBe(failure);
});

test("returns only the plan and Landofile when planning without a target", async () => {
  // Given
  const layer = Layer.mergeAll(
    registry,
    Layer.succeed(LandofileService, { discover: Effect.succeed(landofile) }),
    Layer.succeed(AppPlanner, { plan: () => Effect.succeed(plan) }),
  );
  // When
  const result = await Effect.runPromise(planDesiredApp.pipe(Effect.provide(layer)));
  // Then
  expect(result).toEqual({ plan, landofile });
});

const namedProvider = ProviderId.make("app-engine");
const declared: ProviderCapabilities = { ...TestRuntimeProvider.capabilities, architectureEmulation: false };

interface ProviderScenario {
  /** Whether `app-engine` answers when selected; the host default never does. */
  readonly named: "reachable" | "unreachable";
  /** `app-engine`'s offline declaration for this host, if it publishes one. */
  readonly declaration?: ProviderCapabilities;
  /** The planner refuses the declaration with this capability error. */
  readonly declaredRefusal?: boolean;
}

/** Plans with a registry whose host default provider is down. */
const planWith = async (document: Parameters<typeof literalTestLandofile>[0], scenario: ProviderScenario) => {
  const named: ProviderCapabilities = { ...TestRuntimeProvider.capabilities, architectureEmulation: true };
  const hostDown = new ProviderUnavailableError({
    providerId: "host-default",
    operation: "select",
    message: "The host default provider is not running.",
    remediation: "Start it.",
  });
  const namedDown = new ProviderUnavailableError({
    providerId: namedProvider,
    operation: "capabilities",
    message: "app-engine is not running.",
    remediation: "Start app-engine.",
  });
  const refusal = new CapabilityError({
    message: "app-engine does not declare architecture emulation.",
    capability: "architectureEmulation",
    providerId: namedProvider,
    remediation: "Start app-engine and rerun.",
  });
  const asked: Array<ProviderId | "host"> = [];
  const declarationsAsked: Array<{ readonly id: ProviderId; readonly platform: string }> = [];
  let planned: ProviderCapabilities | undefined;
  const paths = makeLandoPaths();
  const layer = Layer.mergeAll(
    Layer.succeed(LandofileService, { discover: Effect.succeed(literalTestLandofile(document)) }),
    Layer.succeed(PathsService, paths),
    Layer.succeed(
      PluginRegistry,
      PluginRegistry.of({
        list: Effect.succeed([]),
        declaredProviderCapabilities: (id, platform) => {
          declarationsAsked.push({ id, platform });
          return id === namedProvider ? scenario.declaration : undefined;
        },
        load: () => Effect.die("plugin load must not run"),
        loadServiceType: () => Effect.die("service type load must not run"),
        loadServiceFeature: () => Effect.die("service feature load must not run"),
        loadAppFeature: () => Effect.die("app feature load must not run"),
      }),
    ),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        list: Effect.succeed([namedProvider]),
        capabilities: Effect.suspend(() => {
          asked.push("host");
          return Effect.fail(hostDown);
        }),
        select: (target) => {
          const id = typeof target === "string" ? target : target?.provider;
          asked.push(id ?? "host");
          if (id !== namedProvider) return Effect.fail(hostDown);
          return scenario.named === "reachable"
            ? Effect.succeed({ ...makeTestRuntimeProvider(), id: namedProvider, capabilities: named })
            : Effect.fail(namedDown);
        },
      }),
    ),
    Layer.succeed(AppPlanner, {
      plan: (_input, capabilities) =>
        Effect.suspend(() => {
          planned = capabilities;
          return scenario.declaredRefusal === true && capabilities === scenario.declaration
            ? Effect.fail(refusal)
            : Effect.succeed(plan);
        }),
    }),
  );
  const result = await Effect.runPromise(planDesiredApp.pipe(Effect.provide(layer), Effect.result));
  return { result, asked, declarationsAsked, planned, named, hostDown, namedDown, platform: paths.platform };
};

const namedDocument = { name: "desired", provider: namedProvider, services: {} };

test("plans an app that names its provider without contacting the host default", async () => {
  // Given a Landofile that names app-engine while the host default provider is down
  // When
  const run = await planWith(namedDocument, { named: "reachable", declaration: declared });
  // Then the live answer wins and no declaration is read
  expect(Result.isSuccess(run.result)).toBe(true);
  expect(run.asked).toEqual([namedProvider]);
  expect(run.declarationsAsked).toEqual([]);
  expect(run.planned).toBe(run.named);
});

test("plans an app that names no provider with the host default", async () => {
  // Given a Landofile without provider while the host default provider is down
  // When
  const run = await planWith(
    { name: "desired", services: {} },
    { named: "reachable", declaration: declared },
  );
  // Then the host default is the one asked, and its failure is reported
  expect(run.asked).toEqual(["host"]);
  if (!Result.isFailure(run.result)) throw new Error("expected the host default's failure");
  expect(run.result.failure).toBe(run.hostDown);
});

test("plans from the named provider's declaration for this host when it cannot be reached", async () => {
  // Given app-engine is unreachable and declares capabilities offline
  // When
  const run = await planWith(namedDocument, { named: "unreachable", declaration: declared });
  // Then planning uses that declaration, read for this host's platform
  expect(Result.isSuccess(run.result)).toBe(true);
  expect(run.planned).toBe(declared);
  expect(run.declarationsAsked).toEqual([{ id: namedProvider, platform: run.platform }]);
  expect(run.asked).toEqual([namedProvider]);
});

test.each([
  ["refuses a capability", { named: "unreachable", declaration: declared, declaredRefusal: true }],
  ["publishes no declaration", { named: "unreachable" }],
] as const)(
  "reports the named provider's unavailability when its declaration %s",
  async (_case, scenario) => {
    // Given app-engine is unreachable
    // When
    const run = await planWith(namedDocument, scenario);
    // Then the unavailability, not a declared refusal, is the failure
    if (!Result.isFailure(run.result)) throw new Error("expected the named provider's unavailability");
    expect(run.result.failure).toBe(run.namedDown);
  },
);
