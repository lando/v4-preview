import { expect, test } from "bun:test";
import { makeAppliedPlanCache } from "@lando/container-runtime/applied-plan-cache";
import { APP_LABEL, APP_ROOT_LABEL, PROVIDER_LABEL, SERVICE_LABEL } from "@lando/container-runtime/labels";
import { appStorageActivationMember, rememberAppliedPlan } from "@lando/container-runtime/provider-assembly";
import { EventError, ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  type AppPlan,
  type AppliedAppPlan,
  PortablePath,
  ServiceName,
  type ServicePlan,
  appliedPlanRecord,
  fileSyncVolumeName,
  planAppIdentity,
} from "@lando/sdk/schema";
import type { ApplyOptions, ListFilter, ServiceRuntimeInfo } from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Result } from "effect";
import { rebuildApp } from "../../src/operations/rebuild.ts";
import { restartApp } from "../../src/operations/restart.ts";
import { startApp } from "../../src/operations/start.ts";
import {
  app as acceleratedApp,
  acceleratedPlan,
  session as acceleratedSession,
  recoveryHarness,
} from "./accelerated-start-recovery-support.ts";
import { byTag, makeHarness, plan, web } from "./start-progress-topology-support.ts";

const adminer: ServicePlan = makeServicePlanFixture({
  ...web,
  name: ServiceName.make("adminer"),
  endpoints: [],
  routes: [],
  mounts: [
    {
      type: "volume",
      store: "adminer-data",
      target: PortablePath.make("/var/lib/adminer"),
      readOnly: false,
    },
  ],
});

const desired: AppPlan = makeAppPlanFixture({ ...plan, primaryService: plan.primaryService });

const withAdminer: AppPlan = makeAppPlanFixture({
  ...plan,
  services: { [web.name]: web, [adminer.name]: adminer },
  stores: [{ name: "adminer-data", scope: "app", kind: "data" }],
  primaryService: plan.primaryService,
});

const target = {
  plan: desired,
  root: desired.root,
  app: { kind: "user" as const, id: desired.id, root: desired.root },
};

test.each([
  { operation: "restart", selected: false, applied: false, starts: true },
  { operation: "rebuild", selected: false, applied: false, starts: true },
  { operation: "rebuild", selected: true, applied: false, starts: true },
  { operation: "restart", selected: true, applied: false, starts: false },
  { operation: "restart", selected: false, applied: true, starts: true },
  { operation: "rebuild", selected: false, applied: true, starts: true },
] as const)(
  "$operation only prepares storage before init for an admitted first launch (selected=$selected, applied=$applied)",
  async ({ operation, selected, applied, starts }) => {
    let marker = applied;
    let preparations = 0;
    let initRuns = 0;
    const harness = makeHarness({
      plannedApp: desired,
      ...(applied ? {} : { appliedPlans: [], resolveAppliedPlan: () => Effect.succeed(undefined) }),
      providerOverrides: {
        ...appStorageActivationMember((_plan, body) =>
          Effect.sync(() => {
            preparations += 1;
            marker = true;
          }).pipe(Effect.andThen(body)),
        ),
      },
      onPublish: (event) =>
        event._tag === "pre-init"
          ? Effect.suspend(() => {
              initRuns += 1;
              return marker
                ? Effect.void
                : Effect.fail(
                    new EventError({
                      event: "pre-init",
                      message: "The fixture storage marker has not been prepared.",
                      remediation: "Prepare storage before the first hook.",
                    }),
                  );
            })
          : Effect.void,
    });
    const options = selected ? { services: [web.name] } : {};
    const launch =
      operation === "restart"
        ? restartApp(options, target).pipe(Effect.map(({ servicesStarted }) => servicesStarted))
        : rebuildApp(options, target).pipe(Effect.map(({ servicesStarted }) => servicesStarted));

    const result = await Effect.runPromise(launch.pipe(Effect.provide(harness.layer), Effect.result));

    if (starts) {
      expect(result).toMatchObject({ _tag: "Success", success: [{ name: web.name }] });
      expect(initRuns).toBe(1);
    } else {
      expect(result).toMatchObject({ _tag: "Failure", failure: { operation: "restart" } });
      expect(initRuns).toBe(0);
    }
    expect(preparations).toBe(starts && !applied ? 1 : 0);
  },
);

const removalNotices = (harness: ReturnType<typeof makeHarness>) =>
  byTag(harness.events, "message.info").filter((notice) => notice.body.includes("no longer defined"));

const observedAdminer = (
  overrides: Partial<Pick<ServiceRuntimeInfo, "service" | "containerId" | "labels">> = {},
): ServiceRuntimeInfo => ({
  app: desired.id,
  appRoot: planAppIdentity(desired).appRoot,
  providerId: desired.provider,
  service: adminer.name,
  containerId: "adminer-container",
  nativeName: "legacy-adminer",
  status: "running",
  labels: {
    [APP_LABEL]: desired.id,
    [APP_ROOT_LABEL]: planAppIdentity(desired).appRoot,
    [SERVICE_LABEL]: String(adminer.name),
  },
  publications: { status: "unknown" },
  ...overrides,
});

/** The provider record as a fresh read sees it after every successful apply. */
const appliedRecord = (initial: AppPlan) => {
  const realized = appliedPlanRecord(initial);
  let persisted: AppliedAppPlan | undefined = realized;
  const cache = makeAppliedPlanCache({
    providerId: plan.provider,
    providerName: "test",
    appliedPlanState: { open: () => Effect.die("unused"), withLock: (_key, body) => body },
    load: () => Effect.succeed(persisted),
    persist: (_state, value) =>
      Effect.sync(() => {
        persisted = value;
      }),
    remove: () => Effect.void,
  });
  return { cache, read: () => persisted };
};

const runningContainer = () => {
  const containers = [observedAdminer()];
  const removed: string[] = [];
  const providerOverrides = {
    list: (filter: ListFilter) =>
      Effect.succeed(containers.filter((entry) => filter.app === undefined || entry.app === filter.app)),
    bringDownObserved: (observation: ServiceRuntimeInfo) =>
      Effect.sync(() => {
        removed.push(String(observation.service));
        containers.splice(
          containers.findIndex((entry) => entry.containerId === observation.containerId),
          1,
        );
        return { service: observation.service, action: "removed" as const };
      }),
  };
  return { containers, removed, providerOverrides };
};

test("a whole-app start removes a removed service's owned container and drops it from the record", async () => {
  // Given an applied service that the Landofile no longer defines.
  const containers = runningContainer();
  const record = appliedRecord(withAdminer);
  const seen: Array<ApplyOptions | undefined> = [];
  const harness = makeHarness({
    plannedApp: desired,
    resolveAppliedPlan: () => Effect.succeed(appliedPlanRecord(withAdminer)),
    providerOverrides: containers.providerOverrides,
    onApply: (appliedPlan, options) => {
      seen.push(options);
      return options === undefined ? Effect.void : rememberAppliedPlan(record.cache, appliedPlan, options);
    },
  });

  // When the whole app starts.
  const result = await Effect.runPromise(startApp({}, target).pipe(Effect.provide(harness.layer)));

  // Then exactly the removed service's container is removed through the observed identity.
  expect(result.servicesRemoved).toEqual([String(adminer.name)]);
  expect(containers.removed).toEqual([String(adminer.name)]);
  expect(containers.containers).toEqual([]);
  expect(byTag(harness.events, "pre-service-stop").map((event) => event.serviceName)).toEqual([adminer.name]);
  expect(byTag(harness.events, "post-service-stop").map((event) => event.serviceName)).toEqual([
    adminer.name,
  ]);
  // And one notice says the Landofile no longer defines it and its volumes stayed.
  const notices = byTag(harness.events, "message.info");
  expect(notices).toHaveLength(1);
  expect(notices[0]?.body).toContain(String(adminer.name));
  expect(notices[0]?.body).toContain("adminer-data");
  expect(notices[0]?.body).toContain("lando storage:prune");
  expect(notices[0]?.body).not.toContain("lando destroy --volumes");
  // The full desired plan replaces the applied record instead of carrying the removed service.
  expect(seen[0]?.complete).toBe(true);
  expect(seen[0]?.recordedPlan).toBeUndefined();
  expect(Object.keys(record.read()?.services ?? {})).toEqual([String(web.name)]);
  expect(record.read()?.stores).toEqual([]);
});

test("removing a service keeps its shared data store in use without suggesting prune", async () => {
  const shared = { ...web, mounts: adminer.mounts };
  const applied: AppPlan = makeAppPlanFixture({
    ...withAdminer,
    services: {
      [web.name]: shared,
      [adminer.name]: makeServicePlanFixture({
        ...adminer,
        mounts: [
          ...adminer.mounts,
          { type: "volume", store: "global-data", target: PortablePath.make("/global"), readOnly: false },
          { type: "volume", store: "shared-cache", target: PortablePath.make("/cache"), readOnly: false },
        ],
      }),
    },
    stores: [
      ...withAdminer.stores,
      { name: "global-data", kind: "data", scope: "global" },
      { name: "shared-cache", kind: "cache", scope: "global" },
      { name: "unmounted-data", kind: "data", scope: "app" },
    ],
    primaryService: withAdminer.primaryService,
  });
  const remaining = { ...desired, services: { [web.name]: shared }, stores: withAdminer.stores };
  const containers = runningContainer();
  const harness = makeHarness({
    plannedApp: remaining,
    resolveAppliedPlan: () => Effect.succeed(appliedPlanRecord(applied)),
    providerOverrides: containers.providerOverrides,
  });

  const result = await Effect.runPromise(
    startApp({}, { ...target, plan: remaining }).pipe(Effect.provide(harness.layer)),
  );

  expect(result.servicesRemoved).toEqual([String(adminer.name)]);
  const notices = removalNotices(harness);
  expect(notices).toHaveLength(1);
  expect(notices[0]?.body).toContain("adminer-data");
  expect(notices[0]?.body).toContain("in use");
  expect(notices[0]?.body).toContain("global-data");
  expect(notices[0]?.body).not.toContain("shared-cache");
  expect(notices[0]?.body).not.toContain("unmounted-data");
  expect(notices[0]?.body).not.toContain("lando storage:prune");
});

test("upgrade removes an unlabeled service dropped from the recorded plan's successor", async () => {
  const containers = runningContainer();
  let adoptedRoot = desired.identity?.dataRoot;
  const harness = makeHarness({
    plannedApp: desired,
    resolveAppliedPlan: () => Effect.succeed(appliedPlanRecord(withAdminer)),
    providerOverrides: {
      ...containers.providerOverrides,
      adoptDataRoot: (plan) =>
        Effect.sync(() => {
          adoptedRoot = plan.identity?.dataRoot;
        }),
    },
    resourceOwnership: () =>
      Effect.sync(() =>
        adoptedRoot === undefined
          ? undefined
          : {
              appRoot: desired.root,
              ownerKey: planAppIdentity(desired).ownerKey,
              providerId: desired.provider,
              appIds: [desired.id],
              members: [
                {
                  kind: "container" as const,
                  nativeName: "legacy-adminer",
                  nativeId: "adminer-container",
                  dataRoot: adoptedRoot,
                  appId: desired.id,
                  service: adminer.name,
                },
              ],
            },
      ),
  });
  const scoped = {
    ...desired,
    identity: { ...planAppIdentity(desired), dataRoot: AbsolutePath.make(harness.userDataRoot) },
  };
  const result = await Effect.runPromise(
    startApp({}, { ...target, plan: scoped }).pipe(Effect.provide(harness.layer)),
  );
  expect(result.servicesRemoved).toEqual([String(adminer.name)]);
  expect(containers.containers).toEqual([]);
});

test("a second start over the converged app removes nothing and stays quiet", async () => {
  // Given a start that already converged the app.
  const containers = runningContainer();
  const record = appliedRecord(withAdminer);
  const seen: Array<ApplyOptions | undefined> = [];
  const harness = makeHarness({
    plannedApp: desired,
    providerOverrides: containers.providerOverrides,
    onApply: (appliedPlan, options) => {
      seen.push(options);
      return options === undefined ? Effect.void : rememberAppliedPlan(record.cache, appliedPlan, options);
    },
  });
  await Effect.runPromise(startApp({}, target).pipe(Effect.provide(harness.layer)));
  const before = byTag(harness.events, "pre-service-stop").length;

  // When it starts again.
  const result = await Effect.runPromise(startApp({}, target).pipe(Effect.provide(harness.layer)));

  // Then the removed container is rediscovered as absent and nothing is re-announced.
  expect(result.servicesRemoved).toEqual([]);
  expect(byTag(harness.events, "pre-service-stop")).toHaveLength(before);
  expect(byTag(harness.events, "message.info")).toHaveLength(1);
  expect(containers.removed).toEqual([String(adminer.name)]);
  expect(seen[1]?.complete).toBe(true);
});

test("a removed service still in the record without a container is dropped, not refused", async () => {
  // Given a stop or restart halt already removed the container, so the provider only reports the
  // removed service from its applied record, as an absent snapshot with no container id or labels.
  const absent: ServiceRuntimeInfo = {
    app: desired.id,
    appRoot: desired.root,
    providerId: desired.provider,
    service: adminer.name,
    status: "absent",
    publications: { status: "missing" },
  };
  const record = appliedRecord(withAdminer);
  const removed: string[] = [];
  const harness = makeHarness({
    plannedApp: desired,
    providerOverrides: {
      list: () => Effect.succeed([absent]),
      bringDownObserved: (observation: ServiceRuntimeInfo) =>
        Effect.sync(() => {
          removed.push(String(observation.service));
          return { service: observation.service, action: "absent" as const };
        }),
    },
    onApply: (appliedPlan, options) =>
      options === undefined ? Effect.void : rememberAppliedPlan(record.cache, appliedPlan, options),
  });

  // When the whole app starts.
  const result = await Effect.runPromise(startApp({}, target).pipe(Effect.provide(harness.layer)));

  // Then nothing is removed or announced, and the record no longer names the service.
  expect(result.servicesRemoved).toEqual([]);
  expect(removed).toEqual([]);
  expect(byTag(harness.events, "pre-service-stop")).toEqual([]);
  expect(byTag(harness.events, "message.info")).toEqual([]);
  expect(Object.keys(record.read()?.services ?? {})).toEqual([String(web.name)]);
});

test("a failed removal stops the sweep, keeps earlier removals, and still announces them", async () => {
  // Given three removed services, swept in name order, whose second removal fails.
  const removedService = (name: string) =>
    observedAdminer({
      service: ServiceName.make(name),
      containerId: `${name}-container`,
      labels: { ...observedAdminer().labels, [SERVICE_LABEL]: name },
    });
  const attempted: string[] = [];
  const removed: string[] = [];
  const applies: AppPlan[] = [];
  const harness = makeHarness({
    plannedApp: desired,
    providerOverrides: {
      list: () => Effect.succeed([removedService("worker"), removedService("cache"), observedAdminer()]),
      bringDownObserved: (observation: ServiceRuntimeInfo) =>
        Effect.sync(() => attempted.push(String(observation.service))).pipe(
          Effect.andThen(
            String(observation.service) === "cache"
              ? Effect.fail(
                  new ProviderUnavailableError({
                    providerId: String(desired.provider),
                    operation: "removeObservedService",
                    message: "cache removal failed",
                    remediation: "retry",
                  }),
                )
              : Effect.sync(() => {
                  removed.push(String(observation.service));
                  return { service: observation.service, action: "removed" as const };
                }),
          ),
        ),
    },
    onApply: (appliedPlan) =>
      Effect.sync(() => {
        applies.push(appliedPlan);
      }),
  });

  // When the whole app starts.
  const error = await Effect.runPromise(
    startApp({}, target).pipe(Effect.provide(harness.layer), Effect.flip),
  );

  // Then the sweep stops at the failure, the earlier removal stays done and announced, the failure
  // propagates, and nothing is applied.
  expect(error).toMatchObject({ _tag: "ProviderUnavailableError", message: "cache removal failed" });
  expect(attempted).toEqual([String(adminer.name), "cache"]);
  expect(removed).toEqual([String(adminer.name)]);
  const notices = byTag(harness.events, "message.info");
  expect(notices).toHaveLength(1);
  expect(notices[0]?.body).toContain(String(adminer.name));
  expect(notices[0]?.body).not.toContain("cache");
  expect(applies).toEqual([]);
});

test("fails closed before removing anything when a candidate's labels contradict ownership", async () => {
  // Given a running container that claims this app and root but belongs to another provider.
  const foreign = observedAdminer({ labels: { ...observedAdminer().labels, [PROVIDER_LABEL]: "docker" } });
  const removals: string[] = [];
  const applies: AppPlan[] = [];
  const harness = makeHarness({
    plannedApp: desired,
    providerOverrides: {
      list: () => Effect.succeed([foreign]),
      bringDownObserved: (observation) =>
        Effect.sync(() => {
          removals.push(String(observation.service));
          return { service: observation.service, action: "removed" as const };
        }),
    },
    onApply: (appliedPlan) =>
      Effect.sync(() => {
        applies.push(appliedPlan);
      }),
  });

  // When the whole app starts.
  const result = await Effect.runPromise(
    Effect.result(startApp({}, target).pipe(Effect.provide(harness.layer))),
  );

  // Then it refuses with the ownership error, naming the container, before any mutation.
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) {
    const error: unknown = result.failure;
    expect(error).toBeInstanceOf(ProviderUnavailableError);
    if (error instanceof ProviderUnavailableError) {
      expect(error.operation).toBe("start");
      expect(error.message).toContain(String(adminer.name));
      expect(error.message).toContain("adminer-container");
      expect(error.remediation).toContain("lando start");
    }
  }
  expect(removals).toEqual([]);
  expect(applies).toEqual([]);
  expect(byTag(harness.events, "pre-service-stop")).toEqual([]);
});

test("re-adding a removed service later keeps its named store in the plan", async () => {
  // Given a record and runtime that no longer hold the service.
  const record = appliedRecord({ ...plan, services: { [web.name]: web } });
  const harness = makeHarness({
    plannedApp: withAdminer,
    providerOverrides: { list: () => Effect.succeed([]) },
    onApply: (appliedPlan, options) =>
      options === undefined ? Effect.void : rememberAppliedPlan(record.cache, appliedPlan, options),
  });

  // When the service is declared again and the app starts.
  await Effect.runPromise(startApp({}, { ...target, plan: withAdminer }).pipe(Effect.provide(harness.layer)));

  // Then the new record keeps the service and the named store it mounts.
  expect(Object.keys(record.read()?.services ?? {}).sort()).toEqual(["adminer", "web"]);
  expect(record.read()?.stores).toEqual([{ name: "adminer-data", scope: "app", kind: "data" }]);
  expect(byTag(harness.events, "message.info")).toEqual([]);
});

test("whole-app rebuild replaces the record through the complete start apply", async () => {
  // Given an applied service the Landofile no longer defines and its running container.
  const containers = runningContainer();
  const record = appliedRecord(withAdminer);
  const seen: Array<ApplyOptions | undefined> = [];
  const harness = makeHarness({
    plannedApp: desired,
    appliedPlans: [withAdminer],
    resolveAppliedPlan: () => Effect.succeed(appliedPlanRecord(withAdminer)),
    providerOverrides: containers.providerOverrides,
    // The halt stops the container and keeps it.
    onDestroy: () => {
      const { health: _health, healthCheckedAt: _checkedAt, parked: _parked, ...kept } = observedAdminer();
      containers.containers.splice(0, 1, { ...kept, status: "exited" });
    },
    onApply: (appliedPlan, options) => {
      seen.push(options);
      return options === undefined ? Effect.void : rememberAppliedPlan(record.cache, appliedPlan, options);
    },
  });

  // When the whole app rebuilds.
  const result = await Effect.runPromise(rebuildApp({}, target).pipe(Effect.provide(harness.layer)));

  // Then the relaunch's convergence removed the stopped container and announced it once, and the
  // start apply replaces the record with the whole desired plan.
  expect(containers.removed).toEqual([String(adminer.name)]);
  expect(containers.containers).toEqual([]);
  expect(result.servicesRemoved).toEqual([String(adminer.name)]);
  const notices = removalNotices(harness);
  expect(notices).toHaveLength(1);
  expect(notices[0]?.body).toContain(String(adminer.name));
  expect(notices[0]?.body).toContain("adminer-data");
  expect(notices[0]?.body).toContain("lando storage:prune");
  expect(seen.at(-1)?.complete).toBe(true);
  expect(Object.keys(record.read()?.services ?? {})).toEqual([String(web.name)]);
});

test("a whole-app restart removes, reports, and announces a service the Landofile dropped", async () => {
  // Given an applied service the Landofile no longer defines and its running container.
  const containers = runningContainer();
  const record = appliedRecord(withAdminer);
  const harness = makeHarness({
    plannedApp: desired,
    appliedPlans: [withAdminer],
    resolveAppliedPlan: () => Effect.succeed(appliedPlanRecord(withAdminer)),
    providerOverrides: containers.providerOverrides,
    // The halt stops the container and keeps it.
    onDestroy: () => {
      const { health: _health, healthCheckedAt: _checkedAt, parked: _parked, ...kept } = observedAdminer();
      containers.containers.splice(0, 1, { ...kept, status: "exited" });
    },
    onApply: (appliedPlan, options) =>
      options === undefined ? Effect.void : rememberAppliedPlan(record.cache, appliedPlan, options),
  });

  // When the whole app restarts.
  const result = await Effect.runPromise(restartApp({}, target).pipe(Effect.provide(harness.layer)));

  // Then the relaunch removed the stopped container, named the service once, and reported it.
  expect(containers.removed).toEqual([String(adminer.name)]);
  expect(containers.containers).toEqual([]);
  expect(result.servicesRemoved).toEqual([String(adminer.name)]);
  const notices = removalNotices(harness);
  expect(notices).toHaveLength(1);
  expect(notices[0]?.body).toContain(String(adminer.name));
  expect(notices[0]?.body).toContain("adminer-data");
  expect(notices[0]?.body).toContain("lando storage:prune");
});

test("a selected restart omits servicesRemoved and publishes no removal notice", async () => {
  // Given an applied service the Landofile no longer defines and its running container.
  const containers = runningContainer();
  const harness = makeHarness({
    plannedApp: desired,
    appliedPlans: [withAdminer],
    resolveAppliedPlan: () => Effect.succeed(appliedPlanRecord(withAdminer)),
    providerOverrides: containers.providerOverrides,
    onDestroy: () => {
      containers.containers.splice(0);
    },
    onApply: () => Effect.void,
  });

  // When only the surviving service restarts.
  const result = await Effect.runPromise(
    restartApp({ services: [web.name] }, target).pipe(Effect.provide(harness.layer)),
  );

  // Then the removed service's container stays, nothing is announced, and the field is absent.
  expect(containers.removed).toEqual([]);
  expect(result.servicesRemoved).toBeUndefined();
  expect(removalNotices(harness)).toEqual([]);
});

test("selected rebuild keeps a removed but still-running service as cleanup evidence", async () => {
  // Given a running service the Landofile no longer defines and its applied record.
  const containers = runningContainer();
  const record = appliedRecord(withAdminer);
  const seen: Array<ApplyOptions | undefined> = [];
  const harness = makeHarness({
    plannedApp: desired,
    providerOverrides: containers.providerOverrides,
    onApply: (appliedPlan, options) => {
      seen.push(options);
      return options === undefined ? Effect.void : rememberAppliedPlan(record.cache, appliedPlan, options);
    },
  });

  // When only the surviving service is rebuilt.
  const result = await Effect.runPromise(
    rebuildApp({ services: [web.name] }, target).pipe(Effect.provide(harness.layer)),
  );

  // Then nothing is swept, nothing is announced, the field is absent, and the record still names
  // the removed service.
  expect(result.servicesRemoved).toBeUndefined();
  expect(removalNotices(harness)).toEqual([]);
  expect(containers.removed).toEqual([]);
  expect(seen[0]?.complete).not.toBe(true);
  expect(Object.keys(record.read()?.services ?? {}).sort()).toEqual(["adminer", "web"]);
  expect(record.read()?.stores).toEqual([{ name: "adminer-data", scope: "app", kind: "data" }]);
});

test("an unfinished accelerated journal refuses a changed mount plan before pruning", async () => {
  // Given an open accelerated attempt and a running container the Landofile no longer defines.
  let listed = 0;
  const removals: string[] = [];
  const harness = await Effect.runPromise(
    recoveryHarness({
      phase: "sessions-ready",
      harnessOptions: {
        providerOverrides: {
          list: () => {
            listed += 1;
            return Effect.succeed([observedAdminer()]);
          },
          bringDownObserved: (observation) =>
            Effect.sync(() => {
              removals.push(String(observation.service));
              return { service: observation.service, action: "removed" as const };
            }),
        },
      },
    }),
  );
  const acceleratedWeb = acceleratedPlan.services[web.name];
  if (acceleratedWeb === undefined) throw new TypeError("Missing accelerated web fixture");
  const changedPlan: AppPlan = makeAppPlanFixture({
    ...acceleratedPlan,
    services: {
      ...acceleratedPlan.services,
      [web.name]: makeServicePlanFixture({
        ...acceleratedWeb,
        mounts: [
          ...acceleratedWeb.mounts,
          {
            type: "bind",
            source: plan.root,
            target: PortablePath.make("/data"),
            readOnly: false,
            realization: "accelerated",
            excludes: [],
            includes: [],
            mountKey: "data-mount",
          },
        ],
      }),
    },
    fileSync: [
      ...acceleratedPlan.fileSync,
      {
        engineId: "mutagen",
        session: {
          ...acceleratedSession,
          mountKey: "data-mount",
          target: {
            _tag: "volume",
            name: fileSyncVolumeName(plan.name, String(web.name), "data-mount"),
            path: PortablePath.make("/data"),
          },
        },
      },
    ],
    primaryService: acceleratedPlan.primaryService,
  });

  // When start runs against a different mount plan.
  const result = await Effect.runPromise(
    Effect.result(
      startApp({}, { plan: changedPlan, root: plan.root, app: acceleratedApp }).pipe(
        Effect.provide(harness.layer),
      ),
    ),
  );

  // Then the journal identity check refuses before any observation or removal.
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) {
    const error: unknown = result.failure;
    expect(error).toMatchObject({ _tag: "FileSyncStartError" });
    if (error instanceof Error) expect(error.message).toContain("mount plan");
  }
  expect(listed).toBe(0);
  expect(removals).toEqual([]);
});
