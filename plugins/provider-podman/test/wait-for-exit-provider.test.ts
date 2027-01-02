import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makePluginStateStore } from "@lando/engine/plugins/context-state";
import { type PodmanApiClient, makeRuntimeProvider } from "@lando/provider-podman";
import {
  AbsolutePath,
  AppId,
  type AppliedAppPlan,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { makeAppliedAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { makeStateStore } from "@lando/state-store/service";
import { Cause, Effect, Exit } from "effect";
import { persistAppliedPlan } from "../src/applied-state.ts";
import { ownerOnlyFileAccess } from "./private-file-access.ts";

const providerId = ProviderId.make("podman");
const appId = AppId.make("podman-wait-app");
const serviceName = ServiceName.make("job");

const servicePlan: ServicePlan = makeServicePlanFixture({
  name: serviceName,
  type: "compose",
  provider: providerId,
  artifact: { kind: "ref", ref: "busybox:1.37" },
});

const plan: AppliedAppPlan = makeAppliedAppPlanFixture({
  id: appId,
  name: "Podman Wait App",
  slug: "podman-wait-app",
  root: AbsolutePath.make("/tmp/podman-wait-app"),
  provider: providerId,
  services: { [serviceName]: servicePlan },
});

test("waitForExit does not send a Podman wait request after the caller aborts", async () => {
  // Given
  const stateDir = await mkdtemp(join(tmpdir(), "lando-provider-podman-wait-"));
  const controller = new AbortController();
  controller.abort();
  const requestedPaths: string[] = [];
  const podmanApi: PodmanApiClient = {
    info: Effect.succeed({ host: { arch: "x64" }, version: { Version: "6.0.0" } }),
    ping: Effect.void,
    request: (request) =>
      Effect.sync(() => {
        requestedPaths.push(request.path);
        return { status: 200, body: "0" };
      }),
  };
  try {
    const state = makePluginStateStore(
      makeStateStore({ privateFileAccess: ownerOnlyFileAccess }),
      AbsolutePath.make(stateDir),
      ownerOnlyFileAccess,
    );
    await Effect.runPromise(persistAppliedPlan(state, plan));
    const provider = await Effect.runPromise(
      makeRuntimeProvider({
        podmanApi,
        platform: "linux",
        env: {},
        conflictDetector: () => Effect.void,
        appliedPlanState: state,
      }),
    );

    // When
    requestedPaths.length = 0;
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        provider.waitForExit({ app: appId, service: serviceName }, { signal: controller.signal }),
      ),
    );

    // Then
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(requestedPaths).toEqual([]);
  } finally {
    await rm(stateDir, { recursive: true });
  }
});
