import { dirname } from "node:path";
import type { LandofileFormConflictError, LandofileNotFoundError } from "@lando/sdk/errors";
import { landofileLoadFailures } from "@lando/sdk/errors";
import { isMarkedLando4 } from "@lando/sdk/landofile";
import {
  type ConfigLintResult,
  type ConfigLintSkip,
  type ConfigLintViolation,
  type LoadScopedLandofile,
  ServiceName,
  authoredProbeTargetError,
} from "@lando/sdk/schema";
import { Effect, Result, type Scope } from "effect";
import { folderAppName } from "./app-name.ts";
import { checkCanonicalLandofile } from "./canonical-check.ts";
import { createIncludeResolutionSession } from "./include-session.ts";
import type { PresentLandofileLayer } from "./layers.ts";
import { scopeAssignmentValueFindings } from "./lint-deferred-expressions.ts";
import { type LandofileLintDiagnostic, overlapsUnavailable } from "./lint-diagnostic.ts";
import { fragmentIssues, isToolingRefusal, unreportedToolingRefusals } from "./lint-fragments.ts";
import { healthcheckWarnings } from "./lint-healthcheck.ts";
import { loadFailureViolation } from "./lint-load-failure.ts";
import { deferredRefusalFinding, loadIssueFinding } from "./lint-load-findings.ts";
import { mergeLoadFindings } from "./lint-merge.ts";
import { secretLiteralFiles, secretLiteralWarnings } from "./lint-secret-literals.ts";
import {
  type UnavailableSkipFact,
  blockedLoadSkip,
  renderSkips,
  unavailableEntryFacts,
  unavailableIncludeFact,
  unavailableIncludeOf,
} from "./lint-skips.ts";

export {
  type UnavailableSkipFact,
  refusedPathKey,
  renderSkips,
  unavailableEntryFacts,
} from "./lint-skips.ts";
export type { LandofileReplacement } from "./replacement.ts";
export { unavailableEntryPath } from "./validation-path.ts";

import { attributeLintIssue } from "./lint-source.ts";
import { type SurvivingServiceType, survivingRootServiceTypes } from "./lint-surviving-types.ts";
import { appNameOf } from "./lint-violations.ts";
import type { LoadFailureRecorder, RecordedLoadFailure } from "./load-failures.ts";
import { checkLocalOverrideGit } from "./local-override-git.ts";
import { composePreparedLayers } from "./pipeline/compose.ts";
import { finalizeLandofile } from "./pipeline/finalize.ts";
import { classifyLoadFailure } from "./pipeline/legacy.ts";
import type { LandofileRuntimeInputs, TemplateEngineInputs } from "./ports.ts";
import type { AuthoredDocument, SourceDocument } from "./provenance.ts";
import type { LandofileReplacement } from "./replacement.ts";
import {
  type LandofileLayerContents,
  inspectLandofileCandidate,
  inspectLandofileLayerContents,
  inspectLandofileRootLayers,
} from "./root-compile.ts";
import { prepareRootSources } from "./root-sources.ts";
import { findDiscoveredLandofilePath } from "./service.ts";
import { pathsOverlap, probeTargetIsBlocked } from "./validation-path.ts";

export { type LoadUnavailableSite, overlapsUnavailable } from "./lint-diagnostic.ts";
export { mergeLintFindings } from "./lint-merge.ts";
export { attributeEffectiveLintIssue, attributeLintIssue } from "./lint-source.ts";
export { checkLocalOverrideGit } from "./local-override-git.ts";

const violationSourceFile = (violation: ConfigLintViolation): string | undefined => {
  const { source } = violation;
  if (source === undefined || source.layer === "script" || !("file" in source)) return undefined;
  return source.file;
};

/**
 * Primary file for a config lint report: the first non-script error's file when any error exists,
 * or the first non-script warning's file when valid, otherwise the discovered Landofile.
 */
export const primaryLintFile = (violations: ReadonlyArray<ConfigLintViolation>, fallback: string): string => {
  const errors = violations.filter((violation) => violation.severity === "error");
  const warnings = violations.filter((violation) => violation.severity === "warning");
  const candidates = errors.length > 0 ? errors : warnings;
  for (const violation of candidates) {
    const sourceFile = violationSourceFile(violation);
    if (sourceFile !== undefined) return sourceFile;
  }
  return fallback;
};

export interface LintLandofileOptions {
  readonly cwd?: string;
  readonly templates?: TemplateEngineInputs;
  /**
   * Lint these canonical Landofile bytes instead of discovering a Landofile: no other layer is
   * read, includes use only cached sources, and nothing is fetched or written.
   */
  readonly candidate?: LandofileReplacement;
  /** Lint the app as if its root held exactly these YAML layers. Nothing is fetched or written. */
  readonly layers?: LandofileLayerContents;
}
export interface LandofileLintSnapshot {
  readonly result: ConfigLintResult;
  readonly documents: readonly SourceDocument[];
  readonly recipe: unknown;
  /** `result.skipped` before its one bound, for a caller that adds omissions of its own. */
  readonly skipFacts: {
    readonly entries: readonly UnavailableSkipFact[];
    readonly trailing: readonly ConfigLintSkip[];
    /** What this load refused as outside its candidate (`LoadFailureRecorder.refusedReads`). */
    readonly refused: ReadonlySet<string>;
  };
  readonly landofilePath: string;
  readonly resolved?: LoadScopedLandofile;
  readonly diagnostic?: LandofileLintDiagnostic;
  readonly survivingServiceTypes?: readonly SurvivingServiceType[];
}

// Effect.fn infers the call signature from its combinators, so the scope combinator restates the args.
const scopedSnapshot = <A, E>(
  effect: Effect.Effect<A, E, Scope.Scope>,
  _options: LintLandofileOptions = {},
  _inputs?: LandofileRuntimeInputs,
) => Effect.scoped(effect);

export const lintLandofileSnapshot = Effect.fn("Landofile.lintSnapshot")(function* (
  options: LintLandofileOptions = {},
  inputs?: LandofileRuntimeInputs,
): Effect.fn.Return<LandofileLintSnapshot, LandofileNotFoundError | LandofileFormConflictError, Scope.Scope> {
  const templates = options.templates ?? inputs?.templates;
  const candidate = options.candidate;
  const file =
    candidate === undefined
      ? (yield* findDiscoveredLandofilePath(options.cwd)).filePath
      : candidate.targetFile;
  let layers: readonly PresentLandofileLayer[] = [];
  let documents: readonly SourceDocument[] = [];
  let knownDocuments: ReadonlySet<SourceDocument> = new Set();
  let scope: "fragment" | "effective" = "fragment";
  const violations: ConfigLintViolation[] = [];
  const assignmentValueFindings: ConfigLintViolation[] = [];
  const inspectFragments = (sources: readonly SourceDocument[]) =>
    sources.flatMap((source) => {
      const fragment = fragmentIssues(source);
      assignmentValueFindings.push(...fragment.assignmentValueFindings);
      return fragment.issues;
    });
  let recorder: LoadFailureRecorder | undefined;
  let composed: Record<string, unknown> | undefined;
  let assembled: AuthoredDocument | undefined;
  let diagnostic: LandofileLintDiagnostic | undefined;
  let blockedLoad: RecordedLoadFailure | undefined;
  let survivingServiceTypes: readonly SurvivingServiceType[] = [];
  let skipped: readonly ConfigLintSkip[] | undefined;
  const includeSkips: UnavailableSkipFact[] = [];
  // A lint that never fetches skips an include its cache lacks; any other lint reports the failure.
  const readOnly = candidate !== undefined || options.layers !== undefined || inputs?.readOnly === true;
  const finalized = yield* Effect.gen(function* () {
    const layerInputs = templates === undefined ? inputs : { ...inputs, templates };
    const acquired =
      candidate !== undefined
        ? yield* inspectLandofileCandidate(candidate, layerInputs)
        : options.layers !== undefined
          ? yield* inspectLandofileLayerContents(dirname(file), options.layers, layerInputs)
          : yield* inspectLandofileRootLayers(dirname(file), layerInputs);
    layers = acquired.layers;
    recorder = acquired.runtime.recorder;
    const { prepared, rootDocuments } = yield* prepareRootSources(acquired);
    documents = rootDocuments;
    violations.push(...inspectFragments(documents));
    scope = "effective";
    const session = yield* createIncludeResolutionSession({
      appRoot: dirname(file),
      ...inputs,
      readOnly,
    });
    const { document: merged, scope: loadScope } = yield* composePreparedLayers(prepared, acquired.runtime, {
      session,
      ...(inputs === undefined ? {} : { inputs }),
    });
    composed = merged.value;
    const roots = new Set(documents.map((document) => document.file));
    const retained = merged.provenance.documents;
    violations.push(...inspectFragments(retained.filter((document) => !roots.has(document.file))));
    documents = retained;
    knownDocuments = new Set(documents);
    const dialect = {
      appRoot: dirname(file),
      documents: rootDocuments,
      checkCanonicalLandofile,
      runtime: acquired.runtime,
      inputs: layerInputs,
    };
    const effective = yield* finalizeLandofile(file, merged, {
      scope: loadScope,
      appRoot: dirname(file),
      dialect,
      recorder: acquired.runtime.recorder,
      pendingSites: acquired.runtime.pendingSites,
      loadPolicy: acquired.runtime.policy,
      logger: acquired.runtime.logger,
      onAssembled: (document) => {
        assembled = document;
      },
      onDiagnostic: (value) => {
        diagnostic = value;
      },
      onLoadBlocked: (cause) => {
        blockedLoad = cause;
      },
      ...(templates?.context?.env === undefined ? {} : { env: templates.context.env }),
    }).pipe(
      Effect.catchTag(["LandofileParseError", "LandofileValidationError"], (error) =>
        classifyLoadFailure(error, dialect),
      ),
      Effect.result,
    );
    if (Result.isFailure(effective) && blockedLoad?.kind === "missing-content" && assembled !== undefined)
      survivingServiceTypes = survivingRootServiceTypes(assembled, acquired.layers);
    const finalizedDocuments = merged.provenance.documents;
    violations.push(
      ...inspectFragments(finalizedDocuments.filter((document) => !knownDocuments.has(document))),
    );
    documents = finalizedDocuments;
    const available = Result.isSuccess(effective) ? effective.success : diagnostic?.landofile;
    const unavailable = diagnostic?.unavailable ?? [];
    if (available !== undefined) violations.push(...healthcheckWarnings(merged, unavailable));
    for (const [name, service] of Object.entries(available?.document.services ?? {})) {
      for (const role of ["healthcheck", "readiness"] as const) {
        const probe = service[role];
        if (probe === undefined || overlapsUnavailable(["services", name, role], unavailable)) continue;
        if (
          available?.pendingSites.length &&
          probeTargetIsBlocked(["services", name, role], (path) =>
            available.pendingSites.some((site) => pathsOverlap(site.path, path)),
          )
        )
          continue;
        const invalid = authoredProbeTargetError(probe, ServiceName.make(name), role);
        if (invalid === undefined) continue;
        violations.push(
          attributeLintIssue(
            {
              rule: `${role}.execution-target`,
              severity: "error",
              path: ["services", name, role],
              message: invalid.message,
              suggestion: invalid.remediation,
            },
            "effective",
            documents,
          ),
        );
      }
    }
    return yield* Effect.fromResult(effective);
  }).pipe(Effect.result);
  const {
    failures: recordedFailures = [],
    entries: loadEntries = [],
    deferredRefusals = [],
    refusedReads = new Set<string>(),
  } = recorder ?? {};
  const unavailableInclude = (error: { readonly _tag: string }) =>
    readOnly ? unavailableIncludeOf(error, refusedReads) : undefined;
  if (Result.isFailure(finalized)) {
    if (finalized.failure._tag === "LandofileFormConflictError") return yield* Effect.fail(finalized.failure);
    const errors =
      finalized.failure._tag === "LandofileLoadError"
        ? landofileLoadFailures(finalized.failure)
        : [finalized.failure];
    // An uncached include reports its own skip; it is a coverage gap, not a failed load.
    if (
      diagnostic === undefined &&
      errors[0] !== undefined &&
      !errors.every((error) => unavailableInclude(error) !== undefined)
    ) {
      skipped = [
        blockedLoadSkip({ failure: errors[0], recorded: blockedLoad, context: { file, scope, documents } }),
      ];
    }
    // A refused root stops finalization before the composed value exists; the assembled
    // document still holds the tooling tasks the include contributed.
    const assembledValue = assembled?.value ?? composed;
    const assembledDocuments = assembled?.provenance.documents ?? documents;
    violations.push(
      ...inspectFragments(assembledDocuments.filter((document) => !knownDocuments.has(document))),
    );
    if (
      deferredRefusals.length > 0 ||
      errors.some((error) => isToolingRefusal(assembledValue, violations, error))
    )
      violations.push(...unreportedToolingRefusals(assembledValue, violations, assembledDocuments));
    for (const error of errors) {
      // A rejected Compose key or refused tooling key already has a located finding; a pathless copy only repeats it.
      const reportedRejection =
        (error._tag === "ComposeKeyRejectedError" &&
          violations.some((violation) => violation.rule === "landofile.compose-rejection")) ||
        isToolingRefusal(assembledValue, violations, error) ||
        deferredRefusals.some((refusal) => refusal.error === error);
      if (error._tag === "LandofileValidationError")
        violations.push(
          ...error.issues.map((issue) =>
            attributeLintIssue(
              recordedFailures.includes(error) ? loadIssueFinding(issue) : issue,
              "effective",
              documents,
            ),
          ),
        );
      else {
        const unavailable = unavailableInclude(error);
        if (unavailable !== undefined) includeSkips.push(unavailableIncludeFact(unavailable, file));
        else if (!reportedRejection) violations.push(loadFailureViolation(error, { file, scope, documents }));
      }
    }
  }
  // Each file is read as authored, so a load failure elsewhere does not hide its literals.
  const literalFiles = secretLiteralFiles(
    assembled?.provenance.documents ?? documents,
    assembled?.value ?? composed,
    recordedFailures.length === 0 && blockedLoad === undefined,
  );
  const { states, warnings } = yield* checkLocalOverrideGit(
    dirname(file),
    candidate === undefined ? inputs?.ports.gitFileStates : undefined,
    {
      layers,
      credentialFiles: new Set(literalFiles.map(({ source }) => source.file)),
    },
  );
  violations.push(...secretLiteralWarnings(literalFiles, states, dirname(file)));
  for (const { file, layer, reason, message, suggestion } of warnings)
    violations.push({
      rule: "landofile.local-override-git",
      reason,
      severity: "warning",
      path: [],
      message,
      suggestion,
      scopes: ["fragment"],
      source: { file, layer, path: [] },
    });
  violations.push(
    ...scopeAssignmentValueFindings(assignmentValueFindings, loadEntries),
    ...deferredRefusals.map((refusal) =>
      attributeLintIssue(deferredRefusalFinding(refusal), "fragment", documents),
    ),
  );
  const failure = Result.isFailure(finalized) ? finalized.failure : undefined;
  // Lando 4's rules don't apply to a file that has to be converted first.
  const legacyFiles =
    failure?._tag === "LandofileDialectMixError"
      ? [failure.conflictingLayer]
      : failure?._tag === "Lando3LandofileDetected"
        ? documents
            .filter(
              // Conversion refuses a Lando 4 file with an error in it, so its errors have to show.
              ({ include, content, document }) => include === undefined && !isMarkedLando4(content, document),
            )
            .map((source) => source.file)
        : undefined;
  const unique = mergeLoadFindings(
    legacyFiles === undefined
      ? violations
      : violations.filter(
          (violation) =>
            !legacyFiles.some((source) => source === violationSourceFile(violation)) ||
            violation.reason === failure?._tag ||
            violation.severity !== "error",
        ),
  );
  const app = Result.isSuccess(finalized)
    ? finalized.success.document.name
    : (documents.map((source) => appNameOf(source.document)).findLast((name) => name !== undefined) ??
      (yield* folderAppName(dirname(file))));
  const primary = primaryLintFile(unique, file);
  // An unavailable entry already says why a load stopped short; otherwise a failed load says it.
  const entries = [...includeSkips, ...unavailableEntryFacts(diagnostic?.unavailable ?? [], refusedReads)];
  const trailing = diagnostic?.unavailable.length ? [] : (skipped ?? []);
  skipped = renderSkips(entries, trailing);
  return {
    documents,
    recipe: composed?.recipe,
    skipFacts: { entries, trailing, refused: refusedReads },
    landofilePath: file,
    result: {
      app,
      file: primary,
      landofile: file,
      valid: !unique.some((issue) => issue.severity === "error"),
      violations: unique,
      ...(skipped === undefined ? {} : { skipped }),
    },
    ...(Result.isSuccess(finalized) ? { resolved: finalized.success } : {}),
    ...(diagnostic === undefined ? {} : { diagnostic }),
    ...(survivingServiceTypes.length === 0 ? {} : { survivingServiceTypes }),
  };
}, scopedSnapshot);

export const lintLandofile = (options: LintLandofileOptions = {}, inputs?: LandofileRuntimeInputs) =>
  lintLandofileSnapshot(options, inputs).pipe(Effect.map(({ result }) => result));
