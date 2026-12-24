import { SECRET_BINDING_SITES_SUGGESTION } from "../landofile/secret-binding-sites.ts";
import { PUBLIC_ROUTE_FACTS } from "../schema/environment-value.ts";
import { suggestionForUnknownKey } from "../schema/validation-key-suggestion.ts";
import { type ExpressionCause, LANDOFILE_EXPRESSION_SCOPES } from "./admission.ts";
import { EXPRESSION_HELPER_NAMES } from "./evaluator.ts";

/** Which shell reads a command written at a value's site, if any. */
export type CommandShell = "host-or-service" | "service";

export interface ExpressionCauseContext {
  readonly shell?: CommandShell | undefined;
  /** Whether a whole `load()` or `import()` call with a literal path runs at the site. */
  readonly loads?: boolean;
  /** Names an unknown scope is matched against; the Landofile scopes when absent. */
  readonly knownScopes?: ReadonlyArray<string>;
}

export interface ExpressionCauseText {
  readonly message: string;
  readonly suggestion: string;
}

const quoted = (names: ReadonlyArray<string>): string => names.map((name) => `"${name}"`).join(", ");
const plural = (names: ReadonlyArray<string>, one: string, many: string): string =>
  names.length === 1 ? one : many;
const article = (kind: string): string => `${kind === "array" || kind === "object" ? "an" : "a"} ${kind}`;

const closest = (name: string | undefined, candidates: Iterable<string>): string | undefined =>
  name === undefined ? undefined : suggestionForUnknownKey(name, [...candidates]);

/** Scopes that were renamed, each with the read that replaced it. */
const RENAMED_SCOPES: Readonly<Record<string, string>> = { proxy: "{{ router.defaultDomain }}" };

const renamedScope = (names: ReadonlyArray<string>): string | undefined => {
  const name = names.find((candidate) => Object.hasOwn(RENAMED_SCOPES, candidate));
  return name === undefined ? undefined : `Use ${RENAMED_SCOPES[name]} instead of the ${name} scope.`;
};

const PURE_HELPER_EXAMPLES = "default, lower, upper, join, and replace";

const shellSuggestion = (name: string, shell: CommandShell | undefined): string => {
  switch (shell) {
    case "host-or-service":
      return `Write $\${${name}} to pass it to a container shell, $${name} in a service: ":host" command, or {{ env.${name} }} for your host's value.`;
    case "service":
      return `Write $\${${name}} to pass it to the service's shell, or {{ env.${name} }} for your host's value.`;
    case undefined:
      return `Write {{ env.${name} }} for your host's value, or $\${${name}} to keep the text as written.`;
  }
};

/** One wording per cause, shared by every site; messages never name the config path. */
export const expressionCauseText = (
  cause: ExpressionCause,
  context: ExpressionCauseContext = {},
): ExpressionCauseText => {
  switch (cause._tag) {
    case "UnknownScope":
      return {
        message: `Expression references unknown ${plural(cause.names, "scope", "scopes")} ${quoted(cause.names)}.`,
        suggestion:
          renamedScope(cause.names) ??
          closest(cause.names[0], context.knownScopes ?? LANDOFILE_EXPRESSION_SCOPES) ??
          "Check the scope name. Common scopes are env, app, recipe, and services.",
      };
    case "UnknownHelper":
      return {
        message: `Expression calls unknown ${plural(cause.names, "helper", "helpers")} ${quoted(cause.names)}.`,
        suggestion:
          closest(cause.names[0], EXPRESSION_HELPER_NAMES) ??
          `Check the helper name. Built-in helpers include ${PURE_HELPER_EXAMPLES}.`,
      };
    case "ShellParameter":
      return {
        message: `\`\${${cause.name}${cause.operator === "plain" ? "" : "..."}}\` is shell syntax Lando does not expand.`,
        suggestion: shellSuggestion(cause.name, context.shell),
      };
    case "ScopeNotAdmitted":
      return {
        message: `Expression ${plural(cause.names, "scope", "scopes")} ${quoted(cause.names)} ${plural(cause.names, "is", "are")} not available at this field.`,
        suggestion: cause.names.some((name) => name === "info" || name === "service")
          ? `Read a public route fact with \`{{ services.<name>.<fact> }}\` (${PUBLIC_ROUTE_FACTS.join(", ")}) in a service's map-form environment, a tooling command, env value, or var, or an event step; \`{{ service.<fact> }}\` works only in a service's map-form environment.`
          : `Scopes this field can read: ${cause.admitted.join(", ")}.`,
      };
    case "HelperNotAdmitted":
      return {
        message: `Expression ${plural(cause.names, "helper", "helpers")} ${quoted(cause.names)} ${plural(cause.names, "does", "do")} not run at this field.`,
        suggestion:
          context.loads === true && cause.names.some((name) => name === "load" || name === "import")
            ? "Use load() or import() as the whole value, with a literal path and no scope reads."
            : `This field runs only pure helpers, such as ${PURE_HELPER_EXAMPLES}.`,
      };
    case "DynamicHelper":
      return {
        message: "Expression picks a helper by a computed name.",
        suggestion: 'Name the helper with a string literal, as in map(items, "lower").',
      };
    case "SecretNotAdmitted":
      return {
        message: "Secret references are not available at this field.",
        suggestion: SECRET_BINDING_SITES_SUGGESTION,
      };
    case "Composite":
      return {
        message: "This field does not take text, but this template builds text.",
        suggestion: "Use one {{ }} with nothing around it.",
      };
    case "PlanTimeScope":
      return {
        message: `Plan-time ${plural(cause.names, "scope", "scopes")} ${quoted(cause.names)} can only fill text fields${cause.returns === undefined ? "" : `, but the expression returns ${article(cause.returns)}`}.`,
        suggestion: "Use a literal, or an expression that reads only recipe and env.",
      };
    case "KindMismatch":
      return {
        message: `The expression returns ${article(cause.returns)}, which this field does not accept.`,
        suggestion: "Convert the result with a helper such as number(), boolean(), or join().",
      };
  }
};
