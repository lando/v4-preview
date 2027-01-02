import { expect, test } from "bun:test";
import { appStorageActivationMember, withTeardownStorage } from "@lando/container-runtime/provider-assembly";
import { ProxyError } from "@lando/sdk/errors";
import { type AppliedAppPlan, appIdentityKey, appliedPlanRecord } from "@lando/sdk/schema";
import { FileSystem, RouterService, RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect } from "effect";
import { withResolvedCwd } from "../../src/landofile/app-resolution.ts";
import {
  beginOrResumeAcceleratedStart,
  openJournal,
} from "../../src/operations/accelerated-start-journal.ts";
import { destroyApp, destroyAppAtRoot, destroyAppForTarget } from "../../src/operations/destroy.ts";
import { startApp } from "../../src/operations/start.ts";
import { EngineRecords } from "../../src/providers/engine-records.ts";
import { noRouterInstalled } from "../../src/subsystems/proxy/api.ts";
import { podmanStorage } from "../support/podman-storage.ts";
import { acceleratedPlan, app, recoveryHarness, target } from "./accelerated-start-recovery-support.ts";
import { plan } from "./start-progress-topology-support.ts";

const socket = "unix:///a.sock";
const original = podmanStorage(socket).identity;
const replacement = podmanStorage(socket, true).identity;

test.each([
  ["cwd", "withdraw"],
  ["handle", "withdraw"],
  ["handle", "route failure"],
  ["cwd", "no router"],
  ["root", "withdraw"],
  ["cwd", "preparing"],
  ["handle", "preparing"],
  ["root", "apply-intent"],
  ["cwd", "accelerated, successful start"],
  ["handle", "accelerated, completed journal"],
  ["root", "accelerated, absent journal"],
  ["cwd", "accelerated, purge caches"],
  ["handle", "accelerated, purge snapshots"],
] as const)("foreign applied destroy from %s: %s", async (entry, scenario) => {
  const startFirst = scenario === "accelerated, successful start";
  const saved = scenario.startsWith("accelerated,") ? acceleratedPlan : plan;
  const recorded = appliedPlanRecord({ ...saved, engineIdentity: original });
  const appliedPlans: AppliedAppPlan[] = startFirst ? [] : [recorded];
  let connected = startFirst ? original : replacement;
  const harness = await Effect.runPromise(
    recoveryHarness({
      phase: "absent",
      harnessOptions: {
        plannedApp: plan,
        appliedPlans,
        resolveAppliedPlan: () => Effect.sync(() => appliedPlans[0]),
        onApply: (applied) => {
          appliedPlans.push(appliedPlanRecord({ ...applied, engineIdentity: connected }));
        },
        providerOverrides: {
          readEngineIdentity: Effect.sync(() => connected),
          ...appStorageActivationMember((activationPlan, body) =>
            Effect.suspend(() =>
              withTeardownStorage({ providerId: activationPlan.provider, identity: connected }, body),
            ),
          ),
          bringDown: () => Effect.die("record-only destroy cannot remove containers"),
          cleanupOwnedResources: () => Effect.die("record-only destroy cannot remove native resources"),
        },
      },
    }),
  );
  const appOwner = appIdentityKey("owner", recorded.root);
  const otherOwner = appIdentityKey("owner", "/other");
  const routes = new Set([appOwner, otherOwner]);
  const records = new Set(["applied", "inventory"]);
  let retainedScope = false;
  const phase =
    scenario === "preparing" || scenario === "apply-intent"
      ? scenario
      : scenario === "accelerated, completed journal"
        ? "completed"
        : undefined;
  await Effect.runPromise(
    Effect.gen(function* () {
      const journal = yield* openJournal(app);
      if (startFirst) {
        expect(yield* startApp({}, target)).toMatchObject({ servicesStarted: [{ name: "web" }] });
        expect(appliedPlans[0]?.fileSync).toHaveLength(1);
        expect(yield* journal.get).toBeNull();
        connected = replacement;
      } else if (phase !== undefined) {
        const attempt = yield* beginOrResumeAcceleratedStart(acceleratedPlan, app);
        if (phase !== "preparing") {
          yield* attempt.advance("record-sessions");
          yield* attempt.advance("record-apply-intent");
          if (phase === "completed") yield* journal.set({ ...attempt.record, phase });
        }
      }
      const originalPlans = [...appliedPlans];
      expect(originalPlans).toHaveLength(1);
      const originalSessions = [...harness.sessions];
      harness.calls.splice(0);

      const registry = yield* RuntimeProviderRegistry;
      const router = yield* RouterService;
      const fs = yield* FileSystem;
      const options = {
        providerId: recorded.provider,
        volumes: false,
        yes: true,
        purgeCaches: scenario === "accelerated, purge caches",
        purgeSnapshots: scenario === "accelerated, purge snapshots",
      };
      const testRouter =
        scenario === "no router"
          ? noRouterInstalled
          : RouterService.of({
              ...router,
              reconcileAppNetworks: Effect.die("record-only destroy cannot reconcile native networks"),
              removeRoutes: () => Effect.die("record-only destroy cannot reload the native router"),
              removeRouteFiles: (owner) =>
                scenario === "route failure"
                  ? Effect.fail(
                      new ProxyError({ proxyId: router.id, message: "write failed", remediation: "Retry." }),
                    )
                  : Effect.sync(() => {
                      expect([...records]).toEqual(["applied", "inventory"]);
                      routes.delete(owner.ownerKey);
                    }),
            });
      const destroy =
        entry === "root"
          ? destroyAppAtRoot(recorded.root, options)
          : entry === "cwd"
            ? withResolvedCwd(recorded.root, destroyApp(options))
            : destroyAppForTarget(
                options,
                { app, root: plan.root, plan },
                {
                  close: Effect.die("record-only destroy cannot close the handle's managed worker scope"),
                  retain: Effect.sync(() => {
                    retainedScope = true;
                  }),
                },
              );
      const result = yield* destroy.pipe(
        Effect.provideService(FileSystem, {
          ...fs,
          exists: (path) =>
            entry === "root" && path === recorded.root ? Effect.succeed(false) : fs.exists(path),
        }),
        Effect.provideService(RouterService, testRouter),
        Effect.provideService(RuntimeProviderRegistry, {
          ...registry,
          pruneAppliedPlan: () =>
            Effect.sync(() => {
              appliedPlans.pop();
              return { status: records.delete("applied") ? "removed" : "kept" };
            }),
        }),
        Effect.provideService(EngineRecords, {
          groups: () => Effect.succeed(undefined),
          observe: Effect.die("not an inventory scan"),
          forget: () =>
            Effect.sync(() => (records.delete("inventory") ? [{ engine: undefined, resources: [] }] : [])),
        }),
        Effect.result,
      );
      switch (scenario) {
        case "no router":
          expect(result).toMatchObject({ _tag: "Success", success: { outcome: "destroyed" } });
          expect([...records]).toEqual([]);
          expect(harness.events.filter((event) => event._tag === "message.warn")).toContainEqual(
            expect.objectContaining({
              code: "LANDO_ROUTES_NOT_WITHDRAWN",
              context: { owner: recorded.id, cause: "no-router" },
            }),
          );
          break;
        case "withdraw":
          expect(result).toMatchObject({ _tag: "Success", success: { outcome: "destroyed" } });
          expect([...routes]).toEqual([otherOwner]);
          expect([...records]).toEqual([]);
          break;
        case "route failure":
        case "preparing":
        case "apply-intent":
        case "accelerated, successful start":
        case "accelerated, absent journal":
        case "accelerated, completed journal":
        case "accelerated, purge caches":
        case "accelerated, purge snapshots":
          expect(result).toMatchObject({
            _tag: "Failure",
            failure:
              scenario === "route failure"
                ? { _tag: "ProxyError" }
                : options.purgeCaches || options.purgeSnapshots
                  ? { _tag: "AppPlacementError" }
                  : { _tag: "FileSyncStopError", engineId: "mutagen", sessionRef: app.id },
          });
          expect([...routes]).toEqual([appOwner, otherOwner]);
          expect([...records]).toEqual(["applied", "inventory"]);
          expect(appliedPlans).toEqual(originalPlans);
          expect(retainedScope).toBe(false);
          expect((yield* journal.get)?.phase).toBe(phase);
          break;
      }
      expect(harness.calls).toEqual([]);
      expect(harness.sessions).toEqual(originalSessions);
    }).pipe(Effect.provide(harness.layer)),
  );
});
