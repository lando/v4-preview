import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeDataMoverService } from "@lando/data-mover/service";
import { snapshotGc } from "@lando/engine/operations/snapshot-gc";
import { stripHostProxyRunLando } from "@lando/engine/subsystems/host-proxy/transport-feature";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { makeLandoPaths } from "@lando/paths";
import { makeRuntimeProvider } from "@lando/provider-lando";
import { ProviderId } from "@lando/sdk/schema";
import { DataMover, RuntimeProviderRegistry } from "@lando/sdk/services";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect } from "effect";
import { ownerOnlyFileAccess } from "./private-file-access.ts";
import { snapshotStoragePath, snapshotStorageResponse } from "./snapshot-storage-fixture.ts";

test.each(["report", "stable", "after approval", "recheck only", "after recheck"])(
  "managed snapshot GC keeps approval on the engine that listed the orphan (%s)",
  async (scenario) => {
    const root = await mkdtemp(join(tmpdir(), "lando-orphan-"));
    try {
      const tag = "localhost/lando-volume-snapshot:orphan";
      const image = { Id: "a".repeat(64), Size: 7, Created: 1, RepoTags: [tag] };
      const engines = new Set(["original", "replacement"]);
      let storage: "original" | "replacement" = "original";
      const approvals: number[] = [];
      const managed = await Effect.runPromise(
        makeRuntimeProvider({
          sanitizeAppliedPlan: stripHostProxyRunLando,
          platform: "linux",
          providerSocketPath: join(root, "managed.sock"),
          podmanApiFactory: () => ({
            ping: Effect.die("GC must not prepare the runtime"),
            info: Effect.succeed({ host: { hostname: "unchanged" }, store: { graphRoot: "/storage" } }),
            request: ({ method, path }) =>
              Effect.sync(() => {
                if (method === "GET" && path === snapshotStoragePath) return snapshotStorageResponse(storage);
                if (method === "GET" && path.startsWith("/images/json?"))
                  return { status: 200, body: JSON.stringify([image]) };
                if (method === "GET" && decodeURIComponent(path) === `/images/${tag}/json`)
                  return { status: 200, body: JSON.stringify(image) };
                if (method === "DELETE" && path === `/images/${image.Id}?noprune=true`) {
                  engines.delete(storage);
                  return { status: 204, body: "" };
                }
                throw new Error(`Unexpected ${method} ${path}`);
              }),
          }),
        }),
      );
      const list = managed.listVolumeSnapshots;
      if (!list) throw new Error("Missing managed snapshot listing");
      const provider = {
        ...managed,
        ensureReady: Effect.die("GC must not start the runtime"),
        listVolumeSnapshots: () =>
          Effect.gen(function* () {
            const images = yield* list();
            if (approvals.length > 0 && scenario === "after recheck") storage = "replacement";
            if (approvals.length > 0 && scenario === "recheck only") storage = "original";
            return images;
          }),
      };
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.succeed([ProviderId.make("lando")]),
        select: () => Effect.succeed(provider),
      });
      const mover = makeDataMoverService(
        Effect.succeed(provider),
        { publish: () => Effect.void, redactText: (text) => text },
        {
          paths: makeLandoPaths({ env: {}, userDataRoot: root }),
          stateStore: makeTestStateStore().service,
          privateFileAccess: ownerOnlyFileAccess,
        },
      );
      const report = await Effect.runPromise(
        snapshotGc({
          prune: scenario !== "report",
          confirmPrune: ({ totalCount }) =>
            Effect.sync(() => {
              approvals.push(totalCount);
              if (scenario === "after approval" || scenario === "recheck only") storage = "replacement";
            }),
        }).pipe(
          Effect.provideService(RuntimeProviderRegistry, registry),
          Effect.provideService(DataMover, mover),
        ),
      );
      expect(approvals).toEqual(scenario === "report" ? [] : [1]);
      expect([...engines]).toEqual(scenario === "stable" ? ["replacement"] : ["original", "replacement"]);
      expect(report).toMatchObject({
        totalCount: 1,
        removedCount: scenario === "stable" ? 1 : 0,
        providers: [{ status: scenario === "stable" || scenario === "report" ? "checked" : "failed" }],
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
