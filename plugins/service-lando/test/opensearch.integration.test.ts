import { describe, expect, test } from "bun:test";

import { allocateFreePort, withLiveDataRoot } from "@lando/container-runtime/testing/live-data-root";
import { acquirePlanImages } from "@lando/container-runtime/testing/live-images";
import { resolveLiveProviderSocket } from "@lando/engine/testing/live-provider-socket";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { bringDown, bringUp, makePodmanApiClient } from "@lando/provider-lando";
import { AppId, CurrentExecutableAppPlan, LandofileShape, ProviderId, ServiceName } from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture } from "@lando/sdk/test";
import { Clock, Effect, Schema } from "effect";
import { opensearch2ServiceType } from "../src/services/opensearch.ts";
import { composeServicePlan, serviceVolumeStores } from "./support/compose-harness.ts";

const providerId = ProviderId.make("lando");
const OS_PORT = 31292;

const metadata = {
  resolvedAt: "2026-05-28T00:00:00Z",
  source: "opensearch.integration.test",
  runtime: 4 as const,
};

const waitForOpenSearch = async (port: number, timeoutMs: number): Promise<void> => {
  const deadline = (await Effect.runPromise(Clock.currentTimeMillis)) + timeoutMs;
  let lastError: unknown;
  while ((await Effect.runPromise(Clock.currentTimeMillis)) < deadline) {
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/_cluster/health`);
      const body = (await resp.json()) as Record<string, unknown>;
      if (body.status === "green" || body.status === "yellow") return;
      lastError = new Error(`HTTP ${resp.status}, cluster status ${String(body.status)}`);
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error(
    `OpenSearch cluster health not ready on port ${port} within ${timeoutMs}ms: ${String(lastError)}`,
  );
};

describe("opensearch service type — live integration: cluster health endpoint", () => {
  test.skipIf(resolveLiveProviderSocket() === undefined)(
    "boots OpenSearch 2 (single-node, security-disabled) and verifies green/yellow cluster health",
    async () => {
      const socketPath = resolveLiveProviderSocket()?.socketPath;
      if (socketPath === undefined || socketPath.length === 0) {
        throw new Error("LANDO_TEST_PODMAN_SOCKET is required for the OpenSearch integration test");
      }

      const api = makePodmanApiClient(socketPath);
      await withLiveDataRoot({ api, prefix: "lando-os-int-" }, async (root) => {
        const appRootStr = root.appRoot;
        const slug = root.uniqueName("osinttest");
        const hostPort = await allocateFreePort();
        const landofile = Schema.decodeUnknownSync(LandofileShape)({
          name: slug,
          services: { search: { type: "opensearch", port: OS_PORT, ports: [`${hostPort}:${OS_PORT}`] } },
        });
        const service = landofile.services?.[ServiceName.make("search")];
        if (service === undefined) throw new Error("search service missing");

        const appRoot = root.appRoot;
        const search = await composeServicePlan({
          serviceType: opensearch2ServiceType,
          service,
          appRoot: appRootStr,
          serviceName: "search",
          metadata,
        });
        const plan = CurrentExecutableAppPlan.make(
          makeExecutableAppPlanFixture({
            id: AppId.make(slug),
            name: "OpenSearch Integration App",
            slug,
            root: appRoot,
            identity: root.identityFor(),
            networking: root.networkingFor(slug, [search.name]),
            provider: providerId,
            services: { [search.name]: search },
            stores: serviceVolumeStores(search),
            metadata: search.metadata,
            primaryService: undefined,
          }),
        );

        await Effect.runPromise(acquirePlanImages(plan, api));
        const applied = await Effect.runPromise(bringUp(plan, { api }));
        expect(applied.changed).toBe(true);

        await waitForOpenSearch(hostPort, 180_000);

        const healthResp = await fetch(`http://127.0.0.1:${hostPort}/_cluster/health`);
        expect(healthResp.ok).toBe(true);
        const healthBody = (await healthResp.json()) as Record<string, unknown>;
        expect(["green", "yellow"] as ReadonlyArray<unknown>).toContain(healthBody.status);

        const indicesResp = await fetch(`http://127.0.0.1:${hostPort}/_cat/indices`);
        expect(indicesResp.ok).toBe(true);
        expect(await indicesResp.text()).toBeString();
        await Effect.runPromise(
          bringDown(plan, { api, volumes: true }).pipe(Effect.provide(makeTestStateStore().layer)),
        );
      });
    },
    300_000,
  );
});
