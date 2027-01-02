import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeResourceOwnershipStore } from "@lando/container-runtime/provider-assembly";
import { AbsolutePath, planAppIdentity, planDataId } from "@lando/sdk/schema";
import { makePluginStateStore } from "@lando/state-store/plugin";
import { makeStateStore } from "@lando/state-store/service";
import { Effect } from "effect";
import { previewStoragePrune, pruneAppStorage } from "../../src/operations/storage-prune.ts";
import { podmanStorage } from "../support/podman-storage.ts";
import { desired, fixture, queueStore, resetProvider } from "./storage-reset-app-support.ts";

test.each([
  "same store",
  "replacement store",
  "no marker",
  "cached marker",
  "cached marker with unbound receipt",
  "legacy receipt",
  "unbound receipt",
  "receipt changes",
  "docker daemon receipt",
  "docker unbound receipt",
] as const)(
  "planless storage prune trusts an unlabeled volume receipt only on its store: %s",
  async (scenario) => {
    const directory = await mkdtemp(join(tmpdir(), "lando-prune-adoption-"));
    try {
      const root = AbsolutePath.make(directory);
      const dataRoot = AbsolutePath.make(join(directory, "data"));
      const identity = planAppIdentity({ root });
      const recorded = { ...desired, root, identity };
      const wanted = {
        ...recorded,
        identity: { ...identity, dataRoot },
        stores: recorded.stores.filter(({ name }) => name !== queueStore),
      };
      await writeFile(join(root, ".lando.yml"), `name: ${wanted.name}\nservices: {}\n`);
      const endpoint = "unix:///podman.sock";
      const docker = scenario === "docker daemon receipt" || scenario === "docker unbound receipt";
      const hasReader =
        !docker && scenario !== "cached marker" && scenario !== "cached marker with unbound receipt";
      const original = docker
        ? { endpoint, fingerprint: "daemon-id-fingerprint" }
        : podmanStorage(endpoint).identity;
      const foreign = podmanStorage(endpoint, true).identity;
      const current =
        scenario === "no marker"
          ? undefined
          : scenario === "replacement store"
            ? foreign
            : { ...original, endpoint: "unix:///alias.sock" };
      const recordedEngine =
        scenario === "legacy receipt"
          ? { ...original, fingerprint: "old-host-and-path" }
          : scenario === "unbound receipt" ||
              scenario === "docker unbound receipt" ||
              scenario === "cached marker with unbound receipt"
            ? undefined
            : original;
      const access = { enforce: async () => undefined, verify: async () => undefined };
      const state = makePluginStateStore(makeStateStore({ privateFileAccess: access }), dataRoot, access);
      const inventory = makeResourceOwnershipStore(recorded.provider, state, recordedEngine);
      const replacedInventory = makeResourceOwnershipStore(recorded.provider, state, foreign);
      const provider = resetProvider();
      const f = fixture({
        provider,
        wanted,
        prior: null,
        harness: {
          listVolumes: provider.listVolumes,
          resourceOwnership: (_provider, appRoot) => inventory.summary(appRoot),
          locateVolume: (ref, options) =>
            scenario === "receipt changes" && options?.metadataOnly !== true
              ? inventory.forgetEngine(root).pipe(Effect.andThen(provider.locateVolume(ref, options)))
              : provider.locateVolume(ref, options),
          providerOverrides: {
            engineIdentity: original,
            ...(hasReader ? { readEngineIdentity: Effect.succeed(current) } : {}),
          },
        },
      });
      const target = { ...f.target, root, app: { ...f.target.app, root } };
      await Effect.runPromise(
        Effect.scoped(
          provider
            .apply(recorded, { reconcile: false })
            .pipe(
              Effect.andThen(
                provider.bringDown(
                  { app: recorded.id, plan: recorded },
                  { containers: "remove", volumes: false },
                ),
              ),
            ),
        ),
      );
      const ref = { app: planDataId(recorded), store: queueStore, scope: "service" as const };
      const { identity: volume } = await Effect.runPromise(provider.locateVolume(ref));
      if (volume === undefined) throw new TypeError("Expected a seeded volume");
      const record = (store: typeof inventory) =>
        store.recordAdoption(
          root,
          {
            previousAppId: recorded.id,
            dataRoot,
            receipts: [
              {
                kind: "volume",
                nativeName: ref.store,
                volumeInstance: volume.generation,
                providerId: recorded.provider,
                appId: ref.app,
                appRoot: root,
                dataRoot,
              },
            ],
          },
          [],
        );
      await Effect.runPromise(record(inventory));
      if (scenario === "receipt changes") await Effect.runPromise(record(replacedInventory));
      const preview = await Effect.runPromise(previewStoragePrune(target).pipe(Effect.provide(f.layer)));
      const { removed, skipped } = await Effect.runPromise(
        pruneAppStorage(undefined, target).pipe(Effect.provide(f.layer)),
      );
      const after = await Effect.runPromise(provider.locateVolume(ref));
      const deletable = scenario === "same store" || docker;
      expect(preview.volumes).toMatchObject(
        deletable || scenario === "receipt changes"
          ? [{ store: queueStore, approval: expect.any(String) }]
          : [],
      );
      expect(removed.map(({ store }) => store)).toEqual(deletable ? [queueStore] : []);
      expect(after.identity?.generation).toBe(deletable ? undefined : volume.generation);
      if (scenario === "receipt changes")
        expect(skipped).toMatchObject([{ store: queueStore, reason: "unproven" }]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);
