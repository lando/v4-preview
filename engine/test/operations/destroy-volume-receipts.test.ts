import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_LABEL, STORE_LABEL, VOLUME_INSTANCE_LABEL } from "@lando/container-runtime/labels";
import {
  makeOwnedResourcesCleanup,
  makeResourceOwnershipStore,
} from "@lando/container-runtime/provider-assembly";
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
import { makeTestStateStore, recordInterruptedPublication } from "@lando/state-store/testing";
import { readVolumeInitialization, volumeInitialization } from "@lando/state-store/volume-initialization";
import { readVolumePublication } from "@lando/state-store/volume-publication";
import { Effect } from "effect";
import { volumeReceiptsLayer } from "../../src/lifecycle/volume-removal.ts";
import { destroyAppForTarget } from "../../src/operations/destroy.ts";
import { resolveTeardownEvidence } from "../../src/providers/applied-state-resolution.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { podmanStorage } from "../support/podman-storage.ts";
import { makeHarness } from "./start-progress-topology-support.ts";

const destroy = async (
  scenario:
    | "removed"
    | "absent"
    | "ordinary"
    | "foreign"
    | "unknown"
    | "switch-before"
    | "switch-after"
    | "switch-404"
    | "failed-recheck"
    | "no-port"
    | "no-receipt"
    | "other-owner"
    | "stale-receipt",
) => {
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
    const info = { host: { hostname: "original" }, store: { graphRoot: "/storage" } };
    const { identity: engine, path: markerPath } = podmanStorage("test-daemon");
    if (scenario !== "ordinary")
      await Effect.runPromise(
        recordInterruptedPublication(stateStore.service, {
          ...identity,
          generation: scenario === "stale-receipt" ? "gen-newer" : identity.generation,
          key: identity.coordinationKey,
          operation: "restore-native",
          engine,
        }),
      );
    if (scenario !== "no-receipt")
      await Effect.runPromise(
        volumeInitialization(stateStore.service, {
          ...identity,
          ownerRoot: scenario === "other-owner" ? AbsolutePath.make("/other") : root,
        }).pipe(Effect.flatMap((initialization) => initialization.recordCreation)),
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
    let foreign = scenario === "foreign";
    let inspections = 0;
    let deletions = 0;
    let lookups = 0;
    const absent = [
      "absent",
      "foreign",
      "switch-404",
      "failed-recheck",
      "stale-receipt",
      "no-receipt",
      "other-owner",
    ].includes(scenario);
    const cleanup = makeOwnedResourcesCleanup({
      ctx: { providerId, remediation: "Retry cleanup.", env: {} },
      endpointNamespace: "test-daemon",
      store: ownership,
      api: {
        info: Effect.succeed(info),
        request: ({ method, path }) =>
          Effect.sync(() => {
            if (path === markerPath) {
              lookups++;
              return scenario === "unknown"
                ? { status: 404, body: "" }
                : podmanStorage("test-daemon", foreign).response;
            }
            if (method === "GET" && path === `/volumes/${storeDef.name}`) {
              inspections++;
              if (inspections === 2 && scenario === "failed-recheck") return { status: 500, body: "" };
              if (inspections === 2 && (scenario === "switch-before" || scenario === "switch-404"))
                foreign = true;
              if (absent) return { status: 404, body: "" };
              return {
                status: 200,
                body: JSON.stringify({ Name: storeDef.name, Labels: labels }),
              };
            }
            if (method === "DELETE" && path === `/volumes/${storeDef.name}`) {
              deletions++;
              if (scenario === "switch-after") foreign = true;
              return { status: 204, body: "" };
            }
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
      engineIdentity: engine,
      isAvailable: Effect.succeed(true),
      resolveAppliedPlan: () => Effect.succeed({ ...appliedPlanRecord(plan), engineIdentity: engine }),
      bringDown,
    };
    const applied = { ...appliedPlanRecord(plan), engineIdentity: engine };
    const harness = makeHarness({
      plannedApp: plan,
      appliedPlans: [applied],
      stateStore,
      selectProvider: () => Effect.succeed(provider),
      appliedState: (rootDir) => resolveTeardownEvidence(rootDir, [provider]),
    });
    const target = {
      phase: "applied" as const,
      plan: applied,
      root,
      app: { kind: "user" as const, id: plan.id, root },
    };

    const operation = destroyAppForTarget({ yes: true, volumes: true }, target).pipe(
      Effect.provide(harness.layer),
      Effect.provide(BunFileSystem.layer),
      Effect.result,
    );
    const result = await Effect.runPromise(
      scenario === "no-port" ? operation : operation.pipe(Effect.provide(volumeReceiptsLayer)),
    );

    const receipt = await Effect.runPromise(
      readVolumeInitialization(stateStore.service, identity.coordinationKey),
    );
    const publication = await Effect.runPromise(
      readVolumePublication(stateStore.service, identity.coordinationKey),
    );
    const inventory = await Effect.runPromise(ownership.loadOwned(root));
    return {
      result,
      lookups,
      deletions,
      receipt: receipt?.identity.generation,
      publication: publication?.state,
      owned: inventory?.resources.some((resource) => resource.kind === "volume") ?? false,
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

test.each(["removed", "absent", "no-receipt", "ordinary"] as const)(
  "destroy settles the volume on the recording engine (%s)",
  async (scenario) => {
    const observed = await destroy(scenario);
    expect(observed.result).toMatchObject({ _tag: "Success", success: { outcome: "destroyed" } });
    expect(observed.deletions).toBe(scenario === "absent" || scenario === "no-receipt" ? 0 : 1);
    expect(observed.receipt).toBeUndefined();
    expect(observed.publication).toBeUndefined();
    expect(observed.owned).toBe(false);
    if (scenario === "ordinary") expect(observed.lookups).toBe(0);
  },
);

test.each([
  "foreign",
  "unknown",
  "switch-before",
  "switch-after",
  "switch-404",
  "failed-recheck",
  "no-port",
  "other-owner",
  "stale-receipt",
] as const)("destroy keeps ownership and recovery evidence without live proof (%s)", async (scenario) => {
  const observed = await destroy(scenario);
  expect(observed.result).toMatchObject({ _tag: "Failure" });
  expect(observed.deletions).toBe(scenario === "switch-after" ? 1 : 0);
  expect(observed.receipt).toBe("gen-destroy");
  expect(observed.publication).toBe("publishing");
  expect(observed.owned).toBe(true);
});
