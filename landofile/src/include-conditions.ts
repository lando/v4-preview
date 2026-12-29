import { dirname, isAbsolute } from "node:path";
import { ConfigExpressionError } from "@lando/sdk/errors";
import { parseLandofileValueEither } from "@lando/sdk/expressions";
import {
  type ValueOrigins,
  isLandofileOverride,
  isPlainRecord,
  mergeValuesWithOrigins,
  override,
  valueOriginAt,
  withValueOrigins,
} from "@lando/sdk/landofile";
import { decideAuthoredValue } from "@lando/sdk/landofile/execution-sites";
import { LandofileShape } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { authoredSiteId, consumeSites } from "./compiled-sites.ts";
import { recordExpressionEnvironment } from "./environment-dependencies.ts";
import { conditionPath, hasIncludeConditions, withoutIncludeCondition } from "./include-condition-shape.ts";
import type { ResolveLandofileIncludesOptions } from "./include-context.ts";
import { resolveLandofileLoadExpressions } from "./load-expression.ts";
import type { LandofileLoadPolicy, LandofileLoadSource } from "./load-expression-file.ts";
import { expressionRefusal, parseRefusal } from "./load-expression-refusal.ts";
import {
  type LoadFailureRecorder,
  createLoadFailureRecorder,
  finishLoadStage,
  loadPathBlocked,
} from "./load-failures.ts";
import { type LandofileLoadScope, materializeLandofileLayer } from "./pipeline/materialize.ts";
import { type AuthoredDocument, type AuthoredOrigin, normalizeReferencedFiles } from "./provenance.ts";
import { routeUrlSiteError } from "./route-url-expression.ts";
import { toolingIncludeIdentity } from "./tooling-include-source-roots.ts";
import { unsupportedSecretReferenceError } from "./unsupported-secret-reference.ts";

export interface IncludeMaterializationContext {
  readonly source: LandofileLoadSource;
  readonly policy: LandofileLoadPolicy;
  readonly scope: LandofileLoadScope;
  readonly onRelaxedRead?: ResolveLandofileIncludesOptions["onRelaxedRead"];
}

interface ConditionTarget {
  readonly key: "includes" | "variants";
  readonly part: number;
  readonly value: unknown;
}

const includeCandidates = (source: AuthoredDocument) => {
  const { includes } = source.value;
  const origins = source.provenance.origins;
  const node = origins.children.get("includes");
  const projection = mergeValuesWithOrigins(
    LandofileShape,
    withValueOrigins({}, () => origins.source),
    {
      value: { includes },
      origins: { ...origins, children: new Map(node === undefined ? [] : [["includes", node]]) },
    },
  );
  const projected = isPlainRecord(projection.value) ? projection.value.includes : undefined;
  const entries: readonly unknown[] = Array.isArray(projected) ? projected : [];
  const candidates: AuthoredDocument = {
    value: projected === undefined ? {} : { includes: projected },
    provenance: { ...source.provenance, origins: projection.origins },
  };
  return {
    targets: entries.map((value, part) => ({ key: "includes" as const, part, value })),
    candidates,
  };
};

export const materializeConditions = Effect.fnUntraced(function* (
  candidates: AuthoredDocument,
  targets: readonly ConditionTarget[],
  scope: LandofileLoadScope &
    Required<Pick<LandofileLoadScope, "pendingSites">> & { readonly recorder: LoadFailureRecorder },
) {
  if (scope.includeMode === "all") return candidates;
  const { recorder } = scope;
  const conditionIds = new Set<string>();
  for (const { key, part, value } of targets) {
    if (!isPlainRecord(value) || typeof value.when !== "string") continue;
    const node = valueOriginAt(candidates.provenance.origins, [key, part]);
    const source = node.children.get("when")?.source ?? {
      ...node.source,
      path: [...node.source.path, "when"],
    };
    if (loadPathBlocked(recorder, source)) continue;
    const id = authoredSiteId(source);
    conditionIds.add(id);
    if (scope.pendingSites.some((site) => site.id === id)) continue;
    const parsed = parseLandofileValueEither(value.when, { filePath: source.file });
    if (Result.isFailure(parsed)) {
      recorder.record(
        parseRefusal({ sourcePath: source.file, layer: source.layer }, source.path, {
          message: parsed.failure.message,
          suggestion: parsed.failure.remediation,
        }),
        { kind: "missing-content", source },
      );
      continue;
    }
    const routeError = routeUrlSiteError(parsed.success, source);
    if (routeError !== undefined) {
      recorder.record(routeError, { kind: "missing-content", source });
      continue;
    }
    const decision = decideAuthoredValue(value.when, source.path, { filePath: source.file });
    if (decision._tag === "Refused" && decision.refusal.reason === "expression") {
      recorder.record(
        expressionRefusal({ sourcePath: source.file, layer: source.layer }, source.path, decision.refusal),
        { kind: "missing-content", source },
      );
      continue;
    }
    const environment = scope.environmentRecorder;
    if (environment !== undefined)
      for (const name of recordExpressionEnvironment(environment, parsed.success))
        environment.loadReads.push({ name, source });
    const references = parsed.success.segments.flatMap((segment) =>
      segment.kind === "SecretRefSegment" ? [segment.name] : [],
    );
    if (references.length > 0) {
      recorder.record(unsupportedSecretReferenceError({ source, references, value: value.when }), {
        kind: "missing-content",
        source,
      });
      continue;
    }
    scope.pendingSites.push({ id, path: [key, part, "when"], source, template: parsed.success });
  }
  const file = candidates.provenance.origins.source.file;
  const materialized = yield* materializeLandofileLayer(file, candidates, {
    ...scope,
    siteFilter: (site) => conditionPath(site.path),
  });
  for (let index = scope.pendingSites.length - 1; index >= 0; index--)
    if (conditionIds.has(scope.pendingSites[index]?.id ?? "")) scope.pendingSites.splice(index, 1);
  return materialized;
});

/**
 * Which tooling include an entry names, with recipe and env expressions in its namespace and source
 * read. A skipped entry reads no files and never fails the load, so text that cannot be read stays as
 * written and matches nothing.
 */
const toolingIdentity = Effect.fnUntraced(function* (
  entry: unknown,
  context: IncludeMaterializationContext,
  origin: AuthoredOrigin,
) {
  if (!isPlainRecord(entry) || entry.kind !== "tooling") return undefined;
  const resolved = yield* resolveLandofileLoadExpressions({
    value: { namespace: entry.namespace, source: entry.source },
    source: { ...context.source, sourcePath: origin.file, layer: origin.layer },
    policy: { ...context.policy, allowFileAccess: false },
    recorder: createLoadFailureRecorder(),
    pendingSites: [],
    environmentRecorder: context.scope.environmentRecorder,
  });
  const { env, recipe } = context.scope;
  const read = consumeSites({
    document: resolved.value,
    pendingSites: resolved.pendingSites,
    context: { env, recipe },
    scopes: ["recipe", "env"],
  });
  const named = Result.isSuccess(read) ? read.success.document : resolved.value;
  if (!isPlainRecord(named) || typeof named.source !== "string") return undefined;
  const namespace = typeof named.namespace === "string" ? named.namespace : undefined;
  return toolingIncludeIdentity({ namespace, source: named.source }, context.source.sourceRoot);
});

export const materializeIncludeConditions = Effect.fnUntraced(function* (
  source: AuthoredDocument,
  context: IncludeMaterializationContext,
) {
  const document = source.value;
  if (!hasIncludeConditions(document)) return source;
  const { targets, candidates } = includeCandidates(source);
  if (!targets.some(({ value }) => isPlainRecord(value) && Object.hasOwn(value, "when"))) return source;
  const recorder = context.scope.recorder ?? createLoadFailureRecorder();
  const scope = { ...context.scope, recorder, pendingSites: context.scope.pendingSites ?? [] };
  const origins = source.provenance.origins;
  const materialized = yield* materializeConditions(candidates, targets, scope);
  const materializedValue = materialized.value;
  const children = new Map(origins.children);
  const includes: unknown[] = [];
  const includeOrigins = new Map<string | number, ValueOrigins<AuthoredOrigin>>();
  const dependencies = [...source.provenance.referencedFiles];
  const skipped = new Set<string>();
  const disabledTooling = new Set<string>();
  for (const target of targets) {
    const node = valueOriginAt(candidates.provenance.origins, [target.key, target.part]);
    const container = materializedValue.includes;
    const entry: unknown = Array.isArray(container) ? container[target.part] : target.value;
    const conditional = isPlainRecord(entry) && Object.hasOwn(entry, "when");
    if (conditional && scope.includeMode !== "all") {
      if (entry.when === false) {
        skipped.add(node.source.file);
        const key = yield* toolingIdentity(entry, context, node.source);
        if (key !== undefined) disabledTooling.add(key);
        continue;
      }
      if (loadPathBlocked(recorder, node.source)) continue;
    }
    if (conditional && scope.includeMode !== "all" && typeof entry.when !== "boolean") {
      const source = node.children.get("when")?.source ?? {
        ...node.source,
        path: [...node.source.path, "when"],
      };
      recorder.record(
        new ConfigExpressionError({
          message: "An include condition must resolve to a boolean.",
          path: source.path,
          source,
          filePath: source.file,
          expression: String(entry.when),
          remediation: "Use a boolean or a whole-value boolean expression over recipe and env.",
        }),
        { kind: "missing-content", source },
      );
      continue;
    }
    let accepted = entry;
    let acceptedOrigins = node;
    if (conditional) {
      const rest = withoutIncludeCondition(entry);
      const fields = new Map(node.children);
      fields.delete("when");
      acceptedOrigins = { ...node, children: fields };
      const resolved = yield* resolveLandofileLoadExpressions({
        value: rest,
        source: {
          ...context.source,
          sourcePath: node.source.file,
          sourceRoot: isAbsolute(node.source.file) ? dirname(node.source.file) : context.source.sourceRoot,
          layer: node.source.layer,
        },
        policy: context.policy,
        recorder,
        pendingSites: scope.pendingSites,
        pathPrefix: node.source.path,
        environmentRecorder: scope.environmentRecorder,
      });
      accepted = resolved.value;
      dependencies.push(...resolved.dependencies);
      const onRelaxedRead = context.onRelaxedRead;
      if (onRelaxedRead !== undefined)
        yield* Effect.forEach(resolved.relaxedReads, (read) =>
          onRelaxedRead({
            ...read,
            sourcePath: node.source.file,
            appRoot: context.source.appRoot,
          }),
        );
    }
    includeOrigins.set(includes.length, acceptedOrigins);
    includes.push(accepted);
  }
  // Entries of one file are siblings: an enabled one keeps the include its disabled sibling names.
  if (disabledTooling.size > 0)
    for (const entry of includes) {
      const key = yield* toolingIdentity(entry, context, origins.source);
      if (key !== undefined) disabledTooling.delete(key);
    }
  const result: Record<string, unknown> = {
    ...document,
    includes: isLandofileOverride(document.includes) ? override(includes) : includes,
  };
  const node = origins.children.get("includes");
  if (node !== undefined) children.set("includes", { ...node, children: includeOrigins });
  if (context.scope.recorder === undefined) yield* finishLoadStage(context.source.sourcePath, recorder);
  return {
    value: result,
    provenance: {
      ...materialized.provenance,
      ...(disabledTooling.size === 0 ? {} : { disabledTooling }),
      documents: materialized.provenance.documents.map((document) =>
        skipped.has(document.file) ? { ...document, hasSkippedInclude: true as const } : document,
      ),
      origins: { ...origins, children },
      referencedFiles: normalizeReferencedFiles(dependencies),
    },
  };
});
