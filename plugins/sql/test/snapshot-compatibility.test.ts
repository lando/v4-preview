import { expect, test } from "bun:test";
import {
  AbsolutePath,
  AppId,
  ServiceName,
  SnapshotId,
  type SnapshotInfo,
  type SnapshotMetadata,
  appIdentityKey,
} from "@lando/sdk/schema";
import { DateTime, Effect } from "effect";
import type { SqlRecoveryContext } from "../src/recovery.ts";
import { requireSeedCompatibleSnapshot } from "../src/snapshot-compatibility.ts";

const appRoot = AbsolutePath.make("/srv/app");
const owner = { appRoot, ownerKey: appIdentityKey("owner", appRoot) };
const service = ServiceName.make("database");

const makeSnapshot = (metadata: SnapshotMetadata): SnapshotInfo => ({
  owner,
  id: SnapshotId.make("snap-1"),
  store: { app: AppId.make("app"), store: "db-data" },
  digest: "sha256:abc",
  sizeBytes: 100,
  createdAt: DateTime.makeUnsafe(0),
  metadata,
});

const makeContext = (metadata: SnapshotMetadata): SqlRecoveryContext => ({
  owner,
  runtime: {
    kind: "container",
    identity: {
      containerId: "c-1",
      imageIdentity: "sha256:img-80",
      running: false,
    },
    running: false,
    suspend: Effect.void,
    resume: Effect.void,
    mayRestart: Effect.succeed(true),
    recordEarlierRestore: () => Effect.void,
  },
  metadata,
  volumeIdentity: {
    coordinationKey: "key",
    nativeName: "db-data",
    generation: "vol-1",
    ownerRoot: appRoot,
    origin: "created",
  },
  volume: { app: AppId.make("app"), store: "db-data" },
  mountTarget: "/var/lib/mysql",
  verifyVolume: Effect.void,
  replacement: Effect.succeed("none"),
  settleReplacement: () => undefined,
  state: Effect.succeed("running"),
  proveQuiet: () =>
    Effect.succeed({ confirm: Effect.void, beforeCommit: Effect.void, onCommit: () => undefined }),
});

const containerMeta = {
  service,
  volumeInstanceId: "vol-1",
  family: "mysql",
  version: "8.0.46",
  imageIdentity: "sha256:img-80",
  recoveryReason: "manual" as const,
};

const offlineMeta = {
  capture: "offline-volume" as const,
  service,
  volumeInstanceId: "vol-1",
  family: "mysql",
  recoveryReason: "upgrade" as const,
};

test("requireSeedCompatibleSnapshot accepts matching present version and imageIdentity", async () => {
  const result = await Effect.runPromise(
    requireSeedCompatibleSnapshot(makeSnapshot(containerMeta), makeContext(containerMeta)).pipe(
      Effect.result,
    ),
  );
  expect(result._tag).toBe("Success");
});

test("requireSeedCompatibleSnapshot rejects when version or imageIdentity is absent on either or both sides", async () => {
  const { version: _version, ...containerWithoutVersion } = containerMeta;
  const cases: ReadonlyArray<readonly [SnapshotMetadata, SnapshotMetadata]> = [
    [offlineMeta, offlineMeta],
    [offlineMeta, containerMeta],
    [containerMeta, offlineMeta],
    [containerWithoutVersion, containerWithoutVersion],
    [containerWithoutVersion, containerMeta],
    [containerMeta, containerWithoutVersion],
  ];
  for (const [sourceMeta, contextMeta] of cases) {
    const result = await Effect.runPromise(
      requireSeedCompatibleSnapshot(makeSnapshot(sourceMeta), makeContext(contextMeta)).pipe(Effect.result),
    );
    expect(result._tag).toBe("Failure");
  }
});
