import { expect, test } from "bun:test";
import {
  AbsolutePath,
  AppId,
  SnapshotInfo,
  SnapshotMetadata,
  VolumeSnapshotInspection,
  appIdentityKey,
  planAppIdentity,
  snapshotHandle,
} from "@lando/sdk/schema";
import { DateTime, Schema } from "effect";

test("native snapshot inspection requires a definite result and a known engine", () => {
  const valid = Schema.is(VolumeSnapshotInspection);
  const engine = { fingerprint: "recording-store", endpoint: "/run/podman.sock" };
  expect(valid({ engine, status: "present" })).toBe(true);
  expect(valid({ engine, status: "absent" })).toBe(true);
  expect(valid({ engine, status: "unknown" })).toBe(false);
  expect(valid({ status: "absent" })).toBe(false);
  expect(valid({ engine: { ...engine, fingerprint: "" }, status: "absent" })).toBe(false);
});

test("preserves planned ownership when the plan carries an identity", () => {
  // Given
  const identity = {
    appRoot: AbsolutePath.make("/canonical"),
    ownerKey: "planned-owner",
    repoGroupKey: "repository",
  };
  // When
  const owner = planAppIdentity({ root: AbsolutePath.make("/older-root"), identity });
  // Then
  expect(owner).toBe(identity);
});

test("SQLite snapshot metadata records path and provenance without physical storage identity", () => {
  const metadata = {
    service: "appserver",
    family: "sqlite",
    path: "data/site.sqlite",
    version: "3.45.0",
    recoveryReason: "manual",
  };
  const decode = Schema.decodeUnknownOption(SnapshotMetadata);
  expect(decode(metadata)._tag).toBe("Some");
  expect(decode({ ...metadata, family: "postgres" })._tag).toBe("None");
  expect(
    decode({
      service: "database",
      family: "postgres",
      version: "16",
      recoveryReason: "manual",
      volumeInstanceId: "generation",
      imageIdentity: "sha256:image",
    })._tag,
  ).toBe("Some");
});

test("offline-volume SnapshotMetadata round-trips and rejects mixed fields", () => {
  const decode = Schema.decodeUnknownOption(SnapshotMetadata);
  const encode = Schema.encodeSync(SnapshotMetadata);
  const base = {
    capture: "offline-volume",
    service: "database",
    volumeInstanceId: "vol-gen-1",
    family: "mysql",
    recoveryReason: "upgrade",
  } as const;
  const withDataVersion = {
    ...base,
    recoveryReason: "restore",
    dataVersion: { label: "MySQL", series: "8.0", source: "record" },
  } as const;

  for (const input of [base, withDataVersion]) {
    const decoded = decode(input);
    expect(decoded._tag).toBe("Some");
    if (decoded._tag === "Some") {
      expect(decode(encode(decoded.value))).toEqual(decoded);
    }
  }

  expect(decode({ ...base, recoveryReason: "manual" })._tag).toBe("None");
  expect(decode({ ...base, recoveryReason: "seed" })._tag).toBe("None");
  expect(decode({ ...base, version: "8.0.46" })._tag).toBe("None");
  expect(decode({ ...base, imageIdentity: "sha256:image" })._tag).toBe("None");
  expect(decode({ ...base, path: "data/site.sqlite" })._tag).toBe("None");
  expect(
    decode({
      capture: "offline-volume",
      service: "appserver",
      family: "sqlite",
      path: "data/site.sqlite",
      version: "3.45.0",
      recoveryReason: "restore",
    })._tag,
  ).toBe("None");
});

test("derives canonical ownership when an older plan lacks identity", () => {
  // Given
  const root = AbsolutePath.make("/canonical");
  // When
  const owner = planAppIdentity({ root });
  // Then
  expect(owner).toEqual({ appRoot: root, ownerKey: appIdentityKey("owner", root) });
});

test("retains owner catalog identity when projecting a snapshot handle", () => {
  // Given
  const info: SnapshotInfo = {
    owner: { appRoot: AbsolutePath.make("/canonical"), ownerKey: "owner", repoGroupKey: "group" },
    id: "snapshot",
    store: { app: AppId.make("display-name"), store: "database" },
    digest: "digest",
    sizeBytes: 4,
    createdAt: DateTime.makeUnsafe(0),
  };
  // When
  const handle = snapshotHandle(info);
  // Then
  expect(handle).toEqual({
    ownerKey: "owner",
    id: "snapshot",
    store: { app: AppId.make("display-name"), store: "database" },
  });
});

test("rejects ownerless snapshot records at the schema boundary", () => {
  // Given
  const record = {
    id: "snapshot",
    store: { app: "display-name", store: "database" },
    digest: "digest",
    sizeBytes: 4,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  // When
  const decoded = Schema.decodeUnknownOption(SnapshotInfo)(record);
  // Then
  expect(decoded._tag).toBe("None");
});
