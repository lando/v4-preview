import { expect, test } from "bun:test";
import { withTeardownStorage } from "@lando/container-runtime/provider-assembly";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { appliedPlanRecord } from "@lando/sdk/schema";
import { FileSystem } from "@lando/sdk/services";
import { Effect } from "effect";
import {
  beginOrResumeAcceleratedStart,
  readPendingAcceleratedStart,
} from "../../src/operations/accelerated-start-journal.ts";
import { stopApp, stopAppAtRoot } from "../../src/operations/stop.ts";
import { FileSyncResolver } from "../../src/plugins/file-sync-resolver.ts";
import { podmanStorage } from "../support/podman-storage.ts";
import { app, recoveryHarness, target } from "./accelerated-start-recovery-support.ts";

const original = podmanStorage("unix:///test.sock").identity;
const unavailable = new ProviderUnavailableError({
  providerId: target.plan.provider,
  operation: "getStatus",
  message: "The runtime status cannot be observed.",
  remediation: "Restore the provider connection.",
});

test.each([
  ["missing root", "status failure"],
  ["missing root", "persistent"],
  ["live pending", "persistent"],
  ["live applied", "persistent"],
  ["missing root", "unverified transient"],
  ["missing applied", "unbound transient"],
  ["missing root", "verified transient"],
  ["missing root", "transient storage drift"],
  ["missing root", "empty transient"],
  ["live pending", "unverified transient"],
] as const)("%s idle stop: %s", async (scope, scenario) => {
  const missingRoot = scope === "missing root" || scope === "missing applied";
  const applied =
    scope === "live applied" || scope === "missing applied"
      ? appliedPlanRecord({ ...target.plan, engineIdentity: original })
      : undefined;
  let marker =
    scenario === "status failure" ||
    scenario === "verified transient" ||
    scenario === "transient storage drift"
      ? original
      : undefined;
  let markerReads = 0;
  let listed = 0;
  let withdrawn = 0;
  const harness = await Effect.runPromise(
    recoveryHarness({
      phase: "absent",
      harnessOptions: {
        appliedPlans: applied === undefined ? [] : [applied],
        resolveTeardownEvidence: () =>
          Effect.succeed(applied === undefined ? { kind: "absent" } : { kind: "applied", plan: applied }),
        onRemoveRoutes: () => {
          withdrawn += 1;
          if (scenario === "transient storage drift") marker = undefined;
        },
        providerOverrides: {
          getStatus:
            scenario === "status failure" ? Effect.fail(unavailable) : Effect.succeed({ state: "idle" }),
          readEngineIdentity: Effect.sync(() => {
            markerReads += 1;
            return marker;
          }),
          ensureReady: Effect.die("Stop must not wake the runtime"),
        },
      },
    }),
  );
  await Effect.runPromise(
    Effect.gen(function* () {
      if (scenario === "unbound transient") {
        yield* beginOrResumeAcceleratedStart(target.plan, app);
      } else if (applied === undefined)
        yield* withTeardownStorage(
          { providerId: target.plan.provider, identity: original },
          beginOrResumeAcceleratedStart(target.plan, app),
        );
      if (scenario === "empty transient") harness.sessions.splice(0);
      const before = yield* readPendingAcceleratedStart(app);
      const fs = yield* FileSystem;
      const resolver = yield* FileSyncResolver;
      const stop = missingRoot ? stopAppAtRoot(app.root) : stopApp({}, target);
      const result = yield* stop.pipe(
        Effect.provideService(FileSystem, {
          ...fs,
          exists: (path) => (missingRoot && path === app.root ? Effect.succeed(false) : fs.exists(path)),
        }),
        Effect.provideService(FileSyncResolver, {
          ...resolver,
          acquire: (id) =>
            resolver.acquire(id).pipe(
              Effect.map(({ appLifecycle: _lifecycle, ...engine }) => ({
                ...engine,
                sessionsPersistAcrossProcesses: scenario === "persistent",
                listSessions: (filter) =>
                  Effect.sync(() => {
                    listed += 1;
                  }).pipe(Effect.andThen(() => engine.listSessions(filter))),
              })),
            ),
        }),
        Effect.result,
      );
      if (scenario === "status failure") {
        expect(result).toMatchObject({ _tag: "Failure", failure: unavailable });
        expect([markerReads, listed, withdrawn]).toEqual([0, 0, 0]);
      } else if ((missingRoot && scenario === "unverified transient") || scenario === "unbound transient") {
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "FileSyncStopError", engineId: "mutagen", sessionRef: app.id },
        });
        expect(listed).toBe(1);
        expect(withdrawn).toBe(0);
        if (scenario === "unbound transient") expect(markerReads).toBe(0);
      } else if (scenario === "transient storage drift") {
        expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "FileSyncStopError" } });
        expect(withdrawn).toBe(1);
      } else {
        expect(result).toMatchObject({
          _tag: "Success",
          success: { outcome: "unchanged", runtimeState: "idle" },
        });
      }
      const terminates =
        scenario === "verified transient" ||
        (scope === "live pending" && scenario === "unverified transient");
      expect(harness.calls).toEqual(terminates ? ["terminate:old"] : []);
      expect(harness.sessions.map(({ ref }) => String(ref))).toEqual(
        terminates || scenario === "empty transient" ? [] : ["old"],
      );
      if (scenario === "persistent" || scenario === "empty transient") expect(markerReads).toBe(0);
      if (scenario === "persistent") expect(listed).toBe(0);
      expect(yield* readPendingAcceleratedStart(app)).toEqual(before);
    }).pipe(Effect.provide(harness.layer)),
  );
});
