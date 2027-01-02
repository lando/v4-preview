import { join } from "node:path";
import type { EngineHttpRequest } from "@lando/container-runtime/engine-api";
import { PODMAN_STORAGE_IDENTITY_VOLUME } from "@lando/container-runtime/podman/storage-identity";
import { fixtureHelperOptionsFor } from "@lando/container-runtime/testing/exec-supervision";
import { makePluginStateStore } from "@lando/engine/plugins/context-state";
import { makeTestStateStore, withTestVolumeLocks } from "@lando/engine/testing/state-store";
import { bringUp as apply, makeRuntimeProvider as factory, layer } from "@lando/provider-lando";
import { AbsolutePath } from "@lando/sdk/schema";
import { RuntimeProvider } from "@lando/sdk/services";
import { Effect, Layer } from "effect";
import { makeProcessTestDir } from "../../../scripts/test-preload-teardown.ts";
import { ownerOnlyFileAccess } from "./private-file-access.ts";

const state = (root = makeProcessTestDir("lando-fixture-")) =>
  makePluginStateStore(makeTestStateStore().service, AbsolutePath.make(root), ownerOnlyFileAccess);

export const makeRuntimeProvider = (options: NonNullable<Parameters<typeof factory>[0]>) =>
  factory({
    ...fixtureHelperOptionsFor(options.podmanApi),
    ...options,
    appliedPlanState: options.appliedPlanState ?? state(),
  }).pipe(Effect.map((provider) => withTestVolumeLocks(provider)));

export const makeProviderLayer = (
  options: NonNullable<Parameters<typeof layer>[0]>,
  { isolateRoots = false } = {},
) => {
  const root = isolateRoots ? makeProcessTestDir("lando-fixture-") : undefined;
  // In-memory volume receipts still resolve paths. For fake contracts, keep those paths and mounts local.
  const roots =
    root === undefined
      ? undefined
      : {
          userConfRoot: join(root, "config"),
          userDataRoot: join(root, "data"),
          userCacheRoot: join(root, "cache"),
          systemPluginRoot: join(root, "plugins"),
        };
  return Layer.effect(
    RuntimeProvider,
    Effect.map(RuntimeProvider, (provider) => withTestVolumeLocks(provider, roots)),
  ).pipe(
    Layer.provide(
      layer({
        ...fixtureHelperOptionsFor(options.podmanApi),
        ...options,
        // Set the staging fallback without enabling installation-ownership checks on fake plans.
        ...(roots === undefined
          ? {}
          : { env: { ...(options.env ?? process.env), LANDO_USER_DATA_ROOT: roots.userDataRoot } }),
        appliedPlanState: options.appliedPlanState ?? state(root),
      }),
    ),
  );
};
export const bringUp: typeof apply = (plan, options) =>
  apply(plan, { ...fixtureHelperOptionsFor(options.api), ...options });

export const podmanMarkerResponse = (uuid = "c58cacbb-4dbe-4f0b-bd86-8dc9bf9a390c") => ({
  status: 200,
  body: JSON.stringify({
    Name: PODMAN_STORAGE_IDENTITY_VOLUME,
    Driver: "local",
    Options: {},
    Labels: { "dev.lando.storage-identity-version": "1", "dev.lando.storage-identity": uuid },
  }),
});

export const podmanMarkerResponseFor = ({ method, path }: EngineHttpRequest) =>
  method === "GET" && path === `/volumes/${PODMAN_STORAGE_IDENTITY_VOLUME}`
    ? podmanMarkerResponse()
    : undefined;
