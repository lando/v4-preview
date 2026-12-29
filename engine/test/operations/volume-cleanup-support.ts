import { makeProviderDataPlane, volumeCreationLabels } from "@lando/container-runtime/data-plane";
import { podmanEngineIdentity } from "@lando/container-runtime/engine-identity";
import {
  makeOwnedResourcesCleanup,
  makeResourceOwnershipStore,
} from "@lando/container-runtime/provider-assembly";
import { switchableEngine } from "@lando/container-runtime/testing/seeded-engine";
import { identityRedactor } from "@lando/sdk/command-result";
import { StateStoreError } from "@lando/sdk/errors";
import { AbsolutePath } from "@lando/sdk/schema";
import { StateStore, type StateStoreShape, physicalVolumeLockKey } from "@lando/sdk/services";
import { databaseMigrationUnsettled, recordDatabaseMigration } from "@lando/state-store/database-migration";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { makeTestStateStore, recordInterruptedPublication } from "@lando/state-store/testing";
import { readVolumeInitialization, volumeInitialization } from "@lando/state-store/volume-initialization";
import { withPhysicalVolumeLock } from "@lando/state-store/volume-lock";
import { readVolumePublication } from "@lando/state-store/volume-publication";
import { type Cause, Effect } from "effect";
import { volumeReceiptsLayer } from "../../src/lifecycle/volume-removal.ts";
import { makeHarness, plan } from "./start-progress-topology-support.ts";
import { dbStore, desired, volume, webStore } from "./storage-reset-app-support.ts";

type Fault =
  | "ordinary"
  | "database-migration"
  | "volume-initialization"
  | "volume-publication"
  | "publication-read"
  | "foreign-journal"
  | "other-owner"
  | "other-generation"
  | "unknown-owner"
  | "unknown-generation";

export const fixture = async (fault: Fault, shared = false, cause?: Cause.Cause<StateStoreError>) => {
  const state = makeTestStateStore();
  const { engine: daemon, info } = switchableEngine();
  const engine = podmanEngineIdentity(await Effect.runPromise(info), "test");
  if (!engine) throw new TypeError("Expected a Podman identity.");
  const { volumes } = daemon.assets;
  const stores = desired.stores.map((store) =>
    shared && store.name === dbStore ? ({ name: dbStore, kind: "cache", scope: "global" } as const) : store,
  );
  for (const store of stores)
    volumes.set(store.name, { Name: store.name, Labels: volumeCreationLabels(desired, store) });
  const api = { info, request: daemon.request };
  const plane = makeProviderDataPlane({
    providerId: "lando",
    endpointNamespace: "test",
    redactor: identityRedactor,
    capabilities: { volumeSnapshot: "native" },
    api,
  });
  const candidate = async (name: string) => {
    const ref = volume(name);
    const { identity } = await Effect.runPromise(plane.locateVolume(ref));
    if (!identity) throw new TypeError("Missing volume identity");
    return { ref, identity };
  };
  const db = await candidate(dbStore);
  const web = await candidate(webStore);
  const { identity } = db;
  const key = identity.coordinationKey;
  const store = state.service;
  const receipt = {
    ...identity,
    ...(fault === "other-owner" && { ownerRoot: AbsolutePath.make("/other") }),
    ...(fault === "other-generation" && { generation: "other" }),
  };
  await Effect.runPromise(
    withPhysicalVolumeLock(
      store,
      { key, name: dbStore },
      Effect.gen(function* () {
        yield* (yield* volumeInitialization(store, receipt)).recordCreation;
        if (fault === "ordinary") return;
        yield* recordDatabaseMigration(store, identity);
        yield* recordInterruptedPublication(store, {
          nativeName: dbStore,
          ...(fault !== "unknown-generation" && { generation: identity.generation }),
          ...(fault !== "unknown-owner" && { ownerRoot: identity.ownerRoot }),
          ...(fault === "foreign-journal" && { ownerRoot: AbsolutePath.make("/other") }),
          key,
          engine,
          operation: "restore-native",
        });
      }),
    ),
  );
  let blocked = true;
  const namespace = fault === "ordinary" ? "volume-initialization" : fault;
  const failure = cause
    ? Effect.failCause(cause)
    : Effect.fail(
        new StateStoreError({
          reason: "io",
          operation: fault === "publication-read" ? "open" : "mutate",
          remediation: "Check disk space.",
        }),
      );
  const service: StateStoreShape = {
    ...store,
    open: (spec) => {
      if (
        blocked &&
        fault === "publication-read" &&
        spec.namespace === "volume-publication" &&
        spec.key === `${physicalVolumeLockKey(key)}.json` &&
        !volumes.has(dbStore)
      )
        return failure;
      return blocked && spec.namespace === namespace
        ? Effect.map(store.open(spec), (bucket) => ({ ...bucket, mutate: () => failure }))
        : store.open(spec);
    },
  };
  let applied = false;
  const harness = (plannedApp = desired) =>
    makeHarness({
      plannedApp,
      stateStore: { ...state, service },
      locateVolume: plane.locateVolume,
      listVolumes: plane.listVolumes,
      providerOverrides: {
        removeVolume: plane.removeVolume,
        volumeHolders: plane.volumeHolders,
        list: () => Effect.succeed([]),
      },
      onApply: () => {
        applied = true;
      },
    });
  const evidence = () =>
    Effect.runPromise(
      Effect.gen(function* () {
        return {
          present: volumes.has(dbStore),
          applied,
          publication: (yield* readVolumePublication(store, key))?.state,
          migration: yield* databaseMigrationUnsettled(store, dbStore),
          receipt: (yield* readVolumeInitialization(store, key))?.identity,
        };
      }),
    );
  const repair = () => {
    blocked = false;
  };
  const ownedCleanup = async (options = { volumes: !shared, purgeCaches: shared }) => {
    const ownership = makeResourceOwnershipStore(
      plan.provider,
      makePluginStateStore(service, AbsolutePath.make(`${plan.root}/state`), {
        enforce: async () => undefined,
        verify: async () => undefined,
      }),
    );
    await Effect.runPromise(ownership.prepare({ ...desired, stores, services: {} }));
    const cleanup = makeOwnedResourcesCleanup({
      ctx: { providerId: plan.provider, remediation: "Retry cleanup.", env: {} },
      endpointNamespace: "test",
      store: ownership,
      api: {
        info,
        request: (input) =>
          input.path.startsWith("/networks/")
            ? Effect.succeed({ status: 404, body: "" })
            : api.request(input),
      },
    })(plan.root, options).pipe(
      Effect.provideService(StateStore, service),
      Effect.provide(volumeReceiptsLayer),
    );
    const ownsDb = async () =>
      (await Effect.runPromise(ownership.loadOwned(plan.root)))?.resources.some(
        (entry) => entry.kind === "volume" && entry.nativeName === dbStore,
      ) ?? false;
    return { cleanup, ownsDb };
  };
  return { db, web, volumes, harness, evidence, repair, ownedCleanup };
};
