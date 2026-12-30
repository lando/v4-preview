import { LandofileLoadFailure } from "@lando/sdk/errors";
import { Effect, Schema } from "effect";
import type { PresentLandofileLayer } from "./layers.ts";
import { prepareIncludeAcquisition } from "./load-acquisition.ts";
import type { LandofileLoadContext } from "./load-context.ts";
import { composePreparedLayers } from "./pipeline/compose.ts";
import type { SourceDocument } from "./provenance.ts";
import { type prepareLandofileSource, prepareLandofileValue } from "./source.ts";

type RootSource = Effect.Success<ReturnType<typeof prepareLandofileSource>>;
interface RootSources {
  readonly runtime: Omit<LandofileLoadContext, "layer">;
  readonly sources: readonly { readonly source: RootSource; readonly layer: PresentLandofileLayer }[];
}

export const sourceDocument = (source: RootSource): SourceDocument => ({
  file: source.file,
  form: source.form,
  content: source.content,
  digest: source.digest,
  layer: source.context.layer,
  document: source.value,
});

export const prepareRootSources = Effect.fn("Landofile.prepareSources")(function* ({
  runtime,
  sources,
}: RootSources) {
  const prepared = yield* Effect.forEach(sources, ({ source, layer }) =>
    prepareLandofileValue(source).pipe(
      Effect.map(({ value }) => [
        {
          layer,
          landofile:
            runtime.recorder === undefined
              ? value
              : prepareIncludeAcquisition(value, {
                  recorder: runtime.recorder,
                  source: { file: layer.filePath, layer: layer.layer, path: [] },
                }),
        },
      ]),
      Effect.catch((error) => {
        if (!Schema.is(LandofileLoadFailure)(error)) return Effect.fail(error);
        runtime.recorder?.record(error, { kind: "missing-content" });
        return Effect.succeed([]);
      }),
    ),
  );
  return {
    runtime,
    sources,
    prepared: prepared.flat(),
    rootDocuments: sources.map(({ source }) => sourceDocument(source)),
  };
});

export const composeRootSources = Effect.fnUntraced(function* (
  acquired: RootSources,
  evaluation: Parameters<typeof composePreparedLayers>[2],
) {
  const prepared = yield* prepareRootSources(acquired);
  const { document: merged, scope } = yield* composePreparedLayers(
    prepared.prepared,
    prepared.runtime,
    evaluation,
  );
  return { ...prepared, merged, scope, session: evaluation.session, documents: merged.provenance.documents };
});
