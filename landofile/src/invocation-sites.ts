import { ConfigExpressionError } from "@lando/sdk/errors";
import {
  type ExpressionContext,
  ExpressionTemplate,
  evaluateTemplateEither,
  parseLandofileValueEither,
} from "@lando/sdk/expressions";
import { isPlainRecord } from "@lando/sdk/landofile";
import { LandofileSourceValue, ParsedPendingSite } from "@lando/sdk/schema";
import { Effect, Result, Schema } from "effect";
import { factIsFrom } from "./environment-dependencies.ts";
import { templateSource } from "./expression-source.ts";
import { authoredCapturePath, captureTemplate, capturedServiceFact } from "./invocation-captures.ts";

export const InvocationSite = Schema.Struct({
  ...ParsedPendingSite.fields,
  template: ExpressionTemplate,
  expression: Schema.String,
  captures: Schema.Record(Schema.String, LandofileSourceValue),
});
export type InvocationSite = typeof InvocationSite.Type;
export const InvocationProgram = Schema.Array(InvocationSite);
export type InvocationProgram = typeof InvocationProgram.Type;

/** The sites below `prefix`, with paths relative to it. */
export const sitesUnder = (
  sites: InvocationProgram,
  prefix: readonly (string | number)[],
): InvocationProgram =>
  sites
    .filter((site) => prefix.every((part, index) => site.path[index] === part))
    .map((site) => ({ ...site, path: site.path.slice(prefix.length) }));

export const siteExpression = (site: ParsedPendingSite, document?: unknown, prefixLength = 0): string => {
  if ("expression" in site && typeof site.expression === "string") return site.expression;
  let value = document;
  for (const key of site.path.slice(prefixLength))
    value =
      Array.isArray(value) && typeof key === "number"
        ? value[key]
        : isPlainRecord(value)
          ? value[String(key)]
          : undefined;
  return typeof value === "string" ? value : templateSource(site.template);
};

export const compileInvocationSites = (
  sites: readonly ParsedPendingSite[],
  context: ExpressionContext,
  document?: unknown,
): Effect.Effect<InvocationProgram, ConfigExpressionError> =>
  Effect.forEach(sites, (site) =>
    Effect.try({
      try: () =>
        InvocationSite.make({
          ...site,
          ...captureTemplate(site, context),
          expression: siteExpression(site, document),
        }),
      catch: (cause) =>
        cause instanceof ConfigExpressionError
          ? cause
          : new ConfigExpressionError({
              message: "Invalid static invocation capture.",
              path: site.path,
              expression: siteExpression(site, document),
              filePath: "file" in site.source ? site.source.file : "<invocation>",
              remediation: "Use a valid bounded static value or binding reference.",
            }),
    }),
  );

/**
 * Sites that only show people where a value comes from: evaluated already, and never evaluated again. So
 * they hold no value of the user's environment, not even one that a service's credentials pass on, and one
 * that cannot be captured keeps its expression. `environment` is the provenance's `environmentSites`.
 */
export const compileShownSites = (
  environment: readonly ParsedPendingSite[],
  context: ExpressionContext,
  pending: readonly ParsedPendingSite[] = [],
): InvocationProgram =>
  [...environment, ...pending].map((site) => {
    const authored = { template: site.template, captures: {} };
    const { template, captures } = Result.getOrElse(
      Result.try(() => captureTemplate(site, context)),
      () => authored,
    );
    const known = Object.entries(captures).flatMap(([key, value]) => {
      if (key.startsWith('["env",')) return [];
      const read = capturedServiceFact(key);
      const hidden = read !== undefined && factIsFrom(environment, read.service, read.fact);
      return [{ key, value, hidden, any: read !== undefined && read.service === undefined }];
    });
    // A list of every service's fact can't leave one out, so that expression stays whole.
    const shown = known.some(({ hidden, any }) => hidden && any)
      ? authored
      : {
          template,
          captures: Object.fromEntries(
            known.flatMap(({ key, value, hidden }) => (hidden ? [] : [[key, value]])),
          ),
        };
    return InvocationSite.make({ ...site, ...shown, expression: siteExpression(site) });
  });

/**
 * Explicit authored boundary for standalone/host programs, never for compiled values. `pathPrefix`
 * places `value` in its document, so site and source paths name the authored location.
 */
export const authoredInvocationSites = (
  value: unknown,
  file: string,
  options: { readonly layer?: "base" | "config-file"; readonly pathPrefix?: readonly string[] } = {},
): InvocationProgram => {
  const sites: ParsedPendingSite[] = [];
  const layer = options.layer ?? "base";
  const prefix = options.pathPrefix ?? [];
  const visit = (entry: unknown, path: readonly (string | number)[]): void => {
    if (typeof entry === "string") {
      const template = parseLandofileValueEither(entry, { filePath: file });
      if (Result.isFailure(template)) throw template.failure;
      {
        const source = { file, layer, path };
        sites.push({ id: JSON.stringify(source), path, source, template: template.success });
      }
    } else if (Array.isArray(entry))
      entry.forEach((child, index) => {
        visit(child, [...path, index]);
      });
    else if (isPlainRecord(entry))
      for (const [key, child] of Object.entries(entry)) visit(child, [...path, key]);
  };
  visit(value, prefix);
  return sites.map((site) =>
    InvocationSite.make({ ...site, expression: siteExpression(site, value, prefix.length), captures: {} }),
  );
};

export const evaluateInvocationSite = (site: InvocationSite, context: ExpressionContext) => {
  const result = evaluateTemplateEither(
    site.template,
    {
      ...context,
      services: { ...context.services, __invocationCaptures: site.captures },
    },
    {
      path: site.source.path,
      filePath: "file" in site.source ? site.source.file : "<invocation>",
      expression: site.expression,
      budget: { maxSteps: 1024, maxDepth: 32, maxOutputBytes: 65536, maxCollectionSize: 256 },
      authoredPath: authoredCapturePath,
    },
  );
  if (Result.isFailure(result))
    throw new ConfigExpressionError({
      message: result.failure.message,
      ...("missingValue" in result.failure ? { missingValue: result.failure.missingValue } : {}),
      ...("missingInput" in result.failure ? { missingInput: result.failure.missingInput } : {}),
      path: site.source.path,
      expression: site.expression,
      filePath: "file" in site.source ? site.source.file : "<invocation>",
      remediation: result.failure.remediation,
    });
  return result.success;
};
