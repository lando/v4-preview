import { LandofileValidationError, NotImplementedError } from "@lando/sdk/errors";
import type { AuthoredValueRefusal } from "@lando/sdk/landofile/execution-sites";
import { ConfigLintRule, formatValidationIssuePath } from "@lando/sdk/schema";
import type { LandofileLoadSource } from "./load-expression-file.ts";

type RefusalSource = Pick<LandofileLoadSource, "sourcePath" | "layer">;

type ConfigPath = ReadonlyArray<string | number>;
type SiteRule =
  | typeof ConfigLintRule.UnsupportedExpression
  | typeof ConfigLintRule.UnsupportedSecretReference;

interface Refusal {
  readonly path: ConfigPath;
  readonly message: string;
  readonly suggestion: string;
  readonly rule?: SiteRule;
  /** The error's own message, which may locate the issue. */
  readonly headline: string;
}

const refusal = (source: RefusalSource, { headline, ...issue }: Refusal) =>
  new LandofileValidationError({
    file: source.sourcePath,
    message: headline,
    remediation: issue.suggestion,
    issues: [{ ...issue, source: { file: source.sourcePath, layer: source.layer, path: issue.path } }],
  });

export const expressionRefusal = (
  source: RefusalSource,
  path: ConfigPath,
  text: {
    readonly message: string;
    readonly suggestion: string;
    readonly rule: typeof ConfigLintRule.UnsupportedExpression | undefined;
  },
) =>
  refusal(source, {
    path,
    message: text.message,
    suggestion: text.suggestion,
    ...(text.rule === undefined ? {} : { rule: text.rule }),
    headline: `${formatValidationIssuePath(path)}: ${text.message}`,
  });

const siteRefusal = (
  source: RefusalSource,
  path: ConfigPath,
  {
    message,
    suggestion,
    rule,
  }: { readonly message: string; readonly suggestion: string; readonly rule: SiteRule },
) => refusal(source, { path, message, suggestion, rule, headline: message });

/** The refusal for an authored form the load walk never expands, such as a mapping-key expression. */
export const unsupportedFormRefusal = (source: LandofileLoadSource, path: ConfigPath, description: string) =>
  siteRefusal(source, path, {
    rule: ConfigLintRule.UnsupportedExpression,
    message: `${description} are not supported at ${path.join(".")}.`,
    suggestion:
      "Use {{ env.NAME }} for host values, $${NAME} for literal shell text, or a supported deferred scope.",
  });

/** The refusal for authored text the value parser cannot read, with the parser's own wording. */
export const parseRefusal = (
  source: RefusalSource,
  path: ConfigPath,
  text: { readonly message: string; readonly suggestion: string },
) =>
  new LandofileValidationError({
    file: source.sourcePath,
    message: text.message,
    remediation: text.suggestion,
    issues: [{ path, message: text.message, source: { file: source.sourcePath, layer: source.layer, path } }],
  });

type ValueRefusal = Exclude<AuthoredValueRefusal, { readonly reason: "deferred-scope" }>;

/** The validation failure loading records for an authored value the shared decision refuses. */
export const refusedValueError = (
  source: RefusalSource,
  path: ConfigPath,
  refusal: ValueRefusal,
): LandofileValidationError => {
  switch (refusal.reason) {
    case "parse":
      return parseRefusal(source, path, refusal);
    case "key-expression":
    case "extra-host-key":
    case "route-read":
    case "service-port":
    case "secret-reference":
      return siteRefusal(source, path, refusal);
    case "expression":
      return expressionRefusal(source, path, refusal);
    default:
      return refusal satisfies never;
  }
};

/** The load failure for an authored value the shared decision refuses; a planned scope is deferred. */
export const authoredValueRefusal = (
  source: RefusalSource,
  path: ConfigPath,
  refusal: AuthoredValueRefusal,
): LandofileValidationError | NotImplementedError =>
  refusal.reason === "deferred-scope"
    ? new NotImplementedError({
        commandId: "landofile.parse",
        message: `${path.join(".")} in ${source.sourcePath}: ${refusal.message}`,
        remediation: refusal.suggestion,
      })
    : refusedValueError(source, path, refusal);
