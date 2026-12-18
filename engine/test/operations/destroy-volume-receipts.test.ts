import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  makeOwnedResourcesCleanup,
  makeResourceOwnershipStore,
} from "@lando/container-runtime/provider-assembly";
import { APP_LABEL, STORE_LABEL, VOLUME_INSTANCE_LABEL } from "@lando/container-runtime/labels";
import { STORAGE_SCOPE_LABEL } from "@lando/container-runtime/volume-classes";
import { volumeOwnershipLabels } from "@lando/container-runtime/volume-ownership";
import {
  AbsolutePath,
  AppId,
  ProviderId,
  appIdentityKey,
  appliedPlanRecord,
  noVolumesRemoved,
} from "@lando/sdk/schema";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { TestRuntimeProvider, makeAppPlanFixture } from "@lando/sdk/test";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { makeTestStateStore } from "@lando/state-store/testing";
import { readVolumeInitialization, volumeInitialization } from "@lando/state-store/volume-initialization";
import { Effect } from "effect";
import { volumeReceiptsLayer } from "../../src/lifecycle/volume-removal.ts";
import { destroyAppForTarget } from "../../src/operations/destroy.ts";
import { resolveTeardownEvidence } from "../../src/providers/applied-state-resolution.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { makeHarness } from "./start-progress-topology-support.ts";

test("destroy with volumes through a container-runtime-backed provider retires the volume receipt", async () => {
  const root = AbsolutePath.make(await realpath(await mkdtemp(join(tmpdir(), "lando-destroy-receipts-"))));
  try {
    const appId = AppId.make("receipt-app");
    const providerId = ProviderId.make("lando");
    const plan = makeAppPlanFixture({
      id: appId,
      name: "receipt-app",
      slug: "receipt-app",
      root,
      identity: { appRoot: root, ownerKey: appIdentityKey("owner", root) },
      provider: providerId,
      services: {},
      stores: [{ name: "data", scope: "app", kind: "data" }],
    });
    const storeDef = plan.stores[0];
    if (storeDef === undefined) throw new TypeError("Expected a planned store.");
    const identity = {
      coordinationKey: JSON.stringify(["endpoint:test-daemon", storeDef.name]),
      nativeName: storeDef.name,
      generation: "gen-destroy",
      ownerRoot: root,
      origin: "created" as const,
    };
    const stateStore = makeTestStateStore();
    await Effect.runPromise(
      volumeInitialization(stateStore.service, identity).pipe(
        Effect.flatMap((initialization) => initialization.recordCreation),
      ),
    );
    const ownership = makeResourceOwnershipStore(
      providerId,
      makePluginStateStore(stateStore.service, AbsolutePath.make(join(root, "state")), {
        enforce: async () => undefined,
        verify: async () => undefined,
      }),
    );
    await Effect.runPromise(ownership.prepare(plan));
    const labels = {
      [APP_LABEL]: String(plan.id),
      [STORE_LABEL]: storeDef.name,
      [STORAGE_SCOPE_LABEL]: storeDef.scope,
      [VOLUME_INSTANCE_LABEL]: identity.generation,
      ...volumeOwnershipLabels(plan, storeDef),
    };
    const cleanup = makeOwnedResourcesCleanup({
      ctx: { providerId, remediation: "Retry cleanup.", env: {} },
      endpointNamespace: "test-daemon",
      store: ownership,
      api: {
        request: ({ method, path }) =>
          Effect.sync(() => {
            if (method === "GET" && path === `/volumes/${storeDef.name}`)
              return {
                status: 200,
                body: JSON.stringify({ Name: storeDef.name, Labels: labels }),
              };
            if (method === "DELETE" && path === `/volumes/${storeDef.name}`)
              return { status: 204, body: "" };
            return { status: 404, body: "" };
          }),
      },
    });
    const bringDown: RuntimeProviderShape["bringDown"] = (target, options) =>
      Effect.gen(function* () {
        if (options.containers !== "remove")
          return { kind: "removed" as const, containers: [], volumesRemoved: { ...noVolumesRemoved } };
        const result = yield* cleanup(target.plan?.root ?? root, {
          volumes: options.volumes === true,
        });
        return { kind: "removed" as const, containers: [], volumesRemoved: result.volumesRemoved };
      });
    const provider = {
      ...TestRuntimeProvider,
      id: "lando",
      isAvailable: Effect.succeed(true),
      resolveAppliedPlan: () => Effect.succeed(appliedPlanRecord(plan)),
      bringDown,
    };
    const applied = appliedPlanRecord(plan);
    const harness = makeHarness({
      plannedApp: plan,
      appliedPlans: [applied],
      stateStore,
      selectProvider: () => Effect.succeed(provider),
      resolveAppliedPlan: () => Effect.succeed(applied),
      resolveTeardownEvidence: (rootDir) => resolveTeardownEvidence(rootDir, [provider]),
    });
    const target = {
      phase: "applied" as const,
      plan: applied,
      root,
      app: { kind: "user" as const, id: plan.id, root },
    };

    const result = await Effect.runPromise(
      destroyAppForTarget({ yes: true, volumes: true }, target).pipe(
        Effect.provide(harness.layer),
        Effect.provide(volumeReceiptsLayer),
        Effect.provide(BunFileSystem.layer),
      ),
    );

    expect(result.outcome).toBe("destroyed");
    expect(
      await Effect.runPromise(readVolumeInitialization(stateStore.service, identity.coordinationKey)),
    ).toBeNull();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
