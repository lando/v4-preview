import { describe, expect, test } from "bun:test";
import { containerHelperTestOptions } from "@lando/container-runtime/testing/exec-supervision";
import { withLiveDataRoot } from "@lando/container-runtime/testing/live-data-root";
import { acquirePlanImages } from "@lando/container-runtime/testing/live-images";
import { resolveLiveProviderSocket } from "@lando/engine/testing/live-provider-socket";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { bringDown, bringUp, exec, execStream, makePodmanApiClient } from "@lando/provider-lando";
import { AppId, PortablePath, type ServicePlan } from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Stream } from "effect";
import { decodeChunks, node, plan } from "./support/exec-fixture.ts";

describe("provider-lando exec", () => {
  test.skipIf(resolveLiveProviderSocket() === undefined)(
    "execs commands in a live Podman service",
    async () => {
      const socketPath = resolveLiveProviderSocket()?.socketPath;
      expect(socketPath).toBeTruthy();
      const api = makePodmanApiClient(socketPath ?? "");
      await withLiveDataRoot({ api, prefix: "lando-exec-live-" }, async (root) => {
        const slug = root.uniqueName("execapp");
        const liveAppId = AppId.make(slug);
        const liveNode: ServicePlan = makeServicePlanFixture({
          ...node,
          mounts: [
            {
              type: "bind",
              role: "app",
              source: root.appRoot,
              target: PortablePath.make("/app"),
              readOnly: false,
              excludes: [],
              includes: [],
              realization: "passthrough",
            },
          ],
        });
        const livePlan = makeExecutableAppPlanFixture({
          ...plan,
          id: liveAppId,
          slug,
          root: root.appRoot,
          identity: root.identityFor(),
          networking: root.networkingFor(slug, [liveNode.name]),
          services: { [liveNode.name]: liveNode },
        });
        const helperOptions = await Effect.runPromise(containerHelperTestOptions(api));
        await Effect.runPromise(acquirePlanImages(livePlan, api));
        await Effect.runPromise(bringUp(livePlan, { api, ...helperOptions }));
        const chunks = await Effect.runPromise(
          execStream(
            livePlan,
            { app: liveAppId, service: liveNode.name },
            { command: ["node", "-e", "console.log('hi')"] },
            { api, ...helperOptions },
          ).pipe(Stream.runCollect, Effect.scoped),
        );
        const streamed = decodeChunks(chunks);
        const failed = await Effect.runPromise(
          exec(
            livePlan,
            { app: liveAppId, service: liveNode.name },
            { command: ["false"] },
            { api, ...helperOptions },
          ),
        );

        expect(streamed.stdout).toContain("hi\n");
        expect(streamed.exitCode).toBe(0);
        expect(failed.exitCode).toBe(1);
        expect(failed.stderr).toBe("");
        await Effect.runPromise(
          bringDown(livePlan, { api, volumes: true }).pipe(Effect.provide(makeTestStateStore().layer)),
        );
      });
    },
    60_000,
  );
});
