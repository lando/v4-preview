import { makeProviderDataPlane, volumeCreationLabels } from "@lando/container-runtime/data-plane";
import { podmanEngineIdentity } from "@lando/container-runtime/engine-identity";
import { switchableEngine } from "@lando/container-runtime/testing/seeded-engine";
import { identityRedactor } from "@lando/sdk/command-result";
import { StateStoreError } from "@lando/sdk/errors";
import { AbsolutePath } from "@lando/sdk/schema";
import type { StateStoreShape } from "@lando/sdk/services";
import { databaseMigrationUnsettled, recordDatabaseMigration } from "@lando/state-store/database-migration";
import { makeTestStateStore, recordInterruptedPublication } from "@lando/state-store/testing";
import { readVolumeInitialization, volumeInitialization } from "@lando/state-store/volume-initialization";
import { withPhysicalVolumeLock } from "@lando/state-store/volume-lock";
import { readVolumePublication } from "@lando/state-store/volume-publication";
import { Effect } from "effect";
import { makeHarness } from "./start-progress-topology-support.ts";
import { dbStore, desired, volume, webStore } from "./storage-reset-app-support.ts";

type Fault =
  | "ordinary"
  | "database-migration"
  | "volume-initialization"
  | "volume-publication"
  | "publication-read"
  | "other-owner"
  | "other-generation"
  | "unknown-generation";

export const fixture = async (fault: Fault, shared = false) => {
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
          ...(fault === "unknown-generation" ? {} : identity),
          key,
          engine,
          operation: "restore-native",
        });
      }),
    ),
  );
  let blocked = true;
  const namespace = fault === "ordinary" ? "volume-initialization" : fault;
  const failure = new StateStoreError({
    reason: "io",
    operation: fault === "publication-read" ? "open" : "mutate",
    remediation: "Check disk space.",
  });
  const service: StateStoreShape = {
    ...store,
    open: (spec) => {
      if (
        blocked &&
        fault === "publication-read" &&
        spec.namespace === "volume-publication" &&
        !volumes.has(dbStore)
      )
        return Effect.fail(failure);
      return blocked && spec.namespace === namespace
        ? Effect.map(store.open(spec), (bucket) => ({ ...bucket, mutate: () => Effect.fail(failure) }))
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
  return { db, web, stores, volumes, api, service, harness, evidence, repair };
};
