import { expect, test } from "bun:test";
import { makeProviderDataPlane } from "@lando/container-runtime/data-plane";
import { identityRedactor } from "@lando/sdk/command-result";
import { AbsolutePath, AppId, type VolumeIdentity, type VolumeRef } from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { TestRuntimeProvider, makeAppPlanFixture, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { databaseMigrationUnsettled, recordDatabaseMigration } from "@lando/state-store/database-migration";
import { makeTestStateStore, recordInterruptedPublication } from "@lando/state-store/testing";
import { readVolumeInitialization, volumeInitialization } from "@lando/state-store/volume-initialization";
import { withPhysicalVolumeLock } from "@lando/state-store/volume-lock";
import { readVolumePublication } from "@lando/state-store/volume-publication";
import { Effect } from "effect";
import { withPlanVolumeCoordination } from "../../src/lifecycle/volume-coordination.ts";
import { removeExactVolumes, withHeldVolumesRemoved } from "../../src/lifecycle/volume-removal.ts";
import { releaseCandidate } from "../../src/operations/storage-prune-recheck.ts";
import * as Events from "../../src/services/event-service.ts";
import { podmanStorage } from "../support/podman-storage.ts";

const endpoint = "/engine.sock";
const info = { host: { hostname: "original" }, store: { graphRoot: "/storage" } };
const { identity: engine, path: markerPath } = podmanStorage(endpoint);
const ref = { app: AppId.make("app"), store: "alpha", scope: "app" } as const satisfies VolumeRef;
const identity: VolumeIdentity = {
  coordinationKey: JSON.stringify([`endpoint:${endpoint}`, ref.store]),
  nativeName: ref.store,
  generation: "gen-one",
  ownerRoot: AbsolutePath.make("/apps/app"),
  origin: "created",
};
const key = identity.coordinationKey;
const plan = makeAppPlanFixture({
  id: ref.app,
  root: identity.ownerRoot,
  stores: [{ name: ref.store, scope: "app", kind: "data" }],
});

const fixture = async (
  scenario:
    | "present"
    | "absent"
    | "foreign"
    | "inspect"
    | "delete"
    | "ordinary"
    | "unknown"
    | "not-found"
    | "replaced"
    | "owner"
    | "recreated",
) => {
  const state = makeTestStateStore();
  const store = state.service;
  let present = scenario !== "absent" && scenario !== "not-found";
  let foreign = scenario === "foreign";
  let lookups = 0;
  const plane = makeProviderDataPlane({
    providerId: "lando",
    endpointNamespace: endpoint,
    capabilities: { volumeSnapshot: "native" },
    redactor: identityRedactor,
    api: {
      info: Effect.succeed(info),
      request: ({ method, path }) =>
        Effect.sync(() => {
          if (path === markerPath) {
            lookups++;
            return scenario === "unknown"
              ? { status: 404, body: "" }
              : podmanStorage(endpoint, foreign).response;
          }
          if (path !== `/volumes/${ref.store}`) throw new TypeError(`Unexpected request: ${method} ${path}`);
          if (!present) {
            if (scenario === "not-found") foreign = true;
            return { status: 404, body: "" };
          }
          if (method === "DELETE") {
            present = scenario === "recreated";
            foreign = scenario === "delete";
            return { status: 204, body: "" };
          }
          if (scenario === "inspect") foreign = true;
          return {
            status: 200,
            body: JSON.stringify({
              Name: ref.store,
              Labels: {
                "dev.lando.volume-owner": identity.ownerRoot,
                "dev.lando.volume-instance": identity.generation,
              },
            }),
          };
        }),
    },
  });
  const provider = { ...plane, id: "lando", engineIdentity: engine };
  await Effect.runPromise(
    withPhysicalVolumeLock(
      store,
      { key, name: ref.store, mode: "exclusive" },
      Effect.gen(function* () {
        yield* (yield* volumeInitialization(store, identity)).recordCreation;
        if (scenario === "ordinary") return;
        yield* recordDatabaseMigration(store, identity);
        yield* recordInterruptedPublication(store, {
          ...identity,
          key,
          engine,
          operation: "restore-native",
          generation: scenario === "replaced" ? "gen-other" : identity.generation,
          ownerRoot: scenario === "owner" ? AbsolutePath.make("/other") : identity.ownerRoot,
        });
      }),
    ),
  );
  const evidence = () =>
    Effect.runPromise(
      Effect.gen(function* () {
        return {
          publication: (yield* readVolumePublication(store, key))?.state,
          migration: yield* databaseMigrationUnsettled(store, ref.store),
          receipt: (yield* readVolumeInitialization(store, key))?.identity.generation,
        };
      }),
    );
  const remove = removeExactVolumes(provider, "destroy", [{ ref, identity }], () => Effect.void).pipe(
    Effect.provide(state.layer),
  );
  return { provider, state, evidence, remove, present: () => present, lookups: () => lookups };
};

test.each(["present", "absent"] as const)(
  "exact delete settles a %s volume on its recording engine",
  async (scenario) => {
    const app = await fixture(scenario);
    await Effect.runPromise(app.remove);
    expect(app.present()).toBe(false);
    expect(await app.evidence()).toEqual({ publication: undefined, migration: false, receipt: undefined });
  },
);

test.each(["foreign", "inspect", "unknown", "replaced", "owner"] as const)(
  "exact delete refuses contradictory or incomplete evidence before mutation (%s)",
  async (scenario) => {
    const app = await fixture(scenario);
    const result = await Effect.runPromise(Effect.result(app.remove));
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "VolumeOperationError", operation: "removeVolume" },
    });
    expect(app.present()).toBe(true);
    expect(await app.evidence()).toEqual({ publication: "publishing", migration: true, receipt: "gen-one" });
  },
);

test.each(["delete", "not-found"] as const)(
  "an engine switch during %s retains the evidence and refuses settlement",
  async (scenario) => {
    const app = await fixture(scenario);
    const result = await Effect.runPromise(Effect.result(app.remove));
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "VolumeOperationError", operation: "removeVolume" },
    });
    expect(app.present()).toBe(false);
    expect(await app.evidence()).toEqual({ publication: "publishing", migration: true, receipt: "gen-one" });
  },
);

test("a provider's cached engine and unsupported absence claim cannot retire recovery evidence", async () => {
  const app = await fixture("present");
  const provider = { ...app.provider, removeVolume: () => Effect.succeed({ outcome: "absent" as const }) };
  const result = await Effect.runPromise(
    removeExactVolumes(provider, "destroy", [{ ref, identity }], () => Effect.void).pipe(
      Effect.provide(app.state.layer),
      Effect.result,
    ),
  );
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "VolumeOperationError" } });
  expect(await app.evidence()).toEqual({ publication: "publishing", migration: true, receipt: "gen-one" });
});

test("ordinary volume removal needs no snapshot engine inspection", async () => {
  const app = await fixture("ordinary");
  await Effect.runPromise(app.remove);
  expect(app.present()).toBe(false);
  expect(app.lookups()).toBe(0);
});

test("prune settles a candidate that disappeared before its locked recheck", async () => {
  const app = await fixture("absent");
  const provider = {
    ...TestRuntimeProvider,
    id: "lando",
    readEngineIdentity: Effect.succeed(engine),
    locateVolume: app.provider.locateVolume,
  };
  const result = await Effect.runPromise(
    withPlanVolumeCoordination({
      plan,
      provider,
      stateStore: app.state.service,
      body: () =>
        releaseCandidate(
          { plan, provider, superseded: [] },
          {
            store: { name: ref.store, kind: "data", scope: ref.scope },
            identity: { ...identity, engine: `${provider.id}@${engine.fingerprint}`, containers: [] },
          },
          new Map(),
        ),
    }).pipe(
      Effect.provide(app.state.layer),
      Effect.provide(Events.layerRuntime),
      Effect.provideService(RuntimeProviderRegistry, makeTestRuntimeProviderRegistry()),
    ),
  );
  expect(result).toMatchObject({ kind: "skipped", skip: { reason: "gone" } });
  expect(await app.evidence()).toEqual({ publication: undefined, migration: false, receipt: undefined });
});

const reset = (app: Awaited<ReturnType<typeof fixture>>, absent: boolean) =>
  withPlanVolumeCoordination({
    plan,
    provider: app.provider,
    stateStore: app.state.service,
    body: () =>
      withHeldVolumesRemoved({
        provider: app.provider,
        volumes: absent ? [] : [{ ref, generation: identity.generation }],
        absent: absent ? [{ ref, ownerRoot: identity.ownerRoot }] : [],
        beforeRemove: () => Effect.void,
        recordRemoval: () => Effect.void,
        body: readVolumePublication(app.state.service, key),
      }),
  });

test.each(["present", "absent"] as const)(
  "held storage removal settles a %s volume before reuse",
  async (scenario) => {
    const app = await fixture(scenario);
    const publication = await Effect.runPromise(reset(app, scenario === "absent"));
    expect(app.present()).toBe(false);
    expect(publication).toBeNull();
    expect(await app.evidence()).toEqual({ publication: undefined, migration: false, receipt: undefined });
  },
);

test.each(["recreated", "delete", "not-found"] as const)(
  "held storage refuses reuse after contradictory %s evidence",
  async (scenario) => {
    const app = await fixture(scenario);
    const result = await Effect.runPromise(Effect.result(reset(app, scenario === "not-found")));
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "VolumeOperationError" } });
    expect(await app.evidence()).toEqual({ publication: "publishing", migration: true, receipt: "gen-one" });
  },
);

test("held removal cannot borrow a verified locate for a delete with no live check", async () => {
  const app = await fixture("present");
  const provider = { ...app.provider, removeVolume: () => Effect.succeed({ outcome: "absent" as const }) };
  const result = await Effect.runPromise(Effect.result(reset({ ...app, provider }, false)));
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "VolumeOperationError" } });
  expect(app.present()).toBe(true);
  expect(await app.evidence()).toEqual({ publication: "publishing", migration: true, receipt: "gen-one" });
});
