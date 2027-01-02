import { expect, spyOn, test } from "bun:test";
import { appliedPlanRecord } from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { Context, Effect, Scope } from "effect";
import { type AppHandleRuntimeServices, makeAppHandle } from "../../src/app/handle.ts";
import { makeAppLifecycle } from "../../src/app/lifecycle.ts";
import { appOperations } from "../../src/app/operations.ts";
import * as composition from "../../src/composition.ts";
import * as worker from "../../src/subsystems/host-proxy/worker.ts";
import { stubContainerHelper } from "../../src/testing/container-helper.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";
import { podmanStorage } from "../support/podman-storage.ts";
import { makeHarness, plan, web } from "./start-progress-topology-support.ts";
import { volumeMount } from "./storage-reset-app-support.ts";

test.each(["start", "selected rebuild", "storage reset"] as const)(
  "verified destroy closes a new managed %s without closing the forgotten generation",
  async (launch) => {
    const plannedApp = {
      ...plan,
      stores: [{ name: "web-data", scope: "service", kind: "data" }],
      services: {
        [web.name]: {
          ...web,
          mounts: [volumeMount("web-data", "/data")],
          extensions: { "@lando/core/service-features": { featureIds: ["lando.host-proxy"] } },
        },
      },
    } as const;
    const original = podmanStorage("unix:///fixture.sock").identity;
    const connected = podmanStorage(original.endpoint, true).identity;
    let current = original;
    const appliedPlans: ReturnType<typeof appliedPlanRecord>[] = [];
    const containers = new Set<string>();
    const harness = makeHarness({
      plannedApp,
      appliedPlans,
      resolveAppliedPlan: () => Effect.sync(() => appliedPlans[0]),
      locateVolume: ({ store }) =>
        Effect.succeed({ coordinationKey: `fixture:${store}`, nativeName: store, presence: "absent" }),
      providerOverrides: {
        readEngineIdentity: Effect.sync(() => current),
      },
      onApply: (applied) => {
        if (applied.id === plannedApp.id) {
          appliedPlans.splice(0, 1, appliedPlanRecord({ ...applied, engineIdentity: current }));
          containers.add(current.fingerprint);
        }
      },
      onDestroy: () => {
        expect(containers.delete(current.fingerprint)).toBe(true);
        appliedPlans.pop();
      },
    });
    const acquired: string[] = [];
    const closed: string[] = [];
    const helper = spyOn(composition, "resolveContainerHelper").mockReturnValue(
      Effect.succeed(stubContainerHelper("/shim")),
    );
    const spawn = spyOn(worker, "startDetachedHostProxyWorker").mockImplementation((options) =>
      Effect.gen(function* () {
        const sessionId = current.fingerprint;
        acquired.push(sessionId);
        const session = {
          appId: plannedApp.id,
          sessionId,
          token: "token",
          controlToken: "control",
          socketPath: "/relay/container/sock",
          shimPath: "/relay/shim",
          transport: "unix-socket" as const,
          closed: Promise.resolve(),
          close: async () => {
            closed.push(sessionId);
          },
        };
        yield* options.publish?.(session) ?? Effect.void;
        return session;
      }),
    );
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const lifecycle = yield* makeAppLifecycle(yield* Effect.scope);
          const context = Context.omit(Scope.Scope)(yield* Effect.context());
          const handle = makeAppHandle(
            {
              plan: plannedApp,
              root: plannedApp.root,
              app: { kind: "user", id: plannedApp.id, root: plannedApp.root },
              landofile: literalTestLandofile({ name: plannedApp.name, services: {} }, plannedApp.root),
            },
            Context.makeUnsafe<AppHandleRuntimeServices>(context.mapUnsafe),
            appOperations,
            lifecycle,
          );
          const options = { providerId: plannedApp.provider, yes: true };
          yield* handle.start();
          expect(appliedPlans[0]?.engineIdentity).toEqual(original);
          current = connected;
          expect((yield* handle.destroy(options)).outcome).toBe("destroyed");
          expect((yield* handle.destroy(options)).outcome).toBe("unchanged");
          expect(closed).toEqual([]);

          if (launch === "start") yield* handle.start();
          else if (launch === "selected rebuild") yield* handle.rebuild({ services: [web.name] });
          else yield* handle.storage.reset({ services: [web.name], scope: { kind: "service" } });
          expect(acquired).toEqual([original.fingerprint, connected.fingerprint]);
          expect(appliedPlans[0]?.engineIdentity).toEqual(connected);
          expect(closed).toEqual([]);
          expect((yield* handle.destroy(options)).outcome).toBe("destroyed");
          expect(appliedPlans).toEqual([]);
          expect([...containers]).toEqual([original.fingerprint]);
          expect(closed).toEqual([connected.fingerprint]);
          if (launch === "start") {
            yield* handle.stop();
            expect(closed).toEqual([connected.fingerprint, original.fingerprint]);
          }
        }).pipe(
          Effect.provideService(RuntimeProviderRegistry, {
            ...harness.runtimeProviderRegistry,
            pruneAppliedPlan: () =>
              Effect.sync(() => ({ status: appliedPlans.pop() === undefined ? "kept" : "removed" })),
          }),
          Effect.provide(harness.layer),
          Effect.scoped,
        ),
      );
      expect(closed).toEqual([connected.fingerprint, original.fingerprint]);
    } finally {
      helper.mockRestore();
      spawn.mockRestore();
    }
  },
);
