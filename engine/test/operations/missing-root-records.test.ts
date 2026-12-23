import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  ProviderId,
  type ResourceOwnershipMember,
  appIdentityKey,
} from "@lando/sdk/schema";
import { PathsService, RuntimeProviderRegistry, StateStore } from "@lando/sdk/services";
import { makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import * as DiskStateStore from "@lando/state-store/service";
import { Effect, Layer } from "effect";
import { scanMissingAppRoots } from "../../src/operations/missing-app-roots.ts";
import { recordAppDataIdentity } from "../../src/planner/data-identity.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";

const providerId = ProviderId.make("lando");
const hostLayer = Layer.merge(BunFileSystem.layer, PrivateFileAccessService.layer);

const fixture = async () => {
  const base = await mkdtemp(join(tmpdir(), "lando-missing-records-"));
  const paths = makeLandoPaths({ userDataRoot: join(base, "data"), env: {} });
  const missingRoot = AbsolutePath.make(join(base, "gone-app"));
  const liveRoot = AbsolutePath.make(join(base, "live-app"));
  await mkdir(liveRoot, { recursive: true });
  const ownership: Array<{
    appRoot: AbsolutePath;
    ownerKey: string;
    providerId: ProviderId;
    appIds: AppId[];
    members: ResourceOwnershipMember[];
  }> = [];
  const registry = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([providerId]),
    observeRuntime: Effect.succeed([
      {
        providerId,
        runtimeObservation: { state: "running" as const },
        appliedPlans: [],
        services: [],
        volumes: [],
      },
    ]),
    listResourceOwnership: () => Effect.succeed(ownership),
  });
  const layer = Layer.mergeAll(
    hostLayer,
    Layer.succeed(PathsService, paths),
    Layer.succeed(RuntimeProviderRegistry, registry),
    DiskStateStore.layerAt(paths.roots),
  );
  const scan = () => Effect.runPromise(scanMissingAppRoots().pipe(Effect.provide(layer)));
  const writeWorker = async (
    root: AbsolutePath,
    appId: string,
    kind: "host-proxy" | "ssh" = "host-proxy",
    record: Record<string, unknown> = {},
  ) => {
    const dir =
      kind === "host-proxy" ? paths.hostProxyRunDir(appId, root) : paths.agentRelayRunDir("ssh", appId, root);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const path = join(dir, "worker.json");
    await writeFile(
      path,
      JSON.stringify({
        appId,
        appRoot: root,
        ...(kind === "host-proxy"
          ? {
              providerId: "lando",
              protocolVersion: 4,
              transport: "unix-socket",
              pid: 2_147_483_647,
              controlToken: "test-control",
              shimPath: "test-shim",
              startedAt: "2026-01-01T00:00:00Z",
              sessionId: "test-session",
              token: "test-token",
              configDigest: "test-digest",
            }
          : {
              kind,
              protocolVersion: 2,
              sessionId: "test-session",
              configDigest: "test-digest",
              pid: 2_147_483_647,
              controlToken: "test-control",
              controlPort: 43210,
              socketName: "relay.sock",
              mount: { _tag: "bind-directory", directory: dir },
            }),
        ...record,
      }),
      { mode: 0o600 },
    );
    await chmod(path, 0o600);
    return dir;
  };
  const writeIdentity = (root: AbsolutePath, name: string) =>
    Effect.runPromise(
      recordAppDataIdentity({ appRoot: root, ownerKey: appIdentityKey("owner", root) }, name).pipe(
        Effect.provide(layer),
      ),
    );
  return {
    base,
    paths,
    missingRoot,
    liveRoot,
    ownership,
    layer,
    scan,
    writeWorker,
    writeIdentity,
    async [Symbol.asyncDispose]() {
      await rm(base, { recursive: true, force: true });
    },
  };
};

test("ownership hints alone make a missing root a candidate; a live root is untouched", async () => {
  await using f = await fixture();
  f.ownership.push(
    {
      appRoot: f.missingRoot,
      ownerKey: appIdentityKey("owner", f.missingRoot),
      providerId,
      appIds: [AppId.make("gone")],
      members: [{ kind: "volume", nativeName: "gone-data", appId: AppId.make("gone") }],
    },
    {
      appRoot: f.liveRoot,
      ownerKey: appIdentityKey("owner", f.liveRoot),
      providerId,
      appIds: [AppId.make("live")],
      members: [{ kind: "volume", nativeName: "live-data", appId: AppId.make("live") }],
    },
  );
  const inventory = await f.scan();
  expect(inventory.candidates).toMatchObject([
    {
      root: f.missingRoot,
      apps: ["gone"],
      providers: ["lando"],
      appliedState: false,
      runtimeObserved: true,
      ownershipMembers: ["volume:gone-data"],
    },
  ]);
});

test("a shared cache an app used is not something its deleted folder left behind", async () => {
  await using f = await fixture();
  const sharedCache = {
    kind: "volume",
    nativeName: "lando-cache-node-packages",
    appId: AppId.make("gone"),
    volumeClass: "cache",
    volumeScope: "global",
  } as const;
  const record = {
    appRoot: f.missingRoot,
    ownerKey: appIdentityKey("owner", f.missingRoot),
    providerId,
    appIds: [AppId.make("gone")],
  };
  f.ownership.push({ ...record, members: [sharedCache] });
  expect((await f.scan()).candidates).toEqual([]);
  f.ownership.splice(0, 1, {
    ...record,
    members: [sharedCache, { kind: "volume", nativeName: "gone-data", appId: AppId.make("gone") }],
  });
  expect((await f.scan()).candidates).toMatchObject([
    { root: f.missingRoot, ownershipMembers: ["volume:gone-data"] },
  ]);
});

test("worker state alone makes a missing root a candidate; a live root is untouched", async () => {
  await using f = await fixture();
  await f.writeWorker(f.missingRoot, "gone");
  await f.writeWorker(f.liveRoot, "live", "ssh");
  const inventory = await f.scan();
  expect(inventory.candidates).toMatchObject([
    { root: f.missingRoot, apps: ["gone"], providers: ["lando"], workerState: true },
  ]);
  expect(inventory.unreadableRecords).toEqual([]);
});

test("agent worker state alone makes a missing root a candidate without a provider", async () => {
  await using f = await fixture();
  await f.writeWorker(f.missingRoot, "gone", "ssh");
  const inventory = await f.scan();
  expect(inventory.candidates).toMatchObject([
    { root: f.missingRoot, apps: ["gone"], providers: [], workerState: true, runtimeObserved: true },
  ]);
});

test("a data-identity record alone makes a missing root a candidate; a live root is untouched", async () => {
  await using f = await fixture();
  await f.writeIdentity(f.missingRoot, "gone");
  await f.writeIdentity(f.liveRoot, "live");
  const inventory = await f.scan();
  expect(inventory.candidates).toMatchObject([
    { root: f.missingRoot, apps: ["gone"], providers: [], dataIdentity: true },
  ]);
  expect(inventory.unattributableRecords).toBe(0);
});

test("claiming a legacy data-identity record backfills its root without renaming it", async () => {
  await using f = await fixture();
  const ownerKey = appIdentityKey("owner", f.missingRoot);
  const directory = join(f.paths.roots.userDataRoot, "app-data-identity");
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, `${ownerKey}.json`),
    JSON.stringify({ version: 1, data: { name: "first-name" } }),
  );
  const before = await f.scan();
  expect(before.candidates).toEqual([]);
  expect(before.unattributableRecords).toBe(1);
  await f.writeIdentity(f.missingRoot, "renamed");
  const after = await f.scan();
  expect(after.unattributableRecords).toBe(0);
  expect(after.candidates).toMatchObject([{ root: f.missingRoot, apps: ["first-name"], dataIdentity: true }]);
});

test("unreadable and misplaced worker records are reported and claim no root", async () => {
  await using f = await fixture();
  const dir = await f.writeWorker(f.missingRoot, "gone");
  await writeFile(join(dir, "worker.json"), "{broken", { mode: 0o600 });
  await chmod(join(dir, "worker.json"), 0o600);
  await f.writeWorker(f.liveRoot, "live", "host-proxy", { appRoot: f.missingRoot });
  const inventory = await f.scan();
  expect(inventory.candidates).toEqual([]);
  expect(inventory.unreadableRecords).toHaveLength(2);
  expect(inventory.unreadableRecords?.map((record) => record.kind)).toEqual(["worker-state", "worker-state"]);
});

test("an unreadable ownership inventory fails its provider scan closed", async () => {
  await using f = await fixture();
  const registry = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([providerId]),
    observeRuntime: Effect.succeed([
      {
        providerId,
        runtimeObservation: { state: "running" as const },
        appliedPlans: [],
        services: [],
        volumes: [],
      },
    ]),
    listResourceOwnership: () =>
      Effect.fail(
        new ProviderUnavailableError({
          providerId,
          operation: "resource-ownership",
          message: "Resource ownership inventory could not be read.",
          remediation: "Repair the provider plugin state.",
        }),
      ),
  });
  const inventory = await Effect.runPromise(
    scanMissingAppRoots().pipe(
      Effect.provide(
        Layer.mergeAll(
          hostLayer,
          Layer.succeed(PathsService, f.paths),
          Layer.succeed(RuntimeProviderRegistry, registry),
          DiskStateStore.layerAt(f.paths.roots),
        ),
      ),
    ),
  );
  expect(inventory.candidates).toEqual([]);
  expect(inventory.scans).toMatchObject([
    { providerId, complete: false, errorTag: "ProviderUnavailableError", recordedState: true },
  ]);
});

test("a corrupt data-identity record is reported and claims no root", async () => {
  await using f = await fixture();
  const directory = join(f.paths.roots.userDataRoot, "app-data-identity");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, `${"a".repeat(64)}.json`), "{broken");
  const inventory = await f.scan();
  expect(inventory.candidates).toEqual([]);
  expect(inventory.unreadableRecords).toMatchObject([{ kind: "data-identity" }]);
  expect(
    await Effect.runPromise(Effect.serviceOption(StateStore).pipe(Effect.provide(f.layer))),
  ).toBeDefined();
});
