import { expect, test } from "bun:test";
import { ProviderUnavailableError, ServiceNotFoundError } from "@lando/sdk/errors";
import { AppId, ServiceName, StartedService, appIdentityKey } from "@lando/sdk/schema";
import { RouterService, RuntimeProviderRegistry, type ServiceRuntimeInfo } from "@lando/sdk/services";
import {
  makeTestRouterService,
  makeTestRuntimeProvider,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { Deferred, Duration, Effect, Schema } from "effect";
import {
  collectObservedConnections,
  collectPlanObservations,
  observeService,
} from "../../src/operations/connection-collector.ts";
import { SCRATCH_EXTENSION_KEY } from "../../src/scratch-app/identity.ts";
import { plan, web } from "./start-progress-topology-support.ts";

test("observes an unapplied service as absent while preserving provider failures", async () => {
  const provider = makeTestRuntimeProvider();
  const registry = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([plan.provider]),
    capabilities: Effect.succeed(provider.capabilities),
    select: () => Effect.succeed(provider),
  });
  const rows = await Effect.runPromise(
    collectPlanObservations(plan, plan, provider).pipe(
      Effect.provideService(RuntimeProviderRegistry, registry),
    ),
  );
  expect(
    rows.map((row) => ({
      name: row.name,
      status: row.runtime.status,
      publications: row.runtime.publications,
    })),
  ).toEqual([{ name: web.name, status: "absent", publications: { status: "missing" } }]);
  const error = new ProviderUnavailableError({
    providerId: "test",
    operation: "inspect",
    message: "offline",
    remediation: "Start the provider.",
  });
  const result = await Effect.runPromise(
    Effect.result(
      collectPlanObservations(plan, plan, { ...provider, inspect: () => Effect.fail(error) }),
    ).pipe(Effect.provideService(RuntimeProviderRegistry, registry)),
  );
  expect(result._tag).toBe("Failure");
  if (result._tag === "Failure") expect(result.failure).toBe(error);
});

const manyServices = (count: number) => {
  const names = Array.from({ length: count }, (_, index) => ServiceName.make(`svc${index}`));
  return {
    names,
    planned: { ...plan, services: Object.fromEntries(names.map((name) => [name, { ...web, name }])) },
  };
};

const running = (service: ServiceName): ServiceRuntimeInfo => ({
  app: plan.id,
  providerId: plan.provider,
  service,
  status: "running",
  publications: { status: "missing" },
});

test("inspects at most eight services at once and keeps rows in plan order", async () => {
  // Given twelve services whose inspects hold until eight are in flight, then finish last-first.
  const { names, planned } = manyServices(12);
  const provider = makeTestRuntimeProvider();
  let inFlight = 0;
  let peak = 0;
  const rows = await Effect.runPromise(
    Effect.gen(function* () {
      const eightInFlight = yield* Deferred.make<void>();
      const inspect = ({ service }: { readonly service: ServiceName }) =>
        Effect.gen(function* () {
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          if (inFlight === 8) yield* Deferred.succeed(eightInFlight, undefined);
          yield* Deferred.await(eightInFlight);
          yield* Effect.sleep(Duration.millis(names.length - names.indexOf(service)));
          inFlight -= 1;
          return running(service);
        });
      // When the plan's services are observed.
      return yield* collectPlanObservations(planned, planned, { ...provider, inspect }).pipe(
        Effect.timeout("5 seconds"),
      );
    }).pipe(Effect.provideService(RuntimeProviderRegistry, makeTestRuntimeProviderRegistry({}))),
  );
  // Then exactly eight ran together and the rows follow the plan, not completion order.
  expect(peak).toBe(8);
  expect(rows.map((row) => row.name)).toEqual(names.map(String));
});

test("fails with a provider error while other inspects are still running", async () => {
  // Given one service the provider cannot inspect, one it has never created, and one that hangs.
  const { names, planned } = manyServices(3);
  const error = new ProviderUnavailableError({
    providerId: "test",
    operation: "inspect",
    message: "offline",
    remediation: "Start the provider.",
  });
  const provider = makeTestRuntimeProvider();
  const inspect = ({ service }: { readonly service: ServiceName }) => {
    switch (names.indexOf(service)) {
      case 0:
        return Effect.never;
      case 1:
        return Effect.fail(
          new ServiceNotFoundError({
            providerId: "test",
            operation: "inspect",
            service,
            message: "absent",
            remediation: "Start the app.",
          }),
        );
      default:
        return Effect.fail(error);
    }
  };
  // When the plan's services are observed.
  const result = await Effect.runPromise(
    Effect.result(collectPlanObservations(planned, planned, { ...provider, inspect })).pipe(
      Effect.timeout("5 seconds"),
      Effect.provideService(RuntimeProviderRegistry, makeTestRuntimeProviderRegistry({})),
    ),
  );
  // Then the provider error surfaces instead of waiting on the hung inspect.
  expect(result._tag).toBe("Failure");
  if (result._tag === "Failure") expect(result.failure).toBe(error);
});

test("observes routes once for the plan and retains unmatched runtime rows without leaking runtime", async () => {
  const other = ServiceName.make("other");
  const planned = {
    ...plan,
    services: { [web.name]: web, [other]: { ...web, name: other } },
    routes: [
      {
        hostname: "web.test",
        scheme: "https" as const,
        service: web.name,
        priority: 1,
        backend: { service: web.name, protocol: "http" as const, port: 3000 },
      },
    ],
  };
  let calls = 0;
  const observations = [web.name, other, ServiceName.make("unplanned")].map((service) =>
    observeService(planned, {
      app: plan.id,
      providerId: plan.provider,
      service,
      status: "running",
      publications: {
        status: "present",
        bindings: [{ port: 3000, transport: "tcp", bindAddress: "127.0.0.1", hostPort: 3000 }],
      },
    }),
  );
  const rows = await Effect.runPromise(
    collectObservedConnections(planned, observations).pipe(
      Effect.provideService(RouterService, {
        ...makeTestRouterService(),
        observeRoutes: (_owner, routes) =>
          Effect.sync(() => {
            calls++;
            expect(routes).toEqual(planned.routes);
            return { configuredAuthorities: [], observation: { status: "unknown" as const } };
          }),
      }),
    ),
  );
  expect(calls).toBe(1);
  expect(rows).toHaveLength(3);
  expect(rows.map((row) => Schema.encodeSync(StartedService)(row))).toEqual(rows);
  expect(rows.at(-1)?.connections).toMatchObject([
    { protocol: "tcp", endpoint: { names: [], primary: false } },
  ]);
  expect(rows.map((row) => row.routes)).toMatchObject([[{ host: "web.test", binding: "pending" }], [], []]);
  expect(rows.map((row) => Object.keys(row).sort())).toEqual(
    Array.from({ length: 3 }, () => ["connections", "name", "routes", "state"]),
  );
});

test.each([false, true])("requires completion intent as well as exit zero (intent %s)", (intent) => {
  const consumer = ServiceName.make("consumer");
  const planned = {
    ...plan,
    services: {
      [web.name]: web,
      ...(intent
        ? {
            [consumer]: {
              ...web,
              name: consumer,
              dependsOn: [
                { service: web.name, condition: "service_completed_successfully" as const, required: true },
              ],
            },
          }
        : {}),
    },
  };
  const row = observeService(planned, {
    app: plan.id,
    providerId: plan.provider,
    service: web.name,
    status: "exited",
    exitCode: 0,
    publications: { status: "missing" },
  });
  expect(row.state).toBe(intent ? "completed" : "stopped");
});

test("observes cwd scratch routes under the scratch owner instead of the source root", async () => {
  const id = AppId.make("scratch-source-123456");
  const route = {
    hostname: "scratch.test",
    scheme: "https" as const,
    service: web.name,
    priority: 2,
    backend: { service: web.name, protocol: "http" as const, port: 3000 },
  };
  const scratch = { ...plan, id, routes: [route], extensions: { [SCRATCH_EXTENSION_KEY]: { id } } };
  const router = makeTestRouterService();
  await Effect.runPromise(Effect.scoped(router.setup({ defaultDomain: "lndo.site" })));
  await Effect.runPromise(
    router.applyRoutes([route], { id, ownerKey: appIdentityKey("owner", `scratch:${id}`) }),
  );
  const runtime = observeService(scratch, {
    app: id,
    providerId: plan.provider,
    service: web.name,
    status: "running",
    publications: { status: "missing" },
  });

  const rows = await Effect.runPromise(
    collectObservedConnections(scratch, [runtime]).pipe(Effect.provideService(RouterService, router)),
  );

  expect(rows[0]?.routes[0]).toMatchObject({
    hostMatch: "exact",
    url: "https://scratch.test:38443",
    state: "active",
  });
});
