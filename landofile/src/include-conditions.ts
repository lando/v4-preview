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
import { authoredSiteId } from "./compiled-sites.ts";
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
import { unsupportedSecretReferenceError } from "./unsupported-secret-reference.ts";

export interface IncludeMaterializationContext {
  readonly source: LandofileLoadSource;
  readonly policy: LandofileLoadPolicy;
  readonly scope: LandofileLoadScope;
  readonly onRelaxedRead?: ResolveLandofileIncludesOptions["onRelaxedRead"];
}

interface ConditionTarget {
  readonly key: "includes" | "toolingIncludes" | "variants";
  readonly part: string | number;
  readonly value: unknown;
}

const includeCandidates = (source: AuthoredDocument) => {
  const document = source.value;
  const origins = source.provenance.origins;
  const projection = mergeValuesWithOrigins(
    LandofileShape,
    withValueOrigins({}, () => origins.source),
    {
      value: Object.fromEntries(
        ["includes", "toolingIncludes"].flatMap((key) =>
          Object.hasOwn(document, key) ? [[key, document[key]]] : [],
        ),
      ),
      origins: {
        ...origins,
        children: new Map(
          (["includes", "toolingIncludes"] as const).flatMap((key) => {
            const node = origins.children.get(key);
            return node === undefined ? [] : [[key, node] as const];
          }),
        ),
      },
    },
  );
  const projected = isPlainRecord(projection.value) ? projection.value : {};
  const targets: {
    readonly key: "includes" | "toolingIncludes";
    readonly part: string | number;
    readonly value: unknown;
  }[] = [
    ...(Array.isArray(projected.includes)
      ? projected.includes.map((value: unknown, index) => ({
          key: "includes" as const,
          part: index,
          value,
        }))
      : []),
    ...(isPlainRecord(projected.toolingIncludes)
      ? Object.entries(projected.toolingIncludes).map(([part, value]) => ({
          key: "toolingIncludes" as const,
          part,
          value,
        }))
      : []),
  ];
  const candidates: AuthoredDocument = {
    value: {
      ...document,
      ...(projected.includes === undefined ? {} : { includes: projected.includes }),
      ...(projected.toolingIncludes === undefined ? {} : { toolingIncludes: projected.toolingIncludes }),
    },
    provenance: { ...source.provenance, origins: projection.origins },
  };
  return { targets, candidates, projected };
};

/** Both kinds of condition share the same scope, dependency recorder and retirement boundary. */
export const materializeConditions = Effect.fnUntraced(function* (
  candidates: AuthoredDocument,
  targets: readonly ConditionTarget[],
  scope: LandofileLoadScope &
    Required<Pick<LandofileLoadScope, "pendingSites">> & { readonly recorder: LoadFailureRecorder },
) {
  const { recorder } = scope;
  const conditionIds = new Set<string>();
  if (scope.includeMode !== "all") {
    for (const target of targets) {
      if (!isPlainRecord(target.value) || typeof target.value.when !== "string") continue;
      const node = valueOriginAt(candidates.provenance.origins, [target.key, target.part]);
      const source = node.children.get("when")?.source ?? {
        ...node.source,
        path: [...node.source.path, "when"],
      };
      if (loadPathBlocked(recorder, source)) continue;
      const id = authoredSiteId(source);
      conditionIds.add(id);
      if (scope.pendingSites.some((site) => site.id === id)) continue;
      const parsed = parseLandofileValueEither(target.value.when, {
        filePath: source.file,
      });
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
      // A condition is an authored value: one the shared decision refuses fails as any value does.
      const decision = decideAuthoredValue(target.value.when, source.path, { filePath: source.file });
      if (decision._tag === "Refused" && decision.refusal.reason === "expression") {
        recorder.record(
          expressionRefusal({ sourcePath: source.file, layer: source.layer }, source.path, decision.refusal),
          { kind: "missing-content", source },
        );
        continue;
      }
      if (scope.environmentRecorder !== undefined)
        recordExpressionEnvironment(scope.environmentRecorder, parsed.success);
      const references = parsed.success.segments.flatMap((segment) =>
        segment.kind === "SecretRefSegment" ? [segment.name] : [],
      );
      if (references.length > 0) {
        recorder.record(unsupportedSecretReferenceError({ source, references, value: target.value.when }), {
          kind: "missing-content",
          source,
        });
        continue;
      }
      scope.pendingSites.push({
        id,
        path: [target.key, target.part, "when"],
        source,
        template: parsed.success,
      });
    }
  }
  const materialized =
    scope.includeMode === "all"
      ? candidates
      : yield* materializeLandofileLayer(candidates.provenance.origins.source.file, candidates, {
          ...scope,
          siteFilter: (site) => conditionPath(site.path),
        });
  for (let index = scope.pendingSites.length - 1; index >= 0; index--)
    if (conditionIds.has(scope.pendingSites[index]?.id ?? "")) scope.pendingSites.splice(index, 1);
  return materialized;
});

export const materializeIncludeConditions = Effect.fnUntraced(function* (
  source: AuthoredDocument,
  context: IncludeMaterializationContext,
) {
  const document = source.value;
  if (!hasIncludeConditions(document)) return source;
  const { targets, candidates, projected } = includeCandidates(source);
  if (!targets.some(({ value }) => isPlainRecord(value) && Object.hasOwn(value, "when"))) return source;
  const recorder = context.scope.recorder ?? createLoadFailureRecorder();
  const scope = { ...context.scope, recorder, pendingSites: context.scope.pendingSites ?? [] };
  const origins = source.provenance.origins;
  const materialized = yield* materializeConditions(candidates, targets, scope);
  const materializedValue = materialized.value;
  const children = new Map(origins.children);
  const includes: unknown[] = [];
  const toolingIncludes: Record<string, unknown> = {};
  const includeOrigins = new Map<string | number, ValueOrigins<AuthoredOrigin>>();
  const toolingOrigins = new Map<string | number, ValueOrigins<AuthoredOrigin>>();
  const dependencies = [...source.provenance.referencedFiles];
  for (const target of targets) {
    const node = valueOriginAt(candidates.provenance.origins, [target.key, target.part]);
    const container = materializedValue[target.key];
    const entry: unknown = Array.isArray(container)
      ? container[Number(target.part)]
      : isPlainRecord(container)
        ? container[String(target.part)]
        : target.value;
    const conditional = isPlainRecord(entry) && Object.hasOwn(entry, "when");
    if (
      conditional &&
      scope.includeMode !== "all" &&
      (entry.when === false || loadPathBlocked(recorder, node.source))
    )
      continue;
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
    if (target.key === "includes") {
      includeOrigins.set(includes.length, acceptedOrigins);
      includes.push(accepted);
    } else {
      toolingOrigins.set(target.part, acceptedOrigins);
      toolingIncludes[String(target.part)] = accepted;
    }
  }
  const result = { ...materializedValue };
  if (Array.isArray(projected.includes)) {
    result.includes = isLandofileOverride(document.includes) ? override(includes) : includes;
    const node = origins.children.get("includes");
    if (node !== undefined) children.set("includes", { ...node, children: includeOrigins });
  }
  if (isPlainRecord(projected.toolingIncludes)) {
    result.toolingIncludes = toolingIncludes;
    const node = origins.children.get("toolingIncludes");
    if (node !== undefined) children.set("toolingIncludes", { ...node, children: toolingOrigins });
  }
  if (context.scope.recorder === undefined) yield* finishLoadStage(context.source.sourcePath, recorder);
  return {
    value: result,
    provenance: {
      ...materialized.provenance,
      origins: { ...origins, children },
      referencedFiles: normalizeReferencedFiles(dependencies),
    },
  };
});
