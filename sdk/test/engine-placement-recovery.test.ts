import { expect, test } from "bun:test";
import { enginePlacementMismatch } from "@lando/sdk/engine-placement";
import {
  AbsolutePath,
  AppId,
  type EngineIdentity,
  type FileSyncPlan,
  PortablePath,
  ProviderId,
  ServiceName,
} from "@lando/sdk/schema";

const identity = (fingerprint: string, endpoint: string): EngineIdentity => ({ fingerprint, endpoint });
const record = (provider: string, root: string, engine: EngineIdentity | undefined) => ({
  id: AppId.make("app"),
  provider: ProviderId.make(provider),
  root: AbsolutePath.make(root),
  ...(engine === undefined ? {} : { engineIdentity: engine }),
});

const syncPlan: FileSyncPlan = {
  engineId: "mutagen",
  session: {
    app: { kind: "user", id: AppId.make("app"), root: AbsolutePath.make("/apps/one") },
    service: ServiceName.make("web"),
    mountKey: "app",
    source: AbsolutePath.make("/apps/one"),
    target: { _tag: "volume", name: "sync-app", path: PortablePath.make("/app") },
    mode: "two-way-safe",
    excludes: [],
  },
};

const recorded = identity(`podman-storage-v1:${"a".repeat(64)}`, "unix:///podman.sock");
const replacement = identity(`podman-storage-v1:${"b".repeat(64)}`, "unix:///other.sock");
const legacy = identity("legacy", "unix:///legacy.sock");
const retireCommand = "lando destroy --provider=podman --keep-data --yes";

type RecoveryCase = {
  readonly name: string;
  readonly engine: EngineIdentity | undefined;
  readonly current: EngineIdentity;
  readonly fileSync?: readonly FileSyncPlan[];
  readonly retire: boolean;
  readonly reconnect: boolean;
};

const cases: readonly RecoveryCase[] = [
  { name: "undefined", engine: recorded, current: replacement, retire: true, reconnect: true },
  { name: "empty", engine: recorded, current: replacement, fileSync: [], retire: true, reconnect: true },
  {
    name: "saved",
    engine: recorded,
    current: replacement,
    fileSync: [syncPlan],
    retire: false,
    reconnect: true,
  },
  {
    name: "legacy",
    engine: legacy,
    current: recorded,
    fileSync: [syncPlan],
    retire: false,
    reconnect: false,
  },
  {
    name: "unbound",
    engine: undefined,
    current: recorded,
    fileSync: [syncPlan],
    retire: false,
    reconnect: false,
  },
];

test.each(cases)("placement recovery advice for a user app with $name file-sync state", (entry) => {
  const mismatch = enginePlacementMismatch({
    provider: { id: "podman", engineIdentity: entry.current, requiresStorageMarker: true },
    kind: "user",
    records: [
      {
        ...record("podman", "/apps/one", entry.engine),
        ...(entry.fileSync === undefined ? {} : { fileSync: entry.fileSync }),
      },
    ],
  });

  expect(mismatch?._tag).toBe("AppPlacementError");
  if (entry.retire) expect(mismatch?.remediation).toContain(retireCommand);
  else expect(mismatch?.remediation).not.toContain("lando destroy");
  if (entry.reconnect) expect(mismatch?.remediation).toContain("DOCKER_HOST");
  else expect(mismatch?.remediation).not.toContain("DOCKER_HOST");
});
