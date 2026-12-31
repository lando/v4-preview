import { expect, onTestFinished, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withTeardownStorage } from "@lando/container-runtime/provider-assembly";
import { AbsolutePath, planAppIdentity } from "@lando/sdk/schema";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { Effect } from "effect";
import { previewStoragePrune, pruneAppStorage } from "../../src/operations/storage-prune.ts";
import { resetAppStorage } from "../../src/operations/storage-reset-app.ts";
import { podmanStorage } from "../support/podman-storage.ts";
import {
  dbStore,
  desired,
  fixture,
  queueStore,
  resetDb,
  resetProvider,
} from "./storage-reset-app-support.ts";

const storage = () => {
  const endpoint = "unix:///podman.sock";
  const original = podmanStorage(endpoint).identity;
  const replacement = podmanStorage(endpoint, true).identity;
  let current = original;
  let markerReadable = true;
  let replaceOnReclaim = false;
  const helpers = new Map([
    [original, new Set(["original-stale-helper"])],
    [replacement, new Set(["replacement-stale-helper"])],
  ]);
  const readHolders = (identity: typeof original) =>
    [...(helpers.get(identity) ?? [])].map((name) => ({ id: name, name, helper: true as const }));
  const wrapHolders =
    (store: string, provider: ReturnType<typeof resetProvider>): RuntimeProviderShape["volumeHolders"] =>
    (ref, options) => {
      if (ref.store !== store) return provider.volumeHolders(ref, options);
      return Effect.suspend(() => {
        if (options?.reclaimStaleHelpers !== true) return Effect.succeed(readHolders(current));
        if (replaceOnReclaim) current = replacement;
        const connected = current;
        // Like the native provider, a mutating request verifies the connected marker and
        // binds it under the provider key before dispatching the helper removal.
        return withTeardownStorage(
          { providerId: desired.provider, identity: connected },
          Effect.sync(() => {
            helpers.get(connected)?.clear();
            return [];
          }),
        );
      });
    };
  return {
    readEngineIdentity: Effect.sync(() => (markerReadable ? current : undefined)),
    wrapHolders,
    replace: () => {
      current = replacement;
    },
    loseMarker: () => {
      markerReadable = false;
    },
    replaceAtDispatch: () => {
      replaceOnReclaim = true;
    },
    replacementHelpers: () => readHolders(replacement).map(({ name }) => name),
  };
};

const pruneFixture = async (engine: ReturnType<typeof storage>, afterInventory?: () => void) => {
  const root = AbsolutePath.make(await mkdtemp(join(tmpdir(), "lando-prune-binding-")));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const prior = { ...desired, root, identity: planAppIdentity({ root }) };
  const wanted = { ...prior, stores: prior.stores.filter(({ name }) => name !== queueStore) };
  await writeFile(join(root, ".lando.yml"), `name: ${wanted.name}\nservices: {}\n`);
  const provider = resetProvider();
  const volumeHolders = engine.wrapHolders(queueStore, provider);
  const f = fixture({
    wanted,
    prior: null,
    provider,
    harness: {
      listVolumes: provider.listVolumes,
      providerOverrides: {
        readEngineIdentity: engine.readEngineIdentity,
        volumeHolders: (ref, options) =>
          volumeHolders(ref, options).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                if (ref.store === queueStore && options?.reclaimStaleHelpers !== true) afterInventory?.();
              }),
            ),
          ),
      },
    },
  });
  await Effect.runPromise(
    Effect.scoped(
      provider
        .apply(prior, { reconcile: false })
        .pipe(
          Effect.andThen(
            provider.bringDown({ app: prior.id, plan: prior }, { containers: "remove", volumes: false }),
          ),
        ),
    ),
  );
  const target = { ...f.target, root, app: { ...f.target.app, root } };
  const preview = await Effect.runPromise(previewStoragePrune(target).pipe(Effect.provide(f.layer)));
  const approved = preview.volumes.flatMap(({ approval }) => (approval === undefined ? [] : [approval]));
  expect(approved).toHaveLength(1);
  return { ...f, target, approved };
};

test("approved planless prune cannot reclaim helpers after the store changes at dispatch", async () => {
  const engine = storage();
  const f = await pruneFixture(engine);
  const generations = await f.generations();
  engine.replaceAtDispatch();

  const result = await Effect.runPromise(
    pruneAppStorage({ approved: f.approved }, f.target).pipe(Effect.provide(f.layer), Effect.result),
  );

  expect(engine.replacementHelpers()).toEqual(["replacement-stale-helper"]);
  expect(await f.generations()).toEqual(generations);
  expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ProviderUnavailableError" } });
});

test.each(["replacement after explicit approval", "missing marker with --yes"] as const)(
  "planless prune reports lost engine proof as unproven: %s",
  async (scenario) => {
    const engine = storage();
    let pruning = false;
    const explicitlyApproved = scenario === "replacement after explicit approval";
    const f = await pruneFixture(engine, () => {
      if (!pruning) return;
      if (explicitlyApproved) engine.replace();
      else engine.loseMarker();
    });
    const before = await f.generations();
    pruning = true;

    const result = await Effect.runPromise(
      pruneAppStorage(explicitlyApproved ? { approved: f.approved } : undefined, f.target).pipe(
        Effect.provide(f.layer),
      ),
    );

    expect(result).toMatchObject({
      removed: [],
      containersRemoved: [],
      skipped: [
        { store: queueStore, reason: "unproven", detail: expect.stringContaining("engine identity") },
      ],
    });
    expect(result.unmatchedApprovals).toBeUndefined();
    expect(await f.generations()).toEqual(before);
  },
);

test.each(["before admission", "at dispatch"] as const)(
  "reviewed planless reset cannot reclaim helpers when its store changes %s",
  async (timing) => {
    const provider = resetProvider();
    const engine = storage();
    const f = fixture({
      prior: null,
      provider,
      harness: {
        providerOverrides: {
          readEngineIdentity: engine.readEngineIdentity,
          volumeHolders: engine.wrapHolders(dbStore, provider),
        },
      },
    });
    await f.seed();
    const reviewed = await f.preview();
    const before = await f.resources();
    if (timing === "before admission") engine.replace();
    else engine.replaceAtDispatch();

    const result = await Effect.runPromise(
      resetAppStorage(resetDb, f.target, undefined, { reviewed }).pipe(
        Effect.provide(f.layer),
        Effect.result,
      ),
    );

    expect(engine.replacementHelpers()).toEqual(["replacement-stale-helper"]);
    expect(await f.resources()).toEqual(before);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure:
        timing === "before admission"
          ? { _tag: "ServiceStorageResetError", reason: "selection-changed" }
          : { _tag: "ProviderUnavailableError" },
    });
  },
);
