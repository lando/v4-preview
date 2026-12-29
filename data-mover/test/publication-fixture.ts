import {
  dataHelperImage,
  makeProviderDataPlane,
  volumeWitnessImage,
} from "@lando/container-runtime/data-plane";
import { seededEngine } from "@lando/container-runtime/testing/seeded-engine";
import { identityRedactor } from "@lando/sdk/command-result";
import { engineIdentityFor } from "@lando/sdk/engine-placement";
import { PortablePath } from "@lando/sdk/schema";
import type { VolumeStagingMount } from "@lando/sdk/services";
import { makeExecutableAppPlanFixture } from "@lando/sdk/test";
import { recordInterruptedPublication } from "@lando/state-store/testing";
import { readVolumePublication } from "@lando/state-store/volume-publication";
import { Effect, Stream } from "effect";
import { run, store, type withCatalog } from "./catalog-fixture.ts";
import { tarArchive } from "./tar-fixture.ts";

export const generation = "00000000-0000-4000-8000-000000000001";
const endpoint = "/managed.sock";
export const original = engineIdentityFor(["podman", "original", "/storage"], endpoint);
export const source = { _tag: "volume", ...store } as const;
export const target = { ...source, store: "other" };
export const archive = tarArchive([{ name: "payload", data: "contents" }]);
const replacementArchive = tarArchive([{ name: "payload", data: "new contents" }]);
type Catalog = Parameters<Parameters<typeof withCatalog>[0]>[0];

/** Every client has the same socket, cached identity, volume labels and generation. Only /info can change. */
export const client = (f: Catalog) => {
  const plan = makeExecutableAppPlanFixture({
    id: store.app,
    identity: f.owner,
    root: f.owner.appRoot,
    stores: [{ name: store.store, scope: "service", kind: "data" }],
  });
  const { engine } = seededEngine(plan, []);
  engine.assets.volumes.set(store.store, {
    Name: store.store,
    Labels: { "dev.lando.volume-owner": f.owner.appRoot, "dev.lando.volume-instance": generation },
  });
  const connection = { hostname: "original", probes: 0 };
  const mutations: string[] = [];
  engine.onRequest = ({ method, path }) => {
    if (connection.hostname !== "original" && method !== "GET") mutations.push(`${method} ${path}`);
  };
  const plane = makeProviderDataPlane({
    providerId: "lando",
    endpointNamespace: endpoint,
    capabilities: { volumeSnapshot: "native", volumeArchive: true, volumeSubpath: true },
    redactor: identityRedactor,
    pullHelperImage: (ref) =>
      Effect.succeed(ref === volumeWitnessImage.ref ? volumeWitnessImage : dataHelperImage),
    api: {
      ...engine.api,
      info: engine.request({ method: "GET", path: "/info" }).pipe(
        Effect.map(() => {
          connection.probes++;
          return { host: { hostname: connection.hostname }, store: { graphRoot: "/storage" } };
        }),
      ),
    },
  });
  const provider = f.provider({
    id: "lando",
    engineIdentity: original,
    listVolumes: plane.listVolumes,
    locateVolume: plane.locateVolume,
    importVolume: plane.importVolume,
    exportVolume: () => Stream.make(replacementArchive),
    snapshotVolume: plane.snapshotVolume,
    restoreVolume: plane.restoreVolume,
    removeVolumeSnapshot: plane.removeVolumeSnapshot,
  });
  const load = (staging: VolumeStagingMount) =>
    plane
      .runStream({
        owner: { app: plan.id, plan },
        image: dataHelperImage.ref,
        command: ["load"],
        mounts: [{ ...staging, target: PortablePath.make("/data") }],
        remove: true,
      })
      .pipe(Stream.runDrain);
  return { engine, connection, mutations, plane, provider, plan, load };
};

export const interrupted = async (f: Catalog, bound = true) => {
  const current = client(f);
  const { coordinationKey: key } = await run(current.provider.locateVolume(store));
  await run(
    recordInterruptedPublication(f.stateStore, {
      key,
      nativeName: store.store,
      generation,
      operation: "restore-native",
      ...(bound ? { engine: original } : {}),
    }),
  );
  const read = () => run(readVolumePublication(f.stateStore, key));
  return { ...current, read, record: await read() };
};
