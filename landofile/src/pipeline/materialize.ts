import { ConfigExpressionError, LandofileValidationError } from "@lando/sdk/errors";
import {
  expressionInterpolationsTouchOnlyScopes,
  expressionScopeMembers,
  expressionTouchesOnlyScopes,
} from "@lando/sdk/expressions";
import { isPlainRecord, mergeLandofiles } from "@lando/sdk/landofile";
import { type ParsedPendingSite, formatValidationIssuePath } from "@lando/sdk/schema";
import { isSecretFieldName } from "@lando/sdk/secrets";
import { Effect, Result } from "effect";
import { consumeSites, survivingSites } from "../compiled-sites.ts";
import { expressionSource } from "../expression-source.ts";
import { conditionPath } from "../include-condition-shape.ts";
import { siteExpression } from "../invocation-sites.ts";
import { templateExpression } from "../load-expression-shape.ts";
import { loadExpressionFailureKind, loadPathBlocked } from "../load-failures.ts";
import { normalizeEnvironmentSites } from "../normalize-environment-sites.ts";
import type { AuthoredDocument } from "../provenance.ts";
import {
  type LandofileLoadScope,
  hostExpressionEnvironment,
  recipeOptionScope,
} from "../recipe-expressions.ts";

export type { LandofileLoadScope } from "../recipe-expressions.ts";
export const mergeRecipeLayers = (values: readonly unknown[]) =>
  mergeLandofiles(
    values.map((value) =>
      isPlainRecord(value) && Object.hasOwn(value, "recipe") ? { recipe: value.recipe } : {},
    ),
  );

export const buildLandofileLoadScope = Effect.fnUntraced(function* (
  layers: readonly { readonly file: string; readonly value: unknown }[],
  env: Readonly<Record<string, string>> = hostExpressionEnvironment(),
  pendingSites: ParsedPendingSite[] = [],
  environmentRecorder?: import("../environment-dependencies.ts").EnvironmentRecorder,
) {
  const merged = mergeRecipeLayers(layers.map(({ value }) => value));
  return {
    env,
    recipe: recipeOptionScope(merged),
    pendingSites,
    ...(environmentRecorder === undefined ? {} : { environmentRecorder }),
  };
});

const conditionValue = (value: unknown, visible: boolean) => {
  if (typeof value === "string") return visible ? `the text ${JSON.stringify(value)}` : "text";
  if (typeof value === "number") return visible ? `the number ${value}` : "a number";
  if (value === null) return "null";
  return Array.isArray(value) ? "a list" : "a mapping";
};

const conditionFailure = (site: ParsedPendingSite, resolved: unknown) => {
  const path = formatValidationIssuePath(site.source.path);
  const node = templateExpression(site.template);
  if (node?.kind !== "Path" || node.head !== "recipe") {
    return {
      message: `${path} is not true or false.`,
      remediation: "Return true or false; use boolean() to convert environment text.",
    };
  }
  const option = expressionSource(node);
  const visible = node.segments.every((segment) => {
    switch (segment.type) {
      case "prop":
        return !isSecretFieldName(segment.name);
      case "key":
        return !isSecretFieldName(segment.key);
      case "index":
        return true;
      case "dynamic":
        return false;
      default:
        return segment satisfies never;
    }
  });
  return {
    message: `${path} is not true or false: ${option} is ${conditionValue(resolved, visible)}.`,
    remediation: `Set recipe.options${option.slice("recipe".length)} to true or false without quotes, or use a comparison in when.`,
  };
};

export const materializeLandofileLayer = Effect.fnUntraced(function* (
  _file: string,
  document: AuthoredDocument,
  scope: LandofileLoadScope,
) {
  const value = document.value;
  const normalized = yield* Effect.try({
    try: () =>
      normalizeEnvironmentSites({
        value,
        recorder: scope.recorder,
        origins: document.provenance.origins,
      }),
    catch: (cause) => {
      if (cause instanceof LandofileValidationError) return cause;
      throw cause;
    },
  });
  const origins = normalized.origins;
  const withValue = (materialized: Record<string, unknown>): AuthoredDocument => ({
    value: materialized,
    provenance: { ...document.provenance, origins },
  });
  const surviving = survivingSites(origins, scope.pendingSites ?? []);
  const sites = scope.siteFilter === undefined ? surviving : surviving.filter(scope.siteFilter);
  if (scope.recorder !== undefined) {
    let materialized: unknown = normalized.value;
    const consumed = new Set<string>();
    for (const site of sites) {
      if (loadPathBlocked(scope.recorder, site.source)) continue;
      const condition = conditionPath(site.path);
      if (
        condition &&
        (!site.template.whole || !expressionTouchesOnlyScopes(site.template, ["recipe", "env"]))
      ) {
        scope.recorder.record(
          new ConfigExpressionError({
            message: "A condition must be a whole-value expression over recipe and env.",
            path: site.source.path,
            source: site.source,
            expression: siteExpression(site, value),
            filePath: "file" in site.source ? site.source.file : _file,
            remediation: "Use a boolean or a whole-value {{ ... }} expression over recipe and env.",
          }),
          { kind: loadExpressionFailureKind(site.path), source: site.source },
        );
        consumed.add(site.id);
        continue;
      }
      const references = expressionScopeMembers(site.template, "recipe");
      const recipeDependent = !references.analyzable || references.members.size > 0;
      if (!scope.recorder.recipeAvailable && recipeDependent) {
        scope.recorder.blocked.push(site.source);
        continue;
      }
      if (
        scope.recipe === undefined &&
        recipeDependent &&
        expressionInterpolationsTouchOnlyScopes(site.template, ["recipe", "env"])
      ) {
        scope.recorder.record(
          new ConfigExpressionError({
            message: "The Landofile records no recipe options.",
            path: condition ? site.source.path : site.path,
            source: site.source,
            expression: siteExpression(site, value),
            filePath: "file" in site.source ? site.source.file : _file,
            remediation: "Record recipe options before using recipe expressions.",
          }),
          { kind: loadExpressionFailureKind(site.path), source: site.source },
        );
        consumed.add(site.id);
        continue;
      }
      const result = consumeSites({
        document: materialized,
        pendingSites: [site],
        context: { env: scope.env, recipe: scope.recipe },
        scopes: ["recipe", "env"],
      });
      if (Result.isFailure(result)) {
        scope.recorder.record(
          condition
            ? new ConfigExpressionError({
                message: result.failure.message,
                path: site.source.path,
                source: site.source,
                expression: result.failure.expression,
                filePath: result.failure.filePath,
                remediation: result.failure.remediation,
              })
            : result.failure,
          { kind: loadExpressionFailureKind(site.path), source: site.source },
        );
        consumed.add(site.id);
        continue;
      }
      if (condition) {
        const resolved = site.path.reduce<unknown>(
          (value, key) =>
            isPlainRecord(value) || Array.isArray(value) ? Reflect.get(value, key) : undefined,
          result.success.document,
        );
        if (typeof resolved !== "boolean") {
          scope.recorder.record(
            new ConfigExpressionError({
              ...conditionFailure(site, resolved),
              path: site.source.path,
              source: site.source,
              expression: siteExpression(site, value),
              filePath: "file" in site.source ? site.source.file : _file,
            }),
            { kind: loadExpressionFailureKind(site.path), source: site.source },
          );
          consumed.add(site.id);
          continue;
        }
      }
      materialized = result.success.document;
      if (result.success.pendingSites.length === 0) consumed.add(site.id);
    }
    if (scope.pendingSites !== undefined)
      for (let index = scope.pendingSites.length - 1; index >= 0; index--)
        if (consumed.has(scope.pendingSites[index]?.id ?? "")) scope.pendingSites.splice(index, 1);
    return withValue(isPlainRecord(materialized) ? materialized : value);
  }
  const unavailable =
    scope.recipe === undefined
      ? sites.find(
          (site) =>
            expressionInterpolationsTouchOnlyScopes(site.template, ["recipe", "env"]) &&
            !expressionInterpolationsTouchOnlyScopes(site.template, ["env"]),
        )
      : undefined;
  if (unavailable !== undefined)
    return yield* Effect.fail(
      new ConfigExpressionError({
        message: "The Landofile records no recipe options.",
        path: unavailable.path,
        source: unavailable.source,
        expression: siteExpression(unavailable, value),
        filePath: "file" in unavailable.source ? unavailable.source.file : _file,
        remediation: "Record recipe options before using recipe expressions.",
      }),
    );
  const result = yield* Effect.fromResult(
    consumeSites({
      document: normalized.value,
      pendingSites: sites,
      context: { env: scope.env, recipe: scope.recipe },
      scopes: ["recipe", "env"],
    }),
  );
  const remaining = new Set(result.pendingSites.map((site) => site.id));
  const consumed = new Set(sites.filter((site) => !remaining.has(site.id)).map((site) => site.id));
  if (scope.pendingSites !== undefined)
    for (let index = scope.pendingSites.length - 1; index >= 0; index--)
      if (consumed.has(scope.pendingSites[index]?.id ?? "")) scope.pendingSites.splice(index, 1);
  return withValue(isPlainRecord(result.document) ? result.document : value);
});
