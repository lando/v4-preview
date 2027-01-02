import { expect, test } from "bun:test";
import { stripHostProxyRunLando } from "@lando/engine/subsystems/host-proxy/transport-feature";
import { type PodmanApiClient, type PodmanHttpRequest, makeRuntimeProvider } from "@lando/provider-lando";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { podmanMarkerResponseFor } from "./provider-fixture.ts";
import { runScoped } from "./scope-helpers.ts";

const providerId = ProviderId.make("lando");
const appId = AppId.make("lando-build-app");
const serviceName = ServiceName.make("web");

const servicePlan: ServicePlan = makeServicePlanFixture({
  name: serviceName,
  type: "node",
  provider: providerId,
  artifact: { kind: "ref", ref: "debian:12.11-slim" },
  extensions: {
    "@lando/core/service-features": {
      buildSteps: [
        { id: "redirect", phase: "build", command: ["ln", "-sf", "/dev/stdout", "/logs/access.log"] },
      ],
    },
  },
});

const plan: AppPlan = makeAppPlanFixture({
  id: appId,
  name: "Lando Build App",
  slug: "lando-build-app",
  root: AbsolutePath.make("/tmp/lando-build-app"),
  provider: providerId,
  services: { [serviceName]: servicePlan },
});

test("provider-lando buildArtifact uses the managed Podman build API seam", async () => {
  const requests: PodmanHttpRequest[] = [];
  const podmanApi: PodmanApiClient = {
    info: Effect.succeed({ host: { arch: "x64" }, version: { Version: "6.0.0" } }),
    ping: Effect.succeed(undefined),
    request: (request) =>
      Effect.sync(() => {
        const marker = podmanMarkerResponseFor(request);
        if (marker !== undefined) return marker;
        requests.push(request);
        return { status: 200, body: "{}" };
      }),
  };
  const provider = await Effect.runPromise(
    makeRuntimeProvider({ sanitizeAppliedPlan: stripHostProxyRunLando, podmanApi, platform: "linux" }),
  );

  const artifact = await runScoped(
    provider.buildArtifact({
      labels: { "dev.lando.test": crypto.randomUUID() },
      app: appId,
      service: serviceName,
      plan,
      buildKey: "lando-key",
      ref: "chosen-by-engine:lando",
    }),
  );

  expect(artifact).toEqual({ providerId, ref: "chosen-by-engine:lando" });
  expect(requests[0]?.method).toBe("POST");
  expect(requests[0]?.path).toContain("/build?t=chosen-by-engine%3Alando");
  expect(requests[1]).toEqual({
    method: "GET",
    path: "/images/chosen-by-engine%3Alando/json",
  });
  expect(await Effect.runPromise(provider.removeArtifact(artifact))).toEqual({ kind: "removed" });
  expect(requests.slice(2)).toEqual([
    { method: "GET", path: "/images/chosen-by-engine%3Alando/json" },
    { method: "DELETE", path: "/images/chosen-by-engine%3Alando?noprune=true", retryApiVersion: false },
  ]);
});

test("artifact removal reports a stopped managed runtime without starting it", async () => {
  let running = true;
  const offline = new ProviderUnavailableError({
    providerId,
    operation: "request",
    message: "socket refused",
    remediation: "Start the runtime.",
  });
  const provider = await Effect.runPromise(
    makeRuntimeProvider({
      platform: "linux",
      sanitizeAppliedPlan: stripHostProxyRunLando,
      podmanApi: {
        info: Effect.suspend(() =>
          running
            ? Effect.succeed({ host: { arch: "x64" }, version: { Version: "6.0.0" } })
            : Effect.fail(offline),
        ),
        ping: Effect.suspend(() => (running ? Effect.void : Effect.fail(offline))),
        request: (request) => {
          const marker = running ? podmanMarkerResponseFor(request) : undefined;
          return marker === undefined ? Effect.fail(offline) : Effect.succeed(marker);
        },
      },
      providerSocketPath: "/unused/socket",
      providerPidPath: "/unused/pid",
      runtimeStorageDir: "/unused/storage",
      runtimeRunDir: "/unused/run",
      runtimeConfigDir: "/unused/config",
      runtimeLock: () => Effect.die("removal must not acquire the runtime launch lock"),
    }),
  );
  running = false;
  const failure = await Effect.runPromise(
    Effect.flip(provider.removeArtifact({ providerId, ref: "test:offline" })),
  );
  expect(failure).toMatchObject({ _tag: "ProviderUnavailableError", operation: "removeArtifact" });
});
