import { LandofileLoadFailure } from "@lando/sdk/errors";
import type { ParsedPendingSite } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { checkCanonicalLandofile } from "./canonical-check.ts";
import { captureCompilationContext } from "./compilation.ts";
import { recordEnvironment } from "./environment-dependencies.ts";
import { createIncludeResolutionSession, publishIncludeProposals } from "./include-session.ts";
import { LANDOFILE_LAYER_POSITIONS, type PresentLandofileLayer } from "./layers.ts";
import { ensureConsistentRoot } from "./load-context.ts";
import { DEFAULT_LANDOFILE_LOAD_POLICY } from "./load-expression-file.ts";
import { createLoadFailureRecorder } from "./load-failures.ts";
import { composePreparedLayers } from "./pipeline/compose.ts";
import { finalizeLandofile } from "./pipeline/finalize.ts";
import type { LandofileRuntimeInputs } from "./ports.ts";
import type { LandofileProvenance, SourceDocument } from "./provenance.ts";
import { prepareLandofileValue } from "./source.ts";
import { landofileSourceDigest } from "./source-file.ts";

export const loadAuthoredDocuments = Effect.fn("Landofile.loadDocuments")(function* (
  sources: readonly {
    readonly file: string;
    readonly value: unknown;
    readonly content?: string;
    readonly provenance?: LandofileProvenance | undefined;
  }[],
  context: { readonly appRoot: string; readonly file: string },
  inputs?: LandofileRuntimeInputs,
) {
  yield* ensureConsistentRoot(context.appRoot, inputs);
  const session = yield* createIncludeResolutionSession({ appRoot: context.appRoot, ...inputs });
  const pendingSites: ParsedPendingSite[] = [];
  const recorder = createLoadFailureRecorder();
  const compilationContext = captureCompilationContext(context.appRoot, inputs?.templates.context?.env);
  const environmentRecorder = recordEnvironment(compilationContext.env);
  const rootDocuments: SourceDocument[] = [];
  const prepared = yield* Effect.forEach(sources, (source) => {
    const position =
      LANDOFILE_LAYER_POSITIONS.find(
        ({ basename }) => source.file.endsWith(`${basename}.yml`) || source.file.endsWith(`${basename}.ts`),
      ) ?? LANDOFILE_LAYER_POSITIONS[3];
    const layer: PresentLandofileLayer = {
      filePath: source.file,
      layer: position?.layer ?? "canonical",
      order: position?.order ?? 3,
      basename: position?.basename ?? ".lando",
    };
    // Caller-supplied documents have no file bytes; their digest covers the caller's string.
    const text =
      source.content === undefined
        ? {}
        : {
            content: source.content,
            digest: landofileSourceDigest(new TextEncoder().encode(source.content)),
          };
    if (text.content !== undefined)
      rootDocuments.push({
        file: source.file,
        form: source.file.endsWith(".ts") ? "typescript" : "yaml",
        layer: layer.layer,
        ...text,
        document: source.value,
      });
    return prepareLandofileValue({
      file: source.file,
      value: source.value,
      ...(source.provenance === undefined ? {} : { provenance: source.provenance }),
      ...text,
      context: {
        appRoot: context.appRoot,
        compilationContext,
        environmentRecorder,
        pendingSites,
        recorder,
        layer: layer.layer,
        policy: DEFAULT_LANDOFILE_LOAD_POLICY,
      },
    }).pipe(
      Effect.map(({ value }) => [{ layer, landofile: value }]),
      Effect.catch((error) => {
        if (!Schema.is(LandofileLoadFailure)(error)) return Effect.fail(error);
        recorder.record(error);
        return Effect.succeed([]);
      }),
    );
  });
  const { document, scope } = yield* composePreparedLayers(
    prepared.flat(),
    {
      appRoot: context.appRoot,
      pendingSites,
      recorder,
      compilationContext,
      environmentRecorder,
      policy: DEFAULT_LANDOFILE_LOAD_POLICY,
    },
    { session, ...(inputs === undefined ? {} : { inputs }) },
  );
  const compiled = yield* finalizeLandofile(context.file, document, {
    ...context,
    dialect: { appRoot: context.appRoot, documents: rootDocuments, inputs, checkCanonicalLandofile },
    env: compilationContext.env,
    pendingSites,
    recorder,
    scope,
  });
  yield* publishIncludeProposals(session, inputs?.stateStore);
  return compiled;
}, Effect.scoped);
