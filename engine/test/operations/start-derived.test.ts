import { expect, test } from "bun:test";
import { mergeAppliedPlan } from "@lando/container-runtime/plan";
import {
  type AppPlan,
  type AppliedAppPlan,
  PortablePath,
  ServiceName,
  type VolumeIdentity,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import { DateTime, Effect, Layer, Stream } from "effect";
import { rebuildApp } from "../../src/operations/rebuild.ts";
import { restartApp } from "../../src/operations/restart.ts";
import { startApp } from "../../src/operations/start.ts";
import * as Builds from "../../src/services/build-orchestrator.ts";
import { byTag, makeHarness, plan, web } from "./start-progress-topology-support.ts";
import { fixture, resetProvider, volumeMount, webStore } from "./storage-reset-app-support.ts";

const source = {
  ...web,
  extensions: {
    "@lando/core/service-features": {
      buildSteps: [
        { phase: "app", command: "install" },
        { phase: "app", command: "migrate" },
      ],
    },
  },
};
const worker = {
  ...web,
  name: ServiceName.make("worker"),
  provenance: { derivedFrom: "web" },
  command: ["jobs"],
  endpoints: [],
};
const plannedApp = { ...plan, services: { web: source, worker } };
const target = (desired: AppPlan) => ({
  plan: desired,
  root: desired.root,
  app: { kind: "user" as const, id: desired.id, root: desired.root },
});

test("one start hook sequence surrounds both waves and final route publication", async () => {
  const desired: AppPlan = {
    ...plannedApp,
    routes: [
      {
        hostname: "web.test-start.lndo.site",
        priority: 2,
        scheme: "http",
        service: web.name,
        endpoint: 3000,
        backend: { service: web.name, protocol: "http", port: 3000 },
      },
    ],
  };
  const calls: string[] = [];
  const harness = makeHarness({
    plannedApp: desired,
    onPublish: (event) =>
      Effect.sync(() => {
        if (["pre-app-start", "pre-start", "post-app-start", "post-start"].includes(event._tag))
          calls.push(event._tag);
      }),
    onApply: (wave) => {
      if (wave.id === plan.id) calls.push(...Object.keys(wave.services));
    },
    afterApplyRoutes: Effect.sync(() => calls.push("routes")),
  });
  await Effect.runPromise(startApp({}, target(desired)).pipe(Effect.provide(harness.layer)));
  expect(calls).toEqual([
    "pre-app-start",
    "pre-start",
    "web",
    "worker",
    "routes",
    "post-app-start",
    "post-start",
  ]);
});

test.each([false, true])(
  "failed migration leaves only real applied state and a retry starts the worker (prior: %s)",
  async (prior) => {
    const old = { ...worker, name: ServiceName.make("retired") };
    let record: AppliedAppPlan | undefined = prior
      ? appliedPlanRecord({
          ...plan,
          services: { [web.name]: web, [worker.name]: { ...worker, command: ["old"] }, [old.name]: old },
        })
      : undefined;
    const calls: string[] = [];
    let exitCode = 7;
    const harness = makeHarness({
      plannedApp,
      resolveAppliedPlan: () => Effect.succeed(record),
      readAppliedPlanStrict: () => Effect.succeed(record),
      inspect: ({ service }) =>
        Effect.succeed({
          app: plan.id,
          service,
          providerId: plan.provider,
          containerId: `stable-${service}`,
          lastStartedAt: DateTime.toDate(DateTime.makeUnsafe(-10_000)),
          status: "running" as const,
          publications: { status: "unknown" as const },
        }),
      onApply: (incoming, options) => {
        calls.push(`apply:${Object.keys(incoming.services).join(",")}`);
        record = mergeAppliedPlan(record, options?.recordedPlan ?? incoming, options);
      },
      providerOverrides: {
        execStream: (service, command) => {
          const step = command.command.at(-1);
          calls.push(`${service.service}:${step}`);
          return Stream.make({ exitCode: step === "migrate" ? exitCode : 0 });
        },
      },
    });
    const start = startApp({}, target(plannedApp)).pipe(
      Effect.provide(Builds.layer.pipe(Layer.provide(harness.layer))),
      Effect.provide(harness.layer),
    );
    const failure = await Effect.runPromise(Effect.flip(start));
    expect(failure).toMatchObject({ _tag: "BuildPhaseFailedError", failures: [{ exitCode: 7 }] });
    expect(calls).toEqual(["apply:web", "web:install", "web:migrate"]);
    expect(record?.services[web.name]).toBeDefined();
    expect(record?.services[worker.name]?.command).toEqual(prior ? ["old"] : undefined);
    expect(record?.services[old.name]).toBeUndefined();
    exitCode = 0;
    calls.length = 0;
    await Effect.runPromise(start);
    expect(calls).toEqual(["apply:web", "web:migrate", "apply:worker"]);
    expect(Object.keys(record?.services ?? {})).toEqual(["web", "worker"]);
    expect(record?.services[worker.name]?.command).toEqual(["jobs"]);
    calls.length = 0;
    await Effect.runPromise(start);
    expect(calls).toEqual(["apply:web", "apply:worker"]);
  },
);

test.each([
  ["start", startApp],
  ["restart", restartApp],
  ["rebuild", rebuildApp],
] as const)("selected %s stops before applying and builds before the worker", async (name, operation) => {
  const calls: string[] = [];
  const harness = makeHarness({
    plannedApp,
    onStop: (row) => calls.push(`stop:${row.service}`),
    onApply: (wave, options) => {
      calls.push(`apply:${Object.keys(wave.services)}:${options?.reconcile}`);
      expect(options?.complete).toBeUndefined();
      expect(Object.keys(options?.completionPlan?.services ?? {})).toEqual(["web", "worker"]);
    },
    onBuildApp: (wave, options) => {
      if (wave.services[web.name]) calls.push(`build:web:${options?.force === true}`);
    },
    applyOutcome: (wave) => ({
      changed: true,
      services: wave.services[web.name] ? { web: { action: "started" } } : { worker: { action: "kept" } },
    }),
  });
  const result = await Effect.runPromise(
    operation({ services: [web.name, worker.name] }, target(plannedApp)).pipe(Effect.provide(harness.layer)),
  );
  const force = name === "rebuild";
  expect(calls).toEqual([
    ...(name === "start" ? [] : ["stop:worker", "stop:web"]),
    `apply:web:${force}`,
    `build:web:${force}`,
    `apply:worker:${force}`,
  ]);
  expect(result.servicesStarted.map(({ name, container }) => [name, container?.action])).toEqual([
    ["web", "started"],
    ["worker", "kept"],
  ]);
});

test("the worker and its consumers have a separate apply tree after the source build", async () => {
  const consumer = {
    ...source,
    name: ServiceName.make("consumer"),
    dependsOn: [
      { service: worker.name, condition: "service_started" as const, required: true },
      { service: web.name, condition: "service_healthy" as const, required: true },
    ],
  };
  const readiness = {
    kind: "command" as const,
    command: ["check-web"],
    intervalSeconds: 0,
    timeoutSeconds: 5,
    retries: 1,
  };
  const desired = { ...plan, services: { web: { ...source, readiness }, worker, consumer } };
  const calls: string[] = [];
  const harness = makeHarness({
    plannedApp: desired,
    exec: ({ service }) =>
      Effect.sync(() => {
        calls.push(`probe:${service}`);
        return { exitCode: 0, stdout: "", stderr: "" };
      }),
    onPublish: (event) =>
      Effect.sync(() => {
        if (event._tag === "task.tree.start" && event.parentId.startsWith("apply-"))
          calls.push(event.children.map(({ id }) => id).join(","));
      }),
    providerOverrides: {
      execStream: ({ service }, command) => {
        calls.push(`${service}:${command.command.at(-1)}`);
        return Stream.make({ exitCode: 0 });
      },
    },
  });
  await Effect.runPromise(
    startApp({}, target(desired)).pipe(
      Effect.provide(Builds.layer.pipe(Layer.provide(harness.layer))),
      Effect.provide(harness.layer),
    ),
  );
  expect(calls).toEqual([
    "web",
    "web:install",
    "web:migrate",
    "worker,consumer",
    "probe:web",
    "consumer:install",
    "consumer:migrate",
    "probe:web",
  ]);
  const trees = byTag(harness.events, "task.tree.start").filter(({ parentId }) =>
    parentId.startsWith("apply-"),
  );
  expect(new Set(trees.map(({ parentId }) => parentId)).size).toBe(2);
  const builds = byTag(harness.events, "task.tree.start").filter(({ parentId }) =>
    parentId.startsWith("build-app-"),
  );
  expect(new Set(builds.map(({ parentId }) => parentId)).size).toBe(2);
  const built = harness.events.findIndex(
    (event) => event._tag === "task.tree.complete" && event.parentId.startsWith("build-app-"),
  );
  expect(built).toBeGreaterThan(0);
  expect(harness.events.slice(built + 1).find((event) => event === trees[1])).toBeDefined();
});

test("selected restart combines creation notices across waves", async () => {
  const harness = makeHarness({
    plannedApp,
    applyOutcome: (wave) => ({
      changed: true,
      services: Object.fromEntries(
        Object.keys(wave.services).map((name) => [name, { action: "created" as const }]),
      ),
    }),
  });
  await Effect.runPromise(
    restartApp({ services: [web.name, worker.name] }, target(plannedApp)).pipe(Effect.provide(harness.layer)),
  );
  const notices = byTag(harness.events, "message.info").filter(({ body }) => body.includes("created"));
  expect(notices).toHaveLength(1);
  expect(notices[0]?.body).toContain("web");
  expect(notices[0]?.body).toContain("worker");
});

test("worker-only start never activates or builds the source; without app steps both apply together", async () => {
  for (const selected of [true, false]) {
    const desired = selected ? plannedApp : { ...plan, services: { web, worker } };
    const calls: string[][] = [];
    const harness = makeHarness({
      plannedApp: desired,
      onApply: (wave, options) => {
        expect(options?.activationServices).toBeUndefined();
        calls.push(Object.keys(wave.services));
      },
      onBuildApp: (wave) => {
        if (selected) expect(wave.services[web.name]).toBeUndefined();
      },
    });
    await Effect.runPromise(
      startApp(selected ? { services: [worker.name] } : {}, target(desired)).pipe(
        Effect.provide(harness.layer),
      ),
    );
    expect(calls).toEqual([selected ? ["worker"] : ["web", "worker"]]);
  }
});

test("a whole start removes only departed containers and commits all three waves in desired order", async () => {
  const dependsOn = [{ service: worker.name, condition: "service_started" as const, required: true }];
  const api = { ...source, name: ServiceName.make("api"), dependsOn };
  const jobs = { ...worker, name: ServiceName.make("jobs"), provenance: { derivedFrom: "api" }, dependsOn };
  const retired = { ...web, name: ServiceName.make("retired") };
  const desired = { ...plan, services: { jobs, worker, api, web: source } };
  const prior = { ...plan, services: { worker, web, retired } };
  const provider = resetProvider();
  await Effect.runPromise(Effect.scoped(provider.apply(prior, { reconcile: false })));
  const before = await Effect.runPromise(provider.inspect({ app: plan.id, service: worker.name }));
  const calls: string[] = [];
  let record = appliedPlanRecord(prior);
  const harness = makeHarness({
    plannedApp: desired,
    resolveAppliedPlan: () => Effect.succeed(record),
    readAppliedPlanStrict: () => Effect.succeed(record),
    inspect: provider.inspect,
    providerOverrides: { list: provider.list, bringDownObserved: provider.bringDownObserved },
    apply: (wave, options) =>
      provider.apply(wave, options).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            calls.push(`apply:${Object.keys(wave.services)}`);
            record = mergeAppliedPlan(record, options.recordedPlan ?? wave, options);
            expect(record.services[retired.name]).toBeUndefined();
            expect(options.activationServices).toEqual([jobs.name, worker.name, api.name, web.name]);
          }),
        ),
      ),
    onBuildApp: (wave) => {
      for (const name of [web.name, api.name]) if (wave.services[name]) calls.push(`build:${name}`);
    },
  });
  const result = await Effect.runPromise(startApp({}, target(desired)).pipe(Effect.provide(harness.layer)));
  expect(calls).toEqual(["apply:web", "build:web", "apply:worker,api", "build:api", "apply:jobs"]);
  expect(result.servicesRemoved).toEqual(["retired"]);
  expect(Object.keys(record.services)).toEqual(["jobs", "worker", "api", "web"]);
  const after = await Effect.runPromise(provider.inspect({ app: plan.id, service: worker.name }));
  expect(after.containerId).toBe(before.containerId);
  expect(after.lastStartedAt).toEqual(before.lastStartedAt);
});

test("a worker can mount a shared data volume created in the source apply", async () => {
  const mounts = [
    { type: "volume" as const, store: "data", target: PortablePath.make("/data"), readOnly: false },
  ];
  const desired: AppPlan = {
    ...plan,
    stores: [{ name: "data", scope: "app", kind: "data" }],
    services: { [web.name]: { ...source, mounts }, [worker.name]: { ...worker, mounts } },
  };
  const identity: VolumeIdentity = {
    coordinationKey: "daemon/data",
    nativeName: "data",
    generation: "first",
    ownerRoot: plan.root,
    origin: "created",
  };
  const calls: string[][] = [];
  const harness = makeHarness({
    plannedApp: desired,
    locateVolume: () =>
      Effect.succeed({
        coordinationKey: identity.coordinationKey,
        nativeName: identity.nativeName,
        ...(calls.length === 0 ? { presence: "absent" as const } : { identity }),
      }),
    apply: (wave, options) =>
      Effect.gen(function* () {
        calls.push(Object.keys(wave.services));
        if (calls.length === 1) yield* options.onVolumeCreated?.(identity) ?? Effect.void;
        return { changed: true, createdVolumes: calls.length === 1 ? [identity] : [] };
      }),
  });
  await Effect.runPromise(startApp({}, target(desired)).pipe(Effect.provide(harness.layer)));
  expect(calls).toEqual([["web"], ["worker"]]);
});

test("storage reset starts both holders around the build without deleting the recreated volume again", async () => {
  const mounts = [volumeMount(webStore, "/data")];
  const wanted: AppPlan = {
    ...plan,
    services: { [web.name]: { ...source, mounts }, [worker.name]: { ...worker, mounts } },
    stores: [{ name: webStore, scope: "service", kind: "data" }],
  };
  const provider = resetProvider();
  const calls: string[] = [];
  const reset = fixture({
    wanted,
    provider,
    harness: {
      apply: (wave, options) => {
        calls.push(`apply:${Object.keys(wave.services)}`);
        return provider.apply(wave, options);
      },
      onBuildApp: (wave) => {
        if (wave.services[web.name]) calls.push("build");
      },
    },
  });
  await reset.seed();
  const generation = await reset.generation(webStore);
  const result = await reset.reset({ services: [web.name, worker.name], scope: { kind: "service" } });
  expect(calls).toEqual(["apply:web", "build", "apply:worker"]);
  expect(result.storage.reset.map(({ store }) => store)).toEqual([webStore]);
  expect(await reset.generation(webStore)).not.toBe(generation);
});
