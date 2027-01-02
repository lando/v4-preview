import { afterEach, describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { AbsolutePath, type AppPlan, PortablePath, ProviderId } from "@lando/sdk/schema";
import type { ServiceRuntimeInfo } from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import { appLockTarget, withAppMutationLock } from "../../src/operations/app-mutation-lock.ts";
import { startApp } from "../../src/operations/start.ts";
import { previewAppStorageReset, resetAppStorage } from "../../src/operations/storage-reset-app.ts";
import * as BuildOrchestrator from "../../src/services/build-orchestrator.ts";
import { byTag, web } from "./start-progress-topology-support.ts";
import {
  container,
  database,
  db,
  dbStore,
  desired,
  fixture,
  queue,
  resetDb,
  resetProvider,
  target,
  volume,
  volumeMount,
} from "./storage-reset-app-support.ts";

test("ordinary selected start recreates a removed holder still listed in the applied plan", async () => {
  const { provider, layer, seed, inspect, appliedWithReconcile } = fixture();
  await seed();
  const before = await inspect(db);
  const receipt = await Effect.runPromise(provider.bringDownObserved(before, "remove"));
  expect(receipt.action).toBe("removed");
  expect(await Effect.runPromise(Effect.flip(provider.inspect(container(db))))).toMatchObject({
    _tag: "ServiceNotFoundError",
  });

  await Effect.runPromise(startApp({ services: [db] }, target).pipe(Effect.provide(layer)));

  const after = await inspect(db);
  expect(after.status).toBe("running");
  expect(after.containerId).toBeString();
  expect(after.containerId).not.toBe(before.containerId);
  expect(appliedWithReconcile).toEqual([false]);
  expect(await Effect.runPromise(provider.volumeHolders(volume(dbStore)))).toEqual([
    expect.objectContaining({ id: after.containerId }),
  ]);
});

test("reset replaces only the selected data volume and reports the old deletion and fresh creation", async () => {
  const app = fixture();
  await app.seed();
  const [dbBefore, webBefore, queueBefore] = await app.generations();
  expect([dbBefore, webBefore, queueBefore]).toEqual([
    expect.any(String),
    expect.any(String),
    expect.any(String),
  ]);

  const result = await app.reset();

  const [dbAfter, webAfter, queueAfter] = await app.generations();
  expect(byTag(app.events, "pre-service-stop").map(({ serviceName }) => serviceName)).toEqual([db]);
  expect(byTag(app.events, "post-service-stop").map(({ serviceName }) => serviceName)).toEqual([db]);
  expect(byTag(app.events, "message.info").filter(({ body }) => body.startsWith("Deleting "))).toEqual([
    expect.objectContaining({
      body: expect.stringContaining(`db storage at /var/lib/mysql (volume ${dbStore})`),
    }),
  ]);
  expect(dbAfter).toBeString();
  expect(dbAfter).not.toBe(dbBefore);
  expect([webAfter, queueAfter]).toEqual([webBefore, queueBefore]);
  expect(result.storage).toEqual({
    reset: [
      {
        store: dbStore,
        scope: "service",
        role: "data",
        mounts: [{ service: db, target: "/var/lib/mysql" }],
        previous: "removed",
        fresh: "created",
      },
    ],
    kept: [],
  });
});

test("reset recreates the holder without stopping a running prerequisite or outside service", async () => {
  const app = fixture();
  await app.seed();
  const [holder, prerequisite, outside] = await Promise.all([
    app.inspect(db),
    app.inspect(queue),
    app.inspect(web.name),
  ]);

  await app.reset();

  const recreated = await app.inspect(db);
  expect(recreated.status).toBe("running");
  expect(recreated.containerId).toBeString();
  expect(recreated.containerId).not.toBe(holder.containerId);
  expect(await app.inspect(queue)).toMatchObject({
    status: "running",
    containerId: prerequisite.containerId,
  });
  expect(await app.inspect(web.name)).toMatchObject({ status: "running", containerId: outside.containerId });
  expect(byTag(app.events, "pre-service-stop").map(({ serviceName }) => serviceName)).toEqual([db]);
  expect(app.appliedWithReconcile).toEqual([false]);
});

test("reset uses the normal build policy and publishes start, not rebuild, events", async () => {
  const artifactRefresh: (boolean | undefined)[] = [];
  const appForce: (boolean | undefined)[] = [];
  const app = fixture({
    harness: {
      onBuild: (_, options) => artifactRefresh.push(options?.refresh),
      onBuildApp: (_, options) => appForce.push(options?.force),
    },
  });
  await app.seed();

  await app.reset();

  expect(artifactRefresh).toEqual([undefined]);
  expect(appForce).toEqual([undefined]);
  expect(byTag(app.events, "pre-start")).toHaveLength(1);
  expect(byTag(app.events, "post-start")).toHaveLength(1);
  expect(byTag(app.events, "pre-rebuild")).toEqual([]);
  expect(byTag(app.events, "post-rebuild")).toEqual([]);
});

test("with a locally available source image, a reset holder is recreated on the same image identity", async () => {
  const provider = resetProvider();
  const localDigest = `sha256:${"1".repeat(64)}`;
  const refreshedDigest = `sha256:${"2".repeat(64)}`;
  const images = new Map<string, string>();
  const inspect = (name: typeof db) =>
    provider.inspect(container(name)).pipe(
      Effect.map((row): ServiceRuntimeInfo => {
        const imageIdentity = row.containerId === undefined ? undefined : images.get(row.containerId);
        return imageIdentity === undefined ? row : { ...row, imageIdentity };
      }),
    );
  const app = fixture({
    provider,
    harness: {
      providerOverrides: {
        capabilities: { ...provider.capabilities, artifactPull: true },
        pullArtifact: ({ ref, policy }) =>
          Effect.succeed({
            ref,
            providerId: desired.provider,
            digest: policy === "always" ? refreshedDigest : localDigest,
          }),
      },
      apply: (plan, options) =>
        provider.apply(plan, options).pipe(
          Effect.tap(() =>
            Effect.gen(function* () {
              const image = plan.services[db]?.artifact;
              if (image?.kind !== "ref" || image.digest === undefined) return;
              const { containerId } = yield* provider.inspect(container(db));
              if (containerId !== undefined) images.set(containerId, image.digest);
            }),
          ),
        ),
    },
  });
  const layer = BuildOrchestrator.layer.pipe(Layer.provideMerge(app.layer));
  await Effect.runPromise(startApp({ services: [db] }, app.target).pipe(Effect.provide(layer)));
  const before = await Effect.runPromise(inspect(db));
  expect(before.imageIdentity).toBe(localDigest);

  await Effect.runPromise(resetAppStorage(resetDb, app.target).pipe(Effect.provide(layer)));

  const after = await Effect.runPromise(inspect(db));
  expect(after.status).toBe("running");
  expect(after.containerId).not.toBe(before.containerId);
  expect(after.imageIdentity).toBe(before.imageIdentity);
});

test("reset starts a never-started app without trying to delete absent storage", async () => {
  const app = fixture({ prior: null });
  const result = await app.reset();

  expect(result.storage.reset).toEqual([
    expect.objectContaining({ store: dbStore, previous: "absent", fresh: "created" }),
  ]);
  expect(await app.inspect(db)).toMatchObject({ status: "running" });
  expect(await app.inspect(queue)).toMatchObject({ status: "running" });
  expect(byTag(app.events, "pre-service-stop")).toEqual([]);
});

test("reset refuses an approval when the selected stores changed after preview", async () => {
  const changed: AppPlan = makeAppPlanFixture({
    ...desired,
    services: {
      ...desired.services,
      [db]: makeServicePlanFixture({
        ...database,
        mounts: [...database.mounts, volumeMount("extra-data", "/extra")],
      }),
    },
    stores: [...desired.stores, { name: "extra-data", scope: "service", kind: "data" }],
    primaryService: desired.primaryService,
  });
  const earlier = await fixture().preview();
  const app = fixture({ wanted: changed, prior: desired });
  await app.seed();
  const before = await app.generations();
  const containers = await Promise.all([db, queue, web.name].map(app.inspect));

  const error = await app.refuse({
    ...resetDb,
    approved: { stores: earlier.reset.map(({ store }) => store.name), holders: earlier.holders },
  });

  expect(error).toMatchObject({ _tag: "ServiceStorageResetError", reason: "selection-changed" });
  expect(await app.generations()).toEqual(before);
  expect(await Promise.all([db, queue, web.name].map(app.inspect))).toEqual(containers);
  expect(byTag(app.events, "pre-service-stop")).toEqual([]);
});

test.each(["replaced", "created"] as const)(
  "a confirmation refuses a volume %s while its prompt was open and keeps the new volume",
  async (change) => {
    const app = fixture();
    await app.seed();
    const recreateDb = Effect.gen(function* () {
      const holder = yield* app.provider.inspect(container(db));
      yield* app.provider.bringDownObserved(holder, "remove");
      const located = yield* app.provider.locateVolume(volume(dbStore));
      if (located.identity === undefined) throw new TypeError("expected the seeded volume");
      yield* app.provider.removeVolume(volume(dbStore), located.identity.generation);
    });
    if (change === "created") await Effect.runPromise(recreateDb);
    const preview = await app.preview();
    // While the prompt is open, another start replaces or creates the volume and its holder.
    if (change === "replaced") await Effect.runPromise(recreateDb);
    await Effect.runPromise(Effect.scoped(app.provider.apply(desired, { reconcile: false })));
    const replacement = await app.generation(dbStore);
    const holder = await app.inspect(db);

    const error = await Effect.runPromise(
      Effect.flip(
        resetAppStorage(resetDb, app.target, undefined, { reviewed: preview }).pipe(
          Effect.provide(app.layer),
        ),
      ),
    );

    expect(preview.volumes).toMatchObject([
      { store: dbStore, previous: { kind: change === "created" ? "absent" : "present" } },
    ]);
    expect(error).toMatchObject({ _tag: "ServiceStorageResetError", reason: "selection-changed" });
    expect(await app.generation(dbStore)).toBe(replacement);
    expect(await app.inspect(db)).toEqual(holder);
    expect(holder.status).toBe("running");
    expect(byTag(app.events, "pre-service-stop")).toEqual([]);
  },
);

test("a confirmation whose volumes are unchanged under the lock resets them", async () => {
  const app = fixture();
  await app.seed();
  const before = await app.generation(dbStore);
  const preview = await app.preview();

  const result = await Effect.runPromise(
    resetAppStorage(resetDb, app.target, undefined, { reviewed: preview }).pipe(Effect.provide(app.layer)),
  );

  expect(result.storage.reset).toMatchObject([{ store: dbStore, previous: "removed", fresh: "created" }]);
  expect(await app.generation(dbStore)).not.toBe(before);
});

test("a reviewed reset cannot delete the same volume generation on a different Docker engine", async () => {
  const provider = resetProvider();
  const source = { endpoint: "/engine.sock", fingerprint: "original" };
  let engineIdentity = source;
  const app = fixture({
    provider,
    harness: {
      selectProvider: () =>
        Effect.sync(() => ({
          ...provider,
          id: String(desired.provider),
          engineIdentity,
        })),
    },
  });
  await app.seed();
  const before = await app.generation(dbStore);
  const reviewed = await app.preview();
  engineIdentity = { ...source, fingerprint: "replacement" };

  const result = await Effect.runPromise(
    Effect.result(
      resetAppStorage(resetDb, app.target, undefined, { reviewed }).pipe(Effect.provide(app.layer)),
    ),
  );

  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ServiceStorageResetError", reason: "selection-changed" },
  });
  expect(await app.generation(dbStore)).toBe(before);
});

test("a preview that cannot establish a volume's presence refuses instead of treating it as absent", async () => {
  const provider = resetProvider();
  const app = fixture({
    provider,
    harness: {
      locateVolume: (ref, options) =>
        options?.metadataOnly === true
          ? Effect.succeed({ coordinationKey: `test:${ref.store}`, nativeName: ref.store })
          : provider.locateVolume(ref),
    },
  });
  await app.seed();

  const error = await Effect.runPromise(
    Effect.flip(previewAppStorageReset(resetDb, app.target).pipe(Effect.provide(app.layer))),
  );

  expect(error).toMatchObject({ _tag: "ProviderUnavailableError", operation: "locateVolume" });
});

test.each([false, true])(
  "a preview prepares a stopped runtime like the start it previews (preparation fails=%s)",
  async (fails) => {
    const provider = resetProvider();
    let ready = false;
    let preparations = 0;
    const app = fixture({
      provider,
      harness: {
        locateVolume: (ref, options) =>
          ready
            ? provider.locateVolume(ref, options)
            : Effect.succeed({ coordinationKey: `test:${ref.store}`, nativeName: ref.store }),
        providerOverrides: {
          ensureReady: Effect.suspend(() => {
            preparations += 1;
            if (fails)
              return Effect.fail(
                new ProviderUnavailableError({
                  providerId: ProviderId.make("lando"),
                  operation: "ensureReady",
                  message: "The runtime could not start.",
                  remediation: "Run `lando setup` to repair the runtime.",
                }),
              );
            ready = true;
            return Effect.void;
          }),
        },
      },
    });
    await app.seed();
    const before = await app.resources();

    const preview = await Effect.runPromise(
      Effect.result(previewAppStorageReset(resetDb, app.target).pipe(Effect.provide(app.layer))),
    );
    // The lock is free again before any prompt could be shown.
    await Effect.runPromise(
      withAppMutationLock(appLockTarget(app.target.plan), Effect.void).pipe(
        Effect.provide(app.layer),
        Effect.timeout("2 seconds"),
      ),
    );

    expect(preparations).toBe(1);
    expect(await app.resources()).toEqual(before);
    expect(byTag(app.events, "pre-service-stop")).toEqual([]);
    if (fails)
      expect(preview).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "ProviderUnavailableError",
          remediation: "Run `lando setup` to repair the runtime.",
        },
      });
    else
      expect(preview).toMatchObject({
        _tag: "Success",
        success: { volumes: [{ store: dbStore, previous: { kind: "present" } }] },
      });
  },
);

describe("reset of a service with a secret file", () => {
  const source = join(desired.root, "reset-token.txt");
  const wanted: AppPlan = {
    ...desired,
    services: {
      ...desired.services,
      [db]: {
        ...database,
        secretFiles: [
          {
            name: "token",
            target: PortablePath.make("/run/secrets/token"),
            uid: 0,
            gid: 0,
            mode: 0o444,
            source: { kind: "file", path: AbsolutePath.make(source) },
          },
        ],
      },
    },
  };
  afterEach(() => rmSync(source, { force: true }));

  test("keeps the data when the file is missing", async () => {
    const app = fixture({ wanted, prior: desired });
    await app.seed();
    const before = await app.resources();
    expect(await app.refuse()).toMatchObject({ _tag: "SecretNotFoundError", secret: "token" });
    expect(await app.resources()).toEqual(before);
  });

  test("uses a file that the pre-start event wrote", async () => {
    const app = fixture({
      wanted,
      prior: desired,
      harness: {
        onPublish: ({ _tag }) =>
          Effect.sync(() => {
            if (_tag === "pre-start") writeFileSync(source, "token");
          }),
      },
    });
    await app.seed();
    const before = await app.generation(dbStore);
    await app.reset();
    expect(await app.generation(dbStore)).not.toBe(before);
  });
});
