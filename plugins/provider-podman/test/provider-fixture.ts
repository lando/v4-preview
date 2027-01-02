import { fixtureHelperOptionsFor } from "@lando/container-runtime/testing/exec-supervision";
import { makePluginStateStore } from "@lando/engine/plugins/context-state";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { makeRuntimeProvider as factory, layer } from "@lando/provider-podman";
import { AbsolutePath } from "@lando/sdk/schema";
import { Effect } from "effect";
import { makeProcessTestDir } from "../../../scripts/test-preload-teardown.ts";
import { ownerOnlyFileAccess } from "./private-file-access.ts";

const state = () =>
  makePluginStateStore(
    makeTestStateStore().service,
    AbsolutePath.make(makeProcessTestDir("podman-fixture-")),
    ownerOnlyFileAccess,
  );
export const makeRuntimeProvider = (options: NonNullable<Parameters<typeof factory>[0]> = {}) =>
  factory({
    ...fixtureHelperOptionsFor(options.podmanApi),
    ...options,
    appliedPlanState: options.appliedPlanState ?? state(),
  });
export const makeProviderLayer = (options: NonNullable<Parameters<typeof layer>[0]> = {}) =>
  layer({
    ...fixtureHelperOptionsFor(options.podmanApi),
    ...options,
    appliedPlanState: options.appliedPlanState ?? state(),
  });

export const podmanMarkerResponse = () => ({
  status: 200,
  body: JSON.stringify({
    Name: "lando-storage-identity-v1",
    Driver: "local",
    Options: {},
    Labels: {
      "dev.lando.storage-identity-version": "1",
      "dev.lando.storage-identity": "c58cacbb-4dbe-4f0b-bd86-8dc9bf9a390c",
    },
  }),
});

export const podmanMarkerResponseFor = ({ method, path }: EngineHttpRequest) =>
  method === "GET" && path === "/volumes/lando-storage-identity-v1" ? podmanMarkerResponse() : undefined;

export const seededPodmanEngine = () =>
  makePodmanStorageIdentity(
    { request: () => Effect.succeed(podmanMarkerResponse()) },
    "unix:///test/podman.sock",
    { providerId: "podman" },
  ).ensure();

import type { EngineHttpRequest } from "@lando/container-runtime/engine-api";
import { makePodmanStorageIdentity } from "@lando/container-runtime/podman/storage-identity";
