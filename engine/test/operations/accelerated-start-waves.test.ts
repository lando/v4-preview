import { expect, test } from "bun:test";
import { mergeAppliedPlan } from "@lando/container-runtime/plan";
import { FileSyncDriftError } from "@lando/sdk/errors";
import {
  type AppPlan,
  type AppliedAppPlan,
  type FileSyncSessionInfo,
  FileSyncSessionRef,
  PortablePath,
  ServiceName,
  appliedPlanRecord,
  hasStructuralFileSyncCoverage,
} from "@lando/sdk/schema";
import { Effect, Layer, Stream } from "effect";
import { readPendingAcceleratedStart } from "../../src/operations/accelerated-start-journal.ts";
import { destroyApp } from "../../src/operations/destroy.ts";
import { previewAppChanges } from "../../src/operations/preview-changes.ts";
import { rebuildApp } from "../../src/operations/rebuild.ts";
import { restartApp } from "../../src/operations/restart.ts";
import { startApp } from "../../src/operations/start.ts";
import { stopApp } from "../../src/operations/stop.ts";
import { resetAppStorage } from "../../src/operations/storage-reset-app.ts";
import * as Builds from "../../src/services/build-orchestrator.ts";
import {
  acceleratedPlan,
  app,
  recoveryHarness,
  session,
  target,
} from "./accelerated-start-recovery-support.ts";
import { web } from "./start-progress-topology-support.ts";
import { resetProvider, volume } from "./storage-reset-app-support.ts";

const owner = acceleratedPlan.services[web.name];
if (owner === undefined) throw new TypeError("fixture requires web");
const worker = ServiceName.make("worker");
const desired: AppPlan = {
  ...acceleratedPlan,
  services: {
    [web.name]: {
      ...owner,
      extensions: { "@lando/core/service-features": { buildSteps: [{ phase: "app", command: "install" }] } },
    },
    [worker]: {
      ...owner,
      name: worker,
      command: ["jobs"],
      user: "1000:1000",
      mounts: [
        ...owner.mounts,
        { type: "volume", store: "queue", target: PortablePath.make("/app/queue"), readOnly: false },
      ],
      provenance: { derivedFrom: web.name },
      endpoints: [],
    },
  },
  stores: [{ name: "queue", scope: "service", kind: "data" }],
  fileSync: [
    ...acceleratedPlan.fileSync,
    {
      engineId: "mutagen",
      session: {
        ...session,
        service: worker,
        excludes: ["queue", ".git"],
        target: { ...session.target, name: "test-start-worker-app-mount" },
      },
    },
  ],
  fileSyncPolicy: {
    engineId: "mutagen",
    reason: "default-engine",
    services: {
      web: { mode: "accelerated", reason: "default-engine" },
      worker: { mode: "accelerated", reason: "default-engine" },
    },
  },
};
const launch = { ...target, plan: desired };

test("the last apply settles the journal before the worker's own failing build", async () => {
  const service = desired.services[worker];
  if (!service) throw new TypeError("missing worker fixture");
  const full = {
    ...desired,
    services: {
      ...desired.services,
      [worker]: {
        ...service,
        extensions: {
          "@lando/core/service-features": { buildSteps: [{ phase: "app", command: "fail" }] },
        },
      },
    },
  };
  const harness = await Effect.runPromise(
    recoveryHarness({
      phase: "absent",
      harnessOptions: {
        plannedApp: full,
        providerOverrides: {
          execStream: ({ service }) => Stream.make({ exitCode: service === worker ? 7 : 0 }),
        },
      },
    }),
  );
  const layer = Layer.provideMerge(Builds.layer, harness.layer);
  const failure = await Effect.runPromise(
    Effect.flip(startApp({}, { ...launch, plan: full }).pipe(Effect.provide(layer))),
  );
  expect(failure).toMatchObject({ _tag: "BuildPhaseFailedError", failures: [{ exitCode: 7 }] });
  expect(await Effect.runPromise(readPendingAcceleratedStart(app).pipe(Effect.provide(layer)))).toBeNull();
});

const failedBuild = async (prior?: AppliedAppPlan, services?: readonly ServiceName[]) => {
  let record = prior;
  let exitCode = 7;
  const applied: string[][] = [];
  const disposed: string[] = [];
  const harness = await Effect.runPromise(
    recoveryHarness({
      phase: "absent",
      harnessOptions: {
        plannedApp: desired,
        resolveAppliedPlan: () => Effect.succeed(record),
        readAppliedPlanStrict: () => Effect.succeed(record),
        onApply: (wave, options) => {
          applied.push(Object.keys(wave.services));
          record = mergeAppliedPlan(record, options?.recordedPlan ?? wave, options);
        },
        onDestroy: (_, options) => {
          if (options.removeState) record = undefined;
        },
        disposeFileSyncTargets: (plan) =>
          Effect.sync(() => {
            expect(hasStructuralFileSyncCoverage(plan)).toBe(true);
            for (const { session } of plan.fileSync) disposed.push(session.service);
          }),
        providerOverrides: {
          execStream: () => Stream.make({ exitCode }),
          list: () =>
            Effect.succeed(
              record === undefined
                ? []
                : [
                    {
                      app: desired.id,
                      appRoot: desired.root,
                      service: web.name,
                      providerId: desired.provider,
                      containerId: "web-only",
                      status: "running" as const,
                      publications: { status: "unknown" as const },
                    },
                  ],
            ),
          inspectAppliedFileSync: () => {
            if (record === undefined) return Effect.succeed({ status: "missing" as const });
            if (!hasStructuralFileSyncCoverage(record)) return Effect.succeed({ status: "unknown" as const });
            return Effect.succeed({
              status: "accelerated" as const,
              engineId: "mutagen",
              sessions: record.fileSync.map(({ session }) => session),
            });
          },
        },
      },
    }),
  );
  const layer = Layer.provideMerge(Builds.layer, harness.layer);
  const failure = await Effect.runPromise(
    startApp(services ? { services } : {}, launch).pipe(Effect.flip, Effect.provide(layer)),
  );
  expect(failure).toMatchObject({ _tag: "BuildPhaseFailedError", failures: [{ exitCode: 7 }] });
  expect(applied).toEqual([["web"]]);
  expect(harness.sessions.map(({ service }) => service)).toEqual([web.name, worker]);
  expect(record?.services[worker]).toEqual(prior?.services[worker]);
  expect(record?.fileSync.map(({ session }) => session.service)).toEqual([web.name]);
  expect(record?.fileSyncPolicy?.services[worker]).toBeUndefined();
  applied.length = 0;
  exitCode = 0;
  return { ...harness, layer, applied, disposed, record: () => record };
};

test("adding sync to an existing worker retains its old command and data mount on build failure", async () => {
  const data = {
    type: "volume" as const,
    store: "data",
    target: PortablePath.make("/data"),
    readOnly: false,
  };
  const prior = appliedPlanRecord({
    ...acceleratedPlan,
    services: { [web.name]: owner, [worker]: { ...web, name: worker, command: ["old"], mounts: [data] } },
    stores: [{ name: "data", scope: "service", kind: "data" }],
  });
  const { record, layer } = await failedBuild(prior);
  expect(record()?.services[worker]?.mounts).toContainEqual(data);
  const refusal = await Effect.runPromise(
    Effect.flip(stopApp({ services: [worker] }, launch).pipe(Effect.provide(layer))),
  );
  expect(refusal._tag).toBe("FileSyncStopError");
});

test.each([
  ["start", startApp],
  ["restart", restartApp],
  ["rebuild", rebuildApp],
] as const)("selected %s cannot bypass an unfinished accelerated activation", async (name, operation) => {
  const { layer, applied } = await failedBuild();
  const error = await Effect.runPromise(
    Effect.flip(operation({ services: [web.name] }, launch).pipe(Effect.provide(layer))),
  );
  expect(error._tag).toBe("FileSyncStartError");
  if (name === "start" && error._tag === "FileSyncStartError") {
    expect(error.message).toContain("lando start");
    expect(error.remediation).toContain("lando destroy --keep-data");
  }
  expect(applied).toEqual([]);
  const previewed = await Effect.runPromise(
    Effect.flip(
      previewAppChanges({ operation: name, services: [web.name] }, launch).pipe(Effect.provide(layer)),
    ),
  );
  expect(previewed).toMatchObject({ _tag: error._tag, message: error.message });
});

const haltedRelaunch = async (
  options: { readonly late?: boolean; readonly conflictedPaths?: readonly string[] } = {},
) => {
  const mutations: string[] = [];
  let sessions: FileSyncSessionInfo[] = [];
  let observations = 0;
  const harness = await Effect.runPromise(
    recoveryHarness({
      phase: "absent",
      engineOverrides: options.late
        ? {
            // The first app inventory is healthy. The next read must catch the halt before stop.
            listSessions: () =>
              Effect.sync(() =>
                observations++ === 0
                  ? sessions.map((entry) => ({ ...entry, status: "running" as const }))
                  : sessions,
              ),
          }
        : {},
      harnessOptions: {
        plannedApp: desired,
        appliedPlans: [desired],
        resolveAppliedPlan: () => Effect.succeed(desired),
        appliedFileSyncState: "accelerated",
        onStop: ({ service }) => mutations.push(`stop:${service}`),
        onDestroy: () => mutations.push("destroy"),
        onApply: (wave) => {
          mutations.push(...Object.keys(wave.services).map((service) => `apply:${service}`));
        },
      },
    }),
  );
  sessions = harness.sessions;
  const initial = sessions[0];
  const spec = desired.fileSync[1]?.session;
  if (initial === undefined || spec === undefined) throw new TypeError("missing sync fixtures");
  harness.sessions.splice(
    0,
    1,
    {
      ...initial,
      status: "errored",
      detail: "Mutagen halted because the source was emptied.",
      ...(options.conflictedPaths === undefined ? {} : { conflictedPaths: options.conflictedPaths }),
    },
    { ...initial, ...spec, spec, ref: FileSyncSessionRef.make("worker") },
  );
  return { ...harness, mutations };
};

for (const [name, relaunch] of [
  ["restart", restartApp],
  ["rebuild", rebuildApp],
] as const) {
  for (const [scope, options] of [
    ["whole", {}],
    ["selected", { services: [web.name] }],
  ] as const) {
    test.each([false, true])(
      `${scope} ${name} refuses halted sync before changing containers (late: %p)`,
      async (late) => {
        const { layer, mutations, calls } = await haltedRelaunch({ late });
        const failure = await Effect.runPromise(
          relaunch(options, launch).pipe(Effect.flip, Effect.provide(layer)),
        );
        expect(failure).toMatchObject({
          _tag: "FileSyncStartError",
          remediation: "Mutagen halted because the source was emptied.",
        });
        expect(mutations).toEqual([]);
        if (!late) expect(calls).toEqual([]);
      },
    );
  }
}

test("restart preserves conflicting paths when refusing an errored sync", async () => {
  const conflictedPaths = ["sites/default/settings.php", "vendor/autoload.php"];
  const { layer, mutations, calls } = await haltedRelaunch({ conflictedPaths });
  const failure = await Effect.runPromise(restartApp({}, launch).pipe(Effect.flip, Effect.provide(layer)));
  expect(failure).toMatchObject({ _tag: "FileSyncDriftError", conflictedPaths });
  expect({ mutations, calls }).toEqual({ mutations: [], calls: [] });
});

test.each([
  ["restart", restartApp],
  ["rebuild", rebuildApp],
] as const)("selected %s leaves an unselected halted sync session alone", async (_, relaunch) => {
  const { layer, mutations, calls, sessions } = await haltedRelaunch();
  if (sessions[0] === undefined) throw new TypeError("missing halted sync fixture");
  const halted = { ...sessions[0] };
  await Effect.runPromise(relaunch({ services: [worker] }, launch).pipe(Effect.provide(layer)));
  expect(mutations).toContain("apply:worker");
  expect(mutations.filter((mutation) => !mutation.endsWith(":worker"))).toEqual([]);
  expect(calls).not.toContain("terminate:old");
  expect(sessions[0]).toEqual(halted);
});

test.each([false, true])(
  "retry reuses both sessions and settles only after the worker applies (selected: %p)",
  async (selected) => {
    const services = selected ? [web.name, worker] : undefined;
    const { layer, applied, sessions, record } = await failedBuild(undefined, services);
    const original = [...sessions];
    const pending = await Effect.runPromise(readPendingAcceleratedStart(app).pipe(Effect.provide(layer)));
    expect(pending?.phase).toBe("apply-intent");
    expect(pending?.services).toEqual(services);
    await Effect.runPromise(startApp(services ? { services } : {}, launch).pipe(Effect.provide(layer)));
    expect(applied).toEqual([["web"], ["worker"]]);
    expect(sessions).toEqual(original);
    expect(await Effect.runPromise(readPendingAcceleratedStart(app).pipe(Effect.provide(layer)))).toBeNull();
    expect(record()?.services[worker]?.command).toEqual(["jobs"]);
  },
);

test("stop drains and destroy disposes both sessions without a worker record", async () => {
  const { layer, calls, disposed, record, sessions } = await failedBuild();
  expect(record()?.services[worker]).toBeUndefined();
  await Effect.runPromise(stopApp({}, launch).pipe(Effect.provide(layer)));
  expect(calls).toContain("drain");
  await Effect.runPromise(destroyApp({}, launch).pipe(Effect.provide(layer)));
  expect(sessions).toEqual([]);
  expect(disposed.sort()).toEqual(["web", "worker"]);
});

test("a new mount plan cannot rotate an unfinished accelerated start", async () => {
  const { layer, applied, disposed } = await failedBuild();
  const direct = { ...acceleratedPlan, services: { web }, fileSync: [] };
  const error = await Effect.runPromise(
    Effect.flip(startApp({}, { ...target, plan: direct }).pipe(Effect.provide(layer))),
  );
  expect(error._tag).toBe("FileSyncStartError");
  expect(disposed).toEqual([]);
  expect(applied).toEqual([]);
});

test("a failed build after switching to direct mounts leaves no worker or sync sessions on record", async () => {
  const { fileSyncPolicy: _, ...rest } = desired;
  const direct: AppPlan = {
    ...rest,
    services: Object.fromEntries(
      Object.values(desired.services).map((service) => [
        service.name,
        {
          ...service,
          mounts: service.mounts.map((mount) =>
            mount.type === "bind" ? { ...mount, realization: "passthrough" as const } : mount,
          ),
        },
      ]),
    ),
    fileSync: [],
  };
  let record: AppliedAppPlan | undefined = appliedPlanRecord(desired);
  const applied: string[][] = [];
  const harness = await Effect.runPromise(
    recoveryHarness({
      phase: "absent",
      harnessOptions: {
        plannedApp: direct,
        resolveAppliedPlan: () => Effect.succeed(record),
        readAppliedPlanStrict: () => Effect.succeed(record),
        onApply: (wave, options) => {
          applied.push(Object.keys(wave.services));
          record = mergeAppliedPlan(record, options?.recordedPlan ?? wave, options);
        },
        onDestroy: (_, options) => {
          if (options.removeState) record = undefined;
        },
        providerOverrides: {
          execStream: () => Stream.make({ exitCode: 7 }),
          inspectAppliedFileSync: () =>
            Effect.succeed(
              record === undefined
                ? { status: "missing" as const }
                : {
                    status: "accelerated" as const,
                    engineId: "mutagen",
                    sessions: record.fileSync.map(({ session }) => session),
                  },
            ),
        },
      },
    }),
  );
  const [first] = harness.sessions;
  const spec = desired.fileSync[1]?.session;
  if (first === undefined || spec === undefined) throw new TypeError("missing session fixture");
  harness.sessions.push({ ...first, service: worker, spec, ref: FileSyncSessionRef.make("worker") });
  const failure = await Effect.runPromise(
    startApp({}, { ...launch, plan: direct }).pipe(
      Effect.flip,
      Effect.provide(Layer.provideMerge(Builds.layer, harness.layer)),
    ),
  );
  expect(failure).toMatchObject({ _tag: "BuildPhaseFailedError", failures: [{ exitCode: 7 }] });
  expect(harness.calls).toContain("dispose");
  expect(applied).toEqual([["web"]]);
  expect(Object.keys(record?.services ?? {})).toEqual(["web"]);
  expect(record?.fileSync).toEqual([]);
});

test.each([
  [web.name, false],
  [worker, false],
  [worker, true],
] as const)(
  "an interruption during %s apply re-gates the whole start (changed build: %p)",
  async (at, edit) => {
    const tail = {
      ...web,
      name: ServiceName.make("tail"),
      endpoints: [],
      dependsOn: [web.name, worker].map((service) => ({
        service,
        condition: "service_started" as const,
        required: true,
      })),
    };
    const full = { ...desired, services: { ...desired.services, tail } };
    const attempt = { ...launch, plan: full };
    const applied: string[][] = [];
    let record: AppliedAppPlan | undefined;
    const harness = await Effect.runPromise(
      recoveryHarness({
        phase: "absent",
        harnessOptions: {
          plannedApp: full,
          resolveAppliedPlan: () => Effect.succeed(record),
          readAppliedPlanStrict: () => Effect.succeed(record),
          providerOverrides: {
            execStream: (_, command) =>
              Stream.make({ exitCode: command.command.includes("new-step") ? 7 : 0 }),
            inspectAppliedFileSync: () =>
              Effect.succeed(
                record === undefined
                  ? { status: "missing" as const }
                  : {
                      status: "accelerated" as const,
                      engineId: "mutagen",
                      sessions: record.fileSync.map(({ session }) => session),
                    },
              ),
          },
          onApply: (wave, options) => {
            applied.push(Object.keys(wave.services));
            if (
              wave.services[at] &&
              applied.length === (at === worker ? 2 : 1) &&
              record?.services[at] === undefined
            ) {
              return Effect.interrupt;
            }
            record = mergeAppliedPlan(record, options?.recordedPlan ?? wave, options);
          },
        },
      }),
    );
    const layer = Layer.provideMerge(Builds.layer, harness.layer);
    const result = await Effect.runPromiseExit(startApp({}, attempt).pipe(Effect.provide(layer)));
    expect(result._tag).toBe("Failure");
    const pending = () =>
      Effect.runPromise(readPendingAcceleratedStart(app).pipe(Effect.provide(harness.layer)));
    expect((await pending())?.phase).toBe("apply-intent");
    expect((await pending())?.services).toBeUndefined();
    expect(record?.services[worker]).toBeUndefined();
    const before = applied.length;
    if (edit) {
      const changed = {
        ...full,
        services: {
          ...full.services,
          web: {
            ...owner,
            extensions: {
              "@lando/core/service-features": { buildSteps: [{ phase: "app", command: "new-step" }] },
            },
          },
        },
      };
      const failure = await Effect.runPromise(
        Effect.flip(startApp({}, { ...attempt, plan: changed }).pipe(Effect.provide(layer))),
      );
      expect(failure._tag).toBe("BuildPhaseFailedError");
      expect(applied.slice(before)).toEqual([["web"]]);
      expect((await pending())?.phase).toBe("apply-intent");
      return;
    }
    await Effect.runPromise(startApp({}, attempt).pipe(Effect.provide(layer)));
    expect(applied.slice(before)).toEqual([["web"], ["worker", "tail"]]);
    expect(await pending()).toBeNull();
  },
);

test("build writes cross the source and worker sessions in order, including after a conflict", async () => {
  const calls: string[] = [];
  let conflict = true;
  const harness = await Effect.runPromise(
    recoveryHarness({
      phase: "absent",
      engineOverrides: {
        flushSession: (ref) =>
          Effect.gen(function* () {
            calls.push(`flush:${ref}`);
            if (conflict && calls.at(-2) === "build")
              return yield* new FileSyncDriftError({
                engineId: "mutagen",
                sessionRef: ref,
                conflictedPaths: ["vendor"],
                message: "conflict",
                remediation: "Resolve conflict.",
              });
          }),
      },
      harnessOptions: {
        plannedApp: desired,
        appliedFileSyncSessions: [session],
        onBuildApp: (wave) => {
          if (wave.services[web.name]) calls.push("build");
        },
        onApply: (wave) => calls.push(`apply:${Object.keys(wave.services)}`),
        onPrepareFileSync: (wave) => calls.push(`prepare:${Object.keys(wave.services)}`),
      },
    }),
  );
  const run = startApp({}, launch).pipe(Effect.provide(harness.layer));
  expect(await Effect.runPromise(Effect.flip(run))).toMatchObject({ _tag: "FileSyncDriftError" });
  const prefix = ["prepare:web,worker", "flush:old", "flush:two-way-safe", "apply:web", "build", "flush:old"];
  expect(calls).toEqual(prefix);
  conflict = false;
  calls.length = 0;
  await Effect.runPromise(run);
  expect(calls).toEqual([...prefix, "flush:two-way-safe", "apply:worker"]);
});

test("storage reset refuses a conflicted existing worker session before removing storage", async () => {
  const provider = resetProvider();
  const spec = desired.fileSync[1]?.session;
  if (!spec) throw new TypeError("missing worker fixture");
  await Effect.runPromise(Effect.scoped(provider.apply(desired, { reconcile: false })));
  const generation = () =>
    Effect.runPromise(provider.locateVolume(volume("queue"))).then((v) => v.identity?.generation);
  const before = await generation();
  expect(before).toBeString();
  const harness = await Effect.runPromise(
    recoveryHarness({
      phase: "absent",
      harnessOptions: {
        plannedApp: desired,
        appliedPlans: [desired],
        resolveAppliedPlan: () => Effect.succeed(desired),
        appliedFileSyncState: "accelerated",
        locateVolume: provider.locateVolume,
        inspect: provider.inspect,
        providerOverrides: {
          list: provider.list,
          volumeHolders: provider.volumeHolders,
          bringDownObserved: provider.bringDownObserved,
          removeVolume: provider.removeVolume,
        },
      },
    }),
  );
  const first = harness.sessions[0];
  if (!first) throw new TypeError("missing source fixture");
  harness.sessions.push({
    ...first,
    service: worker,
    spec,
    ref: FileSyncSessionRef.make("worker"),
    status: "errored",
    conflictedPaths: ["vendor"],
  });
  const error = await Effect.runPromise(
    Effect.flip(
      resetAppStorage({ services: [web.name, worker], scope: { kind: "service" } }, launch).pipe(
        Effect.provide(harness.layer),
      ),
    ),
  );
  expect(error._tag).toBe("FileSyncDriftError");
  expect(await generation()).toBe(before);
});
