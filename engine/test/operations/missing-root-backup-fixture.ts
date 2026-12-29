import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  APP_LABEL,
  APP_ROOT_LABEL,
  PROVIDER_LABEL,
  SNAPSHOT_ID_LABEL,
  SNAPSHOT_STORE_LABEL,
  STORE_LABEL,
  VOLUME_SNAPSHOT_LABEL,
} from "@lando/container-runtime/labels";
import { makeDataMoverService } from "@lando/data-mover/service";
import { snapshotStoreIdentity } from "@lando/data-mover/snapshot-paths";
import { makeLandoPaths } from "@lando/paths";
import { sha256Hex } from "@lando/sdk/digest";
import {
  AbsolutePath,
  AppId,
  ProviderId,
  SNAPSHOT_INFO_VERSION,
  ServiceName,
  SnapshotInfo,
  type VolumeSnapshotArtifact,
  planAppIdentity,
  snapshotHandle,
} from "@lando/sdk/schema";
import { DataMover, PathsService, StateStore } from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppliedAppPlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeStateStore } from "@lando/state-store/service";
import { DateTime, Effect, Layer, Schema } from "effect";
import { makeHarness } from "./destroy-progress-topology-support.ts";

export const recordingEngine = { fingerprint: "recording", endpoint: "unix:///recording" };
export const nativeRef = ({ id, digest, sizeBytes }: SnapshotInfo, provider = ProviderId.make("lando")) =>
  ({ provider, engine: recordingEngine, id, digest, sizeBytes, format: "native" }) as const;

export const appliedRoot = (owner: ReturnType<typeof planAppIdentity>, app: AppId) => {
  const providerId = ProviderId.make("lando");
  const plan = makeAppliedAppPlanFixture({
    id: app,
    name: app,
    root: owner.appRoot,
    identity: owner,
    provider: providerId,
  });
  let plans = [plan];
  const registry = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([providerId]),
    appliedPlansFor: () => Effect.sync(() => plans),
    appliedState: () =>
      Effect.sync(() => (plans.length ? { kind: "applied" as const, plan } : { kind: "absent" as const })),
    observeRuntime: Effect.sync(() => [
      {
        providerId,
        runtimeObservation: { state: "running" as const },
        appliedPlans: plans,
        services: [],
        volumes: [],
      },
    ]),
    select: () =>
      Effect.succeed({
        ...TestRuntimeProvider,
        id: providerId,
        bringDown: () =>
          Effect.sync(() => {
            plans = [];
            return {
              kind: "removed" as const,
              containers: [],
              volumesRemoved: { data: 0, cache: 0 },
            };
          }),
      }),
  });
  return { providerId, registry, plan, applied: () => plans.length > 0 };
};

const backup = async (base: string, harness: ReturnType<typeof makeHarness>) => {
  const root = AbsolutePath.make(join(base, "missing-app"));
  const paths = makeLandoPaths({
    env: {},
    userDataRoot: join(base, "state"),
    userCacheRoot: join(base, "cache"),
    userConfRoot: join(base, "conf"),
    systemPluginRoot: join(base, "sys"),
  });
  const owner = planAppIdentity({ root });
  const app = AppId.make("orphan");
  const info: SnapshotInfo = {
    owner,
    id: randomUUID(),
    store: { app, store: "database" },
    digest: sha256Hex("payload"),
    sizeBytes: 7,
    createdAt: DateTime.makeUnsafe(0),
  };
  const writeSnapshot = async (snapshot: SnapshotInfo) => {
    const directory = join(paths.ownerSnapshotsDir(snapshot.owner.ownerKey), snapshot.store.store);
    const sidecar = join(directory, `${snapshot.id}.json`);
    await mkdir(directory, { recursive: true });
    await writeFile(
      sidecar,
      JSON.stringify({
        version: SNAPSHOT_INFO_VERSION,
        data: Schema.encodeSync(SnapshotInfo)(snapshot),
      }),
    );
    return sidecar;
  };
  const sidecar = await writeSnapshot(info);
  const directory = dirname(sidecar);
  const archive = join(directory, `${info.id}.tar`);
  await writeFile(archive, "payload");
  const replaceArchiveWithNativeSnapshots = async (
    providerId: ProviderId,
    snapshots: readonly SnapshotInfo[],
  ) => {
    await unlink(archive);
    const store = await Effect.runPromise(snapshotStoreIdentity({ paths }));
    const images = new Map<string, VolumeSnapshotArtifact>();
    for (const snapshot of snapshots) {
      const ref = nativeRef(snapshot, providerId);
      await writeSnapshot({ ...snapshot, native: ref });
      images.set(ref.id, {
        ref,
        createdAt: snapshot.createdAt,
        labels: {
          [APP_LABEL]: snapshot.store.app,
          [APP_ROOT_LABEL]: snapshot.owner.appRoot,
          [STORE_LABEL]: snapshot.store.store,
          [PROVIDER_LABEL]: providerId,
          [SNAPSHOT_STORE_LABEL]: store,
          [SNAPSHOT_ID_LABEL]: ref.id,
          [VOLUME_SNAPSHOT_LABEL]: "TRUE",
        },
      });
    }
    return images;
  };
  const access = await Effect.runPromise(
    PrivateFileAccessService.pipe(Effect.provide(PrivateFileAccessService.layer)),
  );
  const stateStore = makeStateStore({ privateFileAccess: access, roots: paths.roots });
  const mover = makeDataMoverService(
    Effect.succeed(TestRuntimeProvider),
    { publish: () => Effect.void, redactText: (text) => text },
    { paths, stateStore, privateFileAccess: access },
  );
  const handle = snapshotHandle(info);
  const checkpoint = {
    id: randomUUID(),
    owner,
    dataName: app,
    recoveryReason: "manual",
    createdAt: DateTime.makeUnsafe(0),
    members: [{ service: ServiceName.make("database"), store: info.store.store, handle }],
  } as const;
  const layer = Layer.mergeAll(
    harness.layer,
    Layer.succeed(DataMover, mover),
    Layer.succeed(PathsService, paths),
    Layer.succeed(StateStore, stateStore),
  );
  return {
    root,
    owner,
    app,
    info,
    directory,
    archive,
    sidecar,
    mover,
    checkpoint,
    writeSnapshot,
    replaceArchiveWithNativeSnapshots,
    layer,
    events: harness.events,
  };
};

export const withBackup = async (run: (fixture: Awaited<ReturnType<typeof backup>>) => Promise<void>) => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "lando-destroy-checkpoint-")));
  const harness = makeHarness({
    destroyEffect: Effect.die("Recovery records must not authorize runtime teardown"),
  });
  try {
    await run(await backup(base, harness));
  } finally {
    await rm(base, { recursive: true, force: true });
    await rm(harness.userDataRoot, { recursive: true, force: true });
  }
};
