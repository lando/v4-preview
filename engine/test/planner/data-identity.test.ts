import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { AbsolutePath, LandofileShape, ServiceName, appIdentityKey } from "@lando/sdk/schema";
import { PathsService, StateStore } from "@lando/sdk/services";
import { TestRuntimeProvider, planWithCapabilities } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import * as DiskStateStore from "@lando/state-store/service";
import { Effect, Layer, Schema } from "effect";
import { enumerateRootRecords } from "../../src/operations/missing-root-records.ts";
import { resolveAppIdentity } from "../../src/planner/app-identity.ts";
import {
  appDataIdentityBucketSpec,
  clearAppDataIdentity,
  readAppDataIdentity,
  recordAppDataIdentity,
} from "../../src/planner/data-identity.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import * as AppPlannerLayer from "../../src/services/planner.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";
import { pathsServiceLayer } from "../paths-service.ts";

test("a real v1 identity keeps its name and gains its root on the next claim", async () => {
  const data = await mkdtemp(join(tmpdir(), "lando-data-v1-"));
  try {
    const appRoot = AbsolutePath.make(join(data, "app"));
    const identity = { appRoot, ownerKey: appIdentityKey("owner", appRoot) };
    const paths = makeLandoPaths({ userDataRoot: data });
    await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* StateStore;
        const old = yield* store.open({
          root: "userData",
          namespace: "app-data-identity",
          key: `${identity.ownerKey}.json`,
          schema: Schema.Struct({ name: Schema.String }),
          version: 1,
        });
        yield* old.set({ name: "original" });
        expect(yield* readAppDataIdentity(identity)).toEqual({ name: "original" });
        expect(yield* enumerateRootRecords()).toMatchObject({
          dataIdentities: [],
          unreadable: [],
          unattributable: 1,
        });
        yield* recordAppDataIdentity(identity, "renamed");
        expect(yield* readAppDataIdentity(identity)).toEqual({ name: "original", appRoot });
        expect(yield* Effect.flip(old.get)).toMatchObject({ reason: "newer-version", storedVersion: 2 });
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            DiskStateStore.layerAt(paths.roots),
            BunFileSystem.layer,
            PrivateFileAccessService.layer,
            Layer.succeed(PathsService, paths),
          ),
        ),
      ),
    );
  } finally {
    await rm(data, { recursive: true, force: true });
  }
});

test("record keeps the first name and clear removes the file", async () => {
  const store = makeTestStateStore();
  const root = await mkdtemp(join(tmpdir(), "lando-data-record-"));
  try {
    const identity = await Effect.runPromise(resolveAppIdentity(root));
    await Effect.runPromise(recordAppDataIdentity(identity, "original").pipe(Effect.provide(store.layer)));
    await Effect.runPromise(recordAppDataIdentity(identity, "renamed").pipe(Effect.provide(store.layer)));
    expect(await Effect.runPromise(readAppDataIdentity(identity).pipe(Effect.provide(store.layer)))).toEqual({
      name: "original",
      appRoot: identity.appRoot,
    });

    await Effect.runPromise(clearAppDataIdentity(identity).pipe(Effect.provide(store.layer)));

    expect(store.snapshot().size).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("renaming retains every derived store and database credential while runtime names change", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-data-plan-"));
  const store = makeTestStateStore();
  const layer = AppPlannerLayer.layer.pipe(
    Layer.provide(
      Layer.mergeAll(PluginRegistryLayer.layer, store.layer, BunFileSystem.layer, pathsServiceLayer()),
    ),
  );
  const services = {
    database: { type: "mariadb" },
    web: { type: "node:22", user: "root", storage: ["/extra"] },
  };
  const plan = (name: string, extra = {}) =>
    Effect.runPromise(
      planWithCapabilities(
        literalTestLandofile(
          Schema.decodeUnknownSync(LandofileShape)({ name, services: { ...services, ...extra } }),
          root,
        ),
        TestRuntimeProvider.capabilities,
      ).pipe(Effect.provide(layer)),
    );
  try {
    const before = await plan("original");
    const identity = await Effect.runPromise(resolveAppIdentity(root));
    await Effect.runPromise(recordAppDataIdentity(identity, "original").pipe(Effect.provide(store.layer)));

    const after = await plan("renamed");

    expect(after.stores).toEqual(before.stores);
    expect(after.services[ServiceName.make("database")]?.connection?.creds).toEqual(
      before.services[ServiceName.make("database")]?.connection?.creds,
    );
    expect(after.services[ServiceName.make("database")]?.connection?.creds.database).toBe("original");
    expect(after.slug).toBe("renamed");
    expect(after.identity?.dataName).toBe("original");
    expect(after.services[ServiceName.make("web")]?.environment.LANDO_APP_NAME).toBe("renamed");
    expect(after.services[ServiceName.make("web")]?.environment.LANDO_PROJECT).toBe("renamed");
    expect(JSON.stringify(after.networking)).toContain("web.renamed.internal");
    const added = await plan("renamed", { later: { type: "postgres" } });
    expect(added.services[ServiceName.make("later")]?.connection?.creds.database).toBe("original");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("corrupt user records fail closed while scratch and global planning ignore them", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-data-isolation-"));
  const store = makeTestStateStore();
  const layer = AppPlannerLayer.layer.pipe(
    Layer.provide(
      Layer.mergeAll(PluginRegistryLayer.layer, store.layer, BunFileSystem.layer, pathsServiceLayer()),
    ),
  );
  try {
    const identity = await Effect.runPromise(resolveAppIdentity(root));
    const bucket = await Effect.runPromise(store.service.open(appDataIdentityBucketSpec(identity)));
    await Effect.runPromise(store.writeRaw(bucket.path, "broken"));
    const landofile = literalTestLandofile(
      Schema.decodeUnknownSync(LandofileShape)({ name: "current" }),
      root,
    );
    const plan = (kind: "user" | "scratch" | "global") =>
      Effect.runPromise(
        planWithCapabilities(landofile, TestRuntimeProvider.capabilities, { kind }).pipe(
          Effect.provide(layer),
        ),
      );

    await mkdir(join(makeLandoPaths().scratchDir, "current", "root"), { recursive: true });
    await expect(plan("user")).rejects.toMatchObject({ _tag: "AppDataIdentityError" });
    expect((await plan("scratch")).identity?.dataName).toBe("current");
    expect((await plan("global")).identity?.dataName).toBe("current");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a user app named like a scratch id plans disjoint container, network, and store names", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-scratch-collision-"));
  const store = makeTestStateStore();
  const layer = AppPlannerLayer.layer.pipe(
    Layer.provide(
      Layer.mergeAll(PluginRegistryLayer.layer, store.layer, BunFileSystem.layer, pathsServiceLayer()),
    ),
  );
  const name = "scratch-shop-a1b2c3";
  const landofile = literalTestLandofile(
    Schema.decodeUnknownSync(LandofileShape)({
      name,
      networks: { extra: {} },
      services: {
        database: { type: "mariadb", networks: ["extra"] },
        web: { type: "node:22", user: "root", storage: ["/extra"], networks: ["extra"] },
      },
    }),
    root,
  );
  const plan = (kind: "user" | "scratch") =>
    Effect.runPromise(
      planWithCapabilities(landofile, TestRuntimeProvider.capabilities, { kind }).pipe(Effect.provide(layer)),
    );
  try {
    await mkdir(join(makeLandoPaths().scratchDir, name, "root"), { recursive: true });
    const user = await plan("user");
    const scratch = await plan("scratch");
    // The logical identity is shared; only the physical namespace differs.
    expect(scratch.slug).toBe(user.slug);
    expect(scratch.networking?.perAppBridge?.name).toBe(`lando-s--${name}`);
    expect(user.networking?.perAppBridge?.name).toBe(`lando-${name}`);
    expect(scratch.networking?.authoredNetworks?.[0]?.name).toBe(`lando-s--${name}_extra`);
    // Shared cache stores are global by design; every app-scoped store is disjoint.
    const userStores = new Set(
      user.stores.filter((store) => store.scope !== "global").map((store) => store.name),
    );
    const scratchStores = scratch.stores.filter((store) => store.scope !== "global");
    expect(scratchStores.length).toBeGreaterThan(0);
    expect(scratchStores.filter((store) => userStores.has(store.name))).toEqual([]);
    const scratchMountStores = Object.values(scratch.services).flatMap((service) =>
      service.mounts.flatMap((mount) => (mount.type === "volume" ? [mount.store] : [])),
    );
    const userMountStores = new Set(
      Object.values(user.services).flatMap((service) =>
        service.mounts.flatMap((mount) => (mount.type === "volume" ? [mount.store] : [])),
      ),
    );
    const scratchAppMountStores = scratchMountStores.filter((store) =>
      scratchStores.some((entry) => entry.name === store),
    );
    expect(scratchAppMountStores.length).toBeGreaterThan(0);
    expect(scratchAppMountStores.filter((store) => userMountStores.has(store))).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
