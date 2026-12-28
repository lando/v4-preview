import {
  type ConfigTranslateDocument,
  ConfigTranslateDocumentSetInput,
  ConfigTranslateSourceId,
} from "@lando/sdk/schema";
import type {
  RecipeDecomposeInput,
  RecipeDecomposeResult,
  RecipeDecomposerFactory,
  RecipeDecomposerPorts,
} from "@lando/sdk/services";
import { Effect, Schema } from "effect";
import { recipeOptions } from "./recipe-options.ts";

export const document = (path: string, text: string) => ({
  sourceId: ConfigTranslateSourceId.make(path),
  layerId: "canonical" as const,
  path,
  mediaType: "application/yaml",
  contentDigest: `sha256:${new Bun.CryptoHasher("sha256").update(text).digest("hex")}`,
  bytes: Buffer.from(text).toString("base64"),
});
export const documentSet = (
  documents: ReadonlyArray<
    Omit<ReturnType<typeof document>, "layerId"> & Pick<ConfigTranslateDocument, "layerId">
  >,
) =>
  Schema.decodeUnknownSync(ConfigTranslateDocumentSetInput)({
    _tag: "landofile-document-set",
    documents,
    mode: "full",
    selectedSourceIds: documents.map(({ sourceId }) => sourceId),
    currentLowerV4Fragments: [],
    writableLayerIds: ["base", "dist", "upstream", "canonical", "local", "user"],
  });

export const fakeDecomposers = (
  nested = false,
  withEndpoint: boolean | "scalar" = false,
  appserver: { readonly type: string } | { readonly image: string } = { type: "php:8.3" },
  frameworks: readonly string[] = [],
) => {
  const calls: RecipeDecomposeInput[] = [];
  const receivedPorts: RecipeDecomposerPorts[] = [];
  const results: RecipeDecomposeResult[] = [];
  const methods: string[] = [];
  const decomposers = new Map<string, RecipeDecomposerFactory>();
  for (const recipeId of ["wordpress", "drupal", "lamp", ...frameworks]) {
    decomposers.set(recipeId, (ports) => {
      receivedPorts.push(ports);
      const producer = {
        sourceKind: "bundled" as const,
        packageName: "@lando/test-recipes",
        recipeId,
        manifestVersion: "1.0.0",
        contentDigest: `sha256:${"a".repeat(64)}`,
      };
      return {
        producer,
        decompose: (input) =>
          Effect.sync(() => {
            methods.push("decompose");
            calls.push(input);
            const fragment =
              recipeId === "drupal"
                ? { services: { database: { image: String(input.options.database) } } }
                : nested
                  ? {
                      services: {
                        appserver: {
                          ...appserver,
                          environment: { KEEP: "yes" },
                        },
                      },
                      variants: [
                        {
                          when: "{{ recipe.redis }}",
                          config: { services: { appserver: { environment: { REMOVE: "yes" } } } },
                        },
                      ],
                    }
                  : {
                      services: {
                        appserver: {
                          ...appserver,
                          ...(withEndpoint
                            ? {
                                endpoints:
                                  withEndpoint === "scalar"
                                    ? ["http:80"]
                                    : [{ kind: "internal", protocol: "http", port: 80 }],
                              }
                            : {}),
                        },
                        ...(recipeId === "lamp" ? { database: { type: "{{ recipe.database }}" } } : {}),
                        ...(input.options.redis === true ? { redis: { image: "redis:7" } } : {}),
                      },
                      ...(recipeId === "laravel"
                        ? { tooling: { artisan: { cmd: [":php-local", "artisan"], service: "appserver" } } }
                        : recipeId === "symfony"
                          ? {
                              tooling: {
                                console: { cmd: [":php-local", "bin/console"], service: "appserver" },
                              },
                            }
                          : {}),
                    };
            const result = {
              fragment,
              provenance: { id: recipeId, version: "1.0.0", producer, options: input.options },
            };
            results.push(result);
            return result;
          }),
      };
    });
  }
  return { decomposers, recipeOptions, calls, receivedPorts, results, methods };
};
