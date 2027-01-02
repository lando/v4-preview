import { describe, expect, test } from "bun:test";
import { appIdentityKey, getJsonSchemaWithDeprecations } from "@lando/sdk/schema";
import { Result, Schema } from "effect";
import { INTERNAL_PERSISTED_STORES } from "../../../scripts/persisted-stores/internal-stores.ts";

const ISO_TIMESTAMP = "2026-06-14T00:00:00.000Z";
const SHA256_HEX = "a".repeat(64);
const UUID = "00000000-0000-0000-0000-000000000000";

const STORE_WIRE_FIXTURES: Readonly<Record<string, unknown>> = {
  "workspace-client": {
    projects: [
      {
        root: "/tmp/shop",
        projectId: "project_shop",
        bindings: [],
        workspaces: [
          {
            scope: { installationId: UUID, projectId: "project_shop" },
            machine: { alias: "local", installationId: UUID },
            info: {
              workspaceId: "ws_1",
              name: "spike",
              project: "project_shop",
              machine: "local",
              state: "stopped",
              generation: 2,
              commit: "a".repeat(40),
              expired: false,
              fresh: false,
            },
            revision: 2,
          },
        ],
        requests: [],
      },
    ],
  },
  "workspace-target": {
    installationId: UUID,
    budget: { cpus: 2, memoryBytes: 2_147_483_648 },
    offers: [],
    workspaces: [],
    requests: [],
    tombstones: [],
  },
  "template-consents": [
    {
      id: SHA256_HEX,
      kind: "files-only-source",
      provenance: "git",
      locator: "https://github.com/lando/v4-preview.git#starters/static-site",
      revision: "1".repeat(40),
      runnableDigest: "b".repeat(64),
      sourceFilesDigest: "c".repeat(64),
      mode: "new",
    },
  ],
  "host-approvals": [{ canonicalRoot: "/tmp/app", scope: "runtime", digest: SHA256_HEX }],
  "browser-trust": {
    additions: [
      {
        directory: "/tmp/home/.zen/custom",
        saltSha256: "b".repeat(64),
        root: "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n",
        addedAt: ISO_TIMESTAMP,
      },
    ],
  },
  "runtime-shutdown": {
    generation: "gen-1",
    bootId: "boot-1",
    state: "stopped",
  },
  "machine-network": {
    createdAt: ISO_TIMESTAMP,
    phase: "applied",
    configReadAt: 1_781_395_200_000,
    digest: SHA256_HEX,
  },
  "sqlite-snapshot-sidecar": {
    owner: { appRoot: "/tmp/app", ownerKey: SHA256_HEX },
    id: "snap-1",
    store: { app: "demo", store: "database" },
    digest: SHA256_HEX,
    sizeBytes: 4096,
    createdAt: ISO_TIMESTAMP,
    metadata: {
      service: "database",
      family: "sqlite",
      path: "data/site.sqlite",
      version: "3.46.0",
      recoveryReason: "manual",
    },
  },
  "app-data-identity": {
    name: "demo",
    appRoot: "/tmp/app",
  },
  "worktree-provision": {
    name: "demo-feature",
    appRoot: "/tmp/demo-feature",
    request: SHA256_HEX,
    source: SHA256_HEX,
    target: SHA256_HEX,
    phase: "seeded",
    proof: { stores: ["database", "files"], digest: SHA256_HEX },
  },
  "credential-convergence-failures": {
    services: ["database"],
  },
  "managed-file-journal": {
    id: "tx-1",
    root: "/tmp/app",
    state: "committing",
    stagingDir: "/tmp/state/managed-files/app-key/staging/tx-1",
    readConditions: [{ path: ".lando.ts", expectedBefore: { present: false } }],
    directoryPolicy: [{ path: "assets", action: "create-if-absent" }],
    entries: [
      {
        path: "assets/config.txt",
        kind: "create",
        before: { present: false },
        after: { present: true, digest: SHA256_HEX, mode: 0o644 },
        stageFile: "0.stage",
      },
    ],
  },
  "update-manifest-state": {},
  "host-change-receipts": [],
  "scratch-registry": [],
  "tunnel-registry": [],
  "artifact-pull-checks": {},
  "accelerated-start": {
    attemptId: "attempt-1",
    appId: "demo",
    appRoot: "/tmp/app",
    providerId: "lando",
    engineId: "mutagen",
    engineIdentity: {
      fingerprint: `podman-storage-v1:${SHA256_HEX}`,
      endpoint: "unix:///run/podman.sock",
    },
    mountPlanDigest: SHA256_HEX,
    phase: "preparing",
    targets: [],
    sessions: [],
  },
  "global-reconciliation": {
    revision: 1,
    contributions: [],
    servicesRemoved: [],
    pending: [],
  },
  "mutagen-session-ledger": {
    sessions: [],
    appDrains: [],
  },
  "volume-initialization": null,
  "volume-publication": {
    state: "publishing",
    coordinationKey: '["endpoint:unix:///run/podman.sock","lando-demo--database--data"]',
    nativeName: "lando-demo--database--data",
    generation: "gen-1",
    ownerRoot: "/tmp/app",
    providerId: "lando",
    transactionId: UUID,
    operation: "restore-archive",
    snapshotId: "snap-1",
    startedAt: ISO_TIMESTAMP,
  },
  "database-migration": ['["endpoint:unix:///run/podman.sock","lando-demo--database--data"]'],
  "windows-sync-helper-receipt": {
    specDigest: SHA256_HEX,
    volumeNonce: "nonce-1",
    helperNonce: "helper-1",
    phase: "claimed",
    volumeCreatedAt: null,
    containerId: null,
  },
  "resource-ownership": {
    appRoot: "/tmp/app",
    ownerKey: SHA256_HEX,
    providerId: "lando",
    appIds: ["demo"],
    groups: [],
  },
  "app-checkpoint": (() => {
    const ownerKey = appIdentityKey("owner", "/tmp/app");
    return {
      id: "00000000-0000-4000-8000-000000000000",
      owner: { appRoot: "/tmp/app", ownerKey },
      dataName: "demo",
      createdAt: ISO_TIMESTAMP,
      recoveryReason: "manual",
      members: [
        {
          service: "database",
          store: "database",
          handle: { id: "snap-1", ownerKey, store: { app: "demo", store: "database" } },
        },
      ],
    };
  })(),
  "apps-gc-recovery": {
    root: "/tmp/app",
    dataRoot: "/tmp/data",
    checkpoints: [],
    snapshots: [
      {
        ownerKey: appIdentityKey("owner", "/tmp/app"),
        id: "snap-1",
        store: { app: "demo", store: "database" },
      },
    ],
  },
  "snapshot-sidecar": {
    owner: { appRoot: "/tmp/app", ownerKey: SHA256_HEX },
    id: "snap-1",
    store: { app: "demo", store: "database" },
    digest: SHA256_HEX,
    sizeBytes: 1024,
    createdAt: ISO_TIMESTAMP,
    metadata: {
      capture: "offline-volume",
      service: "database",
      volumeInstanceId: "vol-1",
      family: "mysql",
      dataVersion: { label: "MySQL", series: "8.0", source: "record" },
      recoveryReason: "upgrade",
    },
  },
  "global-policy": {
    revision: 1,
    plugins: {},
  },
  "include-lockfile": [],
  "windows-published-container-receipt": {
    machineCreated: ISO_TIMESTAMP,
    kernelBootId: "boot-1",
    networkId: SHA256_HEX,
    networkName: "lando_demo",
    subnet: "10.89.0.0/24",
    containerId: SHA256_HEX,
    appId: "demo",
    serviceId: "appserver",
    containerAddress: "10.89.0.2",
    rules: [],
  },
};

describe("persisted StateStore contracts", () => {
  test("every registered durable store declares a positive integer version and valid JSON Schema", () => {
    const ids = new Set<string>();
    for (const store of INTERNAL_PERSISTED_STORES) {
      expect(ids.has(store.id), `duplicate store id ${store.id}`).toBe(false);
      ids.add(store.id);
      expect(Number.isInteger(store.version) && store.version >= 1, store.id).toBe(true);
      const doc = getJsonSchemaWithDeprecations(store.schema, { onExcessProperty: "ignore" });
      expect(doc.$schema, store.id).toBe("https://json-schema.org/draft/2020-12/schema");
    }
  });

  test("every registered durable store has a wire fixture entry", () => {
    const registeredIds = INTERNAL_PERSISTED_STORES.map((store) => store.id).sort();
    expect(Object.keys(STORE_WIRE_FIXTURES).sort()).toEqual(registeredIds);
  });

  test.each(INTERNAL_PERSISTED_STORES.map((store) => [store.id, store] as const))(
    "%s decodes its wire fixture and round-trips through encode -> decode",
    (id, store) => {
      const fixture = STORE_WIRE_FIXTURES[id];
      const codec = Schema.make<Schema.Codec<unknown, unknown>>(store.schema.ast);

      const decoded = Schema.decodeUnknownResult(codec)(fixture, { onExcessProperty: "ignore" });
      expect(
        Result.isSuccess(decoded),
        `${id}: ${Result.isFailure(decoded) ? String(decoded.failure) : ""}`,
      ).toBe(true);
      if (Result.isFailure(decoded)) return;

      const encoded = Schema.encodeResult(codec)(decoded.success);
      expect(Result.isSuccess(encoded), id).toBe(true);
      if (Result.isFailure(encoded)) return;
      expect(encoded.success, id).toEqual(fixture);

      const redecoded = Schema.decodeUnknownResult(codec)(encoded.success, { onExcessProperty: "ignore" });
      expect(Result.isSuccess(redecoded), id).toBe(true);
      if (Result.isFailure(redecoded)) return;
      expect(redecoded.success, id).toEqual(decoded.success);
    },
  );
});
