import { expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { pinGitWorktree } from "@lando/git/worktree-pin";
import { FileSyncStopError } from "@lando/sdk/errors";
import type { FileSyncDisposalPhase, FileSyncSessionInfo, FileSyncSessionSpec } from "@lando/sdk/schema";
import { AbsolutePath, FileSyncSessionRef, ProviderId, appIdentityKey } from "@lando/sdk/schema";
import {
  type FileSyncEngineShape,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
} from "@lando/sdk/services";
import {
  TestFileSyncEngine,
  makeTestRuntimeProvider,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { DateTime, Effect } from "effect";
import { userAppRef } from "../../src/landofile/app-resolution.ts";
import { beginOrResumeAcceleratedStart } from "../../src/operations/accelerated-start-journal.ts";
import { observeHostInventory } from "../../src/operations/host-inventory.ts";
import { FileSyncResolver } from "../../src/plugins/file-sync-resolver.ts";
import { withRecordedOwners, workspaceObserver } from "../../src/workspaces/local/observe.ts";
import { workspaceDrained } from "../../src/workspaces/local/stop.ts";
import { acceleratedPlan, session } from "../operations/accelerated-start-recovery-support.ts";
import { withLocalFixture } from "./local-adapters-fixture.ts";

setDefaultTimeout(30_000);

type DrainCase = {
  readonly label: string;
  readonly applied: "absent" | "ordinary" | "unknown" | "accelerated";
  readonly folder?: "missing" | "redirected" | "dangling";
  readonly idle?: true;
  readonly savedOrdinary?: true;
  readonly pending?: true;
  readonly engine?: "unavailable" | "available";
  readonly phase?: FileSyncDisposalPhase;
  readonly sessions?: "present" | "unreadable";
  readonly drained: boolean;
};

const cases: readonly DrainCase[] = [
  { label: "pending start, even without an applied plan", applied: "absent", pending: true, drained: false },
  { label: "nothing applied", applied: "absent", drained: true },
  { label: "missing folder", applied: "absent", folder: "missing", drained: true },
  { label: "redirected folder", applied: "absent", folder: "redirected", drained: false },
  { label: "dangling link at the folder", applied: "absent", folder: "dangling", drained: false },
  { label: "ordinary mounts", applied: "ordinary", drained: true },
  { label: "unknown mounts", applied: "unknown", drained: false },
  {
    label: "idle runtime with unreadable mounts and ordinary saved plan",
    applied: "unknown",
    idle: true,
    savedOrdinary: true,
    drained: true,
  },
  {
    label: "idle runtime with unreadable mounts and an engine proving the drain",
    applied: "unknown",
    idle: true,
    engine: "available",
    phase: "drained",
    sessions: "present",
    drained: true,
  },
  {
    label: "idle runtime with unreadable mounts and an engine still disposing",
    applied: "unknown",
    idle: true,
    engine: "available",
    phase: "disposing",
    drained: false,
  },
  { label: "no recorded engine available to acquire", applied: "accelerated", drained: false },
  { label: "engine reports unavailable", applied: "accelerated", engine: "unavailable", drained: false },
  { label: "active lifecycle", applied: "accelerated", engine: "available", phase: "active", drained: false },
  {
    label: "disposing lifecycle",
    applied: "accelerated",
    engine: "available",
    phase: "disposing",
    drained: false,
  },
  {
    label: "drained paused sessions",
    applied: "accelerated",
    engine: "available",
    phase: "drained",
    sessions: "present",
    drained: true,
  },
  {
    label: "absent lifecycle with sessions",
    applied: "accelerated",
    engine: "available",
    phase: "absent",
    sessions: "present",
    drained: false,
  },
  {
    label: "completed lifecycle with sessions",
    applied: "accelerated",
    engine: "available",
    phase: "completed",
    sessions: "present",
    drained: false,
  },
  {
    label: "absent lifecycle with no sessions",
    applied: "accelerated",
    engine: "available",
    phase: "absent",
    drained: true,
  },
  {
    label: "completed lifecycle with no sessions",
    applied: "accelerated",
    engine: "available",
    phase: "completed",
    drained: true,
  },
  {
    label: "legacy engine with sessions",
    applied: "accelerated",
    engine: "available",
    sessions: "present",
    drained: false,
  },
  { label: "legacy engine without sessions", applied: "accelerated", engine: "available", drained: true },
  {
    label: "session read failed despite drained phase",
    applied: "accelerated",
    engine: "available",
    phase: "drained",
    sessions: "unreadable",
    drained: false,
  },
];

test.each(cases)("observes stopped-app drain evidence: $label", (example) =>
  withLocalFixture({}, async (fixture) => {
    await Effect.runPromise(fixture.run(fixture.create()));
    const checkout = await Effect.runPromise(pinGitWorktree(fixture.host, fixture.workspaceRoot));
    const root = AbsolutePath.make(checkout.root);
    if (example.folder !== undefined) {
      await rm(root, { recursive: true });
      if (example.folder !== "missing") {
        const destination = join(fixture.parent, "destination");
        if (example.folder === "redirected") await mkdir(destination);
        await symlink(destination, root, "junction");
      }
    }
    const providerId = ProviderId.make("test");
    const app = userAppRef({ ...acceleratedPlan, root });
    const spec: FileSyncSessionSpec = { ...session, app, source: root };
    const plan = {
      ...acceleratedPlan,
      provider: providerId,
      root,
      identity: { appRoot: root, ownerKey: appIdentityKey("owner", root) },
      services: Object.fromEntries(
        Object.entries(acceleratedPlan.services).map(([name, service]) => [
          name,
          {
            ...service,
            mounts: example.savedOrdinary
              ? []
              : service.mounts.map((mount) => (mount.type === "bind" ? { ...mount, source: root } : mount)),
          },
        ]),
      ),
      fileSync: example.savedOrdinary ? [] : [{ engineId: "mutagen", session: spec }],
    };
    if (example.pending) await Effect.runPromise(fixture.provide(beginOrResumeAcceleratedStart(plan, app)));

    const provider: RuntimeProviderShape = {
      ...makeTestRuntimeProvider(),
      id: providerId,
      getStatus: Effect.succeed({ state: example.idle ? "idle" : "running" }),
      inspectAppliedFileSync: () =>
        Effect.succeed(
          example.applied === "accelerated"
            ? { status: "accelerated" as const, engineId: "mutagen", sessions: [spec] }
            : { status: example.applied === "ordinary" ? ("ordinary" as const) : ("unknown" as const) },
        ),
    };
    const sessions: readonly FileSyncSessionInfo[] =
      example.sessions === "present"
        ? [
            {
              ...spec,
              ref: FileSyncSessionRef.make("session"),
              spec,
              status: "paused",
              lastUpdatedAt: DateTime.makeUnsafe("2026-01-01"),
            },
          ]
        : [];
    const engine: FileSyncEngineShape = {
      ...TestFileSyncEngine,
      id: "mutagen",
      isAvailable: Effect.succeed(example.engine === "available"),
      listSessions: () =>
        example.sessions === "unreadable"
          ? Effect.fail(
              new FileSyncStopError({
                engineId: "mutagen",
                sessionRef: "session",
                message: "Cannot inspect sessions.",
                remediation: "Restore access to file sync.",
              }),
            )
          : Effect.succeed(sessions),
      ...(example.phase === undefined
        ? {}
        : {
            appLifecycle: {
              invalidateDrain: () => Effect.void,
              drain: () => Effect.void,
              dispose: () => Effect.void,
              completeDisposal: () => Effect.void,
              disposalPhase: () => Effect.succeed(example.phase ?? "absent"),
            },
          }),
    };
    const applied = example.applied === "absent" ? undefined : plan;
    const registry = makeTestRuntimeProviderRegistry({
      list: Effect.succeed([providerId]),
      select: () => Effect.succeed(provider),
      resolveAppliedPlan: (selected) => Effect.succeed(selected === root ? applied : undefined),
      appliedStateInventory: () =>
        Effect.succeed({ plans: applied === undefined ? [] : [applied], unreadable: [] }),
      observeRuntime: Effect.succeed([
        {
          providerId,
          runtimeObservation: { state: example.idle ? "idle" : "running" },
          services: [],
          volumes: [],
          appliedPlans: [],
        },
      ]),
    });
    const provide = <A, E, R>(operation: Effect.Effect<A, E, R>) =>
      fixture.provide(Effect.provideService(operation, RuntimeProviderRegistry, registry));
    const drain = (path: AbsolutePath) => {
      const check = workspaceDrained(path);
      return provide(
        example.engine === undefined
          ? check
          : check.pipe(
              Effect.provide(
                FileSyncResolver.layerWithEngine(engine, { platform: ["linux", "darwin", "win32"] }),
              ),
            ),
      );
    };
    const inventory = provide(
      Effect.flatMap(observeHostInventory({ retryCommand: "lando workspace:list" }), withRecordedOwners),
    );
    const observation = await Effect.runPromise(
      Effect.scoped(workspaceObserver(fixture.host, inventory, drain)(fixture.workspaceState({ checkout }))),
    );
    expect(observation).toEqual({
      runtime: applied === undefined ? "absent" : "stopped",
      drained: example.drained,
    });
  }),
);
