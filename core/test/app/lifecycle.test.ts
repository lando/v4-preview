import { describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoRuntime, openLandoRuntime, resolveApp } from "@lando/core";
import { ProviderUnavailableError } from "@lando/core/errors";
import {
  type AppPlanBase,
  AbsolutePath,
  AppId,
  type AppPlan,
  type AppliedAppPlan,
  type FileSyncSessionInfo,
  FileSyncSessionRef,
  type FileSyncSessionSpec,
  PortablePath,
  ProviderId,
  ServiceName,
  type ServicePlan,
  appliedPlanRecord,
} from "@lando/core/schema";
import {
  AppPlanner,
  FileSyncEngine,
  RouterService,
  RuntimeProvider,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
} from "@lando/core/services";
import { TestRuntimeProvider } from "@lando/core/testing";
import * as composition from "@lando/engine/composition";
import { beginOrResumeAcceleratedStart } from "@lando/engine/operations/accelerated-start-journal";
import * as hostProxyWorker from "@lando/engine/subsystems/host-proxy/worker";
import { stubContainerHelper } from "@lando/engine/testing/container-helper";
import { FileSyncStartError } from "@lando/sdk/errors";
import type { BringDownOptions, FileSyncEngineShape } from "@lando/sdk/services";
import {
  TestRouterService,
  makeAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { Cause, DateTime, Deferred, Effect, Exit, Fiber, Layer, Stream } from "effect";
import { preparedFileSyncTargets } from "../_support/prepared-sync-targets.ts";
import { withCwd, withEnvVar } from "../_support/temp-cwd.ts";
import { lifecycleFileSyncPlugin } from "./lifecycle-file-sync-plugin.ts";

const fixedDateTime = DateTime.makeUnsafe("2026-06-22T00:00:00Z");

const webService: ServicePlan = makeServicePlanFixture({
  type: "node",
  provider: ProviderId.make(TestRuntimeProvider.id),
  artifact: { kind: "ref", ref: "node:lts" },
  command: ["node", "server.js"],
  endpoints: [
    { kind: "published", port: 3000, protocol: "http", name: "http", publication: { hostPort: 3000 } },
  ],
});

const planWithFileSync = (root: string): AppPlan =>
  makeAppPlanFixture({
    id: AppId.make("embedded-app"),
    name: "embedded-app",
    slug: "embedded-app",
    root: AbsolutePath.make(root),
    provider: ProviderId.make(TestRuntimeProvider.id),
    services: {
      [webService.name]: makeServicePlanFixture({
        ...webService,
        mounts: [
          {
            type: "bind",
            source: AbsolutePath.make(root),
            target: PortablePath.make("/app"),
            readOnly: false,
            realization: "accelerated",
            role: "app",
            excludes: [],
            includes: [],
            mountKey: "app-mount",
          },
        ],
      }),
    },
    fileSync: [
      {
        engineId: "test",
        session: {
          app: { kind: "user", id: AppId.make("embedded-app"), root: AbsolutePath.make(root) },
          service: ServiceName.make("web"),
          mountKey: "app-mount",
          source: AbsolutePath.make(root),
          target: { _tag: "volume", name: "embedded-app-web-app-mount", path: PortablePath.make("/app") },
          mode: "two-way-safe",
          excludes: [".git"],
        },
      },
    ],
    primaryService: undefined,
  });

const planWithTwoFileSyncEntries = (root: string): AppPlan => {
  const plan = planWithFileSync(root);
  const first = plan.fileSync[0];
  const service = plan.services[webService.name];
  if (first === undefined || service === undefined) {
    throw new Error("File-sync lifecycle fixture is missing its web service or app-mount session");
  }
  return makeAppPlanFixture({
    ...plan,
    services: {
      [webService.name]: makeServicePlanFixture({
        ...service,
        mounts: [
          ...service.mounts,
          {
            type: "bind",
            source: root,
            target: PortablePath.make("/app2"),
            readOnly: false,
            realization: "accelerated",
            mountKey: "mount-0",
          },
        ],
      }),
    },
    fileSync: [
      first,
      {
        ...first,
        session: {
          ...first.session,
          mountKey: "mount-0",
          target: { _tag: "volume", name: "embedded-app-web-mount-0", path: PortablePath.make("/app2") },
          excludes: [".git"],
        },
      },
    ],
    primaryService: plan.primaryService,
  });
};

type SessionFilter = Parameters<FileSyncEngineShape["listSessions"]>[0];

const sessionInfo = (
  ref: FileSyncSessionRef,
  spec: FileSyncSessionSpec,
  status: FileSyncSessionInfo["status"] = "running",
): FileSyncSessionInfo => ({
  ref,
  app: spec.app,
  service: spec.service,
  mountKey: spec.mountKey,
  spec,
  status,
  lastUpdatedAt: fixedDateTime,
});

const matchingSessions = (sessions: ReadonlyArray<FileSyncSessionInfo>, filter: SessionFilter) =>
  sessions.filter(
    (session) =>
      (filter.app === undefined ||
        (session.app.kind === filter.app.kind &&
          session.app.id === filter.app.id &&
          session.app.root === filter.app.root)) &&
      (filter.service === undefined || session.service === filter.service) &&
      (filter.mountKey === undefined || session.mountKey === filter.mountKey),
  );

const matchingStoredSessions = (
  sessions: Iterable<readonly [FileSyncSessionRef, FileSyncSessionSpec]>,
  filter: SessionFilter,
) =>
  matchingSessions(
    Array.from(sessions, ([ref, spec]) => sessionInfo(ref, spec)),
    filter,
  );

const lifecycleProvider = (provider: RuntimeProviderShape): RuntimeProviderShape => {
  let appliedPlan: AppliedAppPlan | undefined;
  return RuntimeProvider.of({
    ...provider,
    capabilities: { ...provider.capabilities, fileSyncTargets: "prepared-volume" },
    appliedPlans: Effect.sync(() => (appliedPlan === undefined ? [] : [appliedPlan])),
    prepareFileSyncTargets: (syncPlan: AppPlanBase) =>
      Effect.succeed({ targets: preparedFileSyncTargets(syncPlan) }),
    inspectAppliedFileSync: () =>
      Effect.succeed(
        appliedPlan === undefined
          ? { status: "missing" as const }
          : appliedPlan.fileSync.length === 0
            ? { status: "ordinary" as const }
            : {
                status: "accelerated" as const,
                engineId: appliedPlan.fileSync[0]?.engineId ?? "mutagen",
                sessions: appliedPlan.fileSync.map((entry) => entry.session),
              },
      ),
    quiesceForFileSync: () => Effect.succeed({}),
    apply: (plan, options) =>
      provider.apply(plan, options).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            appliedPlan = appliedPlanRecord(options?.recordedPlan ?? plan);
          }),
        ),
      ),
    bringDown: (selector, options) =>
      provider.bringDown(selector, options).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            if (options.containers === "remove" && options.removeState !== false) appliedPlan = undefined;
          }),
        ),
      ),
  });
};

interface TrackingEngine {
  readonly engine: FileSyncEngineShape;
  readonly sessions: Map<FileSyncSessionRef, FileSyncSessionSpec>;
  maxConcurrentCreates: number;
}

const makeTrackingEngine = (createDelayMs = 0): TrackingEngine => {
  const sessions = new Map<FileSyncSessionRef, FileSyncSessionSpec>();
  let activeCreates = 0;
  let maxConcurrentCreates = 0;
  const engine: FileSyncEngineShape = FileSyncEngine.of({
    id: "test",
    displayName: "Tracking File Sync",
    capabilities: {
      modes: ["two-way-safe"],
      remoteAgentDeployment: "none",
      exclusionPatterns: true,
      conflictReporting: false,
      progressReporting: false,
    },
    isAvailable: Effect.succeed(true),
    setup: () => Effect.void,
    createSession: Effect.fnUntraced(function* (spec: FileSyncSessionSpec) {
      activeCreates += 1;
      maxConcurrentCreates = Math.max(maxConcurrentCreates, activeCreates);
      if (createDelayMs > 0) yield* Effect.sleep(`${createDelayMs} millis`);
      const ref = FileSyncSessionRef.make(`${spec.app.id}-${spec.service}-${spec.mountKey}`);
      sessions.set(ref, spec);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          sessions.delete(ref);
        }),
      );
      activeCreates -= 1;
      return ref;
    }),
    flushSession: () => Effect.void,
    pauseSession: () => Effect.void,
    resumeSession: () => Effect.void,
    terminateSession: (ref) =>
      Effect.sync(() => {
        sessions.delete(ref);
      }),
    listSessions: (filter) => Effect.succeed(matchingStoredSessions(sessions, filter)),
    streamEvents: () => Stream.empty,
  });
  return {
    sessions,
    get maxConcurrentCreates() {
      return maxConcurrentCreates;
    },
    engine,
  };
};

const appLayer = (
  engine: FileSyncEngineShape,
  root: string,
  plan: AppPlan = planWithFileSync(root),
  provider: RuntimeProviderShape = TestRuntimeProvider,
) => {
  const fixtureProvider = lifecycleProvider(provider);
  return makeLandoRuntime({
    bootstrap: "app",
    plugins: {
      policy: "bundled-only",
      manifests: [lifecycleFileSyncPlugin(engine)],
      layers: [
        Layer.succeed(RuntimeProvider, RuntimeProvider.of(fixtureProvider)),
        Layer.succeed(
          RuntimeProviderRegistry,
          makeTestRuntimeProviderRegistry({
            resolveAppliedPlan: (root) =>
              (fixtureProvider.appliedPlans ?? Effect.succeed([])).pipe(
                Effect.map((plans) => plans.find((candidate) => candidate.root === root)),
              ),
            resolveTeardownEvidence: (root) =>
              (fixtureProvider.appliedPlans ?? Effect.succeed([])).pipe(
                Effect.map((plans) => {
                  const applied = plans.find((candidate) => candidate.root === root);
                  return applied === undefined
                    ? { kind: "absent" as const }
                    : { kind: "applied" as const, plan: applied };
                }),
              ),
            appliedPlansFor: (root) =>
              (fixtureProvider.appliedPlans ?? Effect.succeed([])).pipe(
                Effect.map((plans) => plans.filter((candidate) => candidate.root === root)),
                Effect.orDie,
              ),
            list: Effect.succeed([ProviderId.make(fixtureProvider.id)]),
            select: () => Effect.succeed(fixtureProvider),
          }),
        ),
        Layer.succeed(AppPlanner, AppPlanner.of({ plan: () => Effect.succeed(currentTestPlan(plan)) })),
        Layer.succeed(RouterService, RouterService.of(TestRouterService)),
      ],
    },
  });
};

const landofileYaml = `name: embedded-app\nruntime: 4\nprovider: ${TestRuntimeProvider.id}\nprimary: web\nservices:\n  web:\n    image: node:lts\n`;

const withTempApp = async <T>(run: (dir: string) => Promise<T>): Promise<T> => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "lando-lifecycle-")));
  await Bun.write(join(dir, ".lando.yml"), landofileYaml);
  // A start writes durable state (an accelerated-start journal, applied-state records)
  // that must not outlive the test in the process-wide roots: a later test reading
  // ambient state then sees an app whose folder is gone. Give every root this test's own
  // directory, which the teardown below removes.
  const roots = {
    LANDO_USER_DATA_ROOT: join(dir, "host", "data"),
    LANDO_USER_CACHE_ROOT: join(dir, "host", "cache"),
    LANDO_USER_CONF_ROOT: join(dir, "host", "config"),
    LANDO_SYSTEM_PLUGIN_ROOT: join(dir, "host", "system-plugins"),
  };
  await Promise.all(Object.values(roots).map((root) => mkdir(root, { recursive: true })));
  try {
    return await withEnvVar("LANDO_USER_DATA_ROOT", roots.LANDO_USER_DATA_ROOT, () =>
      withEnvVar("LANDO_USER_CACHE_ROOT", roots.LANDO_USER_CACHE_ROOT, () =>
        withEnvVar("LANDO_USER_CONF_ROOT", roots.LANDO_USER_CONF_ROOT, () =>
          withEnvVar("LANDO_SYSTEM_PLUGIN_ROOT", roots.LANDO_SYSTEM_PLUGIN_ROOT, () =>
            withCwd(dir, () => run(dir), [dir]),
          ),
        ),
      ),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

describe("App handle managed lifecycle scopes", () => {
  const hostProxyFixture = (dir: string, targets: Array<{ readonly os: "linux"; readonly arch: "x64" }>) => {
    const base = planWithFileSync(dir);
    const service = base.services[webService.name];
    if (service === undefined) throw new TypeError("Missing web fixture");
    const selected = {
      ...base,
      services: {
        [webService.name]: {
          ...service,
          extensions: { "@lando/core/service-features": { featureIds: ["lando.host-proxy"] } },
        },
      },
    };
    const provider: RuntimeProviderShape = {
      ...TestRuntimeProvider,
      capabilities: {
        ...TestRuntimeProvider.capabilities,
        hostReachability: "emulated",
        hostProxy: { containerTargets: targets },
      },
    };
    return { base, selected, provider };
  };

  const spyOnHostProxyWorker = (appId: string) => {
    const worker = { closed: 0 };
    const prepare = spyOn(composition, "resolveContainerHelper").mockReturnValue(
      Effect.succeed(stubContainerHelper("/shim")),
    );
    const spawn = spyOn(hostProxyWorker, "startDetachedHostProxyWorker").mockImplementation((options) => {
      const session = {
        appId,
        sessionId: "fresh-selected-worker",
        token: "token",
        controlToken: "control",
        socketPath: "/relay/proxy.sock",
        shimPath: "/shim",
        transport: "unix-socket" as const,
        closed: Promise.resolve(),
        close: async () => {
          worker.closed++;
        },
      };
      return (options.publish?.(session) ?? Effect.void).pipe(Effect.as(session));
    });
    const restore = () => {
      prepare.mockRestore();
      spawn.mockRestore();
    };
    return { worker, spawn, restore };
  };

  test("selected rebuild owns a fresh host-proxy worker without replacing the current sync session", async () => {
    // Given a started app with a managed sync session and no healthy host-proxy worker.
    await withTempApp(async (dir) => {
      const tracking = makeTrackingEngine();
      const targets: Array<{ readonly os: "linux"; readonly arch: "x64" }> = [];
      const { base, selected, provider } = hostProxyFixture(dir, targets);
      const { worker, spawn, restore } = spyOnHostProxyWorker(base.id);
      try {
        // When selected rebuild starts a new worker under the library handle.
        const inside = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const app = yield* resolveApp();
              yield* app.start();
              targets.push({ os: "linux", arch: "x64" });
              yield* app.rebuild({ services: [webService.name] });
              return { closed: worker.closed, sessions: tracking.sessions.size };
            }),
          ).pipe(Effect.provide(appLayer(tracking.engine, dir, selected, provider))),
        );
        // Then the sync session is undisturbed and the fresh worker closes with the handle.
        expect(inside).toEqual({ closed: 0, sessions: 1 });
        expect(spawn).toHaveBeenCalledTimes(1);
        expect(worker.closed).toBe(1);
        expect(tracking.sessions.size).toBe(0);
      } finally {
        restore();
      }
    });
  });

  test("selected rebuild of a never-started accelerated app refuses before starting a host-proxy worker", async () => {
    // Given an accelerated app that was never started, so no sync target was ever prepared.
    await withTempApp(async (dir) => {
      const tracking = makeTrackingEngine();
      const { base, selected, provider } = hostProxyFixture(dir, [{ os: "linux", arch: "x64" }]);
      const { spawn, restore } = spyOnHostProxyWorker(base.id);
      try {
        // When a selected rebuild runs under the library handle.
        const error = await Effect.runPromise(
          Effect.flip(
            Effect.scoped(
              Effect.gen(function* () {
                const app = yield* resolveApp();
                return yield* app.rebuild({ services: [webService.name] });
              }),
            ),
          ).pipe(Effect.provide(appLayer(tracking.engine, dir, selected, provider))),
        );
        // Then it refuses with the start remedy and acquires no worker or session.
        expect(error).toBeInstanceOf(FileSyncStartError);
        expect(error.remediation).toContain("lando start");
        expect(spawn).not.toHaveBeenCalled();
        expect(tracking.sessions.size).toBe(0);
      } finally {
        restore();
      }
    });
  });
  for (const method of ["restart", "rebuild"] as const) {
    for (const priorCurrent of [false, true]) {
      for (const mode of ["failure", "interrupt"] as const) {
        test(`${method} retains pending resume ownership on ${mode}, current=${priorCurrent}`, async () => {
          // Given a pending attempt, with either an existing owner or no current owner.
          await withTempApp(async (dir) => {
            const tracking = makeTrackingEngine();
            const applying = Deferred.makeUnsafe<void>();
            let resume = false;
            let failApply = true;
            let creates = 0;
            let finalized = 0;
            let terminated = 0;
            const primary = new ProviderUnavailableError({
              providerId: TestRuntimeProvider.id,
              operation: "apply",
              message: "pending resume failed",
              remediation: "Repair and retry start.",
            });
            const provider: RuntimeProviderShape = {
              ...TestRuntimeProvider,
              apply: (plan, options) =>
                !failApply
                  ? TestRuntimeProvider.apply(plan, options)
                  : resume && mode === "interrupt"
                    ? Deferred.succeed(applying, undefined).pipe(Effect.andThen(Effect.never))
                    : Effect.fail(primary),
            };
            const engine: FileSyncEngineShape = {
              ...tracking.engine,
              createSession: Effect.fnUntraced(function* (spec) {
                creates++;
                const ref = yield* tracking.engine.createSession(spec);
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    finalized++;
                  }),
                );
                return ref;
              }),
              terminateSession: (ref) =>
                Effect.sync(() => {
                  terminated++;
                }).pipe(Effect.andThen(tracking.engine.terminateSession(ref))),
            };
            const observed = await Effect.runPromise(
              Effect.scoped(
                Effect.gen(function* () {
                  const app = yield* resolveApp();
                  if (priorCurrent) yield* Effect.result(app.start());
                  else
                    yield* beginOrResumeAcceleratedStart(planWithFileSync(dir), {
                      kind: "user",
                      id: app.id,
                      root: AbsolutePath.make(dir),
                    });
                  resume = true;
                  // When restart/rebuild fails or is interrupted during the pending resume.
                  const fiber = yield* Effect.forkChild(app[method]());
                  if (mode === "interrupt") {
                    yield* Deferred.await(applying);
                    yield* Fiber.interrupt(fiber);
                  }
                  const exit = yield* Fiber.await(fiber);
                  const retained = { sessions: tracking.sessions.size, creates, finalized, terminated };
                  failApply = false;
                  yield* app.start();
                  const createsAfterRetry = creates;
                  if (mode === "failure") yield* app.stop();
                  return { exit, retained, createsAfterRetry, finalized, terminated };
                }),
              ).pipe(Effect.provide(appLayer(engine, dir, planWithFileSync(dir), provider))),
            );
            // Then retry reuses its session; explicit stop or runtime closure closes its owner once.
            expect(observed.retained).toEqual({ sessions: 1, creates: 1, finalized: 0, terminated: 0 });
            expect(Exit.isFailure(observed.exit)).toBe(true);
            if (Exit.isFailure(observed.exit)) {
              if (mode === "interrupt") expect(Cause.hasInterruptsOnly(observed.exit.cause)).toBe(true);
              else expect(Cause.findErrorOption(observed.exit.cause)).toMatchObject({ value: primary });
            }
            expect(observed.createsAfterRetry).toBe(1);
            expect(observed.finalized).toBe(mode === "failure" ? 1 : 0);
            expect(observed.terminated).toBe(mode === "failure" ? 1 : 0);
            expect(finalized).toBe(1);
            expect(tracking.sessions.size).toBe(0);
          });
        });
      }
    }
  }
  for (const method of ["start", "restart", "rebuild"] as const) {
    for (const mode of ["failure", "interrupt"] as const) {
      test(`${method} retains its current scope after apply ${mode} and reuses it on retry`, async () => {
        await withTempApp(async (dir) => {
          const tracking = makeTrackingEngine();
          const applying = Deferred.makeUnsafe<void>();
          let failApply = false;
          let creates = 0;
          const primary = new ProviderUnavailableError({
            providerId: TestRuntimeProvider.id,
            operation: "apply",
            message: "apply failed",
            remediation: "Repair and retry start.",
          });
          const provider: RuntimeProviderShape = {
            ...TestRuntimeProvider,
            apply: (plan, options) =>
              !failApply
                ? TestRuntimeProvider.apply(plan, options)
                : mode === "failure"
                  ? Effect.fail(primary)
                  : Deferred.succeed(applying, undefined).pipe(Effect.andThen(Effect.never)),
          };
          const engine = {
            ...tracking.engine,
            createSession: (spec: FileSyncSessionSpec) =>
              Effect.sync(() => {
                creates++;
              }).pipe(Effect.andThen(tracking.engine.createSession(spec))),
          };
          const inside = await Effect.runPromise(
            Effect.scoped(
              Effect.gen(function* () {
                const app = yield* resolveApp();
                if (method !== "start") yield* app.start();
                failApply = true;
                const fiber = yield* Effect.forkChild(app[method]());
                if (mode === "interrupt") {
                  yield* Deferred.await(applying);
                  yield* Fiber.interrupt(fiber);
                }
                const exit = yield* Fiber.await(fiber);
                expect(Exit.isFailure(exit)).toBe(true);
                if (Exit.isFailure(exit)) {
                  if (mode === "interrupt") expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
                  else expect(Cause.findErrorOption(exit.cause)).toMatchObject({ value: primary });
                }
                const retained = tracking.sessions.size;
                const createsBeforeRetry = creates;
                failApply = false;
                yield* app.start();
                return {
                  retained,
                  createsBeforeRetry,
                  createsAfterRetry: creates,
                  sessions: tracking.sessions.size,
                };
              }),
            ).pipe(Effect.provide(appLayer(engine, dir, planWithFileSync(dir), provider))),
          );
          expect(inside.retained).toBe(1);
          expect(inside.sessions).toBe(1);
          expect(inside.createsAfterRetry).toBe(inside.createsBeforeRetry);
          expect(tracking.sessions.size).toBe(0);
        });
      });
    }
  }
  test("non-detached start keeps the file-sync session alive, then tears it down on runtime-scope close", async () => {
    await withTempApp(async (dir) => {
      const tracking = makeTrackingEngine();
      const insideScope = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const app = yield* resolveApp();
            if (app === undefined) throw new Error("expected app");
            yield* app.start();
            return tracking.sessions.size;
          }),
        ).pipe(Effect.provide(appLayer(tracking.engine, dir))),
      );

      expect(insideScope).toBe(1);
      expect(tracking.sessions.size).toBe(0);
    });
  });

  test("detached start registers no handle-owned finalizer; the session survives runtime-scope close", async () => {
    await withTempApp(async (dir) => {
      const tracking = makeTrackingEngine();
      const insideScope = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const app = yield* resolveApp();
            if (app === undefined) throw new Error("expected app");
            yield* app.start({ detached: true });
            return tracking.sessions.size;
          }),
        ).pipe(Effect.provide(appLayer(tracking.engine, dir))),
      );

      expect(insideScope).toBe(1);
      expect(tracking.sessions.size).toBe(1);
    });
  });

  test("managed start adopts a detached running file-sync session", async () => {
    await withTempApp(async (dir) => {
      const sessions = new Map<FileSyncSessionRef, FileSyncSessionInfo>();
      let createCalls = 0;
      let createFinalizerCalls = 0;
      let terminateCalls = 0;
      const engine: FileSyncEngineShape = {
        id: "test",
        displayName: "Tracking File Sync",
        capabilities: {
          modes: ["two-way-safe"],
          remoteAgentDeployment: "none",
          exclusionPatterns: true,
          conflictReporting: false,
          progressReporting: false,
        },
        isAvailable: Effect.succeed(true),
        setup: () => Effect.void,
        createSession: Effect.fnUntraced(function* (spec: FileSyncSessionSpec) {
          createCalls += 1;
          const ref = FileSyncSessionRef.make(`${spec.app.id}-${spec.service}-${spec.mountKey}`);
          sessions.set(ref, {
            ref,
            app: spec.app,
            service: spec.service,
            mountKey: spec.mountKey,
            spec,
            status: "running",
            lastUpdatedAt: fixedDateTime,
          });
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              createFinalizerCalls += 1;
              sessions.delete(ref);
            }),
          );
          return ref;
        }),
        flushSession: () => Effect.void,
        pauseSession: () => Effect.void,
        resumeSession: () => Effect.void,
        terminateSession: (ref) =>
          Effect.sync(() => {
            terminateCalls += 1;
            sessions.delete(ref);
          }),
        listSessions: (filter) => Effect.succeed(matchingSessions(Array.from(sessions.values()), filter)),
        streamEvents: () => Stream.empty,
      };

      const insideScope = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const app = yield* resolveApp();
            yield* app.start({ detached: true });
            yield* app.start();
            return {
              createCalls,
              createFinalizerCalls,
              sessions: sessions.size,
              terminateCalls,
            };
          }),
        ).pipe(Effect.provide(appLayer(engine, dir))),
      );

      expect(insideScope).toEqual({
        createCalls: 1,
        createFinalizerCalls: 0,
        sessions: 1,
        terminateCalls: 0,
      });
      expect(createFinalizerCalls).toBe(0);
      expect(terminateCalls).toBe(1);
      expect(sessions.size).toBe(0);
    });
  });

  test("stop tears down the managed start scope so file-sync finalizers run", async () => {
    await withTempApp(async (dir) => {
      const tracking = makeTrackingEngine();
      const sizes = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const app = yield* resolveApp();
            yield* app.start();
            const afterStart = tracking.sessions.size;
            yield* app.stop();
            const afterStop = tracking.sessions.size;
            return { afterStart, afterStop };
          }),
        ).pipe(Effect.provide(appLayer(tracking.engine, dir))),
      );

      expect(sizes.afterStart).toBe(1);
      expect(sizes.afterStop).toBe(0);
    });
  });

  test("selected stop keeps the managed start scope that running siblings still use", async () => {
    await withTempApp(async (dir) => {
      const tracking = makeTrackingEngine();
      const base = planWithFileSync(dir);
      const worker = { ...webService, name: ServiceName.make("worker"), primary: false, endpoints: [] };
      const plan: AppPlan = makeAppPlanFixture({
        ...base,
        services: { ...base.services, [worker.name]: worker },
        primaryService: base.primaryService,
      });
      const sizes = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const app = yield* resolveApp();
            yield* app.start();
            yield* app.stop({ services: [worker.name] });
            return tracking.sessions.size;
          }),
        ).pipe(Effect.provide(appLayer(tracking.engine, dir, plan))),
      );

      expect(sizes).toBe(1);
    });
  });

  test("successful destroy closes the managed start scope before returning", async () => {
    await withTempApp(async (dir) => {
      const tracking = makeTrackingEngine();
      const sizes = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const app = yield* resolveApp();
            yield* app.start();
            const afterStart = tracking.sessions.size;
            yield* app.destroy();
            const afterDestroy = tracking.sessions.size;
            return { afterStart, afterDestroy };
          }),
        ).pipe(Effect.provide(appLayer(tracking.engine, dir))),
      );

      expect(sizes.afterStart).toBe(1);
      expect(sizes.afterDestroy).toBe(0);
    });
  });
  for (const method of ["stop", "destroy"] as const) {
    test(`failed ${method} preflight preserves the managed file-sync scope`, async () => {
      await withTempApp(async (dir) => {
        const tracking = makeTrackingEngine();
        let hideSessions = false;
        const engine: FileSyncEngineShape = {
          ...tracking.engine,
          listSessions: (filter) =>
            hideSessions ? Effect.succeed([]) : tracking.engine.listSessions(filter),
        };
        const insideScope = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const app = yield* resolveApp();
              yield* app.start();
              hideSessions = true;
              const result =
                method === "stop"
                  ? yield* app.stop().pipe(Effect.result)
                  : yield* app.destroy().pipe(Effect.result);
              return { result, sessions: tracking.sessions.size };
            }),
          ).pipe(Effect.provide(appLayer(engine, dir))),
        );

        expect(insideScope.result._tag).toBe("Failure");
        if (insideScope.result._tag === "Failure") {
          expect(insideScope.result.failure._tag).toBe("FileSyncStopError");
        }
        expect(insideScope.sessions).toBe(1);
        expect(tracking.sessions.size).toBe(0);
      });
    });
  }
  test("repeated accelerated stop succeeds after the managed session was drained", async () => {
    await withTempApp(async (dir) => {
      const tracking = makeTrackingEngine();
      const destroys: Array<BringDownOptions> = [];
      const provider: RuntimeProviderShape = {
        ...TestRuntimeProvider,
        bringDown: (selector, options) =>
          Effect.sync(() => {
            destroys.push(options);
          }).pipe(Effect.andThen(TestRuntimeProvider.bringDown(selector, options))),
      };
      const secondStop = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const app = yield* resolveApp();
            yield* app.start();
            yield* app.stop();
            return yield* app.stop().pipe(Effect.result);
          }),
        ).pipe(Effect.provide(appLayer(tracking.engine, dir, planWithFileSync(dir), provider))),
      );

      expect(secondStop._tag).toBe("Success");
      expect(destroys).toEqual([{ containers: "stop" }, { containers: "stop" }]);
      expect(tracking.sessions.size).toBe(0);
    });
  });

  for (const method of ["restart", "rebuild"] as const) {
    test(`failed ${method} stop keeps the current managed scope`, async () => {
      await withTempApp(async (dir) => {
        const sessions = new Map<FileSyncSessionRef, FileSyncSessionSpec>();
        let destroyCalls = 0;
        let finalizerCalls = 0;
        const provider: RuntimeProviderShape = {
          ...TestRuntimeProvider,
          bringDown: Effect.fnUntraced(function* () {
            destroyCalls += 1;
            return yield* Effect.fail(
              new ProviderUnavailableError({
                providerId: TestRuntimeProvider.id,
                operation: "destroy",
                message: "stop failed",
                remediation:
                  "Install or start the selected runtime provider and confirm it can perform `destroy`.",
              }),
            );
          }),
        };
        const engine: FileSyncEngineShape = {
          id: "test",
          displayName: "Tracking File Sync",
          capabilities: {
            modes: ["two-way-safe"],
            remoteAgentDeployment: "none",
            exclusionPatterns: true,
            conflictReporting: false,
            progressReporting: false,
          },
          isAvailable: Effect.succeed(true),
          setup: () => Effect.void,
          createSession: Effect.fnUntraced(function* (spec: FileSyncSessionSpec) {
            const ref = FileSyncSessionRef.make(`${spec.app.id}-${spec.service}-${spec.mountKey}`);
            sessions.set(ref, spec);
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                finalizerCalls += 1;
                sessions.delete(ref);
              }),
            );
            return ref;
          }),
          flushSession: () => Effect.void,
          pauseSession: () => Effect.void,
          resumeSession: () => Effect.void,
          terminateSession: (ref) =>
            Effect.sync(() => {
              sessions.delete(ref);
            }),
          listSessions: (filter) => Effect.succeed(matchingStoredSessions(sessions, filter)),
          streamEvents: () => Stream.empty,
        };

        const insideScope = await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const app = yield* resolveApp();
              yield* app.start();
              const failed = yield* app[method]().pipe(Effect.result);
              return {
                destroyCalls,
                failed: failed._tag,
                finalizerCalls,
                sessions: sessions.size,
              };
            }),
          ).pipe(Effect.provide(appLayer(engine, dir, planWithFileSync(dir), provider))),
        );

        expect(insideScope).toEqual({
          destroyCalls: 1,
          failed: "Failure",
          finalizerCalls: 0,
          sessions: 1,
        });
        expect(finalizerCalls).toBe(1);
        expect(sessions.size).toBe(0);
      });
    });
  }

  test("successful restart replaces the managed scope after stop succeeds", async () => {
    await withTempApp(async (dir) => {
      const sessions = new Map<FileSyncSessionRef, FileSyncSessionSpec>();
      let createCalls = 0;
      let destroyCalls = 0;
      let finalizerCalls = 0;
      const provider: RuntimeProviderShape = {
        ...TestRuntimeProvider,
        bringDown: (selector, options) =>
          Effect.sync(() => {
            destroyCalls += 1;
            return TestRuntimeProvider.bringDown(selector, options);
          }).pipe(Effect.flatten),
      };
      const engine: FileSyncEngineShape = {
        id: "test",
        displayName: "Tracking File Sync",
        capabilities: {
          modes: ["two-way-safe"],
          remoteAgentDeployment: "none",
          exclusionPatterns: true,
          conflictReporting: false,
          progressReporting: false,
        },
        isAvailable: Effect.succeed(true),
        setup: () => Effect.void,
        createSession: Effect.fnUntraced(function* (spec: FileSyncSessionSpec) {
          createCalls += 1;
          const ref = FileSyncSessionRef.make(
            `${spec.app.id}-${spec.service}-${spec.mountKey}-${createCalls}`,
          );
          sessions.set(ref, spec);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              finalizerCalls += 1;
              sessions.delete(ref);
            }),
          );
          return ref;
        }),
        flushSession: () => Effect.void,
        pauseSession: () => Effect.void,
        resumeSession: () => Effect.void,
        terminateSession: (ref) =>
          Effect.sync(() => {
            sessions.delete(ref);
          }),
        listSessions: (filter) => Effect.succeed(matchingStoredSessions(sessions, filter)),
        streamEvents: () => Stream.empty,
      };

      const insideScope = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const app = yield* resolveApp();
            yield* app.start();
            yield* app.restart();
            return {
              createCalls,
              destroyCalls,
              finalizerCalls,
              sessions: Array.from(sessions.keys(), String),
            };
          }),
        ).pipe(Effect.provide(appLayer(engine, dir, planWithFileSync(dir), provider))),
      );

      expect(insideScope).toEqual({
        createCalls: 2,
        destroyCalls: 1,
        finalizerCalls: 1,
        sessions: ["embedded-app-web-app-mount-2"],
      });
      expect(finalizerCalls).toBe(2);
      expect(sessions.size).toBe(0);
    });
  });

  test("concurrent start calls are serialized per handle", async () => {
    await withTempApp(async (dir) => {
      const tracking = makeTrackingEngine(8);
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const app = yield* resolveApp();
            yield* Effect.all([app.start(), app.start()], { concurrency: "unbounded" });
          }),
        ).pipe(Effect.provide(appLayer(tracking.engine, dir))),
      );

      expect(tracking.maxConcurrentCreates).toBe(1);
    });
  });

  test("repeated non-reconcile start reuses the current managed scope", async () => {
    await withTempApp(async (dir) => {
      const sessions = new Map<FileSyncSessionRef, FileSyncSessionInfo>();
      let createCalls = 0;
      let finalizerCalls = 0;
      let terminateCalls = 0;
      const engine: FileSyncEngineShape = {
        id: "test",
        displayName: "Tracking File Sync",
        capabilities: {
          modes: ["two-way-safe"],
          remoteAgentDeployment: "none",
          exclusionPatterns: true,
          conflictReporting: false,
          progressReporting: false,
        },
        isAvailable: Effect.succeed(true),
        setup: () => Effect.void,
        createSession: Effect.fnUntraced(function* (spec: FileSyncSessionSpec) {
          createCalls += 1;
          const ref = FileSyncSessionRef.make(`${spec.app.id}-${spec.service}-${spec.mountKey}`);
          sessions.set(ref, {
            ref,
            app: spec.app,
            service: spec.service,
            mountKey: spec.mountKey,
            spec,
            status: "running",
            lastUpdatedAt: fixedDateTime,
          });
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              finalizerCalls += 1;
              sessions.delete(ref);
            }),
          );
          return ref;
        }),
        flushSession: () => Effect.void,
        pauseSession: () => Effect.void,
        resumeSession: () => Effect.void,
        terminateSession: (ref) =>
          Effect.sync(() => {
            terminateCalls += 1;
            sessions.delete(ref);
          }),
        listSessions: (filter) => Effect.succeed(matchingSessions(Array.from(sessions.values()), filter)),
        streamEvents: () => Stream.empty,
      };

      const insideScope = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const app = yield* resolveApp();
            yield* app.start();
            yield* app.start();
            return { createCalls, finalizerCalls, sessions: sessions.size, terminateCalls };
          }),
        ).pipe(Effect.provide(appLayer(engine, dir))),
      );

      expect(insideScope).toEqual({ createCalls: 1, finalizerCalls: 0, sessions: 1, terminateCalls: 0 });
      expect(finalizerCalls).toBe(1);
      expect(terminateCalls).toBe(0);
      expect(sessions.size).toBe(0);
    });
  });

  test("failed reused file-sync start resumes its pending journal on retry", async () => {
    await withTempApp(async (dir) => {
      const sessions = new Map<FileSyncSessionRef, FileSyncSessionSpec>();
      let createCalls = 0;
      let flushCalls = 0;
      let finalizerCalls = 0;
      const engine: FileSyncEngineShape = {
        id: "test",
        displayName: "Tracking File Sync",
        capabilities: {
          modes: ["two-way-safe"],
          remoteAgentDeployment: "none",
          exclusionPatterns: true,
          conflictReporting: false,
          progressReporting: false,
        },
        isAvailable: Effect.succeed(true),
        setup: () => Effect.void,
        createSession: Effect.fnUntraced(function* (spec: FileSyncSessionSpec) {
          createCalls += 1;
          const ref = FileSyncSessionRef.make(
            `${spec.app.id}-${spec.service}-${spec.mountKey}-${createCalls}`,
          );
          sessions.set(ref, spec);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              finalizerCalls += 1;
              sessions.delete(ref);
            }),
          );
          return ref;
        }),
        flushSession: Effect.fnUntraced(function* () {
          flushCalls += 1;
          if (flushCalls === 2) {
            return yield* Effect.fail(
              new FileSyncStartError({
                engineId: "test",
                message: "sync failed",
                remediation: "Fix the reported file-sync session failure, then retry `lando start`.",
              }),
            );
          }
        }),
        pauseSession: () => Effect.void,
        resumeSession: () => Effect.void,
        terminateSession: (ref) =>
          Effect.sync(() => {
            sessions.delete(ref);
          }),
        listSessions: (filter) => Effect.succeed(matchingStoredSessions(sessions, filter)),
        streamEvents: () => Stream.empty,
      };

      const insideScope = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const app = yield* resolveApp();
            yield* app.start();
            const failedReuse = yield* app.start().pipe(Effect.result);
            const blockedRetry = yield* app.start().pipe(Effect.result);
            return {
              createCalls,
              failedReuse: failedReuse._tag,
              blockedRetry: blockedRetry._tag,
              blockedMessage: blockedRetry._tag === "Failure" ? blockedRetry.failure.message : "",
              finalizerCalls,
              flushCalls,
              sessions: sessions.size,
            };
          }),
        ).pipe(Effect.provide(appLayer(engine, dir))),
      );

      expect(insideScope.failedReuse).toBe("Failure");
      expect(insideScope.blockedRetry).toBe("Success");
      expect(insideScope.blockedMessage).toBe("");
      expect(insideScope.createCalls).toBe(1);
      expect(insideScope.flushCalls).toBe(3);
      expect(insideScope.sessions).toBe(1);
      expect(insideScope.finalizerCalls).toBe(0);
      expect(finalizerCalls).toBe(1);
      expect(sessions.size).toBe(0);
    });
  });

  test("failed reused provider apply keeps the managed scope and resumes on retry", async () => {
    await withTempApp(async (dir) => {
      const sessions = new Map<FileSyncSessionRef, FileSyncSessionInfo>();
      let applyCalls = 0;
      let createCalls = 0;
      let finalizerCalls = 0;
      const provider: RuntimeProviderShape = {
        ...TestRuntimeProvider,
        apply: Effect.fnUntraced(function* (plan, options) {
          applyCalls += 1;
          if (applyCalls === 2) {
            return yield* Effect.fail(
              new ProviderUnavailableError({
                providerId: TestRuntimeProvider.id,
                operation: "apply",
                message: "apply failed",
                remediation:
                  "Install or start the selected runtime provider and confirm it can perform `apply`.",
              }),
            );
          }
          return yield* TestRuntimeProvider.apply(plan, options);
        }),
      };
      const engine: FileSyncEngineShape = {
        id: "test",
        displayName: "Tracking File Sync",
        capabilities: {
          modes: ["two-way-safe"],
          remoteAgentDeployment: "none",
          exclusionPatterns: true,
          conflictReporting: false,
          progressReporting: false,
        },
        isAvailable: Effect.succeed(true),
        setup: () => Effect.void,
        createSession: Effect.fnUntraced(function* (spec: FileSyncSessionSpec) {
          createCalls += 1;
          const ref = FileSyncSessionRef.make(`${spec.app.id}-${spec.service}-${spec.mountKey}`);
          sessions.set(ref, {
            ref,
            app: spec.app,
            service: spec.service,
            mountKey: spec.mountKey,
            spec,
            status: "running",
            lastUpdatedAt: fixedDateTime,
          });
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              finalizerCalls += 1;
              sessions.delete(ref);
            }),
          );
          return ref;
        }),
        flushSession: () => Effect.void,
        pauseSession: () => Effect.void,
        resumeSession: () => Effect.void,
        terminateSession: (ref) =>
          Effect.sync(() => {
            sessions.delete(ref);
          }),
        listSessions: (filter) => Effect.succeed(matchingSessions(Array.from(sessions.values()), filter)),
        streamEvents: () => Stream.empty,
      };

      const insideScope = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const app = yield* resolveApp();
            yield* app.start();
            const failedReuse = yield* app.start().pipe(Effect.result);
            const blockedRetry = yield* app.start().pipe(Effect.result);
            return {
              applyCalls,
              createCalls,
              failedReuse: failedReuse._tag,
              blockedRetry: blockedRetry._tag,
              blockedMessage: blockedRetry._tag === "Failure" ? blockedRetry.failure.message : "",
              finalizerCalls,
              sessions: sessions.size,
            };
          }),
        ).pipe(Effect.provide(appLayer(engine, dir, planWithFileSync(dir), provider))),
      );

      expect(insideScope).toEqual({
        applyCalls: 3,
        createCalls: 1,
        failedReuse: "Failure",
        blockedRetry: "Success",
        blockedMessage: "",
        finalizerCalls: 0,
        sessions: 1,
      });
      expect(finalizerCalls).toBe(1);
      expect(sessions.size).toBe(0);
    });
  });

  test("runtime-scope close pauses a session resumed by managed start", async () => {
    await withTempApp(async (dir) => {
      const ref = FileSyncSessionRef.make("embedded-app-web-app-mount");
      const existingSpec = planWithFileSync(dir).fileSync[0]?.session;
      if (existingSpec === undefined) throw new Error("Missing planned file-sync session");
      let status: FileSyncSessionInfo["status"] = "paused";
      let resumeCalls = 0;
      let pauseCalls = 0;
      let createCalls = 0;
      const engine: FileSyncEngineShape = {
        id: "test",
        displayName: "Tracking File Sync",
        capabilities: {
          modes: ["two-way-safe"],
          remoteAgentDeployment: "none",
          exclusionPatterns: true,
          conflictReporting: false,
          progressReporting: false,
        },
        isAvailable: Effect.succeed(true),
        setup: () => Effect.void,
        createSession: () =>
          Effect.sync(() => {
            createCalls += 1;
            return ref;
          }),
        flushSession: () => Effect.void,
        pauseSession: () =>
          Effect.sync(() => {
            pauseCalls += 1;
            status = "paused";
          }),
        resumeSession: () =>
          Effect.sync(() => {
            resumeCalls += 1;
            status = "running";
          }),
        terminateSession: () => Effect.void,
        listSessions: (filter) =>
          Effect.succeed(matchingSessions([sessionInfo(ref, existingSpec, status)], filter)),
        streamEvents: () => Stream.empty,
      };

      const insideScope = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const app = yield* resolveApp();
            yield* app.start();
            return { createCalls, pauseCalls, resumeCalls, status };
          }),
        ).pipe(Effect.provide(appLayer(engine, dir))),
      );

      expect(insideScope).toEqual({ createCalls: 0, pauseCalls: 0, resumeCalls: 1, status: "running" });
      expect(pauseCalls).toBe(1);
      expect(status).toBe("paused");
    });
  });

  test("failed managed start retains created sessions until the runtime scope closes", async () => {
    await withTempApp(async (dir) => {
      let finalizerCalls = 0;
      let terminateCalls = 0;
      const sessions = new Map<FileSyncSessionRef, FileSyncSessionSpec>();
      const engine: FileSyncEngineShape = {
        id: "test",
        displayName: "Tracking File Sync",
        capabilities: {
          modes: ["two-way-safe"],
          remoteAgentDeployment: "none",
          exclusionPatterns: true,
          conflictReporting: false,
          progressReporting: false,
        },
        isAvailable: Effect.succeed(true),
        setup: () => Effect.void,
        createSession: (spec: FileSyncSessionSpec) =>
          spec.mountKey === "mount-0"
            ? Effect.fail(
                new FileSyncStartError({
                  engineId: "test",
                  message: "sync failed",
                  remediation: "Fix the reported file-sync session failure, then retry `lando start`.",
                }),
              )
            : Effect.gen(function* () {
                const ref = FileSyncSessionRef.make(`${spec.app.id}-${spec.service}-${spec.mountKey}`);
                sessions.set(ref, spec);
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    finalizerCalls += 1;
                    sessions.delete(ref);
                  }),
                );
                return ref;
              }),
        flushSession: () => Effect.void,
        pauseSession: () => Effect.void,
        resumeSession: () => Effect.void,
        terminateSession: () =>
          Effect.sync(() => {
            terminateCalls += 1;
          }),
        listSessions: (filter) => Effect.succeed(matchingStoredSessions(sessions, filter)),
        streamEvents: () => Stream.empty,
      };

      const insideScope = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const app = yield* resolveApp();
            const result = yield* Effect.result(app.start());
            return { result: result._tag, finalizerCalls, sessions: sessions.size, terminateCalls };
          }),
        ).pipe(Effect.provide(appLayer(engine, dir, planWithTwoFileSyncEntries(dir)))),
      );

      expect(insideScope).toEqual({ result: "Failure", finalizerCalls: 0, sessions: 1, terminateCalls: 0 });
      expect(finalizerCalls).toBe(1);
      expect(terminateCalls).toBe(0);
    });
  });

  test("retained runtime app() handle tears down file-sync sessions when the runtime scope closes", async () => {
    await withTempApp(async (dir) => {
      const tracking = makeTrackingEngine();
      const fixtureProvider = lifecycleProvider(TestRuntimeProvider);
      const insideScope = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* openLandoRuntime({
              bootstrap: "app",
              cwd: dir,
              plugins: {
                policy: "bundled-only",
                manifests: [lifecycleFileSyncPlugin(tracking.engine)],
                layers: [
                  Layer.succeed(RuntimeProvider, RuntimeProvider.of(fixtureProvider)),
                  Layer.succeed(
                    RuntimeProviderRegistry,
                    makeTestRuntimeProviderRegistry({
                      list: Effect.succeed([ProviderId.make(fixtureProvider.id)]),
                      select: () => Effect.succeed(fixtureProvider),
                    }),
                  ),
                  Layer.succeed(
                    AppPlanner,
                    AppPlanner.of({ plan: () => Effect.succeed(currentTestPlan(planWithFileSync(dir))) }),
                  ),
                  Layer.succeed(RouterService, RouterService.of(TestRouterService)),
                ],
              },
            });
            const app = yield* runtime.app();
            yield* app.start();
            return tracking.sessions.size;
          }),
        ),
      );

      expect(insideScope).toBe(1);
      expect(tracking.sessions.size).toBe(0);
    });
  });
});

import { currentTestPlan } from "../_support/value-contracts.ts";
