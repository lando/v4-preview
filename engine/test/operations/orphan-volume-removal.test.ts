import { expect, test } from "bun:test";
import { VolumeOperationError } from "@lando/sdk/errors";
import { AbsolutePath, AppId } from "@lando/sdk/schema";
import { readVolumeInitialization, volumeInitialization } from "@lando/state-store/volume-initialization";
import { Effect } from "effect";
import { tearDownOrphans } from "../../src/operations/orphan-teardown.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { makeHarness, plan } from "./start-progress-topology-support.ts";

test("orphan volume removal treats not-found as already removed and retires its receipt", async () => {
  const appId = AppId.make("orphan-app");
  const ref = { app: appId, store: "data", scope: "app" as const };
  const identity = {
    coordinationKey: JSON.stringify(["endpoint:test", "orphan--data"]),
    nativeName: "orphan--data",
    generation: "gen-1",
    ownerRoot: AbsolutePath.make("/apps/orphan-app"),
    origin: "created" as const,
  };
  const state = makeTestStateStore();
  await Effect.runPromise(
    volumeInitialization(state.service, identity).pipe(
      Effect.flatMap((initialization) => initialization.recordCreation),
    ),
  );
  const absence = new VolumeOperationError({
    providerId: "lando",
    operation: "removeVolume",
    store: "data",
    message: "The container engine couldn't inspect the storage volume (HTTP 404).",
    remediation: "Inspect the volume.",
    details: { status: 404, body: "" },
  });
  const harness = makeHarness({
    stateStore: state,
    resolveTeardownEvidence: () => Effect.succeed({ kind: "absent" as const }),
    providerOverrides: {
      removeVolume: () => Effect.fail(absence),
    },
  });
  const result = await Effect.runPromise(
    tearDownOrphans({
      root: plan.root,
      groups: [
        {
          providerId: plan.provider,
          appId,
          services: [],
          volumes: [{ ref, identity }],
        },
      ],
      options: { volumes: true, purgeCaches: false },
    }).pipe(Effect.provide(harness.layer)),
  );
  expect(result.volumesRemoved).toEqual({ data: 0, cache: 0 });
  expect(
    await Effect.runPromise(readVolumeInitialization(state.service, identity.coordinationKey)),
  ).toBeNull();
});
