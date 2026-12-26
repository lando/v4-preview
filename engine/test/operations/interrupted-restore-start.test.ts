import { expect, test } from "bun:test";
import { ProviderUnavailableError, type VolumeOperationError } from "@lando/sdk/errors";
import {
  type AppPlan,
  type AppPlanBase,
  type DataStorePlan,
  GlobalConfig,
  PortablePath,
  ServiceName,
  planAppIdentity,
} from "@lando/sdk/schema";
import {
  AppPlanner,
  ConfigService,
  EnvironmentValueResolver,
  type RuntimeProviderShape,
  type ServiceRuntimeInfo,
  StateStore,
} from "@lando/sdk/services";
import {
  TestRouterService,
  TestRuntimeProvider,
  makeAppPlanFixture,
  makeServicePlanFixture,
} from "@lando/sdk/test";
import {
  type VolumePublicationOperation,
  readVolumePublication,
} from "@lando/state-store/volume-publication";
import { Effect, Layer, Schema } from "effect";
import { prepareServiceCertificates } from "../../src/lifecycle/service-certificates.ts";
import { globalRebuild } from "../../src/operations/global-rebuild.ts";
import { globalRestart } from "../../src/operations/global-restart.ts";
import { globalStart } from "../../src/operations/global-start.ts";
import { rebuildApp } from "../../src/operations/rebuild.ts";
import { restartApp } from "../../src/operations/restart.ts";
import { startApp } from "../../src/operations/start.ts";
import { selectPreparedProvider } from "../../src/providers/prepared.ts";
import { applyScratchStartup } from "../../src/scratch-app/startup.ts";
import { makeTestStateStore, recordInterruptedPublication } from "../../src/testing/state-store.ts";
import { databaseRuntime } from "./data-version-support.ts";
import { plan as basePlan, makeHarness, web } from "./start-progress-topology-support.ts";
import {
  db,
  prerequisite,
  queue,
  queueStore,
  fixture as resetFixture,
  desired as resetPlan,
  resetProvider,
  volume,
} from "./storage-reset-app-support.ts";

const store: DataStorePlan = { name: "shared-data", scope: "app", kind: "data" };
const key = `coord:${store.name}`;
const mount = {
  type: "volume" as const,
  store: store.name,
  target: PortablePath.make("/data"),
  readOnly: false,
};
const app = (overrides: Partial<AppPlan> = {}): AppPlan => {
  return makeAppPlanFixture({
    ...basePlan,
    services: { [web.name]: makeServicePlanFixture({ ...web, mounts: [mount] }) },
    stores: [store],
    primaryService: basePlan.primaryService,
    ...overrides,
  });
};

const reports = ServiceName.make("reports");
const withSharer = () => {
  const { services } = app();
  return {
    ...services,
    [reports]: makeServicePlanFixture({ ...web, name: reports, mounts: [mount], endpoints: [] }),
  };
};

const cutShort = "An earlier restore of volume shared-data was cut short, and Lando could not finish it: ";

const down = new ProviderUnavailableError({
  providerId: "lando",
  operation: "test",
  message: "unreachable",
  remediation: "Connect.",
});

const fixture = async (
  input: {
    readonly plan?: AppPlan;
    readonly record?: VolumePublicationOperation | false;
    /** A restore is cut short only once the command has begun to stop services. */
    readonly cutShortLate?: boolean;
    readonly verdict?: "finished-swap" | "discarded-staging" | "nothing-to-do";
    readonly status?: "absent" | "running" | "exited";
    /** A second service of the app that is running on the same volume. */
    readonly sharer?: boolean;
    readonly appliedPlan?: AppPlan;
    readonly foreign?: ReadonlyArray<{ readonly id: string; readonly name: string; readonly helper?: true }>;
    readonly provider?: Partial<RuntimeProviderShape>;
  } = {},
) => {
  const desired = input.plan ?? app(input.sharer === true ? { services: withSharer() } : {});
  const appliedPlan = input.appliedPlan ?? desired;
  const { appRoot } = planAppIdentity(desired);
  const stateStore = makeTestStateStore();
  const steps: string[] = [];
  let status = input.status ?? "absent";
  let sharing = input.sharer === true;
  const cutShort = recordInterruptedPublication(stateStore.service, {
    key,
    nativeName: store.name,
    generation: "gen-1",
    operation: input.record || "restore-archive",
  });
  if (input.record !== false && input.cutShortLate !== true) await Effect.runPromise(cutShort);
  const own = "own-container";
  const stopped = (service?: ServiceName) => {
    if (service !== reports && status === "running") status = "exited";
    if (service !== web.name) sharing = false;
    steps.push(service === undefined ? "stop" : `stop ${service}`);
  };
  const runtimeOf = (service: ServiceName): ServiceRuntimeInfo => {
    const { containerId: _containerId, ...runtime } = databaseRuntime(desired, service);
    const observed = service === reports ? (sharing ? "running" : "exited") : status;
    return {
      ...runtime,
      appRoot,
      status: observed,
      ...(observed === "absent" ? {} : { containerId: service === reports ? "reports-container" : own }),
    };
  };
  const harness = makeHarness({
    plannedApp: desired,
    appliedPlans: status === "absent" ? [] : [appliedPlan],
    resolveAppliedPlan: () => Effect.succeed(status === "absent" ? undefined : appliedPlan),
    stateStore,
    locateVolume: () =>
      Effect.succeed({
        coordinationKey: key,
        nativeName: store.name,
        presence: "present",
        identity: {
          coordinationKey: key,
          nativeName: store.name,
          generation: "gen-1",
          ownerRoot: appRoot,
          origin: "created",
        },
      }),
    inspect: ({ service }) => Effect.sync(() => runtimeOf(service)),
    onPublish: (event) =>
      Effect.sync(() => {
        if (event._tag === "pre-init" || event._tag === "pre-start") steps.push(event._tag);
      }).pipe(
        Effect.andThen(
          input.cutShortLate === true && (event._tag === "pre-stop" || event._tag === "pre-service-stop")
            ? Effect.orDie(cutShort)
            : Effect.void,
        ),
      ),
    onStop: ({ service }) => stopped(service),
    onDestroy: () => stopped(),
    onApply: () => {
      steps.push("apply");
      status = "running";
      sharing = input.sharer === true;
    },
    providerOverrides: {
      list: () =>
        Effect.sync(() =>
          Object.values(desired.services)
            .map(({ name }) => runtimeOf(name))
            .filter((row) => row.status !== "absent"),
        ),
      capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true },
      pullArtifact: ({ ref }) =>
        Effect.sync(() => {
          steps.push("pull");
          return { ref, providerId: desired.provider, digest: ref.slice(ref.indexOf("@") + 1) };
        }),
      volumeHolders: () =>
        Effect.sync(() => {
          steps.push("holders");
          return [
            ...(status === "absent"
              ? []
              : [{ id: own, name: "app-web-1", ...(status === "exited" ? { idle: true as const } : {}) }]),
            ...(sharing ? [{ id: "reports-container", name: "app-reports-1" }] : []),
            ...(input.foreign ?? []),
          ];
        }),
      run: () =>
        Effect.sync(() => {
          steps.push(`finish while ${status}`);
          return {
            exitCode: 0,
            stdout: `lando-volume-reconcile:${input.verdict ?? "finished-swap"}\n`,
            stderr: "",
          };
        }),
      ...input.provider,
    },
  });
  const target = {
    root: desired.root,
    plan: desired,
    app: { kind: "user" as const, id: desired.id, root: desired.root },
  };
  return {
    ...harness,
    desired,
    target,
    steps,
    stateStore,
    infos: () =>
      harness.events.flatMap((event) =>
        event._tag === "message.info" && event.body.includes("interrupted") ? [event.body] : [],
      ),
    recorded: async () => (await Effect.runPromise(readVolumePublication(stateStore.service, key))) !== null,
  };
};

test("a start finishes a restore killed mid-swap before any init event or create", async () => {
  const f = await fixture();
  await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer)));
  expect(f.steps).toEqual(["pull", "holders", "finish while absent", "pre-init", "pre-start", "apply"]);
  expect(f.infos()).toEqual(["Finished an interrupted restore of web."]);
  expect(await f.recorded()).toBe(false);
});

test("a start names the data upgrade it finishes, not a restore", async () => {
  const f = await fixture({ record: "upgrade" });
  await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer)));
  expect(f.infos()).toEqual(["Finished an interrupted upgrade of web."]);
  expect(await f.recorded()).toBe(false);
});

test("a start discards unused staging and says the old data is unchanged", async () => {
  const f = await fixture({ verdict: "discarded-staging", record: "import" });
  await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer)));
  expect(f.infos()).toEqual(["Discarded an interrupted import of web; its previous data is unchanged."]);
  expect(await f.recorded()).toBe(false);
});

test("a volume that turns out complete clears its record silently", async () => {
  const f = await fixture({ verdict: "nothing-to-do" });
  await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer)));
  expect(f.infos()).toEqual([]);
  expect(await f.recorded()).toBe(false);
});

test("a volume no single service stands for is named itself", async () => {
  const other = ServiceName.make("worker");
  const base = app();
  const service = base.services[web.name];
  if (service === undefined) throw new Error("expected web");
  const f = await fixture({
    record: "import",
    plan: app({ services: { ...base.services, [other]: { ...service, name: other } } }),
  });
  await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer)));
  expect(f.infos()).toEqual(["Finished an interrupted import of volume shared-data."]);
});

test("a start without a record asks the engine nothing about the volume's containers", async () => {
  const f = await fixture({ record: false, status: "running" });
  await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer)));
  expect(f.steps).toEqual(["pre-init", "pre-start", "apply"]);
});

test.each([[{}], [{ services: [web.name] }]])(
  "a start stops the app's own running database, finishes the restore, then starts it (%j)",
  async (options) => {
    const f = await fixture({ status: "running" });
    await Effect.runPromise(startApp(options, f.target).pipe(Effect.provide(f.layer)));
    expect(f.steps).toEqual([
      "pull",
      "holders",
      "stop web",
      "pull",
      "holders",
      "finish while exited",
      "pre-init",
      "pre-start",
      "apply",
    ]);
    expect(f.infos()).toEqual([
      "Stopped web to finish an interrupted restore.",
      "Finished an interrupted restore of web.",
    ]);
    expect(await f.recorded()).toBe(false);
  },
);

test("a start stops only the service sharing a stopped database's volume", async () => {
  const f = await fixture({ status: "exited", sharer: true });
  await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer)));
  expect(f.steps.filter((step) => step.startsWith("stop"))).toEqual(["stop reports"]);
  expect(f.steps.indexOf("finish while exited")).toBeGreaterThan(f.steps.indexOf("stop reports"));
  expect(f.steps.indexOf("finish while exited")).toBeLessThan(f.steps.indexOf("apply"));
  expect(await f.recorded()).toBe(false);
});

test("a database container whose configuration changed is stopped before it is replaced", async () => {
  const appliedPlan = app({
    services: { [web.name]: makeServicePlanFixture({ ...web, mounts: [mount], command: ["old"] }) },
  });
  const f = await fixture({ status: "running", appliedPlan });
  await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer)));
  const order = ["stop web", "finish while exited", "apply"].map((step) => f.steps.indexOf(step));
  expect(order).toEqual([...order].sort((left, right) => left - right));
  expect(order[0]).toBeGreaterThanOrEqual(0);
});

test.each([startApp, restartApp, rebuildApp])(
  "a selected command that excludes the service using the volume changes nothing (%p)",
  async (run) => {
    const f = await fixture({ status: "running", sharer: true });
    const error = await Effect.runPromise(
      run({ services: [web.name] }, f.target).pipe(Effect.provide(f.layer), Effect.flip),
    );
    expect(error).toMatchObject({
      _tag: "VolumeOperationError",
      message: `${cutShort}reports is using the volume and isn't part of this command.`,
      remediation: "To stop reports, finish the restore, and start everything again, run `lando start`.",
      inUseBy: ["reports"],
    });
    expect(f.steps).toEqual(["pull", "holders"]);
    expect(await f.recorded()).toBe(true);
  },
);

test("a container that isn't Lando's blocks before the app's own services are stopped", async () => {
  const f = await fixture({ status: "running", foreign: [{ id: "x", name: "adminer" }] });
  const error = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer), Effect.flip));
  expect(error).toMatchObject({ message: `${cutShort}adminer is using the volume.` });
  expect(f.steps).toEqual(["pull", "holders"]);
});

test("a start that cannot finish it after stopping the database says so", async () => {
  const f = await fixture({
    status: "running",
    provider: { run: () => Effect.succeed({ exitCode: 1, stdout: "", stderr: "No space left on device" }) },
  });
  const error = await Effect.runPromise(startApp({}, f.target).pipe(Effect.provide(f.layer), Effect.flip));
  expect(error).toMatchObject({
    message: `${cutShort}Lando's storage helper failed: No space left on device. The services this command stopped are still stopped.`,
    remediation: "Check that the container runtime has free disk space, then run `lando start`.",
  });
  expect(f.steps).toContain("stop web");
  expect(f.steps).not.toContain("apply");
});

test.each([
  ["restart", {}],
  ["restart", { services: [web.name] }],
  ["rebuild", {}],
  ["rebuild", { services: [web.name] }],
] as const)("%s %j finishes it between its own stop and the create", async (operation, options) => {
  const f = await fixture({ status: "running" });
  const relaunch = operation === "restart" ? restartApp : rebuildApp;
  await Effect.runPromise(relaunch(options, f.target).pipe(Effect.provide(f.layer)));
  const finished = f.steps.indexOf("finish while exited");
  expect(finished).toBeGreaterThan(f.steps.findIndex((step) => step.startsWith("stop")));
  expect(finished).toBeLessThan(f.steps.indexOf("apply"));
  expect(f.steps.findIndex((step) => step.startsWith("stop"))).toBeGreaterThanOrEqual(0);
  expect(f.infos()).toEqual(["Finished an interrupted restore of web."]);
  expect(await f.recorded()).toBe(false);
});

test.each([
  ["restart", {}],
  ["restart", { services: [web.name] }],
  ["rebuild", {}],
] as const)("%s %j that cannot finish it after its stop says what is down", async (operation, options) => {
  const relaunch = operation === "restart" ? restartApp : rebuildApp;
  const f = await fixture({
    status: "running",
    provider: { run: () => Effect.succeed({ exitCode: 1, stdout: "", stderr: "No space left on device" }) },
  });
  const error = await Effect.runPromise(
    relaunch(options, f.target).pipe(Effect.provide(f.layer), Effect.flip),
  );
  expect(error).toMatchObject({
    _tag: "VolumeOperationError",
    message: expect.stringContaining("The services this command stopped are still stopped."),
    remediation: "Check that the container runtime has free disk space, then run `lando start`.",
  });
  expect(f.steps.some((step) => step.startsWith("stop"))).toBe(true);
  expect(f.steps).not.toContain("apply");
  expect(await f.recorded()).toBe(true);
});

test.each([
  ["restart", {}],
  ["restart", { services: [web.name] }],
  ["rebuild", {}],
  ["rebuild", { services: [web.name] }],
] as const)("%s %j of a stopped app never claims that it stopped anything", async (operation, options) => {
  const f = await fixture({
    status: "exited",
    cutShortLate: true,
    foreign: [{ id: "x", name: "adminer" }],
    provider: {
      bringDown: (target) =>
        Effect.succeed({
          kind: "stopped",
          containers: Object.values(target.plan?.services ?? {}).map(({ name }) => ({
            service: name,
            containerId: "own-container",
            action: "already-stopped",
          })),
        }),
    },
  });
  const relaunch = operation === "restart" ? restartApp : rebuildApp;
  const error = await Effect.runPromise(
    relaunch(options, f.target).pipe(Effect.provide(f.layer), Effect.flip),
  );
  expect(error).toMatchObject({
    message: `${cutShort}adminer is using the volume.`,
    remediation: "Stop adminer, then retry.",
  });
});

test("a selected start finishes it before the create", async () => {
  const f = await fixture();
  await Effect.runPromise(startApp({ services: [web.name] }, f.target).pipe(Effect.provide(f.layer)));
  expect(f.steps.indexOf("finish while absent")).toBeGreaterThanOrEqual(0);
  expect(f.steps.indexOf("finish while absent")).toBeLessThan(f.steps.indexOf("apply"));
  expect(await f.recorded()).toBe(false);
});

test.each([
  [
    "a running container that isn't Lando's",
    { foreign: [{ id: "x", name: "adminer" }] },
    "adminer is using the volume.",
    "Stop adminer, then retry.",
  ],
  [
    "another Lando operation",
    { foreign: [{ id: "h", name: "lando-helper", helper: true }] },
    "another Lando operation (lando-helper) is still working on the volume.",
    "Wait for that operation to finish, then retry.",
  ],
  [
    "a missing helper image",
    { provider: { pullArtifact: () => Effect.fail(down) } },
    "Lando's storage helper image is not available.",
    "Check network access to the container registry, then retry.",
  ],
  [
    "a full disk",
    {
      provider: {
        run: () => Effect.succeed({ exitCode: 1, stdout: "", stderr: "No space left on device" }),
      },
    },
    "Lando's storage helper failed: No space left on device.",
    "Check that the container runtime has free disk space, then retry.",
  ],
  [
    "an engine that cannot answer",
    { provider: { volumeHolders: () => Effect.fail(down) } },
    "the container runtime could not report the state of the volume and its containers.",
    "Run `lando doctor` to check the container runtime, then retry.",
  ],
] as const)(
  "%s fails the start before anything opens the volume",
  async (_label, input, reason, remediation) => {
    for (const run of [startApp, restartApp]) {
      const f = await fixture({ ...input, status: run === startApp ? "absent" : "exited" });
      const error = await Effect.runPromise(run({}, f.target).pipe(Effect.provide(f.layer), Effect.flip));
      expect(error).toMatchObject({
        _tag: "VolumeOperationError",
        store: store.name,
        message: `${cutShort}${reason}`,
        remediation,
      } satisfies Partial<VolumeOperationError>);
      expect(f.steps).not.toContain("pre-init");
      expect(f.steps.some((step) => step.startsWith("stop"))).toBe(false);
      expect(f.steps).not.toContain("apply");
      expect(await f.recorded()).toBe(true);
    }
  },
);

const configLayer = Layer.succeed(
  ConfigService,
  ConfigService.of({
    load: Effect.succeed(Schema.decodeUnknownSync(GlobalConfig)({})),
    get: (name) => Effect.succeed(Schema.decodeUnknownSync(GlobalConfig)({})[name]),
  }),
);

test("a scratch start finishes it before the create, and a foreign container stops it", async () => {
  const run = (f: Awaited<ReturnType<typeof fixture>>) =>
    Effect.gen(function* () {
      const provider = yield* selectPreparedProvider(f.desired);
      const { plan, certificates } = yield* prepareServiceCertificates(f.desired);
      yield* applyScratchStartup(
        { id: "scratch", plan, certificates },
        {
          provider,
          environmentResolver: yield* EnvironmentValueResolver,
          stateStore: yield* StateStore,
          router: TestRouterService,
        },
      );
    }).pipe(Effect.provide(Layer.merge(f.layer, configLayer)));
  const f = await fixture();
  await Effect.runPromise(run(f));
  expect(f.steps).toEqual(["pull", "holders", "finish while absent", "apply"]);
  expect(await f.recorded()).toBe(false);

  const blocked = await fixture({ foreign: [{ id: "x", name: "adminer" }] });
  const error = await Effect.runPromise(run(blocked).pipe(Effect.flip));
  expect(error).toMatchObject({
    _tag: "ScratchAppError",
    remediation: "Stop adminer, then retry.",
    cause: { _tag: "VolumeOperationError" },
  });
  expect(blocked.steps).not.toContain("apply");
});

test.each([
  ["restart", true],
  ["restart", false],
  ["rebuild", true],
  ["rebuild", false],
] as const)(
  "a global %s that cannot finish it names the global start command only after a stop (services running: %s)",
  async (operation, running) => {
    const stateStore = makeTestStateStore();
    let applied: () => AppPlanBase | undefined = () => undefined;
    const harness = makeHarness({
      globalServiceIds: ["mail"],
      readAppliedPlanStrict: ({ id }) => Effect.sync(() => (id === "global" ? applied() : undefined)),
      stateStore,
      locateVolume: () =>
        Effect.succeed({ coordinationKey: key, nativeName: store.name, presence: "present" }),
      providerOverrides: {
        capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true },
        pullArtifact: () => Effect.fail(down),
      },
    });
    const { globalPlan } = harness.globalAdmission;
    applied = () => {
      const recorded = harness.globalAdmission.appliedPlan();
      return recorded === undefined ? undefined : { ...recorded, identity: planAppIdentity(recorded) };
    };
    const mail = globalPlan.services[ServiceName.make("mail")];
    if (mail === undefined) throw new Error("expected mail");
    const plan = {
      ...globalPlan,
      services: { [mail.name]: { ...mail, mounts: [mount] } },
      stores: [store],
    };
    const error = await Effect.runPromise(
      Effect.gen(function* () {
        if (running) yield* globalStart();
        yield* recordInterruptedPublication(stateStore.service, { key, nativeName: store.name });
        return yield* Effect.flip(
          operation === "restart" ? Effect.asVoid(globalRestart()) : Effect.asVoid(globalRebuild()),
        );
      }).pipe(
        Effect.provide(
          Layer.merge(
            harness.layer,
            Layer.succeed(AppPlanner, AppPlanner.of({ plan: () => Effect.succeed(plan) })),
          ),
        ),
      ),
    );
    if (error._tag !== "VolumeOperationError") throw error;
    expect(error.message.includes("The services this command stopped are still stopped.")).toBe(running);
    expect(error.remediation).toBe(
      `Check network access to the container registry, then ${running ? "run `lando global:start`" : "retry"}.`,
    );
  },
);

test.each([true, false])(
  "a storage reset that cannot finish a restore of another volume says it stopped something only if it did (running: %s)",
  async (running) => {
    const stateStore = makeTestStateStore();
    const provider = resetProvider();
    const app = resetFixture({
      provider,
      harness: {
        stateStore,
        onPublish: (event) =>
          event._tag !== "pre-service-stop"
            ? Effect.void
            : provider.locateVolume(volume(queueStore)).pipe(
                Effect.flatMap(({ coordinationKey, nativeName }) =>
                  recordInterruptedPublication(stateStore.service, { key: coordinationKey, nativeName }),
                ),
                Effect.orDie,
              ),
        providerOverrides: { pullArtifact: () => Effect.fail(down) },
      },
    });
    await app.seed();
    if (!running)
      await Effect.runPromise(
        provider.bringDown({ app: app.target.plan.id, plan: app.target.plan }, { containers: "stop" }),
      );
    const error = await app.refuse();
    expect(error._tag).toBe("VolumeOperationError");
    expect(error.message.includes("are still stopped")).toBe(running);
  },
);

test("a storage reset stops a worker that starts after the source build to finish a restore", async () => {
  const stateStore = makeTestStateStore();
  const provider = resetProvider();
  const worker = ServiceName.make("worker");
  const database = resetPlan.services[db];
  if (database === undefined) throw new Error("expected db");
  const wanted = makeAppPlanFixture({
    ...resetPlan,
    primaryService: resetPlan.primaryService,
    services: {
      ...resetPlan.services,
      [db]: makeServicePlanFixture({
        ...database,
        extensions: {
          "@lando/core/service-features": { buildSteps: [{ phase: "app", command: "install" }] },
        },
      }),
      [worker]: makeServicePlanFixture({
        ...prerequisite,
        name: worker,
        provenance: { derivedFrom: "db" },
      }),
    },
  });
  const app = resetFixture({
    wanted,
    provider,
    harness: {
      stateStore,
      providerOverrides: {
        capabilities: { ...TestRuntimeProvider.capabilities, artifactPull: true },
        pullArtifact: ({ ref }) =>
          Effect.succeed({ ref, providerId: wanted.provider, digest: ref.slice(ref.indexOf("@") + 1) }),
        run: () =>
          Effect.succeed({ exitCode: 0, stdout: "lando-volume-reconcile:finished-swap\n", stderr: "" }),
      },
    },
  });
  await app.seed();
  const { coordinationKey, nativeName } = await Effect.runPromise(provider.locateVolume(volume(queueStore)));
  await Effect.runPromise(
    recordInterruptedPublication(stateStore.service, { key: coordinationKey, nativeName }),
  );
  await app.reset({ services: [db, worker], scope: { kind: "service" } });
  expect(await Effect.runPromise(readVolumePublication(stateStore.service, coordinationKey))).toBeNull();
  for (const name of [db, queue, worker]) expect((await app.inspect(name)).status).toBe("running");
});
