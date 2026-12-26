import { Effect } from "effect";
import { createIncludeResolutionSession } from "./include-session.ts";
import { landofileLayerPaths } from "./layers.ts";
import { type LandofileLoadContext, loadContext } from "./load-context.ts";
import { finalizeLandofile } from "./pipeline/finalize.ts";
import type { LandofileEvaluationInputs } from "./ports.ts";
import type { SourceDocument } from "./provenance.ts";
import { composeRootSources } from "./root-sources.ts";
import { prepareLandofileSource } from "./source.ts";

export interface CanonicalCheckInput {
  readonly appRoot: string;
  readonly documents: readonly SourceDocument[];
  readonly inputs?: Partial<LandofileEvaluationInputs> | undefined;
  readonly runtime?: Omit<LandofileLoadContext, "layer"> | undefined;
}

/** Recompile just the retained canonical source, with fresh diagnostics and no pin publication. */
export const checkCanonicalLandofile = (context: CanonicalCheckInput) =>
  Effect.gen(function* () {
    const { appRoot, documents, inputs } = context;
    const position = landofileLayerPaths(appRoot).find(({ layer }) => layer === "canonical");
    if (position === undefined) return yield* Effect.die("Missing canonical Landofile layer position.");
    const retained = documents.find(
      ({ file, include }) =>
        include === undefined && (file === position.yamlPath || file === position.typescriptPath),
    );
    const file = retained?.file ?? position.yamlPath;
    const fresh = yield* loadContext(
      appRoot,
      context.runtime?.compilationContext?.env ?? inputs?.templates?.context?.env,
    );
    const runtime = {
      ...fresh,
      ...(context.runtime === undefined
        ? {}
        : {
            policy: context.runtime.policy,
            ...(context.runtime.contained === undefined ? {} : { contained: context.runtime.contained }),
          }),
    };
    const layer = { ...position, filePath: file };
    const sourceContext = { ...runtime, layer: layer.layer };
    const source =
      retained === undefined
        ? yield* prepareLandofileSource(file, sourceContext)
        : { ...retained, value: retained.document, context: sourceContext };
    const session = yield* createIncludeResolutionSession({ appRoot, ...inputs, readOnly: true });
    const { merged, scope } = yield* composeRootSources(
      { runtime, sources: [{ source, layer }] },
      { session, inputs },
    );
    const compiled = yield* finalizeLandofile(file, merged, {
      appRoot,
      scope,
      recorder: runtime.recorder,
      pendingSites: runtime.pendingSites,
      loadPolicy: runtime.policy,
      logger: runtime.logger,
    });
    return { file, namesRecipe: compiled.document.recipe !== undefined };
  }).pipe(Effect.result, Effect.scoped);
