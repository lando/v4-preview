import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { ProviderId } from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { TestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect } from "effect";
import { destroyApp } from "../../src/operations/destroy.ts";
import { readAppDataIdentity, recordAppDataIdentity } from "../../src/planner/data-identity.ts";
import { EngineRecords } from "../../src/providers/engine-records.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { identity, identityPlan, identityTarget, root } from "./data-identity-support.ts";
import { makeHarness } from "./start-progress-topology-support.ts";

test.each(["scoped", "observe", "select", "available", "status", "volumes", "list"] as const)(
  "completed destroy retains its data identity when cleanup evidence is %s",
  async (failureAt) => {
    const plan = identityPlan("current", "original");
    const store = makeTestStateStore();
    let destroyed = false;
    let observations = 0;
    const harness = makeHarness({
      plannedApp: plan,
      stateStore: store,
      appliedPlans: [plan],
      onDestroy: () => {
        destroyed = true;
      },
      providerOverrides: { getStatus: Effect.succeed({ state: "running" as const }) },
    });
    const failure = new ProviderUnavailableError({
      providerId: "docker",
      operation: "observation",
      message: "Unrelated provider is unavailable",
      remediation: "Restore its connection.",
    });
    try {
      await Effect.runPromise(recordAppDataIdentity(identity, "original").pipe(Effect.provide(store.layer)));
      const registry = harness.runtimeProviderRegistry;
      const docker = ProviderId.make("docker");
      const result = await Effect.runPromise(
        destroyApp(
          { volumes: true, ...(failureAt === "scoped" ? { providerId: plan.provider } : {}) },
          identityTarget(plan),
        ).pipe(
          Effect.provideService(
            RuntimeProviderRegistry,
            makeTestRuntimeProviderRegistry({
              base: registry,
              list: failureAt === "list" ? Effect.fail(failure) : Effect.succeed([plan.provider, docker]),
              select: (target) =>
                target !== docker
                  ? registry.select(target)
                  : failureAt === "select"
                    ? Effect.fail(failure)
                    : Effect.succeed({
                        ...TestRuntimeProvider,
                        id: docker,
                        isAvailable: failureAt === "available" ? Effect.fail(failure) : Effect.succeed(true),
                        getStatus:
                          failureAt === "status"
                            ? Effect.fail(failure)
                            : Effect.succeed({ state: "running" as const }),
                        listVolumes: () =>
                          failureAt === "volumes" ? Effect.fail(failure) : Effect.succeed([]),
                      }),
              ...(failureAt === "scoped" || failureAt === "observe"
                ? {
                    observeRuntime: Effect.sync(() => {
                      observations++;
                    }).pipe(Effect.andThen(Effect.fail(failure))),
                  }
                : {}),
            }),
          ),
          Effect.provide(harness.layer),
        ),
      );
      expect(result).toMatchObject({
        outcome: "destroyed",
        servicesDestroyed: ["web"],
        dataVolumesRemoved: false,
        cacheVolumesRemoved: false,
      });
      expect(destroyed).toBe(true);
      expect(
        await Effect.runPromise(readAppDataIdentity(identity).pipe(Effect.provide(store.layer))),
      ).toEqual({ name: "original", appRoot: root });
      if (failureAt === "scoped") expect(observations).toBe(0);
    } finally {
      rmSync(harness.userDataRoot, { recursive: true, force: true });
    }
  },
);

test("an unreadable engine classification keeps the data identity", async () => {
  const plan = identityPlan("current", "original");
  const store = makeTestStateStore();
  const harness = makeHarness({
    plannedApp: plan,
    stateStore: store,
    appliedPlans: [plan],
    onDestroy: () => undefined,
    providerOverrides: { getStatus: Effect.succeed({ state: "running" as const }) },
  });
  try {
    await Effect.runPromise(recordAppDataIdentity(identity, "original").pipe(Effect.provide(store.layer)));
    const providerId = plan.provider;
    const result = await Effect.runPromise(
      destroyApp({ volumes: true }, identityTarget(plan)).pipe(
        Effect.provideService(
          RuntimeProviderRegistry,
          makeTestRuntimeProviderRegistry({
            base: harness.runtimeProviderRegistry,
            observeRuntime: Effect.succeed([
              {
                providerId,
                runtimeObservation: { state: "running" },
                appliedPlans: [],
                services: [],
                volumes: [],
              },
            ]),
          }),
        ),
        Effect.provideService(EngineRecords, {
          groups: () => Effect.succeed(undefined),
          forget: () => Effect.succeed([]),
          // The classifier cannot read the engine records, so absence is unproven.
          observe: Effect.fail(
            new ProviderUnavailableError({
              providerId,
              operation: "resource-ownership",
              message: "Ownership inventory could not be read.",
              remediation: "Repair the inventory and retry.",
            }),
          ),
        }),
        Effect.provide(harness.layer),
      ),
    );
    expect(result.outcome).toBe("destroyed");
    expect(await Effect.runPromise(readAppDataIdentity(identity).pipe(Effect.provide(store.layer)))).toEqual({
      name: "original",
      appRoot: root,
    });
  } finally {
    rmSync(harness.userDataRoot, { recursive: true, force: true });
  }
});
