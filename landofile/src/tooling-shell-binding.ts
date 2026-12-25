import { sha256Hex } from "@lando/sdk/digest";
import { ToolingCompileError } from "@lando/sdk/errors";
import { type ExpressionContext, expressionScopeMembers } from "@lando/sdk/expressions";
import {
  type ShellDialect,
  bindingInsertionAt,
  isShellWordBoundary,
  loweredBindingText,
  nextShellSegment,
  shellContext,
  unsupportedSecretReference,
} from "@lando/sdk/landofile/execution-sites";
import {
  type Environment,
  type EnvironmentValue,
  PUBLIC_ROUTE_FACTS,
  SecretRef,
  formatValidationIssuePath,
} from "@lando/sdk/schema";
import { numberText } from "@lando/sdk/yaml";
import { Result, Schema } from "effect";
import { authoredCapturePath } from "./invocation-captures.ts";
import { type InvocationSite, evaluateInvocationSite } from "./invocation-sites.ts";
import { secretExpressionAdvice, secretReferenceIn } from "./secret-expression.ts";
import { readsToolingData } from "./tooling-provenance.ts";
import { shellDialectsFor } from "./tooling-shell-dialects.ts";

/** Namespace for the execution-scoped bindings Lando generates for lowered secret references. */
export const BOUND_SECRET_PREFIX = "LANDO_BOUND_SECRET_";

const BOUND_VALUE_PREFIX = "LANDO_BOUND_VALUE_";

/** Stable generated environment name for one raw `${secret:...}` reference. */
export const boundSecretName = (reference: string): string =>
  `${BOUND_SECRET_PREFIX}${sha256Hex(reference).slice(0, 16)}`;

export const shellBindingError = (site: InvocationSite) =>
  new ToolingCompileError({
    tool: "<tooling-task>",
    message: `Cannot safely bind invocation data at ${site.source.path.join(".")} in this shell context.`,
    remediation: `Move the interpolation at ${site.source.path.join(".")} to an ordinary argument outside backticks, heredocs, arithmetic, \`[[ ... ]]\`, parameter expansions, and dollar-prefixed quotes. For a scalar, you can instead bind it in the command's env map and read it as "$NAME" where the shell treats it as data. Place raw alone in an unquoted argument, never as the executable or a redirection operand.`,
  });

const secretBindingError = (site: InvocationSite, context: string, references: readonly string[]) => {
  const advice = unsupportedSecretReference({
    path: site.source.path,
    references,
    value: site.expression,
  }).suggestion;
  return new ToolingCompileError({
    tool: "<tooling-task>",
    message: `Cannot lower the secret reference at ${formatValidationIssuePath(site.source.path)}: it sits in ${context}.`,
    remediation: advice,
  });
};

const secretExpressionError = (site: InvocationSite, message: string, reference: string, segment: number) =>
  new ToolingCompileError({
    tool: "<tooling-task>",
    message,
    remediation: secretExpressionAdvice(site, reference, segment),
  });

const secretReferenceOf = (value: unknown): string | undefined =>
  typeof value === "object" &&
  value !== null &&
  "_tag" in value &&
  value._tag === "SecretRef" &&
  "reference" in value &&
  typeof value.reference === "string"
    ? value.reference
    : undefined;

const secretReferenceSegment = (
  segment: InvocationSite["template"]["segments"][number],
): string | undefined => {
  if (segment.kind === "SecretRefSegment") return segment.name;
  if (segment.kind !== "InterpolationSegment" || segment.expression.kind !== "Path") return undefined;
  if (segment.expression.head !== "secrets") return undefined;
  const first = segment.expression.segments[0];
  if (first?.type === "prop") return first.name;
  if (first?.type === "key") return first.key;
  return undefined;
};

/** A compiled site reads `${secret:...}` through a capture too, so ask which scope was authored. */
const authoredSecretReference = (segment: InvocationSite["template"]["segments"][number]): boolean =>
  segment.kind === "InterpolationSegment" &&
  segment.expression.kind === "Path" &&
  authoredCapturePath(segment.expression)?.head === "secrets";

const secretDescriptor = (site: InvocationSite, reference: string): SecretRef => {
  const decoded = Schema.decodeUnknownResult(SecretRef)({ _tag: "SecretRef", reference });
  if (Result.isFailure(decoded))
    throw new ToolingCompileError({
      tool: "<tooling-task>",
      message: `Invalid secret reference at ${formatValidationIssuePath(site.source.path)}.`,
      remediation: "Use a supported secret store URI or a valid bare identifier.",
    });
  return decoded.success;
};

const bindingCollisionError = (
  site: InvocationSite,
  name: string,
  subject: "secret reference" | "tooling data",
) =>
  new ToolingCompileError({
    tool: "<tooling-task>",
    message: `Cannot lower the ${subject} at ${formatValidationIssuePath(site.source.path)}: the generated binding ${name} is already present in the command text or environment.`,
    remediation: `Remove ${name} from ${formatValidationIssuePath(site.source.path)} or its environment and retry; Lando owns that generated name.`,
  });

/**
 * Lower one authored shell command site. Data interpolations and `${secret:...}` segments become
 * generated environment references for this invocation only; every value reaches the shell from
 * the environment, never from literal bytes in the command text. Returns the lowered text and
 * its binding descriptors and values. An undefined dialect means the service target is still a
 * template, so the site lowers only if one known dialect accepts it.
 */
export const bindToolingShellSite = (
  site: InvocationSite,
  context: ExpressionContext,
  names: ReadonlySet<string>,
  env?: Environment,
  dialect?: ShellDialect,
): { readonly text: string; readonly env: Readonly<Record<string, EnvironmentValue>> } => {
  const bind = (resolved: ShellDialect) => {
    const bindings = new Map<string, SecretRef>();
    const values = new Map<string, string>();
    const bindValue = (value: string, insertion: "unquoted" | "single" | "double"): string => {
      const name = `${BOUND_VALUE_PREFIX}${values.size}`;
      values.set(name, value);
      return loweredBindingText(insertion, name);
    };
    const references = [
      ...site.template.segments.flatMap((segment) => {
        const reference = secretReferenceSegment(segment);
        return reference === undefined ? [] : [reference];
      }),
      ...Object.values(site.captures).flatMap((value) => {
        const reference = secretReferenceOf(value);
        return reference === undefined ? [] : [reference];
      }),
    ];
    let text = "";
    let authored = "";
    let trimNextLiteral = false;
    const lowerSecret = (reference: string, expression?: number) => {
      const at = bindingInsertionAt(text, resolved);
      if (at._tag === "Refused")
        throw expression === undefined
          ? secretBindingError(site, at.context, references)
          : secretExpressionError(
              site,
              `Cannot lower the secret this expression reads at ${formatValidationIssuePath(site.source.path)}: it sits in ${at.context}.`,
              reference,
              expression,
            );
      const name = boundSecretName(reference);
      bindings.set(name, secretDescriptor(site, reference));
      authored += reference;
      text += loweredBindingText(at.insertion, name);
      trimNextLiteral = false;
    };
    for (const [index, segment] of site.template.segments.entries()) {
      if (segment.kind === "InterpolationSegment" && segment.trimLeft) text = text.replace(/\s+$/u, "");
      if (segment.kind === "SecretRefSegment") {
        lowerSecret(segment.name);
        continue;
      }
      const result = evaluateInvocationSite(
        { ...site, template: { whole: true, segments: [segment] } },
        context,
      );
      const secret = secretReferenceOf(result);
      if (secret !== undefined) {
        lowerSecret(secret, authoredSecretReference(segment) ? undefined : index);
        continue;
      }
      const embedded = secretReferenceIn(result);
      if (embedded !== undefined)
        throw secretExpressionError(
          site,
          `The expression at ${formatValidationIssuePath(site.source.path)} builds text around a secret, and a command can take only the secret itself.`,
          embedded,
          index,
        );
      if (typeof result === "object" && result !== null && "_tag" in result && result._tag === "RouteText")
        throw new ToolingCompileError({
          tool: "<tooling-task>",
          message: `Public route fact bindings are not supported at ${formatValidationIssuePath(site.source.path)}.`,
          remediation: `Read one service's route fact with {{ services.<name>.<fact> }} (${PUBLIC_ROUTE_FACTS.join(", ")}), naming the service literally.`,
        });
      const rendered = typeof result === "number" ? numberText(result) : String(result);
      const value =
        segment.kind === "LiteralSegment" && trimNextLiteral ? rendered.replace(/^\s+/u, "") : rendered;
      if (segment.kind !== "CommentSegment")
        trimNextLiteral = segment.kind === "InterpolationSegment" && segment.trimRight;
      if (segment.kind !== "InterpolationSegment" || !readsToolingData(segment.expression, names)) {
        text += value;
        authored += value;
        continue;
      }
      const position = shellContext(text, resolved);
      if (position.refused || position.escaped || position.dollar) throw shellBindingError(site);
      const next = nextShellSegment(site.template.segments, index, segment.trimRight);
      const endsWord =
        next === undefined || (next.kind === "LiteralSegment" && isShellWordBoundary(next.text));
      const ordinaryWord =
        position.quote === undefined &&
        position.word === "" &&
        position.command &&
        !position.redirect &&
        endsWord;
      const raw = expressionScopeMembers(segment.expression, "raw");
      if ((!raw.analyzable || raw.members.size > 0) && !ordinaryWord) throw shellBindingError(site);
      if (Array.isArray(result)) {
        if (!ordinaryWord || result.some((entry) => typeof entry !== "string")) throw shellBindingError(site);
        const words: string[] = [];
        for (const entry of result) words.push(bindValue(entry, "unquoted"));
        text += words.join(" ");
        continue;
      }
      if (value === "" && ordinaryWord) continue;
      text += bindValue(value, position.quote ?? "unquoted");
    }
    for (const [name, descriptor] of bindings) {
      if (authored.includes(name)) throw bindingCollisionError(site, name, "secret reference");
      if (env === undefined || !Object.hasOwn(env, name)) continue;
      if (secretReferenceOf(env[name]) !== descriptor.reference)
        throw bindingCollisionError(site, name, "secret reference");
    }
    for (const name of values.keys()) {
      if (authored.includes(name) || (env !== undefined && Object.hasOwn(env, name)))
        throw bindingCollisionError(site, name, "tooling data");
    }
    return {
      text,
      env: { ...Object.fromEntries(bindings), ...Object.fromEntries(values) },
    };
  };
  const attempts = shellDialectsFor(dialect);
  let firstError: unknown;
  for (const [index, candidate] of attempts.entries()) {
    try {
      return bind(candidate);
    } catch (error) {
      if (index === 0) firstError = error;
    }
  }
  throw firstError;
};
