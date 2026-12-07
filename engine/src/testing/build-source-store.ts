import type { ArtifactBuildRequest, RuntimeProviderShape } from "@lando/sdk/services";
import { makeSourceStore } from "@lando/source-acquisition";
import { withTestSources } from "@lando/source-acquisition/testing";
import { Effect, Option, Schema } from "effect";
import { acquireBuildInputs } from "../services/build-source-store.ts";
import { httpJsonFetch } from "../services/json-fetch.ts";

const registry = "https://registry.npmjs.org";
const Packument = Schema.Struct({
  versions: Schema.Record(
    Schema.String,
    Schema.Struct({
      dist: Schema.Struct({
        tarball: Schema.String,
        integrity: Schema.optionalKey(Schema.String),
        shasum: Schema.optionalKey(Schema.String),
      }),
    }),
  ),
});

export const withRegistryBuildSources = <A, E>(
  body: (store: Parameters<typeof acquireBuildInputs>[1]) => Effect.Effect<A, E>,
) =>
  withTestSources({}, ({ stateStore }) =>
    body(
      Option.some(
        makeSourceStore({
          stateStore,
          transports: {
            archive: {
              fetch: async (url, options) => {
                const response = await httpJsonFetch(url, {
                  ...(options?.signal === undefined ? {} : { signal: options.signal }),
                  timeoutMs: 120_000,
                });
                if (response.status !== 200)
                  throw new Error(`Download responded with HTTP ${response.status}.`);
                return response.bytes;
              },
            },
            npmRegistry: {
              registryFor: () => registry,
              packument: async (name, options) => {
                const response = await httpJsonFetch(`${registry}/${encodeURIComponent(name)}`, {
                  ...options,
                  headers: [{ name: "accept", value: "application/vnd.npm.install-v1+json" }],
                  timeoutMs: 60_000,
                });
                if (response.status !== 200)
                  throw new Error(`Registry responded with HTTP ${response.status}.`);
                return Schema.decodeUnknownSync(Packument)(
                  JSON.parse(new TextDecoder().decode(response.bytes)),
                );
              },
              tarball: async ({ dist, signal }) => {
                const response = await httpJsonFetch(dist.tarball, {
                  ...(signal === undefined ? {} : { signal }),
                  timeoutMs: 60_000,
                });
                if (response.status !== 200)
                  throw new Error(`Tarball responded with HTTP ${response.status}.`);
                return response.bytes;
              },
            },
          },
        }),
      ),
    ),
  );

/**
 * Builds through a live provider the way the engine does: the service's pinned inputs are acquired
 * on the host first and handed to the provider as verified context trees and files.
 */
export const buildArtifactWithSources = (
  provider: RuntimeProviderShape,
  request: Omit<ArtifactBuildRequest, "contextTrees" | "contextFiles">,
) =>
  withRegistryBuildSources((store) =>
    Effect.scoped(
      Effect.gen(function* () {
        const service = request.plan.services[request.service];
        if (service === undefined) return yield* Effect.die(`Service ${request.service} is not in the plan.`);
        const { trees, files } = yield* acquireBuildInputs(service, store, {
          providerId: provider.id,
          redact: (text) => text,
        });
        return yield* provider.buildArtifact({ ...request, contextTrees: trees, contextFiles: files });
      }),
    ),
  );
