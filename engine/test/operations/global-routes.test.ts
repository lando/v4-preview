import { describe, expect, test } from "bun:test";
import {
  GlobalAppError,
  ProviderUnavailableError,
  ProxyApplyError,
  ProxyError,
  ProxySetupError,
} from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type AppRouteOwner,
  ProviderId,
  ServiceName,
} from "@lando/sdk/schema";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture, makeTestRouterService } from "@lando/sdk/test";
import { DateTime, Effect } from "effect";

import { withGlobalActivationScope, withGlobalPolicyChange } from "../../src/global-app/activation-scope.ts";
import {
  GlobalRoutePublicationRecorder,
  publishGlobalRoutes as publishGlobalRoutesEffect,
} from "../../src/global-app/routing.ts";
import { routeOwnerFromPlan } from "../../src/lifecycle/route-owner.ts";
import { makeUnavailableRouter, noRouterInstalled } from "../../src/subsystems/proxy/api.ts";

const publishGlobalRoutes = (...args: Parameters<typeof publishGlobalRoutesEffect>) =>
  withGlobalActivationScope(publishGlobalRoutesEffect(...args));

const mail = ServiceName.make("mailpit");
const plan: AppPlan = makeAppPlanFixture({
  id: AppId.make("global"),
  name: "global",
  slug: "global",
  root: AbsolutePath.make("/tmp/lando-global"),
  provider: ProviderId.make("lando"),
  services: {},
  routes: [
    {
      hostname: "mailpit.custom.test",
      priority: 2,
      scheme: "https",
      service: mail,
      endpoint: 8025,
      backend: { service: mail, protocol: "http", port: 8025 },
    },
  ],
  metadata: {
    resolvedAt: DateTime.makeUnsafe("2026-09-22T00:00:00Z"),
    source: "global-routes.test",
    runtime: 4,
  },
});

const makeRouter = () => ({
  ...makeTestRouterService(),
  prepare: () => Effect.die("Global publication must not prepare the router"),
});
/** For outcomes that publish nothing. */
const makeIdleRouter = () => ({
  ...makeRouter(),
  setup: () => Effect.die("Only a nonempty publication may set up the router"),
});

const sibling = ServiceName.make("sibling");
const siblingPlan: AppPlan = makeAppPlanFixture({
  ...plan,
  services: {
    [sibling]: makeServicePlanFixture({
      name: sibling,
      type: "compose",
      provider: plan.provider,
      artifact: { kind: "ref", ref: "alpine" },
      metadata: plan.metadata,
    }),
  },
  routes: [
    ...plan.routes,
    {
      hostname: "sibling.lndo.site",
      priority: 2,
      scheme: "https",
      service: sibling,
      endpoint: 8080,
      backend: { service: sibling, protocol: "http", port: 8080 },
    },
  ],
  primaryService: plan.primaryService,
});
const observation = {
  app: plan.id,
  appRoot: plan.root,
  providerId: plan.provider,
  service: sibling,
  containerId: "sibling-container",
  labels: { "dev.lando.app": plan.id, "dev.lando.app-root": plan.root, "dev.lando.service": sibling },
  status: "running" as const,
  publications: { status: "unknown" as const },
};

describe("global route publication", () => {
  test("route-free plans withdraw the definition without applying or listing", async () => {
    // Given a route-free app whose earlier definition may still be published.
    const removed: ReturnType<typeof routeOwnerFromPlan>[] = [];
    const router = {
      ...makeIdleRouter(),
      applyRoutes: () => Effect.die("Route-free publication must not apply"),
      removeRoutes: (owner: AppRouteOwner) =>
        Effect.sync(() => {
          removed.push(owner);
        }),
    };
    const provider = { list: () => Effect.die("Route-free publication must not list") };
    // When publication runs without declared routes.
    const outcome = await Effect.runPromise(
      publishGlobalRoutes(
        router,
        provider,
        { ...plan, routes: [] },
        { started: new Set(), failed: new Set() },
      ),
    );
    // Then withdrawal is confirmed for the owner.
    expect(removed).toEqual([routeOwnerFromPlan(plan)]);
    expect(outcome).toEqual({ kind: "withdrawn" });
  });

  for (const current of [siblingPlan, { ...plan, routes: [] }, { ...plan, router: { enabled: false } }]) {
    for (const failed of [[mail], [mail, sibling]]) {
      test(`failure preserves published routes (${current.routes.length} routes, router ${current.router?.enabled ?? true}, ${failed.length} failures)`, async () => {
        // Given published routes different from the current plan, with partial or total group failure.
        const router = makeRouter();
        await Effect.runPromise(router.applyRoutes(plan.routes, routeOwnerFromPlan(plan)));
        // When publication follows the failed startup, no router mutation or observation is allowed.
        const outcome = await Effect.runPromise(
          publishGlobalRoutes(
            {
              ...router,
              setup: () => Effect.die("Must not set up the router"),
              applyRoutes: () => Effect.die("Must not overwrite"),
              removeRoutes: () => Effect.die("Must not withdraw"),
            },
            { list: () => Effect.die("Must not list") },
            current,
            { started: new Set([sibling].filter((name) => !failed.includes(name))), failed: new Set(failed) },
          ),
        );
        // Then the published definition survives unchanged and no route proof is returned.
        expect(router.routesByOwner.get(routeOwnerFromPlan(plan).ownerKey)).toEqual(plan.routes);
        expect(outcome).toBeUndefined();
      });
    }
  }

  test("successful retry replaces the definition retained after group failure", async () => {
    // Given a published definition and a failed attempt to replace it.
    const router = makeRouter();
    const provider = { list: () => Effect.die("All groups selected; must not list") };
    await Effect.runPromise(router.applyRoutes(plan.routes, routeOwnerFromPlan(plan)));
    await Effect.runPromise(
      publishGlobalRoutes(router, provider, siblingPlan, {
        started: new Set([sibling]),
        failed: new Set([mail]),
      }),
    );
    expect(router.routesByOwner.get(routeOwnerFromPlan(plan).ownerKey)).toEqual(plan.routes);
    // When every group succeeds on retry.
    const outcome = await Effect.runPromise(
      publishGlobalRoutes(router, provider, siblingPlan, {
        started: new Set([mail, sibling]),
        failed: new Set(),
      }),
    );
    // Then the current routes replace the retained definition.
    expect(router.routesByOwner.get(routeOwnerFromPlan(plan).ownerKey)).toEqual(siblingPlan.routes);
    expect(outcome).toEqual({ kind: "replaced", routes: siblingPlan.routes });
  });

  test("bare start publishes all routes without listing services", async () => {
    // Given every routed service started successfully.
    const router = makeRouter();
    const provider = { list: () => Effect.die("Bare start must not list") } satisfies Pick<
      RuntimeProviderShape,
      "list"
    >;
    // When the global route file is published.
    const outcome = await Effect.runPromise(
      publishGlobalRoutes(router, provider, siblingPlan, {
        started: new Set([mail, sibling]),
        failed: new Set(),
      }),
    );
    // Then the whole declared route set is published.
    expect(router.routesByOwner.get(routeOwnerFromPlan(plan).ownerKey)).toEqual(siblingPlan.routes);
    expect(outcome).toEqual({ kind: "replaced", routes: siblingPlan.routes });
  });

  for (const status of ["exited", "missing", "running", "paused", "restarting"] as const) {
    test(`selected start ${status === "exited" || status === "missing" ? "excludes" : "preserves"} ${status} siblings`, async () => {
      // Given a selected service and an owned sibling with the indicated status.
      const router = makeRouter();
      const provider = {
        list: () => Effect.succeed(status === "missing" ? [] : [{ ...observation, status }]),
      } satisfies Pick<RuntimeProviderShape, "list">;
      // When selected start publishes routes.
      const outcome = await Effect.runPromise(
        publishGlobalRoutes(router, provider, siblingPlan, { started: new Set([mail]), failed: new Set() }),
      );
      // Then only active owned siblings remain published.
      const expected = status === "exited" || status === "missing" ? [mail] : [mail, sibling];
      expect(
        router.routesByOwner.get(routeOwnerFromPlan(plan).ownerKey)?.map((route) => route.service),
      ).toEqual(expected);
      expect(outcome).toMatchObject({
        kind: "replaced",
        routes: expected.map((service) => expect.objectContaining({ service })),
      });
    });
  }

  for (const foreign of [
    { appRoot: AbsolutePath.make("/tmp/foreign") },
    { providerId: ProviderId.make("docker") },
    { app: AppId.make("foreign") },
  ]) {
    test(`selected start excludes foreign sibling observations by ${Object.keys(foreign)[0]}`, async () => {
      // Given an active same-name sibling belonging elsewhere.
      const router = makeRouter();
      const provider = { list: () => Effect.succeed([{ ...observation, ...foreign }]) } satisfies Pick<
        RuntimeProviderShape,
        "list"
      >;
      // When selected start publishes routes.
      await Effect.runPromise(
        publishGlobalRoutes(router, provider, siblingPlan, { started: new Set([mail]), failed: new Set() }),
      );
      // Then foreign resources cannot keep the sibling hostname live.
      expect(router.routesByOwner.get(routeOwnerFromPlan(plan).ownerKey)).toEqual(plan.routes);
    });
  }

  test("disabled router removes routes without applying or listing", async () => {
    // Given disabled routing with a previously published route file.
    const removed: ReturnType<typeof routeOwnerFromPlan>[] = [];
    const router = {
      ...makeIdleRouter(),
      removeRoutes: (owner: AppRouteOwner) =>
        Effect.sync(() => {
          removed.push(owner);
        }),
      applyRoutes: () => Effect.die("Disabled routing must not apply"),
    };
    const provider = { list: () => Effect.die("Disabled routing must not list") };
    // When publication runs.
    const outcome = await Effect.runPromise(
      publishGlobalRoutes(
        router,
        provider,
        { ...plan, router: { enabled: false } },
        { started: new Set(), failed: new Set() },
      ),
    );
    // Then withdrawal is confirmed for the owner.
    expect(removed).toEqual([routeOwnerFromPlan(plan)]);
    expect(outcome).toEqual({ kind: "withdrawn" });
  });

  test("disabled routing fails the command when its stale definition cannot be withdrawn", async () => {
    // Given a disabled router whose stale file cannot be removed.
    const failure = new ProxyError({
      proxyId: "test",
      message: "unavailable",
      remediation: "Repair routes.",
    });
    const router = { ...makeIdleRouter(), removeRoutes: () => Effect.fail(failure) };
    // When withdrawal runs.
    const result = await Effect.runPromise(
      publishGlobalRoutes(
        router,
        { list: () => Effect.die("Must not list") },
        { ...plan, router: { enabled: false } },
        { started: new Set(), failed: new Set() },
      ).pipe(Effect.result),
    );
    // Then the withdrawal failure reaches the caller with the router's failure as its cause.
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ProxyApplyError", cause: failure } });
  });

  test("publication withdraws stale routes when nothing routable is running", async () => {
    // Given no started or observed routed services, behind a policy check.
    const calls: string[] = [];
    const router = {
      ...makeIdleRouter(),
      applyRoutes: () => Effect.die("An empty selection must not apply an empty route set"),
      removeRoutes: (owner: AppRouteOwner) =>
        Effect.sync(() => {
          calls.push(`remove:${owner.ownerKey}`);
        }),
    };
    // When publication replaces the global file.
    await Effect.runPromise(
      publishGlobalRoutes(
        router,
        {
          list: () =>
            Effect.sync(() => {
              calls.push("list");
              return [];
            }),
        },
        plan,
        { started: new Set(), failed: new Set() },
        Effect.sync(() => {
          calls.push("beforeRoutes");
        }),
      ),
    );
    // Then the definition is withdrawn after observation and the policy check.
    expect(calls).toEqual(["list", "beforeRoutes", `remove:${routeOwnerFromPlan(plan).ownerKey}`]);
  });

  test("withdrawal is silent when no router is installed", async () => {
    // Given the real unavailable router of a host with no router installed and nothing routable running.
    const router = { ...noRouterInstalled, setup: () => Effect.die("Withdrawal must not set up the router") };
    // When publication runs after an unrouted service started.
    const result = await Effect.runPromise(
      publishGlobalRoutes(router, { list: () => Effect.succeed([]) }, siblingPlan, {
        started: new Set([ServiceName.make("unrouted")]),
        failed: new Set(),
      }).pipe(Effect.result),
    );
    // Then the start succeeds without claiming withdrawal.
    expect(result).toMatchObject({ _tag: "Success", success: { kind: "no-router" } });
  });

  test.each([
    [
      "an installed router",
      (failure: ProxyError) => ({ ...makeIdleRouter(), removeRoutes: () => Effect.fail(failure) }),
    ],
    [
      "an unavailable router delegating to installed routers",
      (failure: ProxyError) => ({
        ...makeUnavailableRouter(
          new ProxyError({
            proxyId: "unavailable",
            message: "not selected",
            remediation: "Select a router.",
          }),
          () => Effect.fail(failure),
        ),
        setup: () => Effect.die("Withdrawal must not set up the router"),
      }),
    ],
  ] as const)(
    "a route-free plan fails when %s cannot withdraw its routes",
    async (_label, makeFailingRouter) => {
      // Given a route-free global plan and a router whose withdrawal fails.
      const failure = new ProxyError({ proxyId: "test", message: "failed", remediation: "Repair routes." });
      // When publication runs.
      const result = await Effect.runPromise(
        publishGlobalRoutes(
          makeFailingRouter(failure),
          { list: () => Effect.die("A route-free plan must not observe services") },
          { ...plan, routes: [] },
          { started: new Set(), failed: new Set() },
        ).pipe(Effect.result),
      );
      // Then the command fails with a route error that keeps the router's failure as its cause.
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "ProxyApplyError", app: "global", proxyId: "test", cause: failure },
      });
    },
  );

  test("publication propagates route application failures unchanged", async () => {
    // Given a router that cannot publish the started service's routes.
    const error = new ProxyApplyError({
      proxyId: "test",
      app: "global",
      message: "unavailable",
      remediation: "Retry route publication.",
    });
    const router = { ...makeRouter(), applyRoutes: () => Effect.fail(error) };
    // When publication attempts to apply the routes.
    const failure = await Effect.runPromise(
      publishGlobalRoutes(router, { list: () => Effect.die("Must not list") }, plan, {
        started: new Set([mail]),
        failed: new Set(),
      }).pipe(Effect.flip),
    );
    // Then the original router error reaches the caller instead of advertised URLs.
    expect(failure).toBe(error);
  });

  test("a router that cannot be set up fails the command and keeps the published routes", async () => {
    const error = new ProxySetupError({
      proxyId: "test",
      message: "no free port",
      remediation: "Free a port, then retry.",
    });
    const failure = await Effect.runPromise(
      publishGlobalRoutes(
        {
          ...makeRouter(),
          setup: () => Effect.fail(error),
          applyRoutes: () => Effect.die("Must not publish through a router that is not set up"),
        },
        { list: () => Effect.die("Must not list") },
        plan,
        { started: new Set([mail]), failed: new Set() },
      ).pipe(Effect.flip),
    );
    expect(failure).toBe(error);
  });

  test("publication propagates sibling observation failures", async () => {
    // Given the provider cannot observe a routed sibling.
    const error = new ProviderUnavailableError({
      providerId: "lando",
      operation: "list",
      message: "unavailable",
      remediation: "Install or start the `lando` provider and confirm it can perform `list`.",
    });
    const router = makeIdleRouter();
    // When publication needs the sibling observation.
    const result = await Effect.runPromise(
      publishGlobalRoutes(router, { list: () => Effect.fail(error) }, plan, {
        started: new Set(),
        failed: new Set(),
      }).pipe(Effect.result),
    );
    // Then the provider error survives and the route file is not replaced.
    expect(result).toMatchObject({ _tag: "Failure", failure: error });
    expect(router.routesByOwner.size).toBe(0);
  });
});

test("saved policy is checked after router setup, immediately before route publication", async () => {
  let admitted = true;
  const calls: string[] = [];
  const changed = new GlobalAppError({
    operation: "startup-admission",
    message: "Policy changed during router setup.",
    remediation: "Retry with the current policy.",
  });
  const result = await Effect.runPromise(
    publishGlobalRoutes(
      {
        ...makeRouter(),
        setup: () =>
          Effect.sync(() => {
            calls.push("setup");
            admitted = false;
          }),
        applyRoutes: () =>
          Effect.sync(() => {
            calls.push("apply");
            return { app: plan.id, appliedRoutes: [], authorities: [] };
          }),
      },
      {
        list: () =>
          Effect.sync(() => {
            calls.push("list");
            return [observation];
          }),
      },
      siblingPlan,
      { started: new Set([mail]), failed: new Set() },
      Effect.suspend(() => (admitted ? Effect.void : Effect.fail(changed))),
    ).pipe(Effect.result),
  );
  expect(result._tag).toBe("Failure");
  if (result._tag === "Failure") expect(result.failure).toBe(changed);
  expect(calls).toEqual(["list", "setup"]);
});

test("changed policy also prevents stale empty-plan route withdrawal", async () => {
  let removed = false;
  const changed = new GlobalAppError({
    operation: "startup-admission",
    message: "Saved policy changed.",
    remediation: "Retry with the current policy.",
  });
  const result = await Effect.runPromise(
    publishGlobalRoutes(
      {
        ...makeIdleRouter(),
        removeRoutes: () =>
          Effect.sync(() => {
            removed = true;
          }),
      },
      {
        list: () => Effect.die("Empty plans must not inspect siblings"),
      },
      { ...plan, routes: [] },
      { started: new Set(), failed: new Set() },
      Effect.fail(changed),
    ).pipe(Effect.result),
  );
  expect(result._tag).toBe("Failure");
  if (result._tag === "Failure") expect(result.failure).toBe(changed);
  expect(removed).toBe(false);
});

test("route publication excludes policy changes during withdrawal and receipt recording", async () => {
  const refusals: string[] = [];
  const attemptDisable = (phase: "withdrawal" | "receipt") =>
    Effect.gen(function* () {
      const nested = yield* Effect.result(withGlobalPolicyChange("disable", Effect.void));
      if (nested._tag === "Failure" && nested.failure.operation === "policy-coordination") {
        refusals.push(phase);
      }
    });
  const result = await Effect.runPromise(
    publishGlobalRoutes(
      {
        ...makeIdleRouter(),
        removeRoutes: () => attemptDisable("withdrawal"),
      },
      { list: () => Effect.die("Empty publication must not list") },
      { ...plan, routes: [] },
      { started: new Set(), failed: new Set() },
    ).pipe(Effect.provideService(GlobalRoutePublicationRecorder, () => attemptDisable("receipt"))),
  );
  expect(result).toEqual({ kind: "withdrawn" });
  expect(refusals).toEqual(["withdrawal", "receipt"]);
});
