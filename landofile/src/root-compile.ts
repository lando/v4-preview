import { join, resolve } from "node:path";
import { mapFailures } from "@lando/sdk/command-result";
import { LandofileParseError } from "@lando/sdk/errors";
import { containsExpressionOpener } from "@lando/sdk/expressions";
import { isLandofileOverride, isPlainRecord } from "@lando/sdk/landofile";
import {
  LandofileAuthoringFragmentNative,
  type LandofileLayer,
  LandofileShape,
  authoringExpressionSlot,
  deriveAuthoringAst,
} from "@lando/sdk/schema";
import { Effect, Result, Schema } from "effect";
import { checkCanonicalLandofile } from "./canonical-check.ts";
import { captureCompilationContext } from "./compilation.ts";
import { rejectComposeKeys } from "./compose/rejections.ts";
import { withoutIncludeConditions } from "./include-condition-shape.ts";
import type { ProjectIncludeReader } from "./include-context.ts";
import { assertUnderRoot } from "./include-guard.ts";
import { readFragment } from "./include-local.ts";
import { type IncludeResolutionSession, createIncludeResolutionSession } from "./include-session.ts";
import { type PresentLandofileLayer, landofileLayerPaths, presentLandofileLayers } from "./layers.ts";
import { fragmentIssues } from "./lint-fragments.ts";
import { loadContext, withConsistentRootRead } from "./load-context.ts";
import { DEFAULT_LANDOFILE_LOAD_POLICY, type LandofileLoadPolicy } from "./load-expression-file.ts";
import { finishLoadStage } from "./load-failures.ts";
import {
  checkInvalidAssignments,
  normalizeAssignmentDocument,
  recordInvalidAssignments,
} from "./normalize-environment-sites.ts";
import { composePreparedLayers } from "./pipeline/compose.ts";
import { type LandofileFinalizeOverrides, generatedLayerAt } from "./pipeline/finalize-overrides.ts";
import { classifyLoadFailure } from "./pipeline/legacy.ts";
import { finishClassifiedLoadStage } from "./pipeline/load-stage.ts";
import { materializeLandofileLayer, mergeRecipeLayers } from "./pipeline/materialize.ts";
import type { LandofileEvaluationInputs, LandofileRuntimeInputs } from "./ports.ts";
import { hostExpressionEnvironment } from "./recipe-expressions.ts";
import type { LandofileReplacement } from "./replacement.ts";
import { composeRootSources, prepareRootSources, sourceDocument } from "./root-sources.ts";
import { prepareLandofileContent, prepareLandofileSource } from "./source.ts";
import { detectTemplateDirective } from "./template-render.ts";
import { resolveToolingIncludes } from "./tooling-includes.ts";
import { rejectUnsupportedToolingFeatures } from "./tooling-unsupported.ts";
import { landofileValidationError, validationErrorFromCause } from "./validation.ts";

export { loadAuthoredDocuments } from "./authored-documents.ts";

/** The YAML text of root layers. */
export type LandofileLayerContents = ReadonlyMap<LandofileLayer, string>;

const layerContent = ({ layer }: PresentLandofileLayer, contents: LandofileLayerContents | undefined) => {
  const content = contents?.get(layer);
  return content === undefined ? undefined : { content };
};

const acquireRootSources = Effect.fn("Landofile.acquireSources")(function* (
  appRoot: string,
  inputs?: Partial<LandofileEvaluationInputs> & {
    readonly overrides?: LandofileFinalizeOverrides | undefined;
  },
  selection?: {
    readonly layers?: readonly PresentLandofileLayer[];
    readonly contained: boolean;
    readonly replacement?: LandofileReplacement;
    /** Content read in place of what the files of `layers` hold on disk. */
    readonly contents?: LandofileLayerContents;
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
  const templates = inputs?.templates ?? { modules: [] };
  const results = yield* Effect.forEach(layers, (layer) =>
    prepareLandofileSource(
      layer.filePath,
      { ...runtime, layer: layer.layer },
      selection?.replacement?.targetFile === layer.filePath
        ? { templates, sourceReplacement: selection.replacement }
        : {
            templates,
            sourceReplacement:
              layerContent(layer, selection?.contents) ?? generatedLayerAt(layer.filePath, inputs?.overrides),
          },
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
            checkCanonicalLandofile,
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

/** Acquire an app root as if its layers were exactly these, whatever its files hold. */
export const inspectLandofileLayerContents = Effect.fn("Landofile.inspectLayerContents")(function* (
  appRoot: string,
  contents: LandofileLayerContents,
  inputs?: Pick<LandofileRuntimeInputs, "templates">,
) {
  const layers = landofileLayerPaths(appRoot)
    .filter(({ layer }) => contents.has(layer))
    .map((position) => ({ ...position, filePath: position.yamlPath }));
  return yield* acquireRootSources(appRoot, inputs, { layers, contained: false, contents });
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
        checkCanonicalLandofile,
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
      Pick<LandofileRuntimeInputs, "snapshotBoundary" | "readOnly"> &
      Parameters<typeof acquireRootSources>[1];
    readonly selection?: Parameters<typeof acquireRootSources>[2];
  },
) {
  const acquired = yield* withConsistentRootRead(appRoot, evaluation.inputs, () =>
    acquireRootSources(appRoot, evaluation.inputs, evaluation.selection),
  );
  return yield* composeRootSources(acquired, evaluation);
});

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
    recordInvalidAssignments(evaluated.merged, evaluated.runtime.recorder, "merged");
    yield* finishClassifiedLoadStage(join(appRoot, ".lando.yml"), evaluated.runtime.recorder, {
      appRoot,
      documents: evaluated.rootDocuments,
      checkCanonicalLandofile,
      runtime: evaluated.runtime,
    });
    yield* Effect.forEach(evaluated.runtime.recorder.effectiveChecks, (check) => check);
  }
  return evaluated;
}, Effect.scoped);

interface ComposeInput {
  readonly layers: readonly { readonly layer: PresentLandofileLayer; readonly content: string }[];
  readonly env: Readonly<Record<string, string>>;
  readonly policy: LandofileLoadPolicy;
  readonly projectFiles: ProjectIncludeReader;
  readonly onSkipNonLocalInclude?: (() => void) | undefined;
}

const composeLayerContents = Effect.fnUntraced(function* (appRoot: string, input: ComposeInput) {
  const context = {
    appRoot,
    compilationContext: captureCompilationContext(appRoot, input.env),
    pendingSites: [],
    policy: input.policy,
  };
  const prepared = yield* Effect.forEach(input.layers, ({ layer, content }) => {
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
  return yield* composePreparedLayers(prepared, context, {
    session,
    projectFiles: input.projectFiles,
    ...(input.onSkipNonLocalInclude === undefined
      ? {}
      : { onSkipNonLocalInclude: input.onSkipNonLocalInclude }),
  });
}, Effect.scoped);

export const composeProjectLandofileDocument = Effect.fnUntraced(function* (
  appRoot: string,
  layers: ComposeInput["layers"],
  projectFiles: ProjectIncludeReader,
  options?: { readonly offlineComparison: { readonly onSkipNonLocalInclude: () => void } },
) {
  const { document } = yield* composeLayerContents(appRoot, {
    layers,
    env: {},
    policy: { ...DEFAULT_LANDOFILE_LOAD_POLICY, allowFileAccess: false },
    projectFiles,
    ...options?.offlineComparison,
  });
  // Only the gap-aware --add comparison can use an intact assignment list as-is.
  yield* options?.offlineComparison === undefined
    ? checkInvalidAssignments(normalizeAssignmentDocument(document))
    : checkInvalidAssignments(document, undefined, "merged");
  return document;
});

/**
 * Read the local files that the given layers include, as a load does, and return their paths. Nothing is
 * fetched or written.
 */
export const checkLocalIncludes = Effect.fn("Landofile.checkLocalIncludes")(function* (
  appRoot: string,
  layers: ComposeInput["layers"],
) {
  const { policy } = yield* loadContext(appRoot);
  const { document, scope } = yield* composeLayerContents(appRoot, {
    layers,
    env: hostExpressionEnvironment(),
    policy,
    projectFiles: (sourceRoot, source) =>
      Effect.tryPromise({
        try: async () => {
          const filePath = await assertUnderRoot(appRoot, resolve(sourceRoot, source), source);
          return { ...(await readFragment(filePath, source)), filePath };
        },
        catch: (cause) => cause,
      }),
    onSkipNonLocalInclude: () => {},
  });
  const normalized = normalizeAssignmentDocument(document);
  yield* checkInvalidAssignments(normalized);
  const acquired = yield* materializeLandofileLayer(join(appRoot, ".lando.yml"), normalized, {
    ...scope,
    siteFilter: ({ path: [key] }) => key === "includes" || key === "toolingIncludes",
  });
  const tooling = yield* resolveToolingIncludes({
    document: acquired,
    loadScope: scope,
    appRoot,
    sourceRoot: appRoot,
    loadPolicy: policy,
  });
  for (const source of document.provenance.documents) {
    if (source.include === undefined) continue;
    const issues = fragmentIssues(source).issues.filter(({ severity }) => severity === "error");
    if (issues.length > 0)
      return yield* Effect.fail(
        landofileValidationError(
          source.file,
          issues.map(({ path, message }) => ({ path, message })),
        ),
      );
  }
  return [
    ...document.provenance.documents.flatMap(({ include, file }) => (include === undefined ? [] : [file])),
    ...tooling.localFragmentPaths,
  ];
});
