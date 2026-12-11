import { expect, test } from "bun:test";
import { ProviderUnavailableError, ProxyError } from "@lando/sdk/errors";
import { ServiceName } from "@lando/sdk/schema";
import { AppPlanner, BuildOrchestrator, RouterService, type RouterServiceShape } from "@lando/sdk/services";
import { TestRouterService } from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import {
  type GlobalRebuildError,
  type GlobalRebuildServices,
  type GlobalRestartError,
  type GlobalRestartServices,
  globalRebuild,
  globalRestart,
  globalStart,
} from "../../src/operations/global-lifecycle.ts";
import { makeUnavailableRouter } from "../../src/subsystems/proxy/api.ts";
import { makeHarness } from "./start-progress-topology-support.ts";

const missingRouter = makeUnavailableRouter(
  new ProxyError({
    message: "Router service missing is not installed.",
    proxyId: "missing",
    remediation: "Install a RouterService plugin or configure `defaultRouterService` to an installed id.",
  }),
);

const routedGlobal = () => {
  const calls: string[] = [];
  const harness = makeHarness({
    globalServiceIds: ["mail", "db"],
    onDestroy: (target) => void calls.push(`destroy:${target.app}`),
  });
  const mail = ServiceName.make("mail");
  const plan: typeof harness.globalAdmission.globalPlan = {
    ...harness.globalAdmission.globalPlan,
    router: { enabled: true },
    routes: [
      {
        hostname: "mail.lndo.site",
        priority: 2,
        scheme: "http",
        service: mail,
        endpoint: 8025,
        backend: { service: mail, protocol: "http", port: 8025 },
      },
    ],
  };
  const layer = (router: RouterServiceShape) =>
    Layer.mergeAll(
      harness.layer,
      Layer.succeed(RouterService, router),
      Layer.succeed(AppPlanner, AppPlanner.of({ plan: () => Effect.succeed(plan) })),
      Layer.succeed(
        BuildOrchestrator,
        BuildOrchestrator.of({
          build: (built) => Effect.sync(() => void calls.push("build")).pipe(Effect.as(built)),
          buildApp: () => Effect.sync(() => void calls.push("buildApp")),
        }),
      ),
    );
  return { harness, calls, layer };
};

const selectionFailure = {
  _tag: "Failure",
  failure: {
    _tag: "ProxySetupError",
    proxyId: "missing",
  },
};

type Operation = () => Effect.Effect<
  void,
  GlobalRestartError | GlobalRebuildError,
  GlobalRestartServices | GlobalRebuildServices
>;
const operations: ReadonlyArray<{ readonly name: string; readonly operation: Operation }> = [
  { name: "global start", operation: () => Effect.asVoid(globalStart()) },
  { name: "selected global start", operation: () => Effect.asVoid(globalStart({ services: ["mail"] })) },
  { name: "global restart", operation: () => Effect.asVoid(globalRestart()) },
  { name: "global rebuild", operation: () => Effect.asVoid(globalRebuild()) },
];

test.each(operations)(
  "#2138 a routed $name without a selectable router refuses before destroy, build, or apply",
  async ({ operation }) => {
    // Given: a running global app whose `mail` route was published through a selectable router.
    const fixture = routedGlobal();
    await Effect.runPromise(globalStart().pipe(Effect.provide(fixture.layer(TestRouterService))));
    const running = fixture.harness.globalAdmission.appliedPlan();
    expect(running).toBeDefined();
    fixture.calls.length = 0;

    // When: the operation runs after the configured router stopped being selectable.
    const result = await Effect.runPromise(
      operation().pipe(Effect.result, Effect.provide(fixture.layer(missingRouter))),
    );

    // Then: it reports the selection reason and the running services were not destroyed, rebuilt, or reapplied.
    expect(result).toMatchObject(selectionFailure);
    expect(fixture.calls).toEqual([]);
    expect(fixture.harness.globalAdmission.appliedPlan()).toBe(running);
  },
);

test("#2147 globalRestart and globalRebuild revalidate a router whose backing service has another name", async () => {
  const calls: string[] = [];
  const harness = makeHarness({ globalServiceIds: ["mail"] });
  const mail = ServiceName.make("mail");
  const customPlan: typeof harness.globalAdmission.globalPlan = {
    ...harness.globalAdmission.globalPlan,
    router: { enabled: true, id: "custom" },
    requires: { globalServices: ["mail"] },
    routes: [
      {
        hostname: "mail.lndo.site",
        priority: 2,
        scheme: "http",
        service: mail,
        endpoint: 8025,
        backend: { service: mail, protocol: "http", port: 8025 },
      },
    ],
  };
  const router: RouterServiceShape = {
    ...TestRouterService,
    id: "custom",
    prepare: () => Effect.die("Explicit global lifecycle must not prepare router ports."),
    setup: () => Effect.die("Explicit global lifecycle must not acquire router ports."),
    status: Effect.sync(() => {
      calls.push("status");
      return { state: "running" as const, authorities: [], configuredApps: [] };
    }),
    revalidateStartup: Effect.sync(() => {
      calls.push("revalidate");
    }),
  };
  const layer = Layer.mergeAll(
    harness.layer,
    Layer.succeed(RouterService, router),
    Layer.succeed(AppPlanner, AppPlanner.of({ plan: () => Effect.succeed(customPlan) })),
    Layer.succeed(
      BuildOrchestrator,
      BuildOrchestrator.of({
        build: (built) => Effect.succeed(built),
        buildApp: () => Effect.void,
      }),
    ),
  );

  await Effect.runPromise(globalStart().pipe(Effect.provide(layer)));
  calls.length = 0;

  await Effect.runPromise(globalRestart().pipe(Effect.provide(layer)));
  await Effect.runPromise(globalRebuild().pipe(Effect.provide(layer)));

  expect(calls).toEqual(["revalidate", "revalidate"]);
});

test("#2147 globalRestart and globalRebuild skip revalidateStartup for a serviceless router matching a service id", async () => {
  const calls: string[] = [];
  const harness = makeHarness({ globalServiceIds: ["mail"] });
  const mail = ServiceName.make("mail");
  const servicelessPlan: typeof harness.globalAdmission.globalPlan = {
    ...harness.globalAdmission.globalPlan,
    router: { enabled: true, id: "mail" },
    requires: { globalServices: [] },
    routes: [
      {
        hostname: "mail.lndo.site",
        priority: 2,
        scheme: "http",
        service: mail,
        endpoint: 8025,
        backend: { service: mail, protocol: "http", port: 8025 },
      },
    ],
  };
  const router: RouterServiceShape = {
    ...TestRouterService,
    id: "mail",
    status: Effect.sync(() => {
      calls.push("status");
      return { state: "running" as const, authorities: [], configuredApps: [] };
    }),
    revalidateStartup: Effect.sync(() => {
      calls.push("revalidate");
    }),
  };
  const layer = Layer.mergeAll(
    harness.layer,
    Layer.succeed(RouterService, router),
    Layer.succeed(AppPlanner, AppPlanner.of({ plan: () => Effect.succeed(servicelessPlan) })),
    Layer.succeed(
      BuildOrchestrator,
      BuildOrchestrator.of({
        build: (built) => Effect.succeed(built),
        buildApp: () => Effect.void,
      }),
    ),
  );

  await Effect.runPromise(globalStart().pipe(Effect.provide(layer)));
  calls.length = 0;

  await Effect.runPromise(globalRestart().pipe(Effect.provide(layer)));
  await Effect.runPromise(globalRebuild().pipe(Effect.provide(layer)));

  expect(calls).toEqual([]);
});

test("#2948 globalRestart revalidates an applied router when start fails with an error outside the old catchTags list", async () => {
  const calls: string[] = [];
  let restarting = false;
  let failList = false;
  const traefik = ServiceName.make("traefik");
  const mail = ServiceName.make("mail");
  const harness = makeHarness({
    globalServiceIds: ["traefik"],
    onPublish: (event) =>
      Effect.sync(() => {
        if (restarting && event._tag === "pre-global-start") failList = true;
      }),
    providerOverrides: {
      list: () =>
        failList
          ? Effect.fail(
              new ProviderUnavailableError({
                providerId: "lando",
                operation: "list",
                message: "Daemon vanished after router apply.",
                remediation: "Restart the provider.",
              }),
            )
          : Effect.succeed([]),
    },
  });
  const routedPlan: typeof harness.globalAdmission.globalPlan = {
    ...harness.globalAdmission.globalPlan,
    router: { enabled: true, id: "traefik" },
    requires: { globalServices: ["traefik"] },
    routes: [
      {
        hostname: "traefik.lndo.site",
        priority: 2,
        scheme: "http",
        service: traefik,
        endpoint: 8080,
        backend: { service: traefik, protocol: "http", port: 8080 },
      },
      {
        hostname: "mail.lndo.site",
        priority: 2,
        scheme: "http",
        service: mail,
        endpoint: 8025,
        backend: { service: mail, protocol: "http", port: 8025 },
      },
    ],
  };
  const router: RouterServiceShape = {
    ...TestRouterService,
    id: "traefik",
    status: Effect.succeed({ state: "running" as const, authorities: [], configuredApps: [] }),
    revalidateStartup: Effect.sync(() => {
      calls.push("revalidate");
    }),
  };
  const layer = Layer.mergeAll(
    harness.layer,
    Layer.succeed(RouterService, router),
    Layer.succeed(AppPlanner, AppPlanner.of({ plan: () => Effect.succeed(routedPlan) })),
    Layer.succeed(
      BuildOrchestrator,
      BuildOrchestrator.of({
        build: (built) => Effect.succeed(built),
        buildApp: () => Effect.void,
      }),
    ),
  );

  await Effect.runPromise(globalStart().pipe(Effect.provide(layer)));
  calls.length = 0;
  restarting = true;

  const result = await Effect.runPromise(globalRestart().pipe(Effect.provide(layer), Effect.result));

  expect(result._tag).toBe("Failure");
  if (result._tag === "Failure") {
    expect(result.failure).toMatchObject({ _tag: "ProviderUnavailableError", operation: "list" });
  }
  expect(calls).toEqual(["revalidate"]);
});
