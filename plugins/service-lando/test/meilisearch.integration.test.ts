import { describe, expect, test } from "bun:test";

import { allocateFreePort, withLiveDataRoot } from "@lando/container-runtime/testing/live-data-root";
import { acquirePlanImages } from "@lando/container-runtime/testing/live-images";
import { resolveLiveProviderSocket } from "@lando/engine/testing/live-provider-socket";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { bringDown, bringUp, makePodmanApiClient } from "@lando/provider-lando";
import { AppId, CurrentExecutableAppPlan, LandofileShape, ProviderId, ServiceName } from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture } from "@lando/sdk/test";
import { Clock, Effect, Schema } from "effect";
import { meilisearch1ServiceType } from "../src/services/meilisearch.ts";
import { composeServicePlan, serviceVolumeStores } from "./support/compose-harness.ts";

const providerId = ProviderId.make("lando");
const MEILI_PORT = 31293;
const MASTER_KEY = "lando";

const metadata = {
  resolvedAt: "2026-05-28T00:00:00Z",
  source: "meilisearch.integration.test",
  runtime: 4 as const,
};

const waitForMeilisearch = async (port: number, timeoutMs: number): Promise<void> => {
  const deadline = (await Effect.runPromise(Clock.currentTimeMillis)) + timeoutMs;
  let lastError: unknown;
  while ((await Effect.runPromise(Clock.currentTimeMillis)) < deadline) {
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/health`);
      if (resp.ok) {
        const body = (await resp.json()) as Record<string, unknown>;
        if (body.status === "available") return;
        lastError = new Error(`status=${String(body.status)}`);
      } else {
        lastError = new Error(`HTTP ${resp.status}`);
      }
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(
    `Meilisearch /health not ready on port ${port} within ${timeoutMs}ms: ${String(lastError)}`,
  );
};

describe("meilisearch service type — live integration: index create + document add + search", () => {
  test.skipIf(resolveLiveProviderSocket() === undefined)(
    "boots Meilisearch v1 and exercises index create + document add + search",
    async () => {
      const socketPath = resolveLiveProviderSocket()?.socketPath;
      if (socketPath === undefined || socketPath.length === 0) {
        throw new Error("LANDO_TEST_PODMAN_SOCKET is required for the Meilisearch integration test");
      }

      const api = makePodmanApiClient(socketPath);
      await withLiveDataRoot({ api, prefix: "lando-meili-int-" }, async (root) => {
        const appRootStr = root.appRoot;
        const slug = root.uniqueName("meilinttest");
        const hostPort = await allocateFreePort();
        const landofile = Schema.decodeUnknownSync(LandofileShape)({
          name: slug,
          services: {
            search: { type: "meilisearch", port: MEILI_PORT, ports: [`${hostPort}:${MEILI_PORT}`] },
          },
        });
        const service = landofile.services?.[ServiceName.make("search")];
        if (service === undefined) throw new Error("search service missing");

        const appRoot = root.appRoot;
        const search = await composeServicePlan({
          serviceType: meilisearch1ServiceType,
          service,
          appRoot: appRootStr,
          serviceName: "search",
          metadata,
        });
        const plan = CurrentExecutableAppPlan.make(
          makeExecutableAppPlanFixture({
            id: AppId.make(slug),
            name: "Meilisearch Integration App",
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

        await waitForMeilisearch(hostPort, 120_000);

        // 1. Create an index.
        const createResp = await fetch(`http://127.0.0.1:${hostPort}/indexes`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${MASTER_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ uid: "movies", primaryKey: "id" }),
        });
        expect(createResp.ok).toBe(true);
        const createBody = (await createResp.json()) as Record<string, unknown>;
        expect(typeof createBody.taskUid).toBe("number");

        // 2. Add a document.
        const addResp = await fetch(`http://127.0.0.1:${hostPort}/indexes/movies/documents`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${MASTER_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify([{ id: 1, title: "Casablanca" }]),
        });
        expect(addResp.ok).toBe(true);
        const addBody = (await addResp.json()) as Record<string, unknown>;
        expect(typeof addBody.taskUid).toBe("number");

        // 3. Wait for the indexing task to succeed.
        const indexDeadline = (await Effect.runPromise(Clock.currentTimeMillis)) + 30_000;
        let indexed = false;
        while ((await Effect.runPromise(Clock.currentTimeMillis)) < indexDeadline) {
          const taskResp = await fetch(`http://127.0.0.1:${hostPort}/tasks/${String(addBody.taskUid)}`, {
            headers: { Authorization: `Bearer ${MASTER_KEY}` },
          });
          if (taskResp.ok) {
            const taskBody = (await taskResp.json()) as Record<string, unknown>;
            if (taskBody.status === "succeeded") {
              indexed = true;
              break;
            }
            if (taskBody.status === "failed") {
              throw new Error(`Meilisearch indexing task failed: ${JSON.stringify(taskBody)}`);
            }
          }
          await new Promise((resolve) => setTimeout(resolve, 500));
        }
        expect(indexed).toBe(true);

        // 4. Query the index.
        const searchResp = await fetch(`http://127.0.0.1:${hostPort}/indexes/movies/search`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${MASTER_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ q: "casa" }),
        });
        expect(searchResp.ok).toBe(true);
        const searchBody = (await searchResp.json()) as {
          readonly hits: ReadonlyArray<Record<string, unknown>>;
        };
        expect(searchBody.hits.length).toBeGreaterThan(0);
        expect(searchBody.hits[0]?.title).toBe("Casablanca");
        await Effect.runPromise(
          bringDown(plan, { api, volumes: true }).pipe(Effect.provide(makeTestStateStore().layer)),
        );
      });
    },
    300_000,
  );
});
