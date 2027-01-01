import { expect, test } from "bun:test";
import type { EngineHttpRequest } from "@lando/container-runtime/engine-api";
import { AbsolutePath, AppId, ProviderId, ServiceName } from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { makeRuntimeProvider } from "./provider-fixture.ts";

const plan = makeAppPlanFixture({
  id: AppId.make("shutdown-app"),
  name: "Shutdown",
  slug: "shutdown-app",
  root: AbsolutePath.make("/shutdown-app"),
  provider: ProviderId.make("docker"),
  services: {
    [ServiceName.make("web")]: makeServicePlanFixture({
      type: "compose",
      provider: ProviderId.make("docker"),
      artifact: { kind: "ref", ref: "busybox:1.37" },
    }),
  },
});

test.each(["destroy", "observed"] as const)(
  "Docker %s receipt retains exact shutdown facts",
  async (operation) => {
    // Given
    const calls: EngineHttpRequest[] = [];
    const provider = await Effect.runPromise(
      makeRuntimeProvider({
        platform: "linux",
        env: {},
        dockerApi: {
          info: Effect.succeed({ ID: "fixture-docker" }),
          request: (input) => {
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
                State: { Status: "exited", ExitCode: 143, OOMKilled: false },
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
            provider.bringDown({ app: plan.id, plan }, { containers: "remove", volumes: false }),
          )
        : await Effect.runPromise(
            provider.bringDownObserved(
              {
                app: AppId.make("shutdown-app"),
                appRoot: AbsolutePath.make(plan.root),
                providerId: ProviderId.make("docker"),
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
          providerId: "docker",
          service: "web",
          containerId: "owned-id",
          status: "exited",
          exitCode: 143,
          oomKilled: false,
        },
      ],
    });
    expect(calls.filter((call) => call.method !== "GET").map((call) => call.path)).toEqual([
      "/containers/owned-id/stop",
      "/containers/owned-id?force=true&v=true",
    ]);
  },
);
