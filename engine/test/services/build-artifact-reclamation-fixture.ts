import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { type ArtifactListing, ProviderId } from "@lando/sdk/schema";
import { PathsService, RuntimeProviderRegistry, type RuntimeProviderShape } from "@lando/sdk/services";
import { makeTestRuntimeProvider, makeTestRuntimeProviderRegistry } from "@lando/sdk/test";
import { Effect, Layer } from "effect";
import { artifactBuildStoreKey } from "../../src/services/build-artifact-name.ts";
import { openArtifactBuildResults } from "../../src/services/build-artifact-results.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
import * as Events from "../../src/services/event-service.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";

export const reclamationFixture = async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-built-images-"));
  const paths = makeLandoPaths({ env: {}, userDataRoot: root, userCacheRoot: join(root, "cache") });
  const storeKey = await Effect.runPromise(artifactBuildStoreKey(paths.roots.userCacheRoot));
  const ref = (name: string) => `lando-build-${storeKey}-${name}`;
  const store = makeTestStateStore();
  const warnings = makeCommandWarnings();
  const removed: Array<Parameters<RuntimeProviderShape["removeArtifact"]>[0]> = [];
  let images: readonly ArtifactListing[] = [];
  const base = makeTestRuntimeProvider();
  const provider: RuntimeProviderShape = {
    ...base,
    listArtifacts: () => Effect.succeed(images),
    removeArtifact: (request) =>
      Effect.sync(() => {
        removed.push(request);
        return { kind: "removed" as const };
      }),
  };
  const registry = makeTestRuntimeProviderRegistry({
    list: Effect.succeed([ProviderId.make("test")]),
    select: () => Effect.succeed(provider),
  });
  const layer = Layer.mergeAll(
    store.layer,
    Events.layer,
    Layer.succeed(CommandWarnings, warnings),
    Layer.succeed(RuntimeProviderRegistry, registry),
    Layer.succeed(PathsService, paths),
  );
  const bucket = await Effect.runPromise(openArtifactBuildResults(store.service));
  return {
    bucket,
    storeKey,
    ref,
    provider,
    registry,
    removed,
    warnings,
    layer,
    setImages: (next: readonly ArtifactListing[]) => {
      images = next;
    },
    close: () => rm(root, { recursive: true, force: true }),
  };
};
