import { describe, expect, test } from "bun:test";

import { allocateFreePort, withLiveDataRoot } from "@lando/container-runtime/testing/live-data-root";
import { acquirePlanImages } from "@lando/container-runtime/testing/live-images";
import { resolveLiveProviderSocket } from "@lando/engine/testing/live-provider-socket";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { bringDown, bringUp, makePodmanApiClient } from "@lando/provider-lando";
import { AppId, CurrentExecutableAppPlan, LandofileShape, ProviderId, ServiceName } from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture } from "@lando/sdk/test";
import { Clock, Effect, Schema } from "effect";
import { solr9ServiceType } from "../src/services/solr.ts";
import { composeServicePlan, serviceVolumeStores } from "./support/compose-harness.ts";

const providerId = ProviderId.make("lando");
const SOLR_PORT = 31289;

const metadata = {
  resolvedAt: "2026-05-28T00:00:00Z",
  source: "solr.integration.test",
  runtime: 4 as const,
};

const waitForSolr = async (port: number, timeoutMs: number): Promise<void> => {
  const deadline = (await Effect.runPromise(Clock.currentTimeMillis)) + timeoutMs;
  let lastError: unknown;
  while ((await Effect.runPromise(Clock.currentTimeMillis)) < deadline) {
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/solr/admin/info/system?wt=json`);
      if (resp.ok) return;
      lastError = new Error(`HTTP ${resp.status}`);
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`Solr system info not ready on port ${port} within ${timeoutMs}ms: ${String(lastError)}`);
};

describe("solr service type — live integration: system info endpoint", () => {
  test.skipIf(resolveLiveProviderSocket() === undefined)(
    "boots Solr 9 and verifies the system info endpoint responds OK",
    async () => {
      const socketPath = resolveLiveProviderSocket()?.socketPath ?? "";
      expect(socketPath).toBeTruthy();

      const api = makePodmanApiClient(socketPath);
      await withLiveDataRoot({ api, prefix: "lando-solr-int-" }, async (root) => {
        const appRootStr = root.appRoot;
        const slug = root.uniqueName("solrinttest");
        const hostPort = await allocateFreePort();
        const landofile = Schema.decodeUnknownSync(LandofileShape)({
          name: slug,
          services: { search: { type: "solr", port: SOLR_PORT, ports: [`${hostPort}:${SOLR_PORT}`] } },
        });
        const service = landofile.services?.[ServiceName.make("search")];
        if (service === undefined) throw new Error("search service missing");

        const appRoot = root.appRoot;
        const search = await composeServicePlan({
          serviceType: solr9ServiceType,
          service,
          appRoot: appRootStr,
          serviceName: "search",
          metadata,
        });
        const plan = CurrentExecutableAppPlan.make(
          makeExecutableAppPlanFixture({
            id: AppId.make(slug),
            name: "Solr Integration App",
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

        // Solr takes longer to start than Redis/Memcached; allow 90s.
        await waitForSolr(hostPort, 90_000);

        const sysResp = await fetch(`http://127.0.0.1:${hostPort}/solr/admin/info/system?wt=json`);
        expect(sysResp.ok).toBe(true);
        const sysBody = (await sysResp.json()) as Record<string, unknown>;
        expect(sysBody.responseHeader).toBeTruthy();
        await Effect.runPromise(
          bringDown(plan, { api, volumes: true }).pipe(Effect.provide(makeTestStateStore().layer)),
        );
      });
    },
    180_000,
  );
});
