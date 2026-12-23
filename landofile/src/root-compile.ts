import { join } from "node:path";
import { mapFailures } from "@lando/sdk/command-result";
import { LandofileLoadFailure, LandofileParseError } from "@lando/sdk/errors";
import { containsExpressionOpener } from "@lando/sdk/expressions";
import { isLandofileOverride, isPlainRecord } from "@lando/sdk/landofile";
import {
  LandofileAuthoringFragmentNative,
  LandofileShape,
  authoringExpressionSlot,
  deriveAuthoringAst,
} from "@lando/sdk/schema";
import { Effect, Result, Schema } from "effect";
import { captureCompilationContext } from "./compilation.ts";
import { rejectComposeKeys } from "./compose/rejections.ts";
import { withoutIncludeConditions } from "./include-condition-shape.ts";
import type { ProjectIncludeReader } from "./include-context.ts";
import { type IncludeResolutionSession, createIncludeResolutionSession } from "./include-session.ts";
import { type PresentLandofileLayer, landofileLayerPaths, presentLandofileLayers } from "./layers.ts";
import { prepareIncludeAcquisition } from "./load-acquisition.ts";
import { loadContext, withConsistentRootRead } from "./load-context.ts";
import { DEFAULT_LANDOFILE_LOAD_POLICY } from "./load-expression-file.ts";
import { finishLoadStage } from "./load-failures.ts";
import { composePreparedLayers } from "./pipeline/compose.ts";
import { finalizeLandofile } from "./pipeline/finalize.ts";
import { type DialectLoadContext, classifyLoadFailure } from "./pipeline/legacy.ts";
import { materializeLandofileLayer, mergeRecipeLayers } from "./pipeline/materialize.ts";
import type { LandofileEvaluationInputs, LandofileRuntimeInputs } from "./ports.ts";
import type { SourceDocument } from "./provenance.ts";
import type { LandofileReplacement } from "./replacement.ts";
import { prepareLandofileContent, prepareLandofileSource, prepareLandofileValue } from "./source.ts";
import { detectTemplateDirective } from "./template-render.ts";
import { rejectUnsupportedToolingFeatures } from "./tooling-unsupported.ts";
import { validationErrorFromCause } from "./validation.ts";

export { loadAuthoredDocuments } from "./authored-documents.ts";

const sourceDocument = (
  source: Effect.Success<ReturnType<typeof prepareLandofileSource>>,
): SourceDocument => ({
  file: source.file,
  form: source.form,
  content: source.content,
  digest: source.digest,
  layer: source.context.layer,
  document: source.value,
});

const acquireRootSources = Effect.fn("Landofile.acquireSources")(function* (
  appRoot: string,
  inputs?: Partial<LandofileEvaluationInputs>,
  selection?: {
    readonly layers?: readonly PresentLandofileLayer[];
    readonly contained: boolean;
    readonly replacement?: LandofileReplacement;
  },
) {
  const context = yield* loadContext(appRoot, inputs?.templates?.context?.env);
  // A copied workspace never reads outside itself. A candidate keeps the host's load policy: its
  // reader refuses any path outside the candidate, so the policy only decides what is a finding.
  const runtime = selection?.contained
    ? {
        ...context,
        policy:
          selection.replacement === undefined
            ? { ...context.policy, allowOutsideRoot: false }
            : context.policy,
        contained: true,
      }
    : context;
  const layers = selection?.layers ?? (yield* presentLandofileLayers(appRoot));
  const results = yield* Effect.forEach(layers, (layer) =>
    prepareLandofileSource(
      layer.filePath,
      { ...runtime, layer: layer.layer },
      selection?.replacement?.targetFile === layer.filePath
        ? { templates: inputs?.templates ?? { modules: [] }, sourceReplacement: selection.replacement }
        : inputs?.templates === undefined
          ? undefined
          : { templates: inputs.templates },
    ).pipe(
      Effect.result,
      Effect.map((result) => ({ layer, result })),
    ),
  );
  const sources = results.flatMap(({ result, layer }) =>
    result._tag === "Success" ? [{ source: result.success, layer }] : [],
  );
  for (const { result } of results) {
    if (Result.isFailure(result)) {
      const classified = yield* Effect.fail(result.failure).pipe(
        Effect.catchTag(["LandofileParseError", "LandofileValidationError"], (error) =>
          classifyLoadFailure(error, {
            appRoot,
            documents: sources.map(({ source }) => sourceDocument(source)),
            runtime,
            inputs,
          }),
        ),
        Effect.result,
      );
      if (Result.isFailure(classified)) {
        const error = classified.failure;
        if (
          error._tag === "HostApprovalRequiredError" ||
          error._tag === "Lando3LandofileDetected" ||
          error._tag === "LandofileDialectMixError"
        )
          return yield* Effect.fail(error);
        runtime.recorder?.record(error, { kind: "missing-content" });
        if (runtime.recorder !== undefined) runtime.recorder.recipeAvailable = false;
      }
    }
  }
  return { runtime, sources, layers };
});

/** Includes cannot declare recipe. Inspect the root layers without resolving any includes or variants. */
export const inspectReplacementRecipe = Effect.fnUntraced(function* (
  replacement: LandofileReplacement,
  inputs: LandofileRuntimeInputs,
) {
  const { sources } = yield* acquireRootSources(replacement.appRoot, inputs, {
    contained: false,
    replacement,
  });
  return mergeRecipeLayers(sources.map(({ source }) => source.value)).recipe;
});

export const acquireLandofileRootLayers = Effect.fn("Landofile.acquireLayers")(function* (
  appRoot: string,
  inputs?: Pick<LandofileRuntimeInputs, "templates" | "snapshotBoundary" | "readOnly">,
) {
  const acquired = yield* withConsistentRootRead(appRoot, inputs, () => acquireRootSources(appRoot, inputs));
  if (acquired.runtime.recorder !== undefined)
    yield* finishLoadStage(join(appRoot, ".lando.yml"), acquired.runtime.recorder);
  return acquired;
});

/** Acquire only a candidate canonical Landofile from its replacement bytes; no other layer is read. */
export const inspectLandofileCandidate = Effect.fn("Landofile.inspectCandidate")(function* (
  candidate: LandofileReplacement,
  inputs?: Pick<LandofileRuntimeInputs, "templates">,
) {
  const canonical = landofileLayerPaths(candidate.appRoot).find(({ layer }) => layer === "canonical");
  if (canonical === undefined || canonical.yamlPath !== candidate.targetFile)
    return yield* Effect.die("A Landofile candidate must replace the canonical YAML layer.");
  return yield* acquireRootSources(candidate.appRoot, inputs, {
    layers: [{ ...canonical, filePath: canonical.yamlPath }],
    contained: true,
    replacement: candidate,
  });
});

export const inspectLandofileRootLayers = Effect.fn("Landofile.inspectLayers")(function* (
  appRoot: string,
  inputs?: Pick<LandofileRuntimeInputs, "templates" | "snapshotBoundary">,
) {
  return yield* withConsistentRootRead(
    appRoot,
    inputs === undefined ? { readOnly: true } : { ...inputs, readOnly: true },
    () => acquireRootSources(appRoot, inputs),
  );
});

export const prepareRootSources = Effect.fn("Landofile.prepareSources")(function* ({
  runtime,
  sources,
}: Effect.Success<ReturnType<typeof acquireRootSources>>) {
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

export const prepareLandofileRootLayers = Effect.fn("Landofile.prepareLayers")(function* (
  appRoot: string,
  inputs?: LandofileRuntimeInputs,
) {
  const acquired = yield* withConsistentRootRead(appRoot, inputs, () => acquireRootSources(appRoot, inputs));
  return yield* prepareRootSources(acquired);
});

export const projectLandofileRootName = Effect.fnUntraced(function* (
  selection: { readonly appRoot: string; readonly canonicalPath: string } & NonNullable<
    Parameters<typeof acquireRootSources>[2]
  >,
  inputs: Pick<LandofileEvaluationInputs, "templates">,
) {
  const { appRoot, canonicalPath } = selection;
  const acquired = yield* acquireRootSources(appRoot, inputs, selection);
  const sources = acquired.sources.map(({ layer, source }) => {
    if (!isPlainRecord(source.value)) return { layer, source };
    const { name, recipe } = source.value;
    const value = {
      ...(Object.hasOwn(source.value, "name") ? { name } : {}),
      ...(Object.hasOwn(source.value, "recipe") ? { recipe } : {}),
    };
    return { layer, source: { ...source, value } };
  });
  // Includes cannot declare name or recipe; keeping only those fields makes this a local projection.
  const { prepared, runtime } = yield* prepareRootSources({ ...acquired, sources });
  const session = yield* createIncludeResolutionSession({ appRoot });
  const { document, scope } = yield* composePreparedLayers(prepared, runtime, { session });
  const { value } = yield* materializeLandofileLayer(canonicalPath, document, {
    ...scope,
    siteFilter: (site) => site.path[0] === "name",
  });
  if (runtime.recorder !== undefined) yield* finishLoadStage(canonicalPath, runtime.recorder);
  return typeof value.name === "string" ? value.name : undefined;
}, Effect.scoped);

// Every value as data: each field keeps its own schema, and no string is read as an expression.
const LandofileLayerData = Schema.make<Schema.Codec<unknown>>(
  deriveAuthoringAst(LandofileShape.ast, {
    partial: true,
    inert: true,
    directives: true,
    nativeDirectives: true,
    slotFor: (kind) => authoringExpressionSlot(kind).ast,
  }),
);

const decodeLayer = (schema: Schema.Codec<unknown>, file: string, value: unknown) =>
  Schema.decodeUnknownEffect(schema)(value, { errors: "all", onExcessProperty: "error" }).pipe(
    mapFailures((cause) => validationErrorFromCause(file, value, cause)),
  );

type ValuePath = readonly (string | number)[];

const samePath = (left: ValuePath, right: ValuePath) =>
  left.length === right.length && left.every((part, index) => part === right[index]);

/**
 * Authored expression text loading left in place for composition to resolve: a string the prepared
 * value holds unchanged from the authored one. Every string loading produced differs from it.
 */
const deferredSites = (prepared: unknown, authored: unknown, at: ValuePath = []): ValuePath[] => {
  if (typeof prepared === "string")
    return prepared === authored && containsExpressionOpener(prepared) ? [at] : [];
  const unwrap = (value: unknown) => (isLandofileOverride(value) ? value.value : value);
  const [value, source] = [unwrap(prepared), unwrap(authored)];
  if (Array.isArray(value) && Array.isArray(source))
    return value.flatMap((item, index) => deferredSites(item, source[index], [...at, index]));
  if (isPlainRecord(value) && isPlainRecord(source))
    return Object.keys(value).flatMap((key) => deferredSites(value[key], source[key], [...at, key]));
  return [];
};

/** Types of the prepared values, except at authored expression text the authored check admitted. */
const decodeLayerData = (file: string, value: unknown, deferred: readonly ValuePath[]) =>
  Schema.decodeUnknownEffect(LandofileLayerData)(value, { errors: "all", onExcessProperty: "error" }).pipe(
    Effect.asVoid,
    Effect.catch((cause) => {
      const error = validationErrorFromCause(file, value, cause, {
        keep: (path) => !deferred.some((site) => samePath(site, path)),
      });
      return error.issues.length === 0 ? Effect.void : Effect.fail(error);
    }),
  );

/**
 * Checks each root layer twice, by provenance: expressions only in the values as authored, where the
 * parser decodes escapes once, and types in the prepared values, where loaded results are data.
 */
export const validatePreparedAuthoringLayers = Effect.fnUntraced(function* (
  root: Effect.Success<ReturnType<typeof prepareLandofileRootLayers>>,
  includeMode: "conditional" | "all" = "conditional",
) {
  const forMode = (value: unknown) =>
    includeMode === "all" && isPlainRecord(value) ? withoutIncludeConditions(value) : value;
  const prepared = new Map(root.prepared.map(({ layer, landofile }) => [layer, landofile.value]));
  yield* Effect.forEach(root.sources, ({ layer, source }) => {
    const authored = forMode(source.value);
    const data = prepared.has(layer) ? forMode(prepared.get(layer)) : undefined;
    // The authored decode covers variants. Their payloads are not prepared until selection.
    const loaded =
      isPlainRecord(data) && Object.hasOwn(data, "variants")
        ? Object.fromEntries(Object.entries(data).filter(([key]) => key !== "variants"))
        : data;
    return rejectUnsupportedToolingFeatures(layer.filePath, authored).pipe(
      Effect.flatMap((candidate) => rejectComposeKeys(layer.filePath, candidate)),
      Effect.flatMap(() => decodeLayer(LandofileAuthoringFragmentNative, layer.filePath, authored)),
      Effect.flatMap(() =>
        prepared.has(layer)
          ? decodeLayerData(layer.filePath, loaded, deferredSites(loaded, authored))
          : Effect.void,
      ),
    );
  }).pipe(
    Effect.catchTag("LandofileValidationError", (error) =>
      classifyLoadFailure(error, {
        appRoot: root.runtime.appRoot,
        documents: root.rootDocuments,
        runtime: root.runtime,
      }),
    ),
  );
  return root;
});

export const evaluateLandofileRootLayers = Effect.fn("Landofile.evaluateLayers")(function* (
  appRoot: string,
  evaluation: {
    readonly session: IncludeResolutionSession;
    readonly inputs?: LandofileEvaluationInputs &
      Pick<LandofileRuntimeInputs, "snapshotBoundary" | "readOnly">;
    readonly selection?: Parameters<typeof acquireRootSources>[2];
  },
) {
  const acquired = yield* withConsistentRootRead(appRoot, evaluation.inputs, () =>
    acquireRootSources(appRoot, evaluation.inputs, evaluation.selection),
  );
  return yield* composeRootSources(acquired, evaluation);
});

const composeRootSources = Effect.fnUntraced(function* (
  acquired: Effect.Success<ReturnType<typeof acquireRootSources>>,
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

/** Recompile just the retained canonical source, with fresh diagnostics and no pin publication. */
export const checkCanonicalLandofile = (context: DialectLoadContext) =>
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
      { runtime, sources: [{ source, layer }], layers: [layer] },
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

/** Inspect ownership before candidate validation, using the exact bytes held by the editor. */
export const inspectReplacementSources = Effect.fn("Landofile.inspectReplacementSources")(function* (
  replacement: LandofileReplacement,
  inputs: LandofileRuntimeInputs,
) {
  const { appRoot } = replacement;
  const session = yield* createIncludeResolutionSession({ appRoot, ...inputs, readOnly: true });
  const { rootDocuments, documents, merged, runtime } = yield* evaluateLandofileRootLayers(appRoot, {
    session,
    inputs: { ...inputs, readOnly: true },
    selection: { contained: false, replacement },
  });
  return {
    documents: [...rootDocuments, ...documents.filter((source) => source.include !== undefined)],
    value: merged.value,
    complete: !runtime.recorder?.failures.length,
  };
}, Effect.scoped);

export const composeLandofileRootLayers = Effect.fn("Landofile.composeLayers")(function* (
  appRoot: string,
  inputs?: LandofileRuntimeInputs,
) {
  const session = yield* createIncludeResolutionSession({ appRoot, ...inputs });
  const evaluated = yield* evaluateLandofileRootLayers(appRoot, {
    session,
    ...(inputs === undefined ? {} : { inputs }),
  });
  if (evaluated.runtime.recorder !== undefined) {
    yield* finishLoadStage(join(appRoot, ".lando.yml"), evaluated.runtime.recorder);
    yield* Effect.forEach(evaluated.runtime.recorder.effectiveChecks, (check) => check);
  }
  return evaluated;
}, Effect.scoped);

export const composeProjectLandofileDocument = Effect.fnUntraced(function* (
  appRoot: string,
  layers: readonly { readonly layer: PresentLandofileLayer; readonly content: string }[],
  projectFiles: ProjectIncludeReader,
  onSkipNonLocalInclude?: () => void,
) {
  const context = {
    appRoot,
    compilationContext: captureCompilationContext(appRoot, {}),
    pendingSites: [],
    policy: { ...DEFAULT_LANDOFILE_LOAD_POLICY, allowFileAccess: false },
  };
  const prepared = yield* Effect.forEach(layers, ({ layer, content }) => {
    const directive = detectTemplateDirective(content);
    if (directive !== undefined && directive.engineId !== "none")
      return Effect.fail(
        new LandofileParseError({
          message: "Project context requires a declarative YAML Landofile.",
          filePath: layer.filePath,
          line: directive.lineIndex + 1,
          column: undefined,
          remediation: "Use a Landofile without a template directive.",
        }),
      );
    return prepareLandofileContent(layer.filePath, content, { ...context, layer: layer.layer }).pipe(
      Effect.map(({ value }) => ({ layer, landofile: value })),
    );
  });
  const session = yield* createIncludeResolutionSession({ appRoot, readOnly: true });
  const { document } = yield* composePreparedLayers(prepared, context, {
    session,
    projectFiles,
    ...(onSkipNonLocalInclude === undefined ? {} : { onSkipNonLocalInclude }),
  });
  return document;
}, Effect.scoped);
