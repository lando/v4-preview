import { expect, test } from "bun:test";
import { AppResolveError } from "@lando/sdk/errors";
import { AppId, ProviderId, ServiceName, appIdentityKey } from "@lando/sdk/schema";
import { BuildOrchestrator, EventService, type ServiceRuntimeInfo } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { Cause, Effect, Exit, Option } from "effect";
import {
  beginOrResumeAcceleratedStart,
  readJournal,
  readPendingAcceleratedStart,
} from "../../src/operations/accelerated-start-journal.ts";
import { destroyApp } from "../../src/operations/destroy.ts";
import { rebuildApp } from "../../src/operations/rebuild.ts";
import { restartApp } from "../../src/operations/restart.ts";
import { startApp } from "../../src/operations/start.ts";
import { stopApp } from "../../src/operations/stop.ts";
import { podmanStorage } from "../support/podman-storage.ts";
import {
  acceleratedPlan,
  app,
  recoveryHarness,
  session,
  target,
} from "./accelerated-start-recovery-support.ts";
import { web } from "./start-progress-topology-support.ts";

test("retained durable start reuses its two-way session and history", async () => {
  const harness = await Effect.runPromise(recoveryHarness({ replica: false }));
  const result = await Effect.runPromiseExit(startApp({}, target).pipe(Effect.provide(harness.layer)));
  if (Exit.isFailure(result)) throw Option.getOrThrow(Cause.findErrorOption(result.cause));
  expect(harness.calls).toEqual(["prepare", "invalidate", "flush:old"]);
  expect(harness.sessions.map(({ ref }) => String(ref))).toEqual(["old"]);
  expect(
    await Effect.runPromise(readPendingAcceleratedStart(app).pipe(Effect.provide(harness.layer))),
  ).toBeNull();
});

test.each([
  ["start", startApp, false],
  ["restart", restartApp, false],
  ["start with matching applied ownership", startApp, true],
] as const)(
  "%s refuses to resume a Podman journal without an ownership marker claim",
  async (_operation, activate, hasAppliedPlan) => {
    const { identity } = podmanStorage("unix:///podman.sock");
    const harness = await Effect.runPromise(
      recoveryHarness({
        harnessOptions: {
          appliedPlans: hasAppliedPlan ? [{ ...acceleratedPlan, engineIdentity: identity }] : [],
          providerOverrides: {
            readEngineIdentity: Effect.succeed(identity),
          },
        },
      }),
    );
    const result = await Effect.runPromise(
      activate({}, target).pipe(Effect.provide(harness.layer), Effect.result),
    );
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "AppPlacementError" } });
    expect(harness.calls).toEqual([]);
    expect(harness.events.filter(({ _tag }) => _tag === "pre-init" || _tag === "pre-start")).toEqual([]);
    const { pending } = await Effect.runPromise(readJournal(app).pipe(Effect.provide(harness.layer)));
    expect(pending?.phase).toBe("apply-intent");
  },
);

test("unknown retained sessions block init hooks and preserve all sessions", async () => {
  const harness = await Effect.runPromise(recoveryHarness({ extraSession: true }));
  const result = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const events = yield* EventService;
      return yield* startApp({}, target).pipe(
        Effect.provideService(EventService, {
          ...events,
          publish: (event) =>
            Effect.sync(() => {
              if (["pre-init", "post-init", "pre-start"].includes(event._tag)) harness.calls.push(event._tag);
            }).pipe(Effect.andThen(events.publish(event))),
        }),
      );
    }).pipe(Effect.provide(harness.layer)),
  );
  expect(Exit.isFailure(result)).toBe(true);
  expect(harness.calls).toEqual([]);
  expect(harness.sessions.map(({ ref }) => String(ref))).toEqual(["old", "unknown"]);
  const { pending } = await Effect.runPromise(readJournal(app).pipe(Effect.provide(harness.layer)));
  expect(pending?.phase).toBe("apply-intent");
});

test("retained start rejects changed mounts before helper or session mutation", async () => {
  const harness = await Effect.runPromise(recoveryHarness());
  const changed = {
    ...acceleratedPlan,
    fileSync: [{ engineId: "mutagen", session: { ...session, excludes: ["changed"] } }],
  };
  const result = await Effect.runPromiseExit(
    startApp({}, { ...target, plan: changed }).pipe(Effect.provide(harness.layer)),
  );
  expect(Exit.isFailure(result)).toBe(true);
  expect(harness.calls).toEqual([]);
  expect(harness.sessions.map(({ ref }) => String(ref))).toEqual(["old"]);
});

test.each(["stopped", "absent"] as const)(
  "first-start stop forwards the retained writer's %s receipt and shutdown facts",
  async (action) => {
    const service = web.name;
    const identity = { appId: app.id, providerId: acceleratedPlan.provider, service, containerId: "cid-web" };
    const observation =
      action === "stopped"
        ? { ...identity, status: "exited" as const, exitCode: 42 }
        : { ...identity, status: "unknown" as const, reason: "container-absent" as const };
    const receipt =
      action === "stopped"
        ? { service, containerId: identity.containerId, action, stopRequest: { elapsedMs: 31 } }
        : { service, action };
    const order: string[] = [];
    const harness = await Effect.runPromise(
      recoveryHarness({
        appliedState: "unknown",
        harnessOptions: {
          resolveTeardownEvidence: () => Effect.succeed({ kind: "absent" }),
          quiesceRetainedFileSync: ({ containers }) =>
            Effect.sync(() => {
              order.push("retained");
              expect(containers).toBe("stop");
              return {
                preparedVolumeNames: [session.target.name],
                containers: [receipt],
                shutdownObservations: [observation],
              };
            }),
          providerOverrides: {
            getStatus: Effect.succeed({ state: "running" }),
            bringDown: () =>
              Effect.sync(() => {
                order.push("planned");
                return {
                  kind: "stopped" as const,
                  containers: [
                    action === "stopped"
                      ? { service, containerId: identity.containerId, action: "already-stopped" as const }
                      : { service, action: "absent" as const },
                  ],
                };
              }),
          },
        },
      }),
    );
    const result = await Effect.runPromise(stopApp({}, target).pipe(Effect.provide(harness.layer)));
    expect(order).toEqual(["planned", "retained"]);
    expect(result.containers).toEqual([receipt]);
    expect(result.shutdownObservations).toEqual([observation]);
    expect(result.servicesStopped).toEqual(action === "stopped" ? [service] : []);
    expect(harness.calls).toContain("drain");
    expect(harness.sessions.map(({ ref }) => String(ref))).toEqual(["old"]);

    await Effect.runPromise(startApp({}, target).pipe(Effect.provide(harness.layer)));
    expect(harness.sessions.map(({ ref }) => String(ref))).toEqual(["old"]);
    expect(
      await Effect.runPromise(readPendingAcceleratedStart(app).pipe(Effect.provide(harness.layer))),
    ).toBeNull();
  },
);

test.each(["stop", "restart", "rebuild"] as const)(
  "%s handles pending attempts without terminating history",
  async (operation) => {
    const harness = await Effect.runPromise(recoveryHarness());
    const operations = {
      stop: stopApp({}, target).pipe(Effect.asVoid),
      restart: restartApp({}, target).pipe(Effect.asVoid),
      rebuild: rebuildApp({}, target).pipe(Effect.asVoid),
    };
    const result = await Effect.runPromiseExit(operations[operation].pipe(Effect.provide(harness.layer)));
    expect(Exit.isSuccess(result)).toBe(true);
    expect(harness.calls).not.toContain("terminate:old");
    expect(harness.calls).not.toContain("create:one-way-replica");
  },
);

test.each([
  { plan: { ...acceleratedPlan, provider: ProviderId.make("other") } },
  { plan: { ...acceleratedPlan, fileSync: [{ engineId: "other", session }] } },
  { plan: { ...acceleratedPlan, fileSync: [] } },
])("retained start rejects changed provider or engine identity", async ({ plan }) => {
  const harness = await Effect.runPromise(recoveryHarness());
  const result = await Effect.runPromiseExit(
    startApp({}, { ...target, plan }).pipe(Effect.provide(harness.layer)),
  );
  expect(Exit.isFailure(result)).toBe(true);
  expect(harness.calls).not.toContain("terminate:old");
  expect(harness.calls).not.toContain("prepare");
  expect(harness.sessions.map(({ ref }) => String(ref))).toEqual(["old"]);
});

test("retained preflight rejects a mismatched initial plan before build", async () => {
  const harness = await Effect.runPromise(recoveryHarness());
  const staleInitialPlan = {
    ...acceleratedPlan,
    fileSync: [{ engineId: "mutagen", session: { ...session, excludes: ["before-build"] } }],
  };
  const result = await Effect.runPromiseExit(
    startApp({}, { ...target, plan: staleInitialPlan }).pipe(
      Effect.provideService(BuildOrchestrator, {
        build: (plan) =>
          Effect.succeed({
            plan: { ...plan, fileSync: acceleratedPlan.fileSync },
            artifacts: new Map(),
          }),
        buildApp: () => Effect.void,
      }),
      Effect.provide(harness.layer),
    ),
  );
  expect(Exit.isFailure(result)).toBe(true);
  expect(harness.calls).not.toContain("prepare");
  expect(harness.calls).not.toContain("terminate:old");
});

test("failed retained flush keeps the journal and session for safe retry", async () => {
  const harness = await Effect.runPromise(recoveryHarness({ failFlush: true }));
  const result = await Effect.runPromiseExit(startApp({}, target).pipe(Effect.provide(harness.layer)));
  expect(Exit.isFailure(result)).toBe(true);
  expect(harness.calls).toContain("flush:old");
  expect(harness.calls).not.toContain("terminate:old");
  const { pending } = await Effect.runPromise(readJournal(app).pipe(Effect.provide(harness.layer)));
  expect(pending?.phase).toBe("apply-intent");
  expect(harness.sessions.map(({ ref }) => String(ref))).toEqual(["old"]);
});

test("changed prepared volume leaves durable session and journal untouched", async () => {
  const harness = await Effect.runPromise(recoveryHarness({ changedVolume: true }));
  const result = await Effect.runPromiseExit(startApp({}, target).pipe(Effect.provide(harness.layer)));
  expect(Exit.isFailure(result)).toBe(true);
  expect(harness.calls).not.toContain("terminate:old");
  expect(harness.calls).not.toContain("create:one-way-replica");
  expect(harness.events).toEqual([]);
  const { pending } = await Effect.runPromise(readJournal(app).pipe(Effect.provide(harness.layer)));
  expect(pending?.phase).toBe("apply-intent");
});

test("resume keeps the same attempt and phase without mutating the old session", async () => {
  const harness = await Effect.runPromise(recoveryHarness());
  const before = await Effect.runPromise(readJournal(app).pipe(Effect.provide(harness.layer)));
  const adopted = await Effect.runPromise(
    beginOrResumeAcceleratedStart(acceleratedPlan, app).pipe(Effect.provide(harness.layer)),
  );
  const after = await Effect.runPromise(readJournal(app).pipe(Effect.provide(harness.layer)));
  expect(after.pending?.phase).toBe("apply-intent");
  expect(after.pending?.attemptId).toBe(adopted.attemptId);
  expect(before.pending?.attemptId).toBe(adopted.attemptId);
  expect(adopted.resumedFrom).toBe("apply-intent");
  expect(harness.calls).toEqual([]);
});

test("retained destroy reports the writer it removed before disposing sync targets", async () => {
  const receipt = { service: web.name, containerId: "cid-web", action: "removed" } as const;
  const observation = {
    appId: app.id,
    providerId: acceleratedPlan.provider,
    service: web.name,
    containerId: receipt.containerId,
    status: "exited",
    exitCode: 17,
  } as const;
  const harness = await Effect.runPromise(
    recoveryHarness({
      appliedState: "unknown",
      harnessOptions: {
        quiesceRetainedFileSync: ({ containers }) =>
          Effect.sync(() => {
            expect(containers).toBe("remove");
            return {
              preparedVolumeNames: [session.target.name],
              containers: [receipt],
              shutdownObservations: [observation],
            };
          }),
      },
    }),
  );
  const result = await Effect.runPromise(destroyApp({}, target).pipe(Effect.provide(harness.layer)));
  expect(result.containers).toEqual([receipt]);
  expect(result.shutdownObservations).toEqual([observation]);
  expect(result.servicesDestroyed).toContain(web.name);
});

test("retained destroy drains before session and target disposal", async () => {
  const harness = await Effect.runPromise(recoveryHarness({ appliedState: "unknown" }));
  await Effect.runPromise(destroyApp({}, target).pipe(Effect.provide(harness.layer)));
  expect(harness.calls).toEqual([
    "quiesce-retained",
    "prepare",
    "drain",
    "dispose",
    "dispose-targets",
    "complete",
    "destroy:false",
  ]);
  expect(harness.sessions).toEqual([]);
  const { pending } = await Effect.runPromise(readJournal(app).pipe(Effect.provide(harness.layer)));
  expect(pending).toBeNull();
});

test("retained destroy refuses an existing prepared volume without session history", async () => {
  const harness = await Effect.runPromise(recoveryHarness({ appliedState: "unknown" }));
  harness.sessions.splice(0);
  const result = await Effect.runPromiseExit(destroyApp({}, target).pipe(Effect.provide(harness.layer)));
  expect(Exit.isFailure(result)).toBe(true);
  expect(harness.calls).toEqual(["quiesce-retained"]);
  const { pending } = await Effect.runPromise(readJournal(app).pipe(Effect.provide(harness.layer)));
  expect(pending?.phase).toBe("apply-intent");
});

test("retained destroy safely cleans partial preparation with no volume or session", async () => {
  const harness = await Effect.runPromise(
    recoveryHarness({
      appliedState: "unknown",
      preparedVolumeNames: [],
    }),
  );
  harness.sessions.splice(0);
  await Effect.runPromise(destroyApp({}, target).pipe(Effect.provide(harness.layer)));
  expect(harness.calls).toEqual(["quiesce-retained", "dispose-targets", "destroy:false"]);
  const { pending } = await Effect.runPromise(readJournal(app).pipe(Effect.provide(harness.layer)));
  expect(pending).toBeNull();
});

test("stop with an open attempt also stops applied services the Landofile no longer names", async () => {
  // Given an unfinished attempt whose applied record still has a worker the Landofile removed.
  const worker = { ...web, name: ServiceName.make("worker"), endpoints: [], mounts: [] };
  const applied = { ...acceleratedPlan, services: { ...acceleratedPlan.services, [worker.name]: worker } };
  const destroyed: string[][] = [];
  const harness = await Effect.runPromise(
    recoveryHarness({
      harnessOptions: {
        resolveTeardownEvidence: () => Effect.succeed({ kind: "applied" as const, plan: applied }),
        onDestroy: (destroyTarget) => {
          destroyed.push(Object.keys(destroyTarget.plan?.services ?? {}).toSorted());
        },
      },
    }),
  );
  // When stop is requested.
  const result = await Effect.runPromiseExit(stopApp({}, target).pipe(Effect.provide(harness.layer)));
  // Then teardown covers the applied worker as well as the desired services, and the attempt stays.
  expect(Exit.isSuccess(result)).toBe(true);
  expect(destroyed).toEqual([[String(web.name), String(worker.name)].toSorted()]);
  const { pending } = await Effect.runPromise(readJournal(app).pipe(Effect.provide(harness.layer)));
  expect(pending?.phase).toBe("apply-intent");
});

test("stop before any session exists stops writers without draining", async () => {
  // Given an unfinished first attempt interrupted before it created a session.
  const harness = await Effect.runPromise(recoveryHarness({ phase: "preparing" }));
  harness.sessions.splice(0);
  // When stop is requested.
  const result = await Effect.runPromiseExit(stopApp({}, target).pipe(Effect.provide(harness.layer)));
  // Then stop succeeds without draining an empty app and keeps the attempt resumable.
  expect(Exit.isSuccess(result)).toBe(true);
  expect(harness.calls).not.toContain("drain");
  const { pending } = await Effect.runPromise(readJournal(app).pipe(Effect.provide(harness.layer)));
  expect(pending?.phase).toBe("preparing");
});

test("stop with an open attempt and unrecorded containers stops them and keeps the attempt", async () => {
  const refusal = new AppResolveError({
    message: `The lando runtime has containers for ${app.root} that no applied app state describes: worker.`,
    reason: "mismatch",
    detail: "provider-resources",
    remediation: `From ${app.root}, run \`lando start\` to reconcile them with the Landofile, or \`lando destroy\` to remove them. Named volumes stay either way.`,
  });
  const worker: ServiceRuntimeInfo = {
    app: app.id,
    appRoot: app.root,
    service: ServiceName.make("worker"),
    providerId: acceleratedPlan.provider,
    containerId: "cid-worker",
    status: "running",
    publications: { status: "unknown" },
  };
  const foreign: ServiceRuntimeInfo = {
    app: AppId.make("other-app"),
    appRoot: app.root,
    service: ServiceName.make("db"),
    providerId: acceleratedPlan.provider,
    containerId: "cid-foreign",
    status: "running",
    publications: { status: "unknown" },
  };
  const stopped: Array<{ readonly containerId?: string; readonly mode: string }> = [];
  const probe: { calls?: ReadonlyArray<string> } = {};
  let drainSeenWhenForeignStopped: boolean | undefined;
  const harness = await Effect.runPromise(
    recoveryHarness({
      harnessOptions: {
        appliedPlans: [],
        divergent: {
          resolveAppliedPlan: () => Effect.fail(refusal),
          resolveTeardownEvidence: () =>
            Effect.succeed({
              kind: "orphans" as const,
              groups: [
                { providerId: acceleratedPlan.provider, appId: app.id, services: [worker], volumes: [] },
                {
                  providerId: acceleratedPlan.provider,
                  appId: foreign.app,
                  services: [foreign],
                  volumes: [],
                },
              ],
            }),
        },
        providerOverrides: {
          list: () => Effect.succeed([worker]),
          bringDownObserved: (observed, mode) =>
            Effect.sync(() => {
              stopped.push({
                ...(observed.containerId === undefined ? {} : { containerId: observed.containerId }),
                mode,
              });
              if (observed.containerId === "cid-foreign")
                drainSeenWhenForeignStopped = probe.calls?.includes("drain");
              return {
                service: observed.service,
                ...(observed.containerId === undefined ? {} : { containerId: observed.containerId }),
                action: "stopped" as const,
              };
            }),
        },
      },
    }),
  );
  probe.calls = harness.calls;
  const before = await Effect.runPromise(readJournal(app).pipe(Effect.provide(harness.layer)));

  // When stop is requested with an unfinished attempt and containers no applied record describes.
  const result = await Effect.runPromise(stopApp({}, target).pipe(Effect.provide(harness.layer)));

  // Then both the same-app unplanned container and the foreign app's container stopped once each.
  expect(stopped).toHaveLength(2);
  expect(stopped.map(({ containerId, mode }) => `${containerId}:${mode}`).toSorted()).toEqual([
    "cid-foreign:stop",
    "cid-worker:stop",
  ]);
  expect(result.containers).toContainEqual({
    service: foreign.service,
    containerId: "cid-foreign",
    action: "stopped",
  });
  expect(drainSeenWhenForeignStopped).toBe(false);
  expect(harness.calls).toContain("drain");
  expect(
    harness.events.some(
      (event) =>
        event._tag === "message.info" &&
        event.body ===
          `Also stopped containers at this root that belong to ${foreign.app} (${acceleratedPlan.provider}). They stay until that app is started or destroyed.`,
    ),
  ).toBe(true);
  const after = await Effect.runPromise(readJournal(app).pipe(Effect.provide(harness.layer)));
  expect(after.pending?.phase).toBe("apply-intent");
  expect(after.pending?.attemptId).toBe(before.pending?.attemptId);
});

test("idle stop with an unfinished attempt stops a running group on a second provider and keeps the attempt", async () => {
  const foreign: ServiceRuntimeInfo = {
    app: app.id,
    appRoot: app.root,
    service: ServiceName.make("db"),
    providerId: ProviderId.make("docker"),
    containerId: "cid-docker",
    status: "running",
    publications: { status: "unknown" },
  };
  const stopped: string[] = [];
  const secondProvider = {
    ...TestRuntimeProvider,
    id: "docker",
    bringDownObserved: (observed: ServiceRuntimeInfo) =>
      Effect.sync(() => {
        if (observed.containerId !== undefined) stopped.push(observed.containerId);
        return {
          service: observed.service,
          ...(observed.containerId === undefined ? {} : { containerId: observed.containerId }),
          action: "stopped" as const,
        };
      }),
  };
  const idleProvider = {
    ...TestRuntimeProvider,
    id: "lando",
    getStatus: Effect.succeed({ state: "idle" as const }),
  };
  const harness = await Effect.runPromise(
    recoveryHarness({
      harnessOptions: {
        selectProvider: (selected) => {
          const id = typeof selected === "string" ? selected : selected?.provider;
          return Effect.succeed(id === "docker" ? secondProvider : idleProvider);
        },
        resolveTeardownEvidence: () =>
          Effect.succeed({
            kind: "orphans" as const,
            groups: [
              {
                providerId: ProviderId.make("docker"),
                appId: app.id,
                services: [foreign],
                volumes: [],
              },
            ],
          }),
      },
    }),
  );
  const before = await Effect.runPromise(readJournal(app).pipe(Effect.provide(harness.layer)));

  // When stop is requested against an idle owning runtime.
  const result = await Effect.runPromise(stopApp({}, target).pipe(Effect.provide(harness.layer)));

  // Then the running group's container on the other provider stops once and the attempt stays.
  expect(stopped).toEqual(["cid-docker"]);
  expect(result.containers).toContainEqual({
    service: foreign.service,
    containerId: "cid-docker",
    action: "stopped",
  });
  const after = await Effect.runPromise(readJournal(app).pipe(Effect.provide(harness.layer)));
  expect(after.pending?.phase).toBe("apply-intent");
  expect(after.pending?.attemptId).toBe(before.pending?.attemptId);
});

test("idle stop with an unfinished attempt accepts an ownership record and keeps the attempt", async () => {
  const refusal = new AppResolveError({
    message: `The lando runtime has containers for ${app.root} that no applied app state describes.`,
    reason: "mismatch",
    detail: "provider-resources",
    remediation: `From ${app.root}, run \`lando start\` to reconcile them with the Landofile.`,
  });
  const hints = {
    appRoot: app.root,
    ownerKey: appIdentityKey("owner", app.root),
    providerId: acceleratedPlan.provider,
    appIds: [app.id],
  };
  const harness = await Effect.runPromise(
    recoveryHarness({
      harnessOptions: {
        appliedPlans: [],
        providerOverrides: { getStatus: Effect.succeed({ state: "idle" as const }) },
        divergent: {
          resolveAppliedPlan: () => Effect.fail(refusal),
          resolveTeardownEvidence: () => Effect.succeed({ kind: "owned" as const, ownership: [hints] }),
        },
      },
    }),
  );
  const before = await Effect.runPromise(readJournal(app).pipe(Effect.provide(harness.layer)));

  // When stop is requested against an idle owning runtime with only ownership evidence.
  const result = await Effect.runPromise(stopApp({}, target).pipe(Effect.provide(harness.layer)));

  // Then it succeeds rather than refusing, and the unfinished attempt is still pending.
  expect(result.app).toBe(acceleratedPlan.name);
  const after = await Effect.runPromise(readJournal(app).pipe(Effect.provide(harness.layer)));
  expect(after.pending?.phase).toBe("apply-intent");
  expect(after.pending?.attemptId).toBe(before.pending?.attemptId);
});
