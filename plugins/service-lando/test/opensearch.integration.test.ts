import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { acquirePlanImages } from "@lando/container-runtime/testing/live-images";
import { resolveLiveProviderSocket } from "@lando/engine/testing/live-provider-socket";
import { bringDown, bringUp, makePodmanApiClient } from "@lando/provider-lando";
import {
  AbsolutePath,
  AppId,
  CurrentExecutableAppPlan,
  LandofileShape,
  ProviderId,
  ServiceName,
} from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture } from "@lando/sdk/test";
import { Clock, Effect, Schema } from "effect";
import { opensearch2ServiceType } from "../src/services/opensearch.ts";
import { composeServicePlan } from "./support/compose-harness.ts";

const providerId = ProviderId.make("lando");
const appId = AppId.make("osinttest");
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
      if (resp.ok) return;
      lastError = new Error(`HTTP ${resp.status}`);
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

      const appRootStr = await mkdtemp(join(tmpdir(), "lando-os-int-"));
      try {
        const landofile = Schema.decodeUnknownSync(LandofileShape)({
          name: "osinttest",
          services: { search: { type: "opensearch", port: OS_PORT, ports: [`${OS_PORT}:${OS_PORT}`] } },
        });
        const service = landofile.services?.[ServiceName.make("search")];
        if (service === undefined) throw new Error("search service missing");

        const appRoot = AbsolutePath.make(appRootStr);
        const search = await composeServicePlan({
          serviceType: opensearch2ServiceType,
          service,
          appRoot: appRootStr,
          serviceName: "search",
          metadata,
        });
        const plan = CurrentExecutableAppPlan.make(
          makeExecutableAppPlanFixture({
            id: appId,
            name: "OpenSearch Integration App",
            slug: "osinttest",
            root: appRoot,
            provider: providerId,
            services: { [search.name]: search },
            metadata: search.metadata,
            primaryService: undefined,
          }),
        );

        const api = makePodmanApiClient(socketPath);
        try {
          await Effect.runPromise(acquirePlanImages(plan, api));
          const applied = await Effect.runPromise(bringUp(plan, { api }));
          expect(applied.changed).toBe(true);

          await waitForOpenSearch(OS_PORT, 180_000);

          const healthResp = await fetch(`http://127.0.0.1:${OS_PORT}/_cluster/health`);
          expect(healthResp.ok).toBe(true);
          const healthBody = (await healthResp.json()) as Record<string, unknown>;
          expect(["green", "yellow"] as ReadonlyArray<unknown>).toContain(healthBody.status);

          const indicesResp = await fetch(`http://127.0.0.1:${OS_PORT}/_cat/indices`);
          expect(indicesResp.ok).toBe(true);
          expect(await indicesResp.text()).toBeString();
        } finally {
          await Effect.runPromise(Effect.result(bringDown(plan, { api })));
        }
      } finally {
        await rm(appRootStr, { recursive: true, force: true });
      }
    },
    300_000,
  );
});
