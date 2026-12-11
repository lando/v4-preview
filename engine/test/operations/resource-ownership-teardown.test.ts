import { expect, test } from "bun:test";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AppId,
  type AppPlanBase,
  ProviderId,
  ServiceName,
  appIdentityKey,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import type { ServiceRuntimeInfo } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { Effect } from "effect";
import { withResolvedCwd } from "../../src/landofile/app-resolution.ts";
import { destroyApp, destroyAppForTarget } from "../../src/operations/destroy.ts";
import { haltAppRuntime, stopApp, stopAppForTarget } from "../../src/operations/stop.ts";
import { resolveTeardownEvidence } from "../../src/providers/applied-state-resolution.ts";
import { makeHarness, plan } from "./start-progress-topology-support.ts";

test("whole-app internal stop never prepares ownership cleanup", async () => {
  // Given
  let stopped = false;
  const harness = makeHarness({
    resolveAppliedPlan: () => Effect.succeed(plan),
    resolveTeardownEvidence: () => Effect.die("internal stop must not resolve teardown evidence"),
    onDestroy: () => {
      stopped = true;
    },
  });
  // When
  const { result } = await Effect.runPromise(
    withResolvedCwd(plan.root, haltAppRuntime()).pipe(Effect.provide(harness.layer)),
  );
  // Then
  expect(result.outcome).toBe("stopped");
  expect(stopped).toBe(true);
});

test("selected internal stop preserves the non-teardown orphan refusal", async () => {
  // Given
  let removals = 0;
  const refusal = new ProviderUnavailableError({
    providerId: "lando",
    operation: "resolveAppliedPlan",
    message: "Orphaned resources have no applied state.",
    remediation: "Install or start the `lando` provider and confirm it can perform `resolveAppliedPlan`.",
  });
  const provider = {
    ...TestRuntimeProvider,
    id: "lando",
    bringDownObserved: (observed: ServiceRuntimeInfo) =>
      Effect.sync(() => {
        removals += 1;
        return { service: observed.service, action: "removed" as const };
      }),
  };
  const harness = makeHarness({
    selectProvider: () => Effect.succeed(provider),
    resolveAppliedPlan: () => Effect.fail(refusal),
    resolveTeardownEvidence: () =>
      Effect.succeed({
        kind: "orphans",
        groups: [{ providerId: plan.provider, appId: plan.id, services: [], volumes: [] }],
      }),
  });
  // When
  const exit = await Effect.runPromiseExit(
    haltAppRuntime({
      plan,
      root: plan.root,
      app: { kind: "user", id: plan.id, root: plan.root },
      landofile: literalTestLandofile({ name: plan.name, services: {} }),
    }).pipe(Effect.provide(harness.layer)),
  );
  // Then
  expect(exit._tag).toBe("Failure");
  expect(removals).toBe(0);
});

test("stop never touches the ownership inventory", async () => {
  // Given an applied app on provider A and an inventory record for a failed app on provider B
  const applied = appliedPlanRecord({
    ...plan,
    identity: { appRoot: plan.root, ownerKey: appIdentityKey("owner", plan.root) },
  });
  const calls: string[] = [];
  const a = {
    ...TestRuntimeProvider,
    id: "lando",
    appliedPlans: Effect.succeed([applied]),
    isAvailable: Effect.succeed(true),
    bringDown: () =>
      Effect.sync(() => {
        calls.push("a");
        return {
          kind: "stopped" as const,
          containers: [
            { service: ServiceName.make("web"), containerId: "web-1", action: "stopped" as const },
          ],
        };
      }),
  };
  const b = {
    ...TestRuntimeProvider,
    id: "docker",
    appliedPlans: Effect.succeed([]),
    isAvailable: Effect.succeed(true),
    resourceOwnership: () =>
      Effect.succeed({
        appRoot: plan.root,
        ownerKey: appIdentityKey("owner", plan.root),
        providerId: ProviderId.make("docker"),
        appIds: [AppId.make("failed-b")],
      }),
    canCleanupOwnedResources: Effect.succeed(true),
    cleanupOwnedResources: () => Effect.die("stop must not clean up the ownership inventory"),
  };
  const harness = makeHarness({
    plannedApp: { ...applied, events: {} },
    providerOverrides: a,
    selectProvider: (target: AppPlanBase | ProviderId | undefined) =>
      Effect.succeed((typeof target === "string" ? target : target?.provider) === "docker" ? b : a),
    resolveAppliedPlan: () => Effect.succeed(applied),
    resolveTeardownEvidence: (root) => resolveTeardownEvidence(root, [a, b]),
  });
  // When
  const result = await Effect.runPromise(
    withResolvedCwd(plan.root, stopApp()).pipe(Effect.provide(harness.layer)),
  );
  // Then only the applied app's containers were stopped
  expect(calls).toEqual(["a"]);
  expect(result).toMatchObject({ outcome: "stopped", servicesStopped: ["web"] });
});

test("stop at a root with only ownership records reports unchanged without cleanup", async () => {
  // Given
  const hints = {
    appRoot: plan.root,
    ownerKey: appIdentityKey("owner", plan.root),
    providerId: plan.provider,
    appIds: [plan.id],
  };
  const provider = {
    ...TestRuntimeProvider,
    id: "lando",
    isAvailable: Effect.succeed(true),
    cleanupOwnedResources: () => Effect.die("stop must not clean up the ownership inventory"),
  };
  const harness = makeHarness({
    selectProvider: () => Effect.succeed(provider),
    appliedPlans: [],
    resolveAppliedPlan: () => Effect.succeed(undefined),
    resolveTeardownEvidence: () => Effect.succeed({ kind: "owned", ownership: [hints] }),
  });
  const target = {
    plan,
    root: plan.root,
    app: { kind: "user" as const, id: plan.id, root: plan.root },
    landofile: literalTestLandofile({ name: plan.name, services: {} }),
  };
  // When
  const result = await Effect.runPromise(stopAppForTarget({}, target).pipe(Effect.provide(harness.layer)));
  // Then
  expect(result).toMatchObject({ outcome: "unchanged", servicesStopped: [] });
});

for (const operation of ["destroy"] as const) {
  test(`${operation} refuses hints from a host-supported but stopped provider`, async () => {
    // Given
    let mutations = 0;
    const hints = {
      appRoot: plan.root,
      ownerKey: appIdentityKey("owner", plan.root),
      providerId: plan.provider,
      appIds: [plan.id],
    };
    const provider = {
      ...TestRuntimeProvider,
      id: "lando",
      isAvailable: Effect.succeed(true),
      getStatus: Effect.fail(
        new ProviderUnavailableError({
          providerId: "test",
          operation: "getStatus",
          message: "offline",
          remediation: "Restore runtime access.",
        }),
      ),
      cleanupOwnedResources: () =>
        Effect.sync(() => {
          mutations += 1;
          return { servicesRemoved: [], networksRemoved: 0, volumesRemoved: { data: 0, cache: 0 } };
        }),
    };
    const harness = makeHarness({
      selectProvider: () => Effect.succeed(provider),
      resolveTeardownEvidence: () => Effect.succeed({ kind: "owned", ownership: [hints] }),
    });
    // When
    const exit = await Effect.runPromiseExit(
      withResolvedCwd(plan.root, destroyApp().pipe(Effect.asVoid)).pipe(Effect.provide(harness.layer)),
    );
    // Then
    expect(exit._tag).toBe("Failure");
    expect(mutations).toBe(0);
  });
  test(`explicit-target ${operation} uses cleanup hints without non-teardown applied-state resolution`, async () => {
    // Given
    const hints = {
      appRoot: plan.root,
      ownerKey: appIdentityKey("owner", plan.root),
      providerId: plan.provider,
      appIds: [plan.id],
    };
    let cleaned = false;
    const provider = {
      ...TestRuntimeProvider,
      id: "lando",
      isAvailable: Effect.succeed(true),
      cleanupOwnedResources: () =>
        Effect.sync(() => {
          cleaned = true;
          return { servicesRemoved: [], networksRemoved: 1, volumesRemoved: { data: 0, cache: 0 } };
        }),
    };
    const harness = makeHarness({
      selectProvider: () => Effect.succeed(provider),
      appliedPlans: [],
      resolveAppliedPlan: () => Effect.die("Non-teardown resolution must not be used for cleanup hints"),
      resolveTeardownEvidence: () => Effect.succeed({ kind: "owned", ownership: [hints] }),
    });
    const target = {
      plan,
      root: plan.root,
      app: { kind: "user" as const, id: plan.id, root: plan.root },
      landofile: literalTestLandofile({ name: plan.name, services: {} }),
    };
    // When
    const outcome = await Effect.runPromise(
      destroyAppForTarget({}, target).pipe(
        Effect.map((result) => result.outcome),
        Effect.provide(harness.layer),
      ),
    );
    // Then
    expect(cleaned).toBe(true);
    expect(outcome).toBe("destroyed");
  });
  test(`${operation} cleans failed provider B alongside applied provider A`, async () => {
    // Given
    const applied = appliedPlanRecord({
      ...plan,
      identity: { appRoot: plan.root, ownerKey: appIdentityKey("owner", plan.root) },
    });
    const calls: string[] = [];
    const a = {
      ...TestRuntimeProvider,
      id: "lando",
      appliedPlans: Effect.succeed([applied]),
      isAvailable: Effect.succeed(true),
      bringDown: () =>
        Effect.sync(() => {
          calls.push("a");
          return { kind: "removed" as const, containers: [], volumesRemoved: { data: 0, cache: 0 } };
        }),
    };
    const b = {
      ...TestRuntimeProvider,
      id: "docker",
      appliedPlans: Effect.succeed([]),
      isAvailable: Effect.succeed(true),
      resourceOwnership: () =>
        Effect.succeed({
          appRoot: plan.root,
          ownerKey: appIdentityKey("owner", plan.root),
          providerId: ProviderId.make("docker"),
          appIds: [AppId.make("failed-b")],
        }),
      canCleanupOwnedResources: Effect.succeed(true),
      cleanupOwnedResources: () =>
        Effect.sync(() => {
          calls.push("b");
          return { servicesRemoved: [], networksRemoved: 1, volumesRemoved: { data: 0, cache: 0 } };
        }),
    };
    const harness = makeHarness({
      plannedApp: { ...applied, events: {} },
      providerOverrides: a,
      selectProvider: (target: AppPlanBase | ProviderId | undefined) =>
        Effect.succeed((typeof target === "string" ? target : target?.provider) === "docker" ? b : a),
      resolveAppliedPlan: () => Effect.succeed(applied),
      resolveTeardownEvidence: (root) => resolveTeardownEvidence(root, [a, b]),
    });
    // When
    const outcome = await Effect.runPromise(
      withResolvedCwd(plan.root, destroyApp().pipe(Effect.map((result) => result.outcome))).pipe(
        Effect.provide(harness.layer),
      ),
    );
    // Then
    expect(calls).toEqual(["a", "b"]);
    expect(outcome).toBe("destroyed");
  });

  test(`${operation} reports unchanged when every ownership hint is already absent`, async () => {
    // Given
    let retired = false;
    const hints = {
      appRoot: plan.root,
      ownerKey: appIdentityKey("owner", plan.root),
      providerId: plan.provider,
      appIds: [plan.id],
    };
    const provider = {
      ...TestRuntimeProvider,
      isAvailable: Effect.succeed(true),
      cleanupOwnedResources: () =>
        Effect.sync(() => {
          retired = true;
          return { servicesRemoved: [], networksRemoved: 0, volumesRemoved: { data: 0, cache: 0 } };
        }),
    };
    const harness = makeHarness({
      selectProvider: () => Effect.succeed(provider),
      resolveTeardownEvidence: () => Effect.succeed({ kind: "owned", ownership: [hints] }),
    });
    // When
    const outcome = await Effect.runPromise(
      withResolvedCwd(plan.root, destroyApp().pipe(Effect.map((result) => result.outcome))).pipe(
        Effect.provide(harness.layer),
      ),
    );
    // Then
    expect(retired).toBe(true);
    expect(outcome).toBe("unchanged");
  });
}

import { literalTestLandofile } from "../compiled-landofile.ts";
