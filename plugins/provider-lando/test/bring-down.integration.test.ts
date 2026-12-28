import { describe, expect, test } from "bun:test";
import { volumeCreationLabels } from "@lando/container-runtime/data-plane";
import { withLiveDataRoot } from "@lando/container-runtime/testing/live-data-root";
import { resolveLiveProviderSocket } from "@lando/engine/testing/live-provider-socket";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { bringDown, makePodmanApiClient } from "@lando/provider-lando";
import { AppId, type AppPlan } from "@lando/sdk/schema";
import { Effect } from "effect";
import { liveIntegrationEligibility, liveIntegrationTestName } from "./live-integration.ts";
import { plan } from "./support/bring-down-fixture.ts";

const volumePruneEligibility = liveIntegrationEligibility([
  {
    available: process.env.LANDO_TEST_VOLUME_PRUNE === "1",
    reason: "LANDO_TEST_VOLUME_PRUNE=1 is required",
  },
  { available: resolveLiveProviderSocket() !== undefined, reason: "a live Podman socket is required" },
]);

describe("provider-lando bringDown", () => {
  test.skipIf(!volumePruneEligibility.available)(
    liveIntegrationTestName(
      "deletes only verified current-app/provider volumes when enabled",
      volumePruneEligibility,
    ),
    async () => {
      const socketPath = resolveLiveProviderSocket()?.socketPath;
      expect(socketPath).toBeTruthy();
      const api = makePodmanApiClient(socketPath ?? "");
      const liveRequest = api.request;
      if (liveRequest === undefined) throw new Error("missing request client");
      await withLiveDataRoot({ api, prefix: "lando-bring-down-live-" }, async (root) => {
        const id = AppId.make(root.uniqueName("bringdown"));
        const livePlan: AppPlan = {
          ...plan,
          id,
          slug: id,
          root: root.appRoot,
          identity: root.identityFor(),
          networking: root.networkingFor(id, Object.keys(plan.services)),
          stores: [],
        };
        const owned = root.uniqueName("us436-prune-owned");
        const other = root.uniqueName("us436-prune-other");
        const create = async (name: string, owner: AppPlan) => {
          const response = await Effect.runPromise(
            liveRequest({
              method: "POST",
              path: "/volumes/create",
              body: { Name: name, Labels: volumeCreationLabels(owner, { name, scope: "app", kind: "data" }) },
            }),
          );
          expect(response.status).toBe(201);
        };
        await create(owned, livePlan);
        await create(other, { ...livePlan, id: AppId.make(root.uniqueName("other")) });

        await Effect.runPromise(
          bringDown(livePlan, { api, volumes: true, endpointNamespace: socketPath ?? "" }).pipe(
            Effect.provide(makeTestStateStore().layer),
          ),
        );

        const ownedAfter = await Effect.runPromise(liveRequest({ method: "GET", path: `/volumes/${owned}` }));
        const otherAfter = await Effect.runPromise(liveRequest({ method: "GET", path: `/volumes/${other}` }));
        expect(ownedAfter.status).toBe(404);
        expect(otherAfter.status).toBe(200);
      });
    },
  );
});
