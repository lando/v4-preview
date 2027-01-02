import { expect, test } from "bun:test";
import { activePodmanStorageIdentity, withTeardownStorage } from "@lando/container-runtime/provider-assembly";
import { type EngineIdentity, ServiceName, appIdentityKey, appliedPlanRecord } from "@lando/sdk/schema";
import { FileSystem } from "@lando/sdk/services";
import { Effect } from "effect";
import {
  beginOrResumeAcceleratedStart,
  openJournal,
  readPendingAcceleratedStart,
} from "../../src/operations/accelerated-start-journal.ts";
import { destroyApp, destroyAppAtRoot } from "../../src/operations/destroy.ts";
import { stopApp, stopAppAtRoot } from "../../src/operations/stop.ts";
import { podmanStorage } from "../support/podman-storage.ts";
import { app, recoveryHarness, target } from "./accelerated-start-recovery-support.ts";

const original = podmanStorage("unix:///test.sock").identity;
const replacement = podmanStorage(original.endpoint, true).identity;

test.each([
  ["stop", "unbound"],
  ["destroy", "unbound"],
  ["stop", "legacy"],
  ["destroy", "missing"],
  ["stop", "replaced"],
  ["destroy", "replaced"],
  ["stop missing root", "replaced"],
  ["stop missing root", "idle"],
  ["stop missing root", "idle before apply"],
  ["stop missing root", "idle with inventory"],
  ["destroy missing root", "replaced"],
  ["stop", "matching"],
  ["destroy", "matching"],
  ["stop", "idle"],
  ["stop", "drift"],
  ["destroy", "drift"],
] as const)("%s with %s first-start storage", async (operation, marker) => {
  const idleWithoutPlan = marker === "idle before apply" || marker === "idle with inventory";
  const idle = marker === "idle" || idleWithoutPlan;
  let connected: EngineIdentity | undefined = original;
  let routesWithdrawn = 0;
  const retainedWrites: string[] = [];
  let markerReads = 0;
  const saved =
    marker === "idle" && operation === "stop missing root"
      ? appliedPlanRecord({ ...target.plan, engineIdentity: original })
      : undefined;
  const captureWrite = (operation: string) =>
    activePodmanStorageIdentity(target.plan.provider).pipe(
      Effect.flatMap((proof) =>
        Effect.sync(() => {
          if (proof !== undefined && proof.fingerprint === connected?.fingerprint)
            retainedWrites.push(operation);
        }),
      ),
    );
  const harness = await Effect.runPromise(
    recoveryHarness({
      phase: "absent",
      appliedState: "unknown",
      cleanupHooks: false,
      ...(idle
        ? {
            engineOverrides: {
              listSessions: () => Effect.die("Idle stop must not reconcile durable session receipts"),
            },
          }
        : {}),
      harnessOptions: {
        appliedPlans: saved === undefined ? [] : [saved],
        resolveTeardownEvidence: () =>
          Effect.succeed(
            marker === "idle with inventory"
              ? {
                  kind: "owned" as const,
                  ownership: [
                    {
                      appRoot: app.root,
                      appIds: [app.id],
                      providerId: target.plan.provider,
                      ownerKey: appIdentityKey("owner", app.root),
                    },
                  ],
                }
              : saved === undefined
                ? { kind: "absent" as const }
                : { kind: "applied" as const, plan: saved },
          ),
        providerCanPrepareFileSync: false,
        onRemoveRoutes: () => {
          routesWithdrawn += 1;
        },
        providerOverrides: {
          getStatus: Effect.succeed({ state: idle ? "idle" : "running" }),
          readEngineIdentity: Effect.sync(() => {
            markerReads += 1;
            return connected;
          }),
          ensureReady: Effect.die("Stop must not wake the provider"),
          bringDown: () => Effect.die("The journal does not authorize planful writes"),
          list: () => Effect.succeed([]),
          quiesceRetainedFileSync: () =>
            captureWrite("quiesce").pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (marker === "drift") connected = replacement;
                }),
              ),
              Effect.as({ preparedVolumeNames: ["test-start-web-app-mount"] }),
            ),
          prepareFileSyncTargets: () => captureWrite("prepare").pipe(Effect.as({ targets: [] })),
          disposeFileSyncTargets: () => captureWrite("dispose targets"),
        },
      },
    }),
  );
  await Effect.runPromise(
    Effect.gen(function* () {
      const begin = beginOrResumeAcceleratedStart(target.plan, app);
      if (marker === "unbound" || marker === "legacy" || marker === "idle") {
        const { record } = yield* begin;
        if (marker === "legacy") {
          const journal = yield* openJournal(app);
          yield* journal.set({ ...record, engineIdentity: { ...original, fingerprint: "legacy" } });
        }
      } else {
        yield* withTeardownStorage({ providerId: target.plan.provider, identity: original }, begin);
      }
      if (marker === "replaced") connected = replacement;
      else if (marker === "missing" || idleWithoutPlan) connected = undefined;
      const before = yield* readPendingAcceleratedStart(app);
      expect(before?.phase).toBe("preparing");
      if (idleWithoutPlan) expect(before?.engineIdentity).toEqual(original);
      const fs = yield* FileSystem;
      const result = yield* {
        stop: stopApp({}, target).pipe(Effect.asVoid),
        destroy: destroyApp({ volumes: false }, target).pipe(Effect.asVoid),
        "stop missing root": stopAppAtRoot(app.root),
        "destroy missing root": destroyAppAtRoot(app.root, { volumes: false }).pipe(Effect.asVoid),
      }[operation].pipe(
        Effect.provideService(FileSystem, {
          ...fs,
          exists: (path) =>
            path === app.root && operation.endsWith("missing root") ? Effect.succeed(false) : fs.exists(path),
        }),
        Effect.result,
      );
      const after = yield* readPendingAcceleratedStart(app);
      if (marker === "matching") {
        const destroys = operation === "destroy";
        expect(result._tag).toBe("Success");
        expect(retainedWrites).toEqual(
          destroys ? ["quiesce", "prepare", "dispose targets"] : ["quiesce", "prepare"],
        );
        expect(harness.calls).toEqual(destroys ? ["drain", "dispose", "complete"] : ["drain"]);
        expect(after).toEqual(destroys ? null : before);
      } else if (idle) {
        expect(result).toMatchObject({ _tag: "Success" });
        if (idleWithoutPlan)
          expect(result).toMatchObject({
            success: { outcome: "unchanged", runtimeState: "idle", servicesStopped: [] },
          });
        expect(markerReads).toBe(0);
        expect(retainedWrites).toEqual([]);
        expect(harness.calls).toEqual([]);
        expect(after).toEqual(before);
        expect(harness.sessions.map(({ ref }) => String(ref))).toEqual(["old"]);
      } else {
        expect(retainedWrites).toEqual(marker === "drift" ? ["quiesce"] : []);
        expect(harness.calls).toEqual([]);
        expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "FileSyncStopError" } });
        expect(after).toEqual(before);
        expect(harness.sessions.map(({ ref }) => String(ref))).toEqual(["old"]);
        expect(routesWithdrawn).toBe(0);
        if (marker !== "drift")
          expect(
            harness.events.some((event) => event._tag === "pre-app-stop" || event._tag === "pre-destroy"),
          ).toBe(false);
      }
    }).pipe(Effect.provide(harness.layer)),
  );
});

test.each(["stop", "selected stop", "destroy"] as const)(
  "%s uses the saved Podman marker for completed accelerated sync",
  async (operation) => {
    const saved = appliedPlanRecord({ ...target.plan, engineIdentity: original });
    const helperWrites: string[] = [];
    const write = (name: string) =>
      activePodmanStorageIdentity(target.plan.provider).pipe(
        Effect.flatMap((proof) =>
          Effect.sync(() => {
            if (proof?.fingerprint === original.fingerprint) helperWrites.push(name);
          }),
        ),
      );
    const harness = await Effect.runPromise(
      recoveryHarness({
        phase: "absent",
        cleanupHooks: false,
        harnessOptions: {
          appliedPlans: [saved],
          appliedFileSyncState: "accelerated",
          resolveAppliedPlan: () => Effect.succeed(saved),
          providerCanPrepareFileSync: false,
          providerOverrides: {
            readEngineIdentity: Effect.succeed(original),
            prepareFileSyncTargets: () => write("prepare").pipe(Effect.as({ targets: [] })),
            disposeFileSyncTargets: () => write("dispose targets"),
          },
        },
      }),
    );
    await Effect.runPromise(
      {
        stop: stopApp({}, target).pipe(Effect.asVoid),
        "selected stop": stopApp({ services: [ServiceName.make("web")] }, target).pipe(Effect.asVoid),
        destroy: destroyApp({ volumes: false }, target).pipe(Effect.asVoid),
      }[operation].pipe(Effect.provide(harness.layer)),
    );
    expect(helperWrites).toEqual(operation === "destroy" ? ["prepare", "dispose targets"] : ["prepare"]);
  },
);
