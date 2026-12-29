import { expect, test } from "bun:test";
import { failureOutcomeFromCause, mergeFailure } from "@lando/sdk/command-result";
import { StateStoreError } from "@lando/sdk/errors";
import { ProviderId } from "@lando/sdk/schema";
import { StateStore, VolumeReceipts } from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { newerStateVersionError } from "@lando/state-store";
import { makeTestStateStore, recordInterruptedPublication } from "@lando/state-store/testing";
import { VOLUME_PUBLICATION_VERSION, readVolumePublication } from "@lando/state-store/volume-publication";
import { Cause, Effect, Exit } from "effect";
import { VOLUME_INSTANCE_LABEL } from "../src/labels.ts";
import { bringDown } from "../src/podman/bring-down.ts";
import { volumeCreationLabels } from "../src/volume-creation.ts";
import { GLOBAL_CACHE_OWNER } from "../src/volume-ownership.ts";
import { fakeEngineIdentity } from "./support/fake-engine.ts";
import { seededEngine } from "./support/seeded-engine.ts";
import { generation } from "./support/stale-helper-engine.ts";

test.each(["removed", "absent", "removed with newer publication"] as const)(
  "planful teardown reports earlier deletes and pending shared cache cleanup: %s",
  async (scenario) => {
    const state = makeTestStateStore();
    const endpointNamespace = "/test.sock";
    const provider = ProviderId.make("lando");
    const service = makeServicePlanFixture({ provider });
    const plan = makeAppPlanFixture({
      provider,
      services: { [service.name]: service },
      networking: { perAppBridge: null },
      stores: [
        { name: "data", scope: "app", kind: "data" },
        { name: "cache", scope: "global", kind: "cache" },
      ],
    });
    const { api, engine } = seededEngine(plan, [{ service, status: "exited", exitCode: 143 }]);
    const key = JSON.stringify([`endpoint:${endpointNamespace}`, "cache"]);
    for (const store of plan.stores)
      engine.assets.volumes.set(store.name, {
        Name: store.name,
        Labels: { ...volumeCreationLabels(plan, store), [VOLUME_INSTANCE_LABEL]: generation },
      });
    if (scenario === "absent")
      engine.observers.set("volume.delete", () => engine.assets.volumes.delete("cache"));
    await Effect.runPromise(
      recordInterruptedPublication(state.service, {
        key,
        nativeName: "cache",
        generation,
        ownerRoot: GLOBAL_CACHE_OWNER,
        operation: "restore-native",
        engine: fakeEngineIdentity,
      }),
    );
    const newer = newerStateVersionError({
      operation: "open",
      path: "/state/volume-publication/cache.json",
      storedVersion: VOLUME_PUBLICATION_VERSION + 1,
      supportedVersion: VOLUME_PUBLICATION_VERSION,
    });
    const cleanup = new StateStoreError({ reason: "io", operation: "close", remediation: "Check the disk." });
    const store = StateStore.of({
      ...state.service,
      open: (spec) =>
        scenario === "removed with newer publication" &&
        spec.namespace === "volume-publication" &&
        !engine.assets.volumes.has("cache")
          ? Effect.failCause(mergeFailure(Cause.fail(newer), Cause.fail(cleanup), "cleanup"))
          : state.service.open(spec),
    });
    const client = { ...api, info: engine.api.info };
    const exit = await Effect.runPromiseExit(
      bringDown(plan, {
        api: client,
        endpointNamespace,
        volumes: true,
        purgeCaches: true,
        ctx: { providerId: provider, env: {}, remediation: "Retry cleanup." },
      }).pipe(
        Effect.provideService(
          VolumeReceipts,
          VolumeReceipts.of({ settleGone: () => Effect.void, settleAbsent: () => Effect.void }),
        ),
        Effect.provideService(StateStore, store),
      ),
    );
    expect(engine.assets.volumes.size).toBe(0);
    expect(await Effect.runPromise(readVolumePublication(state.service, key))).not.toBeNull();
    if (Exit.isSuccess(exit)) throw new TypeError("Teardown skipped a cache with pending cleanup");
    const failure = failureOutcomeFromCause(exit.cause);
    expect(failure.error).toMatchObject({
      _tag: "VolumeOperationError",
      operation: "removeVolume",
      store: "cache",
      details: {
        reason: "volume-cleanup-pending",
        outcome: scenario === "absent" ? "absent" : "removed",
        removed: scenario === "absent" ? ["data"] : ["data", "cache"],
        shutdownObservations: [{ service: service.name, status: "exited", exitCode: 143 }],
      },
    });
    if (scenario === "removed with newer publication") {
      expect(failure.error).toMatchObject({
        cause: newer,
        remediation: expect.stringContaining(newer.remediation),
      });
      expect(failure.additionalErrors).toMatchObject([
        { role: "cleanup", error: { _tag: "VolumeOperationError", cause: cleanup } },
      ]);
    }
  },
);
