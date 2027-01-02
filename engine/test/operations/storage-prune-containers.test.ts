import { expect, test } from "bun:test";
import { AbsolutePath, LANDO_DATA_ROOT_LABEL, planAppIdentity } from "@lando/sdk/schema";
import { Effect } from "effect";
import { listAppStorage } from "../../src/operations/storage-list.ts";
import { previewStoragePrune, pruneAppStorage } from "../../src/operations/storage-prune.ts";
import { podmanStorage } from "../support/podman-storage.ts";
import { byTag, web } from "./start-progress-topology-support.ts";
import {
  db,
  desired,
  fixture,
  queue,
  queueStore,
  resetProvider,
  volumeMount,
  webStore,
} from "./storage-reset-app-support.ts";

const wanted = {
  ...desired,
  services: { [web.name]: web },
  stores: desired.stores.filter((store) => store.name === webStore),
};

test("approval binds the set of service and native ID pairs, not their array order", async () => {
  const provider = resetProvider();
  const prior = {
    ...desired,
    stores: desired.stores.filter((s) => s.name === queueStore),
    services: Object.fromEntries(
      [db, queue].map((name) => [name, { ...web, name, mounts: [volumeMount(queueStore, "/data")] }]),
    ),
  };
  let swapIds = false;
  let reverse = false;
  const f = fixture({
    provider,
    prior,
    wanted,
    harness: {
      listVolumes: provider.listVolumes,
      providerOverrides: {
        list: (query) =>
          provider.list(query).pipe(
            Effect.map((rows) => {
              const ordered = reverse ? [...rows].reverse() : rows;
              return ordered.map((row) => {
                const peer = ordered.find((other) => other.service !== row.service);
                return swapIds && peer?.containerId ? { ...row, containerId: peer.containerId } : row;
              });
            }),
          ),
      },
    },
  });
  await f.seed();
  const { unused } = await Effect.runPromise(listAppStorage(f.target).pipe(Effect.provide(f.layer)));
  const row = unused.observed ? unused.volumes[0] : undefined;
  if (!row?.approval || row.usage.kind !== "removed-service") throw new TypeError("Missing shared volume");
  const [a, b] = row.usage.containers;
  if (!a || !b) throw new TypeError("Missing shared volume holders");
  const prune = pruneAppStorage({ approved: [row.approval] }, f.target).pipe(Effect.provide(f.layer));
  swapIds = true;
  const swapped = await Effect.runPromise(prune);
  expect(swapped).toMatchObject({
    containersRemoved: [],
    removed: [],
    skipped: [{ reason: "not-approved" }],
  });
  swapIds = false;
  reverse = true;
  const approved = await Effect.runPromise(prune);
  expect(approved.containersRemoved).toHaveLength(2);
  expect(approved.containersRemoved).toEqual(expect.arrayContaining([a, b]));
  expect(approved.removed.map((v) => v.store)).toEqual([queueStore]);
});

test.each(["preview", "locked recheck"] as const)(
  "a replacement container after %s is never approved by its service name",
  async (stage) => {
    const provider = resetProvider();
    const prior = {
      ...desired,
      stores: desired.stores.filter((store) => store.name === queueStore),
      services: { [queue]: { ...web, name: queue, mounts: [volumeMount(queueStore, "/data")] } },
    };
    const replace = Effect.gen(function* () {
      const original = yield* provider.inspect({ app: prior.id, service: queue });
      yield* provider.bringDownObserved(original, "remove");
      yield* Effect.scoped(provider.apply(prior, { reconcile: false })).pipe(Effect.orDie);
    });
    const f = fixture({
      provider,
      prior,
      wanted,
      harness: {
        listVolumes: provider.listVolumes,
        providerOverrides: {
          volumeHolders: (ref, opts) =>
            opts?.reclaimStaleHelpers && stage === "locked recheck"
              ? replace.pipe(Effect.andThen(provider.volumeHolders(ref)))
              : provider.volumeHolders(ref),
        },
      },
    });
    await f.seed();
    const original = await f.inspect(queue);
    if (!original.containerId) throw new TypeError("Missing seeded queue container");
    const before = await f.generation(queueStore);
    const preview = await Effect.runPromise(previewStoragePrune(f.target).pipe(Effect.provide(f.layer)));
    const approved = preview.volumes.flatMap(({ approval }) => (approval ? [approval] : []));
    expect(preview.volumes).toMatchObject([
      {
        approval: expect.any(String),
        usage: {
          containers: [{ container: original.containerId, service: queue }],
        },
      },
    ]);
    if (stage === "preview") await Effect.runPromise(replace);
    const result = await Effect.runPromise(
      pruneAppStorage({ approved }, f.target).pipe(Effect.provide(f.layer)),
    );
    expect(result).toMatchObject({
      containersRemoved: [],
      removed: [],
      skipped: [{ store: queueStore, reason: "not-approved" }],
    });
    expect((await f.inspect(queue)).containerId).not.toBe(original.containerId);
    expect(await f.generation(queueStore)).toBe(before);
    expect(byTag(f.events, "pre-service-stop")).toEqual([]);
  },
);

test("a stopped removed service is taken down once across its two approved volumes", async () => {
  const provider = resetProvider();
  const extra = { name: "queue-home", scope: "service", kind: "data" } as const;
  const prior = {
    ...desired,
    stores: [...desired.stores, extra],
    services: {
      ...desired.services,
      [queue]: {
        ...web,
        name: queue,
        mounts: [volumeMount(queueStore, "/data"), volumeMount(extra.name, "/home")],
      },
    },
  };
  const f = fixture({
    provider,
    prior,
    wanted: { ...wanted, stores: desired.stores.filter((s) => s.name !== queueStore) },
    harness: { listVolumes: provider.listVolumes },
  });
  await f.seed();
  const holder = await f.inspect(queue);
  if (!holder.containerId) throw new TypeError("Missing seeded queue container");
  await Effect.runPromise(provider.bringDownObserved(holder, "stop"));
  const result = await Effect.runPromise(pruneAppStorage(undefined, f.target).pipe(Effect.provide(f.layer)));
  expect(result.containersRemoved).toEqual([{ container: holder.containerId, service: queue }]);
  expect(result.removed.map((v) => v.store).sort()).toEqual([queueStore, extra.name]);
  expect(byTag(f.events, "pre-service-stop").map((e) => e.serviceName)).toEqual([queue]);
  expect(byTag(f.events, "post-service-stop").map((e) => e.serviceName)).toEqual([queue]);
});

test("a kept volume reports only the holder left after pruning another volume", async () => {
  const provider = resetProvider();
  const shared = { name: "shared-data", scope: "app", kind: "data" } as const;
  const prior = {
    ...desired,
    stores: [...desired.stores, shared],
    services: {
      ...desired.services,
      [queue]: {
        ...web,
        name: queue,
        mounts: [volumeMount(queueStore, "/queue"), volumeMount(shared.name, "/shared")],
      },
    },
  };
  const f = fixture({
    provider,
    prior,
    wanted: { ...wanted, stores: desired.stores.filter((s) => s.name !== queueStore) },
    harness: {
      listVolumes: provider.listVolumes,
      providerOverrides: {
        volumeHolders: (ref) =>
          provider
            .volumeHolders(ref)
            .pipe(
              Effect.map((holders) =>
                ref.store === shared.name
                  ? [
                      ...holders.map((h) => ({ ...h, name: "old-queue-name" })),
                      { id: "outside-id", name: "outside" },
                    ]
                  : holders,
              ),
            ),
      },
    },
  });
  await f.seed();
  const holder = await f.inspect(queue);
  if (!holder.containerId) throw new TypeError("Missing shared volume holder");
  const result = await Effect.runPromise(pruneAppStorage(undefined, f.target).pipe(Effect.provide(f.layer)));
  expect(result.containersRemoved).toEqual([{ container: holder.containerId, service: queue }]);
  expect(result.removed.map(({ store }) => store)).toEqual([queueStore]);
  expect(result.skipped).toMatchObject([
    { store: shared.name, reason: "held", heldBy: "other", holders: ["outside"] },
  ]);
});

test.each([
  { engine: "docker", matchingId: true, allowed: true },
  { engine: "docker", matchingId: false, allowed: false },
  { engine: "recorded podman", matchingId: true, allowed: true },
  { engine: "replacement podman", matchingId: true, allowed: false },
])(
  "unlabelled holder needs its container adoption receipt on $engine (matching ID: $matchingId)",
  async ({ engine, matchingId, allowed }) => {
    const provider = resetProvider();
    const identity = { ...planAppIdentity(desired), dataRoot: AbsolutePath.make("/lando/data") };
    const endpoint = "unix:///podman.sock";
    const original = podmanStorage(endpoint).identity;
    const current = podmanStorage(endpoint, engine === "replacement podman").identity;
    const prior = { ...desired, identity, ...(engine === "docker" ? {} : { engineIdentity: current }) };
    let adoptedId = "";
    const f = fixture({
      provider,
      prior,
      wanted: { ...wanted, identity, stores: desired.stores.filter((s) => s.name !== queueStore) },
      harness: {
        listVolumes: provider.listVolumes,
        resourceOwnership: () =>
          Effect.succeed({
            appRoot: prior.root,
            ownerKey: identity.ownerKey,
            providerId: prior.provider,
            appIds: [prior.id],
            members: [
              {
                kind: "container",
                appId: prior.id,
                service: queue,
                nativeName: "legacy-queue",
                nativeId: matchingId ? adoptedId : "replaced-id",
                dataRoot: identity.dataRoot,
                ...(engine === "docker" ? {} : { engineFingerprint: original.fingerprint }),
              },
            ],
          }),
        providerOverrides: {
          ...(engine === "docker"
            ? {}
            : { engineIdentity: original, readEngineIdentity: Effect.succeed(current) }),
          list: (query) =>
            provider.list(query).pipe(
              Effect.map((rows) =>
                rows.map((row) => {
                  if (row.service !== queue) return row;
                  const { [LANDO_DATA_ROOT_LABEL]: _dataRoot, ...labels } = row.labels ?? {};
                  return { ...row, nativeName: "legacy-queue", labels };
                }),
              ),
            ),
        },
      },
    });
    await f.seed();
    const holder = await f.inspect(queue);
    if (!holder.containerId) throw new TypeError("Missing seeded queue container");
    adoptedId = holder.containerId;
    const result = await Effect.runPromise(
      pruneAppStorage(undefined, f.target).pipe(Effect.provide(f.layer)),
    );
    expect(result.containersRemoved).toEqual(allowed ? [{ service: queue, container: adoptedId }] : []);
    expect(result.removed.map((v) => v.store)).toEqual(allowed ? [queueStore] : []);
    if (!allowed)
      expect(result.skipped).toMatchObject([{ store: queueStore, reason: "held", heldBy: "other" }]);
  },
);
