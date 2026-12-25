import { expect, test } from "bun:test";
import { ROLE_LABEL, VOLUME_INSTANCE_LABEL, VOLUME_OWNER_LABEL } from "@lando/container-runtime/labels";
import { containerOwnershipLabels } from "@lando/container-runtime/native-ownership";
import { AbsolutePath, PortablePath, planAppIdentity } from "@lando/sdk/schema";
import type { ServiceRuntimeInfo } from "@lando/sdk/services";
import { Effect } from "effect";
import { byTag } from "./start-progress-topology-support.ts";
import {
  db,
  dbStore,
  desired,
  fixture,
  queue,
  resetDb,
  resetProvider,
  volume,
} from "./storage-reset-app-support.ts";

test.each(["nativeName", "coordinationKey", "owner label", "identity owner"] as const)(
  "reset re-proves %s after builds, before stopping anything",
  async (property) => {
    const provider = resetProvider();
    let changed = false;
    const app = fixture({
      provider,
      harness: {
        onBuild: () => {
          changed = true;
        },
        locateVolume: (ref) =>
          provider.locateVolume(ref).pipe(
            Effect.map((locator) => {
              if (!changed || ref.store !== dbStore || locator.presence !== "present") return locator;
              switch (property) {
                case "nativeName":
                case "coordinationKey":
                  return { ...locator, [property]: `${locator[property]}-changed` };
                case "owner label":
                  return { ...locator, labels: { ...locator.labels, [VOLUME_OWNER_LABEL]: "/foreign" } };
                case "identity owner":
                  return locator.identity === undefined
                    ? locator
                    : {
                        ...locator,
                        identity: { ...locator.identity, ownerRoot: AbsolutePath.make("/foreign") },
                      };
                default:
                  return property satisfies never;
              }
            }),
          ),
      },
    });
    await app.seed();
    const before = await app.resources();

    const error = await app.refuse();

    if (property === "owner label")
      expect(error).toMatchObject({
        _tag: "ServiceStorageResetError",
        reason: "unproven-volume",
        store: dbStore,
      });
    else expect(error).toMatchObject({ _tag: "VolumeOperationError", operation: "coordinateVolume" });
    expect(await app.resources()).toEqual(before);
    expect(byTag(app.events, "pre-service-stop")).toEqual([]);
  },
);

test.each(["owner label", "identity owner"] as const)(
  "rejects a foreign %s during admission without changing app resources",
  async (field) => {
    const provider = resetProvider();
    const app = fixture({
      provider,
      harness: {
        locateVolume: (ref) =>
          provider.locateVolume(ref).pipe(
            Effect.map((locator) => {
              if (ref.store !== dbStore || locator.presence !== "present") return locator;
              if (field === "owner label")
                return { ...locator, labels: { ...locator.labels, [VOLUME_OWNER_LABEL]: "/foreign" } };
              if (locator.identity === undefined) throw new Error("expected a proven seeded volume");
              return {
                ...locator,
                identity: { ...locator.identity, ownerRoot: AbsolutePath.make("/foreign") },
              };
            }),
          ),
      },
    });
    await app.seed();
    const before = await app.resources();

    const error = await app.refuse();

    expect(error).toMatchObject({
      _tag: "ServiceStorageResetError",
      reason: "unproven-volume",
      store: dbStore,
    });
    expect(await app.resources()).toEqual(before);
    expect(byTag(app.events, "pre-service-stop")).toEqual([]);
  },
);

test("a prerequisite that acquires an old mount during builds blocks before stop", async () => {
  const provider = resetProvider();
  const ref = volume(dbStore);
  const app = fixture({
    provider,
    harness: {
      onBuild: () => {
        const { containerId } = Effect.runSync(provider.inspect({ app: desired.id, service: queue }));
        if (containerId === undefined) throw new Error("expected a running prerequisite");
        Effect.runSync(
          provider.mountForeignVolume(ref, { id: containerId, name: queue }, PortablePath.make("/old-mount")),
        );
      },
    },
  });
  await app.seed();
  const before = await app.resources();
  expect((await Effect.runPromise(provider.volumeHolders(ref))).map(({ id }) => id)).toEqual([
    expect.any(String),
  ]);

  const error = await app.refuse();

  expect(error).toMatchObject({ _tag: "ServiceStorageResetError", reason: "unexpected-holder" });
  expect(await app.resources()).toEqual(before);
  expect(byTag(app.events, "pre-service-stop")).toEqual([]);
});

test.each(["helper inventory", "conflicting ownership"] as const)(
  "reset refuses an unremovable holder without stopping anything: %s",
  async (scenario) => {
    const provider = resetProvider();
    const helper = { id: "helper-id", name: "lando-helper", helper: true } as const;
    const app = fixture({
      provider,
      harness: {
        providerOverrides:
          scenario === "helper inventory"
            ? { volumeHolders: () => Effect.succeed([helper]) }
            : {
                list: (filter) =>
                  provider
                    .list(filter)
                    .pipe(
                      Effect.map((rows) =>
                        rows.map((row) =>
                          row.service === db
                            ? { ...row, labels: { ...row.labels, "dev.lando.owner": "foreign" } }
                            : row,
                        ),
                      ),
                    ),
              },
      },
    });
    await app.seed();
    const before = await app.resources();

    const error = await app.refuse();

    expect(error).toMatchObject({ _tag: "ServiceStorageResetError", reason: "unexpected-holder" });
    if (scenario === "helper inventory") {
      expect(error).toMatchObject({ holders: [helper.name] });
      expect(error.remediation).toContain("`lando doctor`");
      expect(error.remediation).not.toMatch(/remove/iu);
    }
    expect(await app.resources()).toEqual(before);
    expect(byTag(app.events, "pre-service-stop")).toEqual([]);
  },
);

test("revalidation removes newly observed rows of an approved holder but not a role-labelled helper", async () => {
  const provider = resetProvider();
  const oldRow: ServiceRuntimeInfo = {
    app: desired.id,
    appRoot: planAppIdentity(desired).appRoot,
    service: db,
    providerId: desired.provider,
    containerId: "second-db",
    labels: containerOwnershipLabels(desired, db),
    status: "running",
    publications: { status: "unknown" },
  };
  const helper = {
    ...oldRow,
    containerId: "helper",
    labels: { ...oldRow.labels, [ROLE_LABEL]: "data-helper" },
  };
  let built = false;
  const removalIds: (string | undefined)[] = [];
  const app = fixture({
    provider,
    harness: {
      onBuild: () => {
        built = true;
      },
      providerOverrides: {
        list: (filter) =>
          provider
            .list(filter)
            .pipe(
              Effect.map((rows) =>
                filter.app === desired.id ? [...rows, helper, ...(built ? [oldRow] : [])] : rows,
              ),
            ),
        bringDownObserved: (row, mode) =>
          provider.bringDownObserved(row, mode).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                removalIds.push(row.containerId);
              }),
            ),
          ),
      },
    },
  });
  await app.seed();
  const holder = await app.inspect(db);

  await app.reset();

  expect(removalIds.toSorted()).toEqual([holder.containerId, oldRow.containerId].toSorted());
  expect((await app.inspect(db)).containerId).not.toBe(holder.containerId);
});

test("reset reports a volume that vanishes after admission as absent and starts with fresh storage", async () => {
  const provider = resetProvider();
  let oldGeneration: string | undefined;
  const app = fixture({
    provider,
    harness: {
      onBuild: () => {
        if (oldGeneration === undefined) throw new Error("expected a seeded volume");
        const current = Effect.runSync(provider.inspect({ app: desired.id, service: db }));
        Effect.runSync(provider.bringDownObserved(current, "remove"));
        Effect.runSync(provider.removeVolume(volume(dbStore), oldGeneration));
      },
    },
  });
  await app.seed();
  oldGeneration = await app.generation(dbStore);

  const result = await app.reset();

  expect(result.storage.reset).toMatchObject([{ store: dbStore, previous: "absent", fresh: "created" }]);
  expect(await app.generation(dbStore)).toBeString();
  expect(await app.generation(dbStore)).not.toBe(oldGeneration);
  expect(app.appliedWithReconcile).toEqual([false]);
  expect(byTag(app.events, "pre-service-stop")).toEqual([]);
});

test("reset refuses a volume replaced at the same location after admission", async () => {
  const provider = resetProvider();
  let replaced = false;
  const app = fixture({
    provider,
    harness: {
      onBuild: () => {
        replaced = true;
      },
      locateVolume: (ref) =>
        provider.locateVolume(ref).pipe(
          Effect.map((locator) =>
            replaced && ref.store === dbStore && locator.identity !== undefined
              ? {
                  ...locator,
                  labels: { ...locator.labels, [VOLUME_INSTANCE_LABEL]: "replacement" },
                  identity: { ...locator.identity, generation: "replacement" },
                }
              : locator,
          ),
        ),
    },
  });
  await app.seed();
  const before = await app.resources();

  const error = await app.refuse();

  expect(error).toMatchObject({ _tag: "VolumeOperationError", operation: "coordinateVolume" });
  expect(await app.resources()).toEqual(before);
  expect(byTag(app.events, "pre-service-stop")).toEqual([]);
});

test.each([
  { scope: { kind: "bogus" } },
  { scope: { kind: "targets", targets: [] } },
  { scope: { kind: "targets", targets: [42] } },
  { scope: { kind: "service", targets: ["/data"] } },
  { scope: { kind: "targets", targets: ["/data"], extra: true } },
  { scope: { kind: "service" }, approved: { stores: [], holders: [], extra: true } },
  { scope: { kind: "service" }, extra: true },
])("refuses malformed reset input before stopping anything: %j", async (input) => {
  const app = fixture();
  await app.seed();
  const before = await app.resources();
  // These callers bypass the TypeScript API, as a decoded binding or JavaScript caller can.
  const error: unknown = await Reflect.apply(app.refuse, undefined, [{ ...resetDb, ...input }]);
  expect(error).toMatchObject({ _tag: "ServiceStorageResetError", reason: "invalid-request" });
  expect(await app.resources()).toEqual(before);
  expect(byTag(app.events, "pre-service-stop")).toEqual([]);
});
