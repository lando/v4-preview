import { LandofileValidationError } from "@lando/sdk/errors";
import { type ExpressionTemplate, expressionInterpolationsTouchOnlyScopes } from "@lando/sdk/expressions";
import type { ExtraHostEntry } from "@lando/sdk/landofile/execution-sites";
import {
  ConfigLintRule,
  HostAliasName,
  type ParsedPendingSite,
  type ValidationIssuePath,
} from "@lando/sdk/schema";
import { Result, Schema } from "effect";
import { consumeSites, replaceSiteValue } from "./compiled-sites.ts";
import { type LoadFailureRecorder, loadPathBlocked } from "./load-failures.ts";
import { valueAtPath } from "./validation-suggestions.ts";

const extraHostParts = Symbol("deferred extra_hosts parts");
type ExtraHostTemplate = ExpressionTemplate & {
  readonly [extraHostParts]?:
    | "missing-separator"
    | {
        readonly host: ExpressionTemplate;
        readonly address: ExpressionTemplate;
        readonly addressText: string;
      };
};

export const compileExtraHostParts = (
  template: ExpressionTemplate,
  entry: string,
  extraHost: ExtraHostEntry,
): ExtraHostTemplate => {
  if (expressionInterpolationsTouchOnlyScopes(template, ["recipe", "env"])) return template;
  const { parts, separator } = extraHost;
  return {
    ...template,
    [extraHostParts]:
      parts === undefined || separator === undefined
        ? "missing-separator"
        : { ...parts, addressText: entry.slice(separator + 1) },
  };
};

type PreparedExtraHost = { readonly host: string; readonly address: ExpressionTemplate };
export type PreparedExtraHosts = ReadonlyMap<string, PreparedExtraHost>;

export const prepareDeferredExtraHosts = (
  document: Record<string, unknown>,
  sites: readonly (ParsedPendingSite & { readonly template: ExtraHostTemplate })[],
  scope: {
    readonly file: string;
    readonly env: Readonly<Record<string, string>>;
    readonly recipe: Readonly<Record<string, unknown>> | undefined;
    readonly recorder: LoadFailureRecorder;
  },
) => {
  let value: unknown = document;
  const prepared = new Map<string, PreparedExtraHost>();
  for (const site of sites) {
    const parts = site.template[extraHostParts];
    if (parts === undefined || loadPathBlocked(scope.recorder, site.source)) continue;
    const file = "file" in site.source ? site.source.file : scope.file;
    if (parts === "missing-separator") {
      const { source } = site;
      const message = "A deferred extra_hosts entry needs a literal hostname/address separator.";
      const suggestion = "Put HOST= or HOST: before the address expression.";
      scope.recorder.record(
        new LandofileValidationError({
          file,
          message,
          remediation: suggestion,
          issues: [
            { rule: ConfigLintRule.UnsupportedExpression, path: source.path, source, message, suggestion },
          ],
        }),
        { kind: "local", source },
      );
      continue;
    }
    const evaluated = consumeSites({
      document: valueAtPath(value, site.path),
      pathPrefix: site.source.path,
      pendingSites: [{ ...site, path: site.source.path, template: parts.host }],
      context: { env: scope.env, recipe: scope.recipe },
      scopes: ["recipe", "env"],
    });
    if (Result.isFailure(evaluated)) {
      scope.recorder.record(evaluated.failure, { kind: "local", source: site.source });
      continue;
    }
    const host = evaluated.success.document;
    if (!Schema.is(HostAliasName)(host)) {
      const message = "Invalid extra_hosts hostname.";
      const suggestion = "Use an ASCII hostname without a scheme, port, path, or separator.";
      scope.recorder.record(
        new LandofileValidationError({
          file,
          message,
          remediation: suggestion,
          issues: [
            {
              rule: ConfigLintRule.LandofileHostname,
              path: site.source.path,
              source: site.source,
              message,
              suggestion,
            },
          ],
        }),
        { kind: "local", source: site.source },
      );
      continue;
    }
    prepared.set(site.id, { host, address: parts.address });
    value = replaceSiteValue(value, site.path, `${host}=${parts.addressText}`);
  }
  return { value, prepared };
};

export const extraHostDestination = (
  entries: readonly unknown[],
  index: number,
  target: { readonly host: string; readonly decoded: Readonly<Record<string, unknown>> },
): ValidationIssuePath | undefined => {
  const { host, decoded } = target;
  if (!Object.hasOwn(decoded, host)) return undefined;
  if (!Array.isArray(decoded[host])) return [host];
  // Literal entries occupy positions too, including duplicates of the same address.
  return [
    host,
    entries
      .slice(0, index)
      .filter(
        (entry) =>
          typeof entry === "string" && (entry.startsWith(`${host}=`) || entry.startsWith(`${host}:`)),
      ).length,
  ];
};
