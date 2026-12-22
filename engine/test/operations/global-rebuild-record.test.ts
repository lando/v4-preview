import { expect, test } from "bun:test";
import { mergeAppliedPlan } from "@lando/container-runtime/plan";
import { AppliedStateVersionError, ArtifactBuildError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  type AppPlan,
  type AppPlanBase,
  PortNumber,
  type RoutePlan,
  ServiceName,
  appliedPlanRecord,
  planAppIdentity,
} from "@lando/sdk/schema";
import { AppPlanner, BuildOrchestrator, RuntimeProviderRegistry } from "@lando/sdk/services";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect } from "effect";
import { globalRebuild } from "../../src/operations/global-rebuild.ts";
import { makeHarness } from "./start-progress-topology-support.ts";

type ExecutablePlan = AppPlan & { readonly valueModel: 1 };
type Plans = { readonly recorded: AppPlanBase; readonly desired: ExecutablePlan };

/** Rebuilds `mail` and `db` from a plan the test shapes, and reports what reached the provider. */
const rebuild = (
  shape: (plan: ExecutablePlan, dataRoot: AbsolutePath) => Plans,
  options: { readonly newerRecord?: boolean; readonly failBuild?: boolean } = {},
) => {
  const harness = makeHarness({ globalServiceIds: ["mail", "db"] });
  const { recorded, desired } = shape(
    harness.globalAdmission.globalPlan,
    AbsolutePath.make(harness.userDataRoot),
  );
  const calls: unknown[] = [];
  const removed: Array<AppPlanBase | undefined> = [];
  let recordRemoved = false;
  return Effect.runPromise(
    Effect.gen(function* () {
      const base = yield* RuntimeProviderRegistry;
      const registry = makeTestRuntimeProviderRegistry({
        base,
        appliedPlansFor: (root) => Effect.succeed(root === recorded.root ? [recorded] : []),
        readAppliedPlanStrict: () =>
          options.newerRecord
            ? Effect.fail(
                new AppliedStateVersionError({
                  providerId: String(recorded.provider),
                  operation: "applied-state.read",
                  path: "/state/global.json",
                  storedVersion: 999,
                  supportedVersion: 1,
                  scope: "app",
                  message: "A newer Lando wrote the global record.",
                  remediation: "Update Lando.",
                }),
              )
            : Effect.succeed(recorded),
        select: (target) =>
          Effect.map(base.select(target), (provider) => ({
            ...provider,
            bringDown: (target, bringDownOptions) =>
              Effect.sync(() => {
                removed.push(target.plan);
                calls.push({ removed: target.plan, volumes: bringDownOptions.volumes });
                if (bringDownOptions.removeState) recordRemoved = true;
                return { kind: "removed" as const, containers: [], volumesRemoved: { data: 0, cache: 0 } };
              }),
            apply: (plan, applyOptions) =>
              Effect.sync(() => void calls.push({ applied: Object.keys(plan.services) })).pipe(
                Effect.andThen(provider.apply(plan, applyOptions)),
              ),
          })),
      });
      const result = yield* globalRebuild().pipe(
        Effect.provideService(RuntimeProviderRegistry, registry),
        Effect.provideService(AppPlanner, AppPlanner.of({ plan: () => Effect.succeed(desired) })),
        Effect.provideService(
          BuildOrchestrator,
          BuildOrchestrator.of({
            build: (plan) =>
              options.failBuild
                ? Effect.fail(
                    new ArtifactBuildError({
                      providerId: String(desired.provider),
                      operation: "build",
                      message: "Build failed",
                      remediation: "Fix the build.",
                    }),
                  )
                : Effect.succeed({ plan, artifacts: new Map() }),
            buildApp: () => Effect.void,
          }),
        ),
        Effect.result,
      );
      return {
        result,
        calls,
        removed,
        recordRemoved,
        recorded,
        applied: harness.globalAdmission.appliedPlan(),
        desired,
      };
    }).pipe(Effect.provide(harness.layer)),
  );
};

test("#2312 rebuild applies services together when a network they share is redefined", async () => {
  const withDriver = (plan: ExecutablePlan, driver: string): ExecutablePlan => ({
    ...plan,
    networking: {
      perAppBridge: null,
      authoredNetworks: [
        {
          key: "shared",
          name: "lando-global-shared",
          external: false,
          driver,
          members: { [ServiceName.make("mail")]: { aliases: [] }, [ServiceName.make("db")]: { aliases: [] } },
        },
      ],
    },
  });

  const outcome = await rebuild((plan) => ({
    recorded: withDriver(plan, "bridge"),
    desired: withDriver(plan, "macvlan"),
  }));

  expect(outcome.result._tag).toBe("Success");
  expect(outcome.calls).toEqual([
    { removed: appliedPlanRecord(outcome.recorded), volumes: false },
    { applied: ["mail", "db"] },
  ]);
  expect(outcome.applied?.networking).toEqual(outcome.desired.networking);
});

test("#2312 rebuild also tears down a network only the regenerated plan names", async () => {
  const withNetwork = (plan: ExecutablePlan, key: string): ExecutablePlan => ({
    ...plan,
    networking: {
      perAppBridge: null,
      authoredNetworks: [
        {
          key,
          name: `lando-global-${key}`,
          external: false,
          driver: "bridge",
          members: { [ServiceName.make("mail")]: { aliases: [] } },
        },
      ],
    },
  });

  const { result, removed } = await rebuild((plan) => ({
    recorded: withNetwork(plan, "recorded"),
    desired: withNetwork(plan, "desired"),
  }));

  expect(result._tag).toBe("Success");
  expect(removed.flatMap((plan) => plan?.networking?.authoredNetworks ?? []).map(({ name }) => name)).toEqual(
    ["lando-global-recorded", "lando-global-desired"],
  );
});

test.each([false, true])(
  "#2312 rebuild retires a record from before data-root naming only after its replacement builds (build fails: %p)",
  async (failBuild) => {
    const outcome = await rebuild(
      (plan, dataRoot) => ({
        recorded: { ...plan, identity: planAppIdentity(plan) },
        desired: { ...plan, identity: { ...planAppIdentity(plan), dataRoot } },
      }),
      { failBuild },
    );

    expect(outcome.result._tag).toBe(failBuild ? "Failure" : "Success");
    expect(outcome.calls).toEqual(
      failBuild
        ? []
        : [{ removed: appliedPlanRecord(outcome.recorded), volumes: false }, { applied: ["mail", "db"] }],
    );
  },
);

test("#2312 rebuild refuses a record a newer Lando wrote before removing anything", async () => {
  const outcome = await rebuild((plan) => ({ recorded: plan, desired: plan }), { newerRecord: true });

  expect(outcome.result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "AppliedStateVersionError" },
  });
  expect(outcome.calls).toEqual([]);
});

test("#2312 rebuild with no services retires a record from before data-root naming and forgets it", async () => {
  const outcome = await rebuild((plan, dataRoot) => ({
    recorded: { ...plan, identity: planAppIdentity(plan) },
    desired: { ...plan, services: {}, identity: { ...planAppIdentity(plan), dataRoot } },
  }));

  expect(outcome.result._tag).toBe("Success");
  expect(outcome.calls).toEqual([{ removed: appliedPlanRecord(outcome.recorded), volumes: false }]);
  expect(outcome.recordRemoved).toBe(true);
});

test("#2312 rebuild names its own operation when the recorded placement conflicts", async () => {
  const outcome = await rebuild((plan) => ({
    recorded: { ...plan, identity: { ...planAppIdentity(plan), dataRoot: AbsolutePath.make("/other/data") } },
    desired: plan,
  }));

  expect(outcome.result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "GlobalAppError", operation: "rebuild" },
  });
  expect(outcome.calls).toEqual([]);
});

test("#2312 rebuild recovers a record that names one hostname for two services", async () => {
  const route = (service: string): RoutePlan => ({
    priority: 2,
    hostname: "taken.global.test",
    scheme: "http",
    service: ServiceName.make(service),
    backend: { service: ServiceName.make(service), protocol: "http", port: PortNumber.make(80) },
  });
  const withRoutes = (plan: ExecutablePlan, routes: readonly RoutePlan[]): ExecutablePlan => ({
    ...plan,
    routes,
    services: Object.fromEntries(
      Object.entries(plan.services).map(([id, service]) => [
        id,
        { ...service, routes: routes.flatMap((entry, index) => (entry.service === id ? [{ index }] : [])) },
      ]),
    ),
  });
  const outcome = await rebuild((plan) => {
    const desired = withRoutes(plan, [route("mail")]);
    const name = ServiceName.make("mail");
    const mail = desired.services[name];
    if (mail === undefined) throw new Error("Expected the mail service.");
    return {
      // What a whole-app start leaves when `mail` takes the hostname and `db` then fails to apply.
      recorded: mergeAppliedPlan(withRoutes(plan, [route("db")]), { ...desired, services: { [name]: mail } }),
      desired,
    };
  });

  expect(outcome.recorded.routes.map((entry) => String(entry.service))).toEqual(["mail", "db"]);
  expect(outcome.result._tag).toBe("Success");
  expect(outcome.applied?.routes).toEqual([route("mail")]);
});
