import { expect, test } from "bun:test";
import type { EngineHttpRequest } from "@lando/container-runtime/engine-api";
import { makePluginStateStore } from "@lando/engine/plugins/context-state";
import { AbsolutePath, AppId, ProviderId, ServiceName, appliedPlanRecord } from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { makeStateStore } from "@lando/state-store/service";
import { Effect } from "effect";
import { makeProcessTestDir } from "../../../scripts/test-preload-teardown.ts";
import { persistAppliedPlan } from "../src/applied-state.ts";
import { ownerOnlyFileAccess } from "./private-file-access.ts";
import { makeRuntimeProvider, podmanMarkerResponseFor, seededPodmanEngine } from "./provider-fixture.ts";

const plan = makeAppPlanFixture({
  id: AppId.make("shutdown-app"),
  name: "Shutdown",
  slug: "shutdown-app",
  root: AbsolutePath.make("/shutdown-app"),
  provider: ProviderId.make("podman"),
  services: {
    [ServiceName.make("web")]: makeServicePlanFixture({
      type: "compose",
      provider: ProviderId.make("podman"),
      artifact: { kind: "ref", ref: "busybox:1.37" },
    }),
  },
});

test.each(["destroy", "observed"] as const)(
  "Podman %s receipt retains exact shutdown facts",
  async (operation) => {
    // Given
    const calls: EngineHttpRequest[] = [];
    const appliedPlanState = makePluginStateStore(
      makeStateStore({ privateFileAccess: ownerOnlyFileAccess }),
      AbsolutePath.make(makeProcessTestDir("podman-shutdown-")),
      ownerOnlyFileAccess,
    );
    if (operation === "destroy") {
      const engineIdentity = await Effect.runPromise(seededPodmanEngine());
      await Effect.runPromise(
        persistAppliedPlan(appliedPlanState, appliedPlanRecord({ ...plan, engineIdentity })),
      );
    }
    const provider = await Effect.runPromise(
      makeRuntimeProvider({
        platform: "linux",
        env: {},
        conflictDetector: () => Effect.void,
        appliedPlanState,
        podmanApi: {
          info: Effect.succeed({ host: { arch: "x64" }, version: { Version: "6.0.0" } }),
          ping: Effect.void,
          request: (input) => {
            const marker = podmanMarkerResponseFor(input);
            if (marker !== undefined) return Effect.succeed(marker);
            calls.push(input);
            if (input.path.startsWith("/containers/json?"))
              return Effect.succeed({ status: 200, body: "[]" });
            if (input.method !== "GET") return Effect.succeed({ status: 204, body: "" });
            if (input.path.startsWith("/networks/")) return Effect.succeed({ status: 404, body: "" });
            return Effect.succeed({
              status: 200,
              body: JSON.stringify({
                Id: "owned-id",
                Config: {
                  Labels: {
                    "dev.lando.app": plan.id,
                    "dev.lando.app-root": plan.root,
                    "dev.lando.service": "web",
                  },
                },
                State: { Status: "exited", ExitCode: 137, OOMKilled: true },
              }),
            });
          },
        },
      }),
    );
    // When
    const receipt =
      operation === "destroy"
        ? await Effect.runPromise(
            provider.bringDown({ app: plan.id }, { containers: "remove", volumes: false }),
          )
        : await Effect.runPromise(
            provider.bringDownObserved(
              {
                app: AppId.make("shutdown-app"),
                appRoot: AbsolutePath.make(plan.root),
                providerId: ProviderId.make("podman"),
                service: ServiceName.make("web"),
                status: "running",
                publications: { status: "unknown" },
                labels: {
                  "dev.lando.app": plan.id,
                  "dev.lando.app-root": plan.root,
                  "dev.lando.service": "web",
                },
                containerId: "owned-id",
              },
              "remove",
            ),
          );
    // Then
    expect(receipt).toMatchObject({
      ...(operation === "destroy" ? { kind: "removed" } : { action: "removed" }),
      shutdownObservations: [
        {
          appId: plan.id,
          providerId: "podman",
          service: "web",
          containerId: "owned-id",
          status: "exited",
          exitCode: 137,
          oomKilled: true,
        },
      ],
    });
    expect(calls.filter((call) => call.method !== "GET").map((call) => call.path)).toEqual([
      "/containers/owned-id/stop",
      "/containers/owned-id?force=true&v=true",
    ]);
  },
);
