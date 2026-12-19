import { describe, expect, test } from "bun:test";
import { rm, symlink } from "node:fs/promises";
import { EventError, FileSyncStopError, ProviderUnavailableError, ProxyError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  type FileSyncSessionInfo,
  FileSyncSessionRef,
  PortablePath,
  ServiceName,
  SnapshotInfo,
  appIdentityKey,
} from "@lando/sdk/schema";
import type { FileSyncEngineShape } from "@lando/sdk/services";
import { type StateStoreShape, physicalVolumeLockKey } from "@lando/sdk/services";
import { startChildTaskId } from "@lando/sdk/task-progress";
import { makeTestRuntimeProvider } from "@lando/sdk/test";
import { DateTime, Effect, Exit, Fiber, Schema, Stream } from "effect";
import { destroyAppForTarget } from "../../src/operations/destroy.ts";
import { withProjectEvents } from "../../src/planner/effective-events.ts";
import { makeUnavailableRouter } from "../../src/subsystems/proxy/api.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { withAcceleratedBind } from "../accelerated-plan.ts";
import {
  acceleratedPlan,
  recoveryHarness,
  target as retainedTarget,
} from "./accelerated-start-recovery-support.ts";
import { emptySnapshots } from "./data-mover-support.ts";
import {
  byTag,
  destroyTreeId,
  makeHarness,
  plan,
  runDestroyTarget,
  web,
} from "./destroy-progress-topology-support.ts";

const availableFileSync = (): FileSyncEngineShape => ({
  id: "mutagen",
  displayName: "Mutagen",
  capabilities: {
    modes: ["two-way-safe"],
    remoteAgentDeployment: "none",
    exclusionPatterns: false,
    conflictReporting: false,
    progressReporting: false,
  },
  isAvailable: Effect.succeed(true),
  setup: () => Effect.void,
  createSession: () => Effect.succeed(FileSyncSessionRef.make("session")),
  flushSession: () => Effect.void,
  pauseSession: () => Effect.void,
  resumeSession: () => Effect.void,
  terminateSession: () => Effect.void,
  listSessions: () => Effect.succeed([]),
  streamEvents: () => Stream.empty,
});

const app = { kind: "user" as const, id: plan.id, root: plan.root };
const syncSession: FileSyncSessionInfo = {
  ref: FileSyncSessionRef.make("destroy-web-app-mount"),
  app,
  service: ServiceName.make("web"),
  mountKey: "app-mount",
  spec: {
    app,
    service: ServiceName.make("web"),
    mountKey: "app-mount",
    source: plan.root,
    target: { _tag: "volume", name: "destroy-web-app-mount", path: PortablePath.make("/app") },
    mode: "two-way-safe",
    excludes: [],
  },
  status: "running",
  lastUpdatedAt: DateTime.makeUnsafe("2026-09-23T00:00:00Z"),
};
describe("destroy progress topology", () => {
  test.each([false, true])(
    "retained disposal publishes its bus pre-event before quiescence (veto=%s)",
    async (veto) => {
      const order: string[] = [];
      const desired = withProjectEvents(
        { ...acceleratedPlan },
        {
          "pre-init": [{ service: ":host", cmd: "exit 91" }],
          "pre-destroy": [{ service: ":host", cmd: "exit 92" }],
          "post-destroy": [{ service: ":host", cmd: "exit 93" }],
        },
      );
      const harness = await Effect.runPromise(
        recoveryHarness({
          appliedState: "unknown",
          harnessOptions: {
            onPublish: (event) =>
              Effect.sync(() => {
                order.push(event._tag);
              }).pipe(
                Effect.andThen(
                  veto && event._tag === "pre-destroy"
                    ? Effect.fail(
                        new EventError({
                          message: "veto",
                          remediation:
                            "Fix the failing event handler or emitter, then re-run the operation that publishes it.",
                        }),
                      )
                    : Effect.void,
                ),
              ),
            quiesceRetainedFileSync: () =>
              Effect.sync(() => {
                order.push("quiesce-retained");
                return { preparedVolumeNames: ["test-start-web-app-mount"] };
              }),
          },
        }),
      );
      const result = await Effect.runPromiseExit(
        destroyAppForTarget({ volumes: true }, { ...retainedTarget, plan: desired }).pipe(
          Effect.provide(harness.layer),
        ),
      );
      expect(byTag(harness.events, "pre-destroy")).toMatchObject([
        { evidence: "retained", app: retainedTarget.app },
      ]);
      expect(byTag(harness.events, "pre-init")).toEqual([]);
      expect(byTag(harness.events, "post-init")).toEqual([]);
      if (veto) {
        expect(Exit.isFailure(result)).toBe(true);
        expect(order).not.toContain("quiesce-retained");
        expect(harness.calls).toEqual([]);
        expect(harness.sessions).toHaveLength(1);
        expect(byTag(harness.events, "post-destroy")).toEqual([]);
        expect(byTag(harness.events, "task.tree.start")).toEqual([]);
      } else {
        expect(Exit.isSuccess(result)).toBe(true);
        expect(order.indexOf("pre-destroy")).toBeLessThan(order.indexOf("quiesce-retained"));
        expect(order.at(-1)).toBe("post-destroy");
        expect(harness.sessions).toEqual([]);
        expect(harness.calls).toContain("dispose-targets");
        expect(harness.calls).toContain("destroy:true");
        expect(byTag(harness.events, "post-destroy")).toMatchObject([
          { evidence: "retained", outcome: "destroyed" },
        ]);
        expect(byTag(harness.events, "task.tree.start")).toHaveLength(1);
        expect(byTag(harness.events, "task.tree.start")[0]?.children.map((child) => child.id)).toEqual(
          ["file-sync", "provider", "host-proxy", "routes"].map((id) =>
            startChildTaskId(destroyTreeId(retainedTarget.app.id), id),
          ),
        );
      }
    },
  );

  test("retained session-coverage failure after quiescence leaves an open bracket without resuming", async () => {
    const harness = await Effect.runPromise(
      recoveryHarness({ appliedState: "unknown", preparedVolumeNames: ["uncovered"] }),
    );
    const result = await Effect.runPromiseExit(
      destroyAppForTarget({}, retainedTarget).pipe(Effect.provide(harness.layer)),
    );
    expect(Exit.isFailure(result)).toBe(true);
    expect(byTag(harness.events, "pre-destroy")).toMatchObject([{ evidence: "retained" }]);
    expect(byTag(harness.events, "post-destroy")).toEqual([]);
    expect(harness.calls).toEqual(["quiesce-retained"]);
    expect(harness.sessions).toHaveLength(1);
  });

  test("publishes one destroy tree between pre-destroy and post-destroy", async () => {
    // Given: a resolved destroy target with proxy cleanup and no file-sync.
    const harness = makeHarness();

    // When: the real destroy operation runs.
    const result = await runDestroyTarget(harness);

    // Then: a destroy tree opens after pre-destroy and closes before post-destroy.
    const parentId = destroyTreeId(String(plan.id));
    // The target root holds no Landofile, so the skip notice precedes the lifecycle; order the rest.
    const lifecycle = harness.events.filter((event) => !event._tag.startsWith("message."));
    const tags = lifecycle.map((event) => event._tag);
    const pre = tags.indexOf("pre-destroy");
    const post = tags.indexOf("post-destroy");
    const treeStart = lifecycle.findIndex(
      (event) => event._tag === "task.tree.start" && event.parentId === parentId,
    );
    const treeComplete = lifecycle.findIndex(
      (event) => event._tag === "task.tree.complete" && event.parentId === parentId,
    );
    expect(pre).toBeGreaterThan(-1);
    expect(treeStart).toBeGreaterThan(pre);
    expect(treeComplete).toBeGreaterThan(treeStart);
    expect(post).toBeGreaterThan(treeComplete);
    expect(post).toBe(tags.length - 1);
    expect(tags.slice(0, 3)).toEqual(["pre-init", "post-init", "pre-destroy"]);
    expect(byTag(harness.events, "pre-destroy")).toMatchObject([{ evidence: "applied", app }]);
    expect(byTag(harness.events, "post-destroy")).toMatchObject([
      { evidence: "applied", outcome: "destroyed", app },
    ]);
    expect(byTag(harness.events, "task.tree.complete")[0]).toMatchObject({
      parentId,
      summary: "test-destroy destroyed",
    });
    expect(byTag(harness.events, "task.tree.start")[0]).toMatchObject({
      parentId,
      label: "Destroy test-destroy",
      children: [
        { id: startChildTaskId(parentId, "provider"), label: "Destroy services" },
        { id: startChildTaskId(parentId, "host-proxy"), label: "Clean host-proxy state" },
        { id: startChildTaskId(parentId, "routes"), label: "Remove routes" },
      ],
    });
    expect(result.app).toBe("test-destroy");
  });

  test("reports an unchanged destroy tree when the provider reports no-op", async () => {
    // Given: an applied destroy whose provider removes nothing.
    const harness = makeHarness({
      bringDownOutcome: { kind: "no-op", reason: "no-applied-plan" },
    });

    // When: the real destroy operation runs.
    const result = await runDestroyTarget(harness);

    // Then: the result, tree summary, and closing event agree nothing was removed.
    const parentId = destroyTreeId(String(plan.id));
    expect(result.outcome).toBe("unchanged");
    expect(byTag(harness.events, "task.tree.complete")).toMatchObject([
      { parentId, summary: "test-destroy unchanged" },
    ]);
    expect(byTag(harness.events, "post-destroy")).toMatchObject([{ outcome: "unchanged" }]);
  });

  test("omits file-sync and snapshots children on the default path", async () => {
    // Given: no FileSyncEngine and volumes left false.
    const harness = makeHarness();

    // When
    await runDestroyTarget(harness);

    // Then
    const parentId = destroyTreeId(String(plan.id));
    const treeStart = byTag(harness.events, "task.tree.start");
    expect(treeStart).toHaveLength(1);
    const children = treeStart[0]?.children.map((child) => child.id) ?? [];
    expect(children).not.toContain(startChildTaskId(parentId, "file-sync"));
    expect(children).not.toContain(startChildTaskId(parentId, "snapshots"));
  });

  test("includes a completed file-sync child when the engine is available", async () => {
    // Given
    const harness = makeHarness({
      fileSync: { ...availableFileSync(), listSessions: () => Effect.succeed([syncSession]) },
      appliedFileSyncState: "accelerated",
      appliedFileSyncSessions: [syncSession.spec],
      quiesceEffect: Effect.void,
    });

    // When
    await runDestroyTarget(harness);

    // Then
    const parentId = destroyTreeId(String(plan.id));
    const fileSyncId = startChildTaskId(parentId, "file-sync");
    expect(byTag(harness.events, "task.tree.start")[0]?.children[0]?.id).toBe(fileSyncId);
    expect(byTag(harness.events, "task.complete").map((event) => event.taskId)).toContain(fileSyncId);
  });

  test("destroys when the live session still uses a realpath-equivalent legacy root", async () => {
    const legacyRoot = AbsolutePath.make(`${plan.root}-short`);
    await symlink(plan.root, legacyRoot);
    const legacySpec = {
      ...syncSession.spec,
      app: { ...syncSession.spec.app, root: legacyRoot },
      source: legacyRoot,
    };
    const harness = makeHarness({
      fileSync: {
        ...availableFileSync(),
        listSessions: () => Effect.succeed([{ ...syncSession, app: legacySpec.app, spec: legacySpec }]),
      },
      appliedFileSyncState: "accelerated",
      appliedFileSyncSessions: [syncSession.spec],
      quiesceEffect: Effect.void,
    });
    try {
      const result = await runDestroyTarget(harness);
      expect(result.app).toBe("test-destroy");
    } finally {
      await rm(legacyRoot, { force: true });
    }
  });

  test("rejects unknown applied state before init hooks run", async () => {
    const calls: string[] = [];
    const harness = makeHarness({
      appliedFileSyncState: "unknown",
      destroyEffect: Effect.sync(() => {
        calls.push("destroy");
      }),
    });
    const exit = await Effect.runPromiseExit(
      destroyAppForTarget({}, { plan, root: plan.root, app }).pipe(Effect.provide(harness.layer)),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(calls).toEqual([]);
    expect(byTag(harness.events, "pre-init")).toEqual([]);
    expect(byTag(harness.events, "post-init")).toEqual([]);
  });

  test.each([false, true])(
    "preserves durable sync ownership until provider cleanup is verified (volumes=%s)",
    async (volumes) => {
      const calls: string[] = [];
      const engine: FileSyncEngineShape = {
        ...availableFileSync(),
        sessionsPersistAcrossProcesses: true,
        appLifecycle: {
          invalidateDrain: () => Effect.void,
          drain: () =>
            Effect.sync(() => {
              calls.push("drain");
            }),
          dispose: () =>
            Effect.sync(() => {
              calls.push("dispose");
            }),
          completeDisposal: () =>
            Effect.sync(() => {
              calls.push("complete");
            }),
          disposalPhase: () => Effect.succeed("active" as const),
        },
      };
      const harness = makeHarness({
        fileSync: engine,
        appliedFileSyncState: "accelerated",
        appliedFileSyncSessions: [syncSession.spec],
        quiesceEffect: Effect.sync(() => {
          calls.push("quiesce");
        }),
        destroyEffect: Effect.sync(() => {
          calls.push("destroy");
        }),
      });
      const exit = await Effect.runPromiseExit(
        destroyAppForTarget({ volumes }, { plan, root: plan.root, app }).pipe(Effect.provide(harness.layer)),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(calls).toEqual([]);
      expect(byTag(harness.events, "pre-init")).toEqual([]);
      expect(byTag(harness.events, "post-init")).toEqual([]);
      expect(byTag(harness.events, "pre-destroy")).toEqual([]);
    },
  );

  test("quiesces writers before flushing and destroying accelerated volumes", async () => {
    const calls: string[] = [];
    const engine = {
      ...availableFileSync(),
      listSessions: () => Effect.succeed([syncSession]),
      flushSession: () =>
        Effect.sync(() => {
          calls.push("flush");
        }),
      terminateSession: () =>
        Effect.sync(() => {
          calls.push("terminate");
        }),
    };
    const harness = makeHarness({
      appliedFileSyncState: "accelerated",
      appliedFileSyncSessions: [syncSession.spec],
      fileSync: engine,
      quiesceEffect: Effect.sync(() => {
        calls.push("quiesce");
      }),
      destroyEffect: Effect.sync(() => {
        calls.push("destroy");
      }),
    });
    await runDestroyTarget(harness, { volumes: true });
    expect(calls).toEqual(["quiesce", "flush", "terminate", "destroy"]);
  });

  test("a failed final flush preserves accelerated volumes", async () => {
    const calls: string[] = [];
    const failure = new FileSyncStopError({
      engineId: "mutagen",
      sessionRef: String(syncSession.ref),
      message: "flush failed",
      remediation:
        "Retry the flush; if it keeps failing, leave the session running and inspect Mutagen session status before stop.",
    });
    const engine = {
      ...availableFileSync(),
      listSessions: () => Effect.succeed([syncSession]),
      flushSession: () => Effect.fail(failure),
      terminateSession: () =>
        Effect.sync(() => {
          calls.push("terminate");
        }),
    };
    const harness = makeHarness({
      appliedFileSyncState: "accelerated",
      appliedFileSyncSessions: [syncSession.spec],
      fileSync: engine,
      quiesceEffect: Effect.sync(() => {
        calls.push("quiesce");
      }),
      destroyEffect: Effect.sync(() => {
        calls.push("destroy");
      }),
    });
    const exit = await Effect.runPromiseExit(
      destroyAppForTarget({ volumes: true }, { plan, root: plan.root, app }).pipe(
        Effect.provide(harness.layer),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(calls).toEqual(["quiesce"]);
  });

  test("a file sync engine lost after quiescence preserves volumes", async () => {
    const calls: string[] = [];
    let readinessChecks = 0;
    const engine = {
      ...availableFileSync(),
      isAvailable: Effect.sync(() => ++readinessChecks === 1),
      listSessions: () => Effect.succeed([syncSession]),
      flushSession: () =>
        Effect.sync(() => {
          calls.push("flush");
        }),
    };
    const harness = makeHarness({
      appliedFileSyncState: "accelerated",
      appliedFileSyncSessions: [syncSession.spec],
      fileSync: engine,
      quiesceEffect: Effect.sync(() => {
        calls.push("quiesce");
      }),
      destroyEffect: Effect.sync(() => {
        calls.push("destroy");
      }),
    });
    const exit = await Effect.runPromiseExit(
      destroyAppForTarget({ volumes: true }, { plan, root: plan.root, app }).pipe(
        Effect.provide(harness.layer),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(readinessChecks).toBe(2);
    expect(calls).toEqual(["quiesce"]);
  });
  test("destroys a previously ordinary app when the current plan proposes acceleration", async () => {
    const calls: string[] = [];
    const planned = withAcceleratedBind(plan, syncSession.service, {
      type: "bind",
      source: plan.root,
      target: PortablePath.make("/app"),
      readOnly: false,
      realization: "accelerated",
      mountKey: "app-mount",
      excludes: [],
    });
    const harness = makeHarness({
      appliedFileSyncState: "ordinary",
      destroyEffect: Effect.sync(() => {
        calls.push("destroy");
      }),
    });
    const exit = await Effect.runPromiseExit(
      destroyAppForTarget({ volumes: true }, { plan: planned, root: plan.root, app }).pipe(
        Effect.provide(harness.layer),
      ),
    );
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(calls).toEqual(["destroy"]);
  });

  test("a planned accelerated mount without its session preserves volumes", async () => {
    const calls: string[] = [];
    const acceleratedPlan = { ...plan, fileSync: [{ engineId: "mutagen", session: syncSession.spec }] };
    const harness = makeHarness({
      appliedFileSyncState: "accelerated",
      appliedFileSyncSessions: [syncSession.spec],
      fileSync: availableFileSync(),
      quiesceEffect: Effect.sync(() => {
        calls.push("quiesce");
      }),
      destroyEffect: Effect.sync(() => {
        calls.push("destroy");
      }),
    });
    const exit = await Effect.runPromiseExit(
      destroyAppForTarget({ volumes: true }, { plan: acceleratedPlan, root: plan.root, app }).pipe(
        Effect.provide(harness.layer),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(calls).toEqual([]);
  });
  test("a prior accelerated mount omitted from the current plan preserves volumes", async () => {
    const calls: string[] = [];
    const previousSecondMount = {
      ...syncSession.spec,
      mountKey: "mount-1",
      target: { ...syncSession.spec.target, name: "destroy-web-mount-1" },
    };
    const harness = makeHarness({
      appliedFileSyncState: "accelerated",
      appliedFileSyncSessions: [syncSession.spec, previousSecondMount],
      fileSync: { ...availableFileSync(), listSessions: () => Effect.succeed([syncSession]) },
      quiesceEffect: Effect.sync(() => {
        calls.push("quiesce");
      }),
      destroyEffect: Effect.sync(() => {
        calls.push("destroy");
      }),
    });
    const exit = await Effect.runPromiseExit(
      destroyAppForTarget({ volumes: true }, { plan, root: plan.root, app }).pipe(
        Effect.provide(harness.layer),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(calls).toEqual([]);
  });
  test("active sync fails closed when provider cannot quiesce writers", async () => {
    const calls: string[] = [];
    const harness = makeHarness({
      appliedFileSyncState: "accelerated",
      appliedFileSyncSessions: [syncSession.spec],
      fileSync: { ...availableFileSync(), listSessions: () => Effect.succeed([syncSession]) },
      destroyEffect: Effect.sync(() => {
        calls.push("destroy");
      }),
    });
    const exit = await Effect.runPromiseExit(
      destroyAppForTarget({ volumes: true }, { plan, root: plan.root, app }).pipe(
        Effect.provide(harness.layer),
      ),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(calls).toEqual([]);
  });
  test("omits routes when proxy is missing and still warns", async () => {
    // Given
    const harness = makeHarness({ proxyAvailable: false });

    // When
    await runDestroyTarget(harness);

    // Then
    const parentId = destroyTreeId(String(plan.id));
    expect(byTag(harness.events, "task.tree.start")[0]?.children).toEqual([
      { id: startChildTaskId(parentId, "provider"), label: "Destroy services" },
      { id: startChildTaskId(parentId, "host-proxy"), label: "Clean host-proxy state" },
    ]);
    const warnings = byTag(harness.events, "message.warn");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      code: "LANDO_ROUTES_NOT_WITHDRAWN",
      context: { owner: String(plan.id), cause: "no-router" },
    });
  });

  test("#2138 an unavailable router settles the routes step as a warning and destroy succeeds", async () => {
    // Given: the configured router cannot be selected.
    const reason = new ProxyError({
      message: "Router service missing is not installed.",
      proxyId: "missing",
      remediation: "Install a RouterService plugin or configure `defaultRouterService` to an installed id.",
    });
    const router = makeUnavailableRouter(reason);
    const harness = makeHarness({ router });

    // When
    await runDestroyTarget(harness);

    // Then: destroy succeeds, and the skipped withdrawal is a warning, not a failure.
    const routes = startChildTaskId(destroyTreeId(String(plan.id)), "routes");
    expect(byTag(harness.events, "task.fail")).toEqual([]);
    expect(byTag(harness.events, "task.complete").find((event) => event.taskId === routes)?.outcome).toBe(
      "warn",
    );
    const warnings = byTag(harness.events, "message.warn");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      code: "LANDO_ROUTES_NOT_WITHDRAWN",
      context: { owner: String(plan.id), cause: "no-router" },
      remediation: reason.remediation,
    });
    expect(warnings[0]?.body).toContain(reason.message);
  });

  test("#2138 an unavailable router withdraws through the installed routers and completes the routes step", async () => {
    // Given: the configured router cannot be selected, but the installed routers can withdraw.
    const withdrawn: string[] = [];
    const router = makeUnavailableRouter(
      new ProxyError({
        message: "Router service missing is not installed.",
        proxyId: "missing",
        remediation: "Install a RouterService plugin or configure `defaultRouterService` to an installed id.",
      }),
      (owner) => Effect.sync(() => void withdrawn.push(String(owner.id))),
    );
    const harness = makeHarness({ router });

    // When
    await runDestroyTarget(harness);

    // Then: the routes step completes as proven cleanup and no warning is printed.
    const routes = startChildTaskId(destroyTreeId(String(plan.id)), "routes");
    expect(withdrawn).toEqual([String(plan.id)]);
    const settled = byTag(harness.events, "task.complete").find((event) => event.taskId === routes);
    expect(settled === undefined ? "unsettled" : (settled.outcome ?? "ok")).toBe("ok");
    expect(byTag(harness.events, "message.warn")).toEqual([]);
  });

  test("purges snapshots before provider teardown when requested", async () => {
    const order: string[] = [];
    const snapshot = Schema.decodeUnknownSync(SnapshotInfo)({
      id: "owned",
      owner: { appRoot: plan.root, ownerKey: appIdentityKey("owner", plan.root) },
      store: { app: plan.id, store: "database" },
      digest: "sha256:snapshot",
      sizeBytes: 1,
      createdAt: "2026-05-15T00:00:00Z",
      native: { provider: "lando", id: "owned", digest: "sha256:snapshot", sizeBytes: 1, format: "native" },
    });
    const harness = makeHarness({
      dataMover: {
        ...emptySnapshots,
        listSnapshots: () => Effect.succeed([snapshot]),
        removeSnapshot: () =>
          Effect.sync(() => {
            order.push("snapshots");
          }),
      },
      destroyEffect: Effect.sync(() => {
        order.push("provider");
      }),
    });
    const result = await runDestroyTarget(harness, { purgeSnapshots: true });
    const parentId = destroyTreeId(String(plan.id));
    const snapshots = startChildTaskId(parentId, "snapshots");
    const provider = startChildTaskId(parentId, "provider");
    const children = byTag(harness.events, "task.tree.start")[0]?.children.map((child) => child.id) ?? [];
    expect(children.indexOf(snapshots)).toBeGreaterThanOrEqual(0);
    expect(children.indexOf(snapshots)).toBeLessThan(children.indexOf(provider));
    const completed = byTag(harness.events, "task.complete").map((event) => event.taskId);
    expect(completed.indexOf(snapshots)).toBeLessThan(completed.indexOf(provider));
    expect(result.snapshotsRemoved).toBe(1);
    expect(order).toEqual(["snapshots", "provider"]);
  });

  test("preserves snapshots when destroying volumes", async () => {
    // Given
    const defaultHarness = makeHarness();
    const purgeHarness = makeHarness();
    const volumesHarness = makeHarness();

    // When
    await runDestroyTarget(defaultHarness);
    await runDestroyTarget(purgeHarness, { purgeCaches: true });
    await runDestroyTarget(volumesHarness, { volumes: true });

    // Then
    const parentId = destroyTreeId(String(plan.id));
    const snapshotId = startChildTaskId(parentId, "snapshots");
    for (const harness of [defaultHarness, purgeHarness, volumesHarness]) {
      expect(byTag(harness.events, "task.tree.start")[0]?.children.map((child) => child.id)).not.toContain(
        snapshotId,
      );
    }
    expect(byTag(volumesHarness.events, "task.complete").map((event) => event.taskId)).not.toContain(
      snapshotId,
    );
  });

  test("holds the physical-volume lock while destroying volumes", async () => {
    // Given: a provider volume with durable physical identity.
    const volumeProvider = makeTestRuntimeProvider();
    const store = { app: plan.id, store: "database", scope: "service" } as const;
    await Effect.runPromise(
      Effect.scoped(
        volumeProvider.apply(
          {
            ...plan,
            services: {
              [web.name]: {
                ...web,
                mounts: [
                  { type: "volume", store: store.store, target: PortablePath.make("/data"), readOnly: false },
                ],
              },
            },
          },
          { reconcile: false },
        ),
      ),
    );
    const locator = await Effect.runPromise(volumeProvider.locateVolume(store));
    expect(locator.presence).toBe("present");
    const volumeLockKey = physicalVolumeLockKey(locator.coordinationKey);
    const baseStateStore = makeTestStateStore().service;
    const lockKeys: string[] = [];
    let lockHeld = false;
    const stateStore: StateStoreShape = {
      ...baseStateStore,
      withLock: (key, body) =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            lockKeys.push(key);
            if (key === volumeLockKey) lockHeld = true;
          }),
          () => body,
          () =>
            Effect.sync(() => {
              if (key === volumeLockKey) lockHeld = false;
            }),
        ),
    };
    let destroyObservedLock = false;
    const harness = makeHarness({
      stateStore,
      volumeProvider,
      destroyEffect: Effect.sync(() => {
        destroyObservedLock = lockHeld;
      }),
    });

    // When: destroy removes persistent volumes.
    await runDestroyTarget(harness, { volumes: true });

    // Then: provider mutation occurs while holding the shared physical-volume lock.
    expect(destroyObservedLock).toBe(true);
    expect(lockKeys).toEqual([volumeLockKey]);
    expect(lockHeld).toBe(false);
  });

  test("fails the provider task and still runs routes", async () => {
    // Given
    const providerFailure = new ProviderUnavailableError({
      providerId: "lando",
      operation: "destroy",
      message: "provider destroy failed",
      remediation: "Install or start the `lando` provider and confirm it can perform `destroy`.",
    });
    const harness = makeHarness({ destroyEffect: Effect.fail(providerFailure) });

    // When
    const exit = await Effect.runPromiseExit(
      destroyAppForTarget(
        {},
        { plan, root: plan.root, app: { kind: "user", id: plan.id, root: plan.root } },
      ).pipe(Effect.provide(harness.layer)),
    );

    // Then
    const parentId = destroyTreeId(String(plan.id));
    expect(Exit.isFailure(exit)).toBe(true);
    expect(byTag(harness.events, "task.fail").map((event) => event.taskId)).toContain(
      startChildTaskId(parentId, "provider"),
    );
    expect(byTag(harness.events, "task.complete").map((event) => event.taskId)).toContain(
      startChildTaskId(parentId, "routes"),
    );
    expect(byTag(harness.events, "task.complete").map((event) => event.taskId)).toContain(
      startChildTaskId(parentId, "host-proxy"),
    );
  });

  test("completes host-proxy via ensuring when provider destroy is interrupted", async () => {
    // Given: provider destroy starts, then hangs.
    let signalStarted = (): void => undefined;
    const destroyStarted = new Promise<void>((resolve) => {
      signalStarted = resolve;
    });
    const harness = makeHarness({
      destroyEffect: Effect.sync(() => {
        signalStarted();
      }).pipe(Effect.andThen(Effect.never)),
    });

    // When
    const fiber = Effect.runFork(
      destroyAppForTarget(
        {},
        { plan, root: plan.root, app: { kind: "user", id: plan.id, root: plan.root } },
      ).pipe(Effect.provide(harness.layer)),
    );
    await destroyStarted;
    await Effect.runPromise(Fiber.interrupt(fiber));

    // Then
    const parentId = destroyTreeId(String(plan.id));
    expect(byTag(harness.events, "task.tree.start")[0]?.parentId).toBe(parentId);
    expect(byTag(harness.events, "task.complete").map((event) => event.taskId)).toContain(
      startChildTaskId(parentId, "host-proxy"),
    );
    expect(byTag(harness.events, "task.fail").map((event) => event.taskId)).toContain(
      startChildTaskId(parentId, "provider"),
    );
    expect(byTag(harness.events, "task.tree.complete")[0]).toMatchObject({ parentId });
    expect(byTag(harness.events, "task.tree.complete")[0]?.failed).toBeGreaterThan(0);
  });
});
