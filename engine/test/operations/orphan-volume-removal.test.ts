import { expect, test } from "bun:test";
import { AbsolutePath, AppId } from "@lando/sdk/schema";
import { readVolumeInitialization, volumeInitialization } from "@lando/state-store/volume-initialization";
import { Effect } from "effect";
import { tearDownOrphans } from "../../src/operations/orphan-teardown.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { makeHarness, plan } from "./start-progress-topology-support.ts";

const appId = AppId.make("orphan-app");
const ref = { app: appId, store: "data", scope: "app" as const };
const identity = {
  coordinationKey: JSON.stringify(["endpoint:test", "orphan--data"]),
  nativeName: "orphan--data",
  generation: "gen-1",
  ownerRoot: AbsolutePath.make("/apps/orphan-app"),
  origin: "created" as const,
};

const seeded = async () => {
  const state = makeTestStateStore();
  await Effect.runPromise(
    volumeInitialization(state.service, identity).pipe(
      Effect.flatMap((initialization) => initialization.recordCreation),
    ),
  );
  return state;
};

const tearDown = (
  state: ReturnType<typeof makeTestStateStore>,
  removeVolume: NonNullable<import("@lando/sdk/services").RuntimeProviderShape["removeVolume"]>,
) =>
  Effect.runPromise(
    tearDownOrphans({
      root: plan.root,
      groups: [{ providerId: plan.provider, appId, services: [], volumes: [{ ref, identity }] }],
      options: { volumes: true, purgeCaches: false },
    }).pipe(
      Effect.provide(
        makeHarness({
          stateStore: state,
          resolveTeardownEvidence: () => Effect.succeed({ kind: "absent" as const }),
          providerOverrides: { removeVolume },
        }).layer,
      ),
    ),
  );

const receipt = (state: ReturnType<typeof makeTestStateStore>) =>
  Effect.runPromise(readVolumeInitialization(state.service, identity.coordinationKey));

test("orphan volume removal treats absent as already removed and retires its receipt", async () => {
  const state = await seeded();
  const result = await tearDown(state, () => Effect.succeed({ outcome: "absent" as const }));

  expect(result.volumesRemoved).toEqual({ data: 0, cache: 0 });
  expect(await receipt(state)).toBeNull();
});

test("orphan volume removal retires the receipt of the generation it removed", async () => {
  const state = await seeded();
  const result = await tearDown(state, () => Effect.succeed({ outcome: "removed" as const }));

  expect(result.volumesRemoved).toEqual({ data: 1, cache: 0 });
  expect(await receipt(state)).toBeNull();
});

test("orphan volume removal skips a volume changed after enumeration and keeps it", async () => {
  const state = await seeded();
  const result = await tearDown(state, () => Effect.succeed({ outcome: "changed" as const }));

  expect(result.volumesRemoved).toEqual({ data: 0, cache: 0 });
  expect(result.skipped).toEqual([
    { appId, kind: "volume", resource: identity.nativeName, reason: "volume changed after enumeration" },
  ]);
  expect((await receipt(state))?.identity.generation).toBe(identity.generation);
});
