import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { APP_LABEL, APP_ROOT_LABEL, SERVICE_LABEL } from "@lando/container-runtime/labels";
import { makeLandoPaths } from "@lando/paths";
import { LandofileValidationError, ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlanBase,
  type AppliedAppPlan,
  LANDO_DATA_ROOT_LABEL,
  ProviderId,
  ServiceName,
  appIdentityKey,
} from "@lando/sdk/schema";
import type {
  BringDownOptions,
  ContainerDisposition,
  ProviderRuntimeSnapshot,
  ServiceRuntimeInfo,
} from "@lando/sdk/services";
import {
  AppPlanner,
  ConfigService,
  LandofileService,
  PathsService,
  RuntimeProviderRegistry,
  ScratchAppService,
  StateStore,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppliedAppPlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { Effect, Layer, Result } from "effect";
import { pendingStartBucketSpec } from "../../src/operations/accelerated-start-record.ts";
import { PoweroffStopError, poweroff } from "../../src/operations/poweroff.ts";
import { HostMaintenanceRegistry } from "../../src/runtime/host-maintenance.ts";
import { globalPlanAt, globalTeardownHarness } from "../../src/testing/global-teardown.ts";
import { seedScratchPlan, withDestroyFixture } from "../scratch-app/destroy-fixture.ts";
import { emptySnapshotsLayer } from "./data-mover-support.ts";

const providerId = ProviderId.make("lando");
const dataRoot = await mkdtemp(join(tmpdir(), "lando-poweroff-data-"));
afterAll(() => rm(dataRoot, { recursive: true, force: true }));

const ownerKey = (root: string): string => appIdentityKey("owner", root);

const planAt = (root: string, id = "twin", provider = providerId): AppliedAppPlan =>
  makeAppliedAppPlanFixture({
    id: AppId.make(id),
    name: id,
    slug: id,
    root: AbsolutePath.make(root),
    identity: { appRoot: AbsolutePath.make(root), ownerKey: ownerKey(root) },
    provider,
    services: {},
  });

const serviceAt = (root: string, app: string, status: ServiceRuntimeInfo["status"]): ServiceRuntimeInfo => ({
  app: AppId.make(app),
  appRoot: AbsolutePath.make(root),
  service: ServiceName.make("web"),
  providerId,
  status,
  containerId: `${app}-web`,
  publications: { status: "unknown" as const },
  labels: { [LANDO_DATA_ROOT_LABEL]: dataRoot },
});

const fakeConfigService = Layer.succeed(
  ConfigService,
  ConfigService.of({
    get: <K extends string>(key: K) =>
      Effect.succeed(key === "userDataRoot" ? (dataRoot as never) : (undefined as never)),
    getEffective: () => Effect.succeed({} as never),
  } as never),
);

const makeHarness = async (input: {
  readonly roots: ReadonlyArray<{
    readonly root: string;
    readonly plan: AppliedAppPlan;
    readonly status: ServiceRuntimeInfo["status"];
  }>;
  readonly quiescent?: { readonly root: string; readonly plan: AppliedAppPlan };
  readonly failRoot?: string;
  readonly runtimeObserved?: boolean;
  readonly observationFailure?: ProviderUnavailableError;
  readonly statusFailure?: boolean;
  readonly idle?: boolean;
  readonly holdingPlans?: ReadonlyArray<AppliedAppPlan>;
  readonly globalPlans?: ReadonlyArray<AppliedAppPlan>;
  readonly observedGlobalRoots?: readonly string[];
  readonly legacyRoots?: readonly string[];
  readonly ownershipFailure?: ProviderUnavailableError;
}) => {
  const teardown = await globalTeardownHarness(dataRoot);
  const calls: string[] = [];
  const failures = new Map<string, ProviderUnavailableError>();
  if (input.failRoot !== undefined)
    failures.set(
      input.failRoot,
      new ProviderUnavailableError({
        providerId,
        operation: "destroy",
        message: `Cannot stop the app at ${input.failRoot}.`,
        remediation: "Restore provider access and retry `lando poweroff`.",
      }),
    );
  const plans = new Map(input.roots.map((entry) => [entry.root, entry.plan]));
  const services: ServiceRuntimeInfo[] = input.roots.map((entry) =>
    serviceAt(entry.root, String(entry.plan.id), entry.status),
  );
  for (const root of input.legacyRoots ?? [])
    services.push({ ...serviceAt(root, "legacy", "running"), labels: {} });
  if (input.quiescent !== undefined)
    services.push(serviceAt(input.quiescent.root, String(input.quiescent.plan.id), "exited"));
  const globalServices = (input.observedGlobalRoots ?? []).map((root, index) => {
    const service = `global-${index}`;
    return {
      ...serviceAt(root, "global", "running"),
      service: ServiceName.make(service),
      containerId: service,
      labels: {
        ...serviceAt(root, "global", "running").labels,
        [APP_LABEL]: "global",
        [APP_ROOT_LABEL]: root,
        [SERVICE_LABEL]: service,
      },
    };
  });
  services.push(...globalServices);
  const snapshot: ProviderRuntimeSnapshot = {
    providerId,
    runtimeObservation: { state: input.runtimeObserved === false ? "unobserved" : "running" },
    appliedPlans: [...(input.holdingPlans ?? []), ...(input.globalPlans ?? [])],
    services,
    volumes: [],
  };
  const provider = {
    ...TestRuntimeProvider,
    id: "lando",
    engineIdentity: { endpoint: "unix:///current.sock", fingerprint: "current" },
    appliedPlans: Effect.succeed(snapshot.appliedPlans),
    getStatus: input.statusFailure
      ? Effect.fail(
          new ProviderUnavailableError({
            providerId,
            operation: "getStatus",
            message: "Cannot observe the runtime.",
            remediation: "Restore provider access and retry.",
          }),
        )
      : Effect.succeed({ state: input.idle === true ? ("idle" as const) : ("running" as const) }),
    list: () => Effect.succeed(globalServices),
    listVolumes: () => Effect.succeed([]),
    bringDownObserved: (service: ServiceRuntimeInfo, containers: ContainerDisposition) =>
      Effect.sync(() => {
        calls.push(`${containers}:${service.appRoot}`);
        return { service: service.service, action: containers === "stop" ? "stopped" : "removed" } as const;
      }),
    bringDown: (target: { readonly app: string; readonly plan?: AppPlanBase }, options: BringDownOptions) =>
      Effect.gen(function* () {
        const stop = options.containers === "stop";
        calls.push(`${stop ? "stop" : "destroy"}:${target.plan?.root ?? "global"}`);
        const failure = target.plan === undefined ? undefined : failures.get(String(target.plan.root));
        if (failure !== undefined) return yield* Effect.fail(failure);
        if (!stop) return { kind: "removed" as const, containers: [], volumesRemoved: { data: 0, cache: 0 } };
        // Stop answers for the app's observed containers, as a real provider does.
        const observed = services.filter(
          (service) => service.appRoot === target.plan?.root && service.app === target.app,
        );
        return {
          kind: "stopped" as const,
          containers:
            observed.length > 0
              ? observed.map((service) => ({
                  service: service.service,
                  ...(service.containerId === undefined ? {} : { containerId: service.containerId }),
                  action: service.status === "exited" ? ("already-stopped" as const) : ("stopped" as const),
                }))
              : Object.values(target.plan?.services ?? {}).map((service) => ({
                  service: service.name,
                  action: "stopped" as const,
                })),
        };
      }),
  };
  const registry = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([providerId]),
    appliedStateInventory: () => Effect.succeed({ plans: input.holdingPlans ?? [], unreadable: [] }),
    readAppliedPlanStrict: ({ id, provider }) =>
      Effect.succeed(input.globalPlans?.find((plan) => plan.id === id && plan.provider === provider)),
    observeRuntime:
      input.observationFailure === undefined
        ? Effect.succeed([snapshot])
        : Effect.fail(input.observationFailure),
    appliedPlansFor: (root, { providerId: scope } = {}) => {
      const user =
        (scope === undefined || scope === providerId) && plans.has(root)
          ? [plans.get(root) as AppliedAppPlan]
          : [];
      const global = (input.globalPlans ?? []).filter(
        (plan) =>
          (scope === undefined || plan.provider === scope) &&
          (plan.identity?.appRoot === root || plan.root === root),
      );
      return Effect.succeed([...user, ...global]);
    },
    resolveTeardownEvidence: (root: AbsolutePath) =>
      Effect.succeed(
        plans.has(root)
          ? { kind: "applied" as const, plan: plans.get(root) as AppliedAppPlan }
          : { kind: "absent" as const },
      ),
    resourceOwnership: (_id: ProviderId, root: AbsolutePath) =>
      input.ownershipFailure !== undefined && input.legacyRoots?.includes(root) === true
        ? Effect.fail(input.ownershipFailure)
        : Effect.succeed(undefined),
    select: () => Effect.succeed(provider),
  });
  const scratch = Layer.succeed(
    ScratchAppService,
    ScratchAppService.of({
      kind: "scratch",
      root: Effect.succeed(AbsolutePath.make(dataRoot)),
      ensureRoot: Effect.die("unexpected ensureRoot"),
      synthesizeId: () => Effect.die("unexpected synthesizeId"),
      paths: () => Effect.die("unexpected paths"),
      acquire: () => Effect.die("unexpected acquire"),
      resolveById: () => Effect.die("unexpected resolve"),
      list: () => Effect.succeed([]),
      info: () => Effect.die("unexpected info"),
      start: () => Effect.die("unexpected start"),
      stop: () => Effect.die("unexpected stop"),
      destroy: () => Effect.die("unexpected destroy"),
      gc: () => Effect.die("unexpected gc"),
    }),
  );
  const runtime = Layer.succeed(
    HostMaintenanceRegistry,
    HostMaintenanceRegistry.of({
      maintainers: [
        {
          pluginId: "@lando/test",
          id: "runtime",
          teardown: () => {
            calls.push("runtime");
            return Effect.succeed({ state: "stopped", pid: 4242 });
          },
        },
      ],
    }),
  );
  const invalidLandofile = new LandofileValidationError({
    message: "The current Landofile is invalid.",
    remediation: "Fix the current Landofile before applying it.",
    file: ".lando.yml",
    issues: [{ path: [], message: "invalid test fixture" }],
  });
  const fakeLandofile = Layer.succeed(
    LandofileService,
    LandofileService.of({ discover: Effect.fail(invalidLandofile) }),
  );
  const planner = Layer.succeed(
    AppPlanner,
    AppPlanner.of({ plan: () => Effect.die("no desired plan may be built during poweroff inventory") }),
  );
  const layer = Layer.mergeAll(
    Layer.succeed(PathsService, makeLandoPaths({ userDataRoot: dataRoot })),
    teardown.layer,
    emptySnapshotsLayer,
    fakeConfigService,
    scratch,
    runtime,
    fakeLandofile,
    planner,
    Layer.succeed(RuntimeProviderRegistry, registry as never),
  );
  return { layer, calls, events: teardown.events, routeRoots: teardown.routeRoots };
};

const withRoots = async <A>(
  use: (roots: { readonly a: string; readonly b: string; readonly quiet: string }) => Promise<A>,
): Promise<A> => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "lando-poweroff-")));
  const a = join(parent, "a");
  const b = join(parent, "b");
  const quiet = join(parent, "quiet");
  await Promise.all(
    [a, b, quiet].map((root) =>
      Bun.write(join(root, ".lando.yml"), `name: ${root === quiet ? "quiet" : "twin"}\n`),
    ),
  );
  try {
    return await use({ a, b, quiet });
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
};

const runtimeStopped = { stopped: [{ plugin: "@lando/test", pid: 4242 }], notStopped: [] };

describe("poweroff operation", () => {
  test.each(["user", "global"] as const)(
    "skips a %s app on another engine without blocking shutdown",
    async (kind) => {
      await withRoots(async ({ a, b, quiet }) => {
        const other = { engineIdentity: { endpoint: "tcp://secret@old.example:2375", fingerprint: "old" } };
        const user = { ...planAt(a, "first"), ...(kind === "user" ? other : {}) };
        const global = { ...globalPlanAt(AbsolutePath.make(quiet)), ...(kind === "global" ? other : {}) };
        const harness = await makeHarness({
          roots: [
            { root: a, plan: user, status: "running" },
            { root: b, plan: planAt(b, "second"), status: "running" },
          ],
          globalPlans: [global],
        });
        const result = await Effect.runPromise(poweroff().pipe(Effect.provide(harness.layer)));
        const skipped = result.apps.filter((app) => app.outcome === "skipped");
        expect(skipped).toMatchObject([{ kind, appRoot: kind === "user" ? a : quiet, providerId }]);
        const reason = skipped[0]?.reason;
        expect(reason).toContain("tcp://old.example:2375");
        expect(reason).toContain("unix:///current.sock");
        expect(reason).not.toContain("secret");
        expect(reason).toContain(
          kind === "global"
            ? "lando global:destroy --provider=lando --yes"
            : "lando destroy --provider=lando --keep-data --yes",
        );
        expect(harness.calls).not.toContain(`stop:${kind === "user" ? a : quiet}`);
        expect(harness.calls).toContain(`stop:${b}`);
        if (kind === "user")
          expect(result.apps.find((app) => app.kind === "global")?.outcome).toBe("stopped");
        expect(harness.calls.at(-1)).toBe("runtime");
        expect(result.backgroundServices).toEqual(runtimeStopped);
      });
    },
  );
  test("skips a scratch on another engine and destroys the next scratch", () =>
    withDestroyFixture({ appliedPlan: "other-engine" }, async (f) => {
      const id = AppId.make("scratch-next-654321");
      const instanceRoot = join(dirname(f.instanceRoot), id);
      const root = AbsolutePath.make(join(instanceRoot, "root"));
      await mkdir(root, { recursive: true });
      await seedScratchPlan(instanceRoot, { ...f.plan, id, root });
      f.entries.set(id, { ...f.entry, id, rootPath: root });
      const harness = await makeHarness({ roots: [] });
      const result = await Effect.runPromise(
        Effect.flatMap(ScratchAppService, (scratch) =>
          poweroff({ keepGlobal: true, yes: true }).pipe(
            Effect.provideService(ScratchAppService, scratch),
            Effect.provide(harness.layer),
          ),
        ).pipe(Effect.provide(f.layer)),
      );
      expect(result.apps.filter((app) => app.kind === "scratch")).toMatchObject([
        { appId: f.id, outcome: "skipped", reason: expect.stringContaining("tcp://old.example:2375") },
        { appId: id, outcome: "destroyed" },
      ]);
      // Nothing was kept running here, so it does not hold the managed runtime up.
      expect(result.keptScratchApps).toBe(0);
      expect([...f.entries.keys()]).toEqual([f.id]);
      expect(f.receipt()?.id).toBe(f.id);
    }));
  test.each(["unreadable", "missing"] as const)(
    "stops labeled apps with an %s ownership inventory",
    async (state) => {
      await withRoots(async ({ a, b, quiet }) => {
        const harness = await makeHarness({
          roots: [{ root: a, plan: planAt(a), status: "running" }],
          legacyRoots: [b, quiet],
          ...(state === "unreadable"
            ? {
                ownershipFailure: new ProviderUnavailableError({
                  providerId,
                  operation: "resource-ownership",
                  message: "Resource ownership inventory could not be read.",
                  remediation: "Restore readable provider plugin state.",
                }),
              }
            : {}),
        });

        const result = await Effect.runPromise(poweroff().pipe(Effect.provide(harness.layer), Effect.result));

        if (state === "unreadable") {
          if (Result.isSuccess(result)) throw new Error("Poweroff unexpectedly reported success.");
          const error = result.failure;
          if (!(error instanceof PoweroffStopError)) throw error;
          expect(error.apps.filter(({ kind }) => kind === "user")).toMatchObject([
            { appRoot: a, outcome: "stopped", appId: "twin", providerId },
          ]);
          expect(error.failures).toMatchObject([
            {
              providerId,
              _tag: "ProviderUnavailableError",
              message: expect.stringMatching(/ownership inventory/i),
              remediation: "Restore readable provider plugin state.",
            },
          ]);
          expect(harness.calls).not.toContain("runtime");
        } else {
          expect(Result.isSuccess(result)).toBe(true);
        }
        expect(harness.calls.filter((call) => call.startsWith("stop:") && call !== "stop:global")).toEqual([
          `stop:${a}`,
        ]);
      });
    },
  );
  test("stops two apps with the same id at different roots", async () => {
    await withRoots(async ({ a, b, quiet }) => {
      const harness = await makeHarness({
        roots: [
          { root: a, plan: planAt(a), status: "running" },
          { root: b, plan: planAt(b), status: "running" },
        ],
        quiescent: { root: quiet, plan: planAt(quiet, "quiet") },
      });
      const result = await Effect.runPromise(poweroff().pipe(Effect.provide(harness.layer)));
      const users = result.apps.filter((app) => app.kind === "user");
      expect(users.map((app) => app.appRoot).sort()).toEqual([a, b].sort());
      expect(users.every((app) => app.outcome === "stopped")).toBe(true);
      expect(harness.calls.filter((call) => call.startsWith("stop:"))).toHaveLength(2);
      expect(harness.calls).not.toContain(`stop:${quiet}`);
    });
  });

  test("stops an unknown container while skipping a confirmed quiescent app", async () => {
    await withRoots(async ({ a, quiet }) => {
      const harness = await makeHarness({
        roots: [{ root: a, plan: planAt(a), status: "unknown" }],
        quiescent: { root: quiet, plan: planAt(quiet, "quiet") },
      });
      const result = await Effect.runPromise(poweroff().pipe(Effect.provide(harness.layer)));
      expect(result.apps.filter((app) => app.kind === "user").map((app) => app.appId)).toEqual(["twin"]);
      expect(harness.calls).not.toContain(`stop:${quiet}`);
      expect(harness.calls.filter((call) => call.startsWith("stop:"))).toEqual([`stop:${a}`]);
    });
  });

  test("continues past one user failure and skips global and runtime teardown", async () => {
    await withRoots(async ({ a, b }) => {
      const harness = await makeHarness({
        roots: [
          { root: a, plan: planAt(a), status: "running" },
          { root: b, plan: planAt(b), status: "running" },
        ],
        failRoot: a,
      });
      const result = await Effect.runPromise(poweroff().pipe(Effect.result, Effect.provide(harness.layer)));
      expect(result._tag).toBe("Failure");
      if (result._tag !== "Failure") throw new Error("expected a typed poweroff failure");
      if (result.failure._tag !== "PoweroffStopError")
        throw new TypeError(`expected PoweroffStopError, received ${result.failure._tag}`);
      expect(result.failure).toMatchObject({
        _tag: "PoweroffStopError",
        failures: [
          {
            kind: "user",
            appRoot: a,
            _tag: "ProviderUnavailableError",
            providerId: "lando",
          },
        ],
      });
      expect(result.failure.apps.some((app) => app.kind === "user" && app.appRoot === b)).toBe(true);
      expect(result.failure.apps.find((app) => app.kind === "global")?.outcome).toBe("skipped");
      expect(harness.calls).not.toContain("runtime");
    });
  });

  test("keeps the global app and runtime service even when its placement conflicts", async () => {
    await withRoots(async ({ a }) => {
      const globalRoot = makeLandoPaths({ userDataRoot: dataRoot }).globalAppRoot;
      const harness = await makeHarness({
        roots: [{ root: a, plan: planAt(a), status: "running" }],
        globalPlans: [planAt(globalRoot, "global"), planAt(globalRoot, "global", ProviderId.make("docker"))],
      });
      const result = await Effect.runPromise(
        poweroff({ keepGlobal: true }).pipe(Effect.provide(harness.layer)),
      );
      expect(result.keptGlobalApp).toBe(true);
      expect(harness.calls).not.toContain("runtime");
      expect(result.apps.find((app) => app.kind === "global")?.outcome).toBe("skipped");
    });
  });

  test("aggregates conflicting global placement before any global mutation", async () => {
    const globalRoot = makeLandoPaths({ userDataRoot: dataRoot }).globalAppRoot;
    const harness = await makeHarness({
      roots: [],
      globalPlans: [
        planAt(globalRoot, "global", providerId),
        planAt(globalRoot, "global", ProviderId.make("docker")),
      ],
    });
    const result = await Effect.runPromise(poweroff().pipe(Effect.result, Effect.provide(harness.layer)));
    expect(result._tag).toBe("Failure");
    if (result._tag !== "Failure") throw new Error("expected a typed poweroff failure");
    if (result.failure._tag !== "PoweroffStopError")
      throw new TypeError(`expected PoweroffStopError, received ${result.failure._tag}`);
    expect(result.failure.failures).toMatchObject([
      { kind: "global", appId: "global", _tag: "AppResolveError" },
    ]);
    expect(harness.calls).not.toContain("runtime");
  });

  test.each(["container", "applied plan"] as const)(
    "stops the global root discovered from the %s",
    async (source) => {
      await withRoots(async ({ a, b }) => {
        const harness = await makeHarness({
          roots: [],
          globalPlans: [globalPlanAt(AbsolutePath.make(source === "container" ? b : a))],
          ...(source === "container" ? { observedGlobalRoots: [a, a] } : {}),
        });

        const result = await Effect.runPromise(poweroff().pipe(Effect.result, Effect.provide(harness.layer)));

        expect(result).toMatchObject({
          _tag: "Success",
          success: { apps: [{ kind: "global", appRoot: a, providerId, outcome: "stopped" }] },
        });
        expect(harness.events.filter((event) => event._tag === "pre-global-stop")).toMatchObject([
          { app: { root: a }, triggeredBy: "apps:poweroff" },
        ]);
        expect(harness.routeRoots).toEqual([a]);
      });
    },
  );

  test("refuses multiple discovered global roots before stopping containers or withdrawing routes", async () => {
    await withRoots(async ({ a, b }) => {
      const harness = await makeHarness({ roots: [], observedGlobalRoots: [b, a] });

      const result = await Effect.runPromise(poweroff().pipe(Effect.result, Effect.provide(harness.layer)));

      expect(result).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "PoweroffStopError",
          failures: [
            { kind: "global", _tag: "AppResolveError", message: expect.stringContaining(`${a}, ${b}`) },
          ],
        },
      });
      expect(harness.calls).toEqual([]);
      expect(harness.routeRoots).toEqual([]);
    });
  });

  test("fails a provider with recorded holdings when its runtime status check fails", async () => {
    await withRoots(async ({ a }) => {
      const harness = await makeHarness({
        roots: [],
        runtimeObserved: false,
        statusFailure: true,
        holdingPlans: [planAt(a)],
      });
      const result = await Effect.runPromise(poweroff().pipe(Effect.result, Effect.provide(harness.layer)));
      expect(result._tag).toBe("Failure");
      if (result._tag !== "Failure") throw new Error("expected a typed poweroff failure");
      if (result.failure._tag !== "PoweroffStopError")
        throw new TypeError(`expected PoweroffStopError, received ${result.failure._tag}`);
      expect(result.failure.failures).toMatchObject([
        {
          providerId: "lando",
          _tag: "ProviderUnavailableError",
          kind: "user",
          appId: "lando",
        },
      ]);
      expect(result.failure.apps.find((app) => app.kind === "global")?.outcome).toBe("skipped");
      expect(harness.calls).not.toContain("runtime");
    });
  });

  test("does not fail an unobserved provider that holds nothing", async () => {
    await withRoots(async () => {
      const harness = await makeHarness({
        roots: [],
        runtimeObserved: false,
        idle: true,
      });
      const result = await Effect.runPromise(poweroff().pipe(Effect.provide(harness.layer)));
      expect(result.backgroundServices).toEqual(runtimeStopped);
      expect(harness.calls).toEqual(["runtime"]);
    });
  });

  test.each(["running", "idle", "unavailable"] as const)(
    "classifies failed inventory without holdings when provider status is %s",
    async (status) => {
      const harness = await makeHarness({
        roots: [],
        idle: status === "idle",
        statusFailure: status === "unavailable",
        observationFailure: new ProviderUnavailableError({
          providerId,
          operation: "observeRuntime",
          message: "The container inventory could not be read.",
          remediation: "Restore provider access and retry.",
        }),
      });
      const result = await Effect.runPromise(poweroff().pipe(Effect.result, Effect.provide(harness.layer)));
      if (status === "running") {
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: {
            _tag: "PoweroffStopError",
            failures: [{ providerId, _tag: "ProviderUnavailableError" }],
          },
        });
        expect(harness.calls).not.toContain("runtime");
      } else {
        expect(result).toMatchObject({ _tag: "Success" });
      }
    },
  );

  test("reports every unreadable accelerated-start journal and keeps the runtime running", async () => {
    await withRoots(async () => {
      const harness = await makeHarness({ roots: [] });
      const probe = await Effect.runPromise(
        StateStore.pipe(
          Effect.flatMap((store) => store.open(pendingStartBucketSpec("inventory.json"))),
          Effect.provide(harness.layer),
        ),
      );
      const journalPath = join(dirname(probe.path), `${"a".repeat(64)}.json`);
      await mkdir(dirname(journalPath), { recursive: true });
      await writeFile(journalPath, "{ not a journal");
      try {
        const result = await Effect.runPromise(poweroff().pipe(Effect.result, Effect.provide(harness.layer)));

        expect(result._tag).toBe("Failure");
        if (result._tag !== "Failure") throw new Error("expected a typed poweroff failure");
        if (result.failure._tag !== "PoweroffStopError")
          throw new TypeError(`expected PoweroffStopError, received ${result.failure._tag}`);
        expect(result.failure.failures).toMatchObject([
          {
            appId: journalPath,
            providerId: "journals",
            _tag: "ProviderUnavailableError",
          },
        ]);
        expect(harness.calls).not.toContain("runtime");
      } finally {
        await rm(journalPath, { force: true });
      }
    });
  });

  test("stops the runtime service once, after every app and the global stop", async () => {
    await withRoots(async ({ a }) => {
      const harness = await makeHarness({
        roots: [{ root: a, plan: planAt(a), status: "running" }],
      });
      const result = await Effect.runPromise(poweroff().pipe(Effect.provide(harness.layer)));
      expect(harness.routeRoots).toContain(makeLandoPaths({ userDataRoot: dataRoot }).globalAppRoot);
      expect(result.backgroundServices).toEqual(runtimeStopped);
      expect(harness.calls.filter((call) => call === "runtime")).toHaveLength(1);
      expect(harness.calls.at(-1)).toBe("runtime");
    });
  });
});
