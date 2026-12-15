import { LandofileValidationError } from "@lando/sdk/errors";
import { formatValidationIssuePath } from "@lando/sdk/schema";
import type { LandofileLoadSource } from "./load-expression-file.ts";

type ConfigPath = ReadonlyArray<string | number>;
type SiteRule = "unsupported-expression" | "unsupported-secret-reference";

interface Refusal {
  readonly path: ConfigPath;
  readonly message: string;
  readonly suggestion: string;
  readonly rule?: SiteRule;
  /** The error's own message, which may locate the issue. */
  readonly headline: string;
}

const refusal = (source: LandofileLoadSource, { headline, ...issue }: Refusal) =>
  new LandofileValidationError({
    file: source.sourcePath,
    message: headline,
    remediation: issue.suggestion,
    issues: [{ ...issue, source: { file: source.sourcePath, layer: source.layer, path: issue.path } }],
  });

export const expressionRefusal = (
  source: LandofileLoadSource,
  path: ConfigPath,
  text: {
    readonly message: string;
    readonly suggestion: string;
    readonly rule: "unsupported-expression" | undefined;
  },
) =>
  refusal(source, {
    path,
    message: text.message,
    suggestion: text.suggestion,
    ...(text.rule === undefined ? {} : { rule: text.rule }),
    headline: `${formatValidationIssuePath(path)}: ${text.message}`,
  });

export const siteRefusal = (
  source: LandofileLoadSource,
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
    rule: "unsupported-expression",
    message: `${description} are not supported at ${path.join(".")}.`,
    suggestion:
      "Use {{ env.NAME }} for host values, $${NAME} for literal shell text, or a supported deferred scope.",
  });
