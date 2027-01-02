import { expect, test } from "bun:test";
import { AbsolutePath, planDataId } from "@lando/sdk/schema";
import { Effect, Stream } from "effect";
import { makeProcessTestDir } from "../../scripts/test-preload-teardown.ts";
import { buildProviderCapabilities } from "../src/capabilities.ts";
import { assembleContainerRuntimeProvider } from "../src/container-provider.ts";
import { libpodPullDialect, libpodWaitDialect } from "../src/dialect.ts";
import type { EngineHttpApi } from "../src/engine-api.ts";
import { VOLUME_INSTANCE_LABEL } from "../src/labels.ts";
import { podmanVolumeCreationLabels } from "../src/podman/bring-up.ts";
import { makePodmanStorageIdentity } from "../src/podman/storage-identity.ts";
import { noPlanErrorFactory } from "../src/provider-assembly.ts";
import { encodeUstarHeader, endOfArchive } from "../src/tar.ts";
import {
  endpoint,
  firstUuid,
  otherUuid,
  plan,
  providerId,
} from "./support/container-provider-storage-placement-fixture.ts";
import { FakeEngine } from "./support/fake-engine.ts";
import { storageMarker } from "./support/fake-engine-assets.ts";

const archive = Buffer.concat([
  encodeUstarHeader({ typeflag: "0", size: 0, name: "./file", mode: 0o600 }),
  endOfArchive(),
]);
const generation = "test-generation";
const setup = async (uuid: string) => {
  const daemon = new FakeEngine({ stdout: archive });
  daemon.assets.storageIdentity = storageMarker(uuid);
  daemon.assets.volumes.set("data", { Name: "data", Labels: { [VOLUME_INSTANCE_LABEL]: generation } });
  const app = { ...plan, root: AbsolutePath.make(makeProcessTestDir("lando-placement-archive-")) };
  const ctx = { providerId, remediation: "Reconnect the engine.", env: {} };
  const api: EngineHttpApi = {
    request: (input) => daemon.request(input).pipe(Effect.orDie),
    stream: (input) => daemon.stream(input).pipe(Stream.orDie),
  };
  const podmanStorage = makePodmanStorageIdentity(api, endpoint, ctx);
  const { operations, planState } = assembleContainerRuntimeProvider({
    providerId,
    providerName: "Podman",
    platform: "linux",
    api,
    ctx,
    podmanStorage,
    capabilities: buildProviderCapabilities({
      bindMounts: true,
      bindMountPerformance: "native",
      serviceHealth: "none",
      tlsCertificates: "none",
      rootless: true,
      composeSpec: "none",
      providerExtensions: [],
      volumeSnapshot: "native",
    }),
    dialect: {
      pull: libpodPullDialect,
      wait: libpodWaitDialect,
      volumeCreationLabels: podmanVolumeCreationLabels,
    },
    appliedState: {
      load: () => Effect.succeed(undefined),
      persist: () => Effect.void,
      remove: () => Effect.void,
      noPlanError: noPlanErrorFactory({ ...ctx, implementer: "fixture Podman" }),
    },
  });
  const identity = await Effect.runPromise(podmanStorage.read());
  if (identity === undefined) throw new Error("Fixture has no storage marker.");
  await Effect.runPromise(planState.appliedPlans.rememberPlan(app, { storageIdentity: identity }));
  return { daemon, operations, identity, podmanStorage, volume: { app: planDataId(app), store: "data" } };
};

test.each(["export with a missing marker", "export during replacement", "snapshot", "restore"] as const)(
  "Podman %s does not dispatch writes on storage that cannot be verified for the app",
  async (operation) => {
    const { daemon, operations, podmanStorage, volume } = await setup(firstUuid);
    daemon.assets.storageIdentity =
      operation === "export with a missing marker"
        ? undefined
        : operation === "export during replacement"
          ? storageMarker(firstUuid)
          : storageMarker(otherUuid);
    daemon.observers.set("container.list", () => {
      if (operation === "export during replacement") daemon.assets.storageIdentity = storageMarker(otherUuid);
    });
    const saved = {
      Id: `sha256:${"a".repeat(64)}`,
      Size: 4096,
      RepoTags: ["localhost/lando-volume-snapshot:saved"],
    };
    daemon.assets.images.set("localhost/lando-volume-snapshot:saved", saved);
    const action = Effect.gen(function* () {
      switch (operation) {
        case "export with a missing marker":
        case "export during replacement":
          return yield* Stream.runDrain(operations.exportVolume(volume));
        case "snapshot":
          return yield* operations.snapshotVolume({ volume, snapshotId: "new" }).pipe(Effect.asVoid);
        case "restore": {
          // The snapshot really belongs to the connected store; the target app does not.
          const engine = yield* podmanStorage.read();
          if (engine === undefined) throw new Error("Fixture has no replacement storage marker.");
          return yield* operations.restoreVolume({
            target: volume,
            expectedTargetGeneration: generation,
            overwrite: false,
            snapshot: {
              provider: providerId,
              engine,
              id: "saved",
              format: "native",
              digest: saved.Id,
              sizeBytes: saved.Size,
            },
          });
        }
      }
    });

    const outcome = await Effect.runPromise(Effect.scoped(action).pipe(Effect.result));

    expect(daemon.requests.filter(({ method }) => method !== "GET")).toEqual([]);
    expect(outcome).toMatchObject({ _tag: "Failure", failure: { operation: "storage-identity" } });
  },
);

test("portable volume bytes can be exported and imported across two verified Podman stores", async () => {
  const source = await setup(firstUuid);
  const destination = await setup(otherUuid);
  expect(source.identity.fingerprint).not.toBe(destination.identity.fingerprint);
  const copied = Buffer.concat([
    ...(await Effect.runPromise(
      Effect.scoped(Stream.runCollect(source.operations.exportVolume(source.volume))),
    )),
  ]);
  let committed = false;

  await Effect.runPromise(
    Effect.scoped(
      destination.operations.importVolume({
        target: destination.volume,
        archive: Stream.make(copied),
        beforeCommit: Effect.void,
        onCommit: () => {
          committed = true;
        },
      }),
    ),
  );

  expect(committed).toBe(true);
  expect(destination.daemon.containers.history.some(({ stdin }) => Buffer.from(stdin).equals(archive))).toBe(
    true,
  );
  expect(source.daemon.requests.some(({ operation }) => operation === "volume.create")).toBe(false);
  expect(destination.daemon.requests.some(({ operation }) => operation === "volume.create")).toBe(false);
});

test("native capture and restore keep the snapshot bound to its own Podman store", async () => {
  const source = await setup(firstUuid);
  const destination = await setup(otherUuid);
  const snapshot = await Effect.runPromise(
    Effect.scoped(source.operations.snapshotVolume({ volume: source.volume, snapshotId: "local" })),
  );
  expect(snapshot.engine?.fingerprint).toBe(source.identity.fingerprint);
  const restore = { snapshot, expectedTargetGeneration: generation, overwrite: false };

  await Effect.runPromise(
    Effect.scoped(source.operations.restoreVolume({ ...restore, target: source.volume })),
  );
  const foreignRestore = await Effect.runPromise(
    Effect.scoped(destination.operations.restoreVolume({ ...restore, target: destination.volume })).pipe(
      Effect.result,
    ),
  );

  expect(source.daemon.containers.history.at(-1)?.imageId).toBe(snapshot.digest);
  expect(foreignRestore).toMatchObject({ _tag: "Failure", failure: { operation: "restoreVolume" } });
  expect(destination.daemon.requests.filter(({ method }) => method !== "GET")).toEqual([]);
  expect(source.daemon.requests.some(({ operation }) => operation === "volume.create")).toBe(false);
});
