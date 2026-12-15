import type { ExpressionTemplate } from "../expressions/ast.ts";
import { expressionScopeMembers } from "../expressions/scopes.ts";
import { type AuthoredValueDecision, decideAuthoredValue } from "../landofile/authored-value.ts";
import { includeEntryPath } from "../landofile/execution-site-paths.ts";
import { isPlainRecord } from "../landofile/record.ts";
import { suggestionForUnknownKey } from "../schema/validation-issue.ts";

/**
 * Recipe config cannot run `load()` or `import()`. `document` is the authored config the generated
 * Landofile carries, as far as it is known, so advice can name a service's type or parent.
 */
export const recipeConfigValue = (
  value: string,
  path: readonly (string | number)[],
  recipe: { readonly id: string; readonly document?: unknown; readonly unreadPayload?: boolean },
): AuthoredValueDecision =>
  decideAuthoredValue(value, path, {
    filePath: `recipe:${recipe.id}`,
    ...(recipe.document === undefined ? {} : { document: recipe.document }),
    ...(recipe.unreadPayload === true ? { deferReadChecks: true } : {}),
  });

/**
 * Whether `entry` is an include whose payload loading never reads: its composed `when` is literally
 * `false`. Any other `when`, an expression included, counts as read, because a payload loading
 * refuses whenever it reads it is broken for every enabled case. An unread payload defers only the
 * checks that hold once loading reads it (route reads, the self `service` read, deferred scopes,
 * `extra_hosts`); it is parsed and held to every recipe restriction like any other value, so its
 * text survives exactly as written.
 */
export const unreadIncludePayload = (path: readonly (string | number)[], entry: unknown): boolean =>
  includeEntryPath(path) && isPlainRecord(entry) && entry.when === false;

/** Why a recipe value may not read the recipe options it reads: a computed name, an undeclared option, or a secret one. */
export const recipeOptionReadRefusal = (
  template: ExpressionTemplate,
  options: Readonly<Record<string, { readonly kind: string } | undefined>>,
): { readonly message: string; readonly suggestion?: string } | undefined => {
  const references = expressionScopeMembers(template, "recipe");
  if (!references.analyzable) return { message: "Recipe options must be selected by static name." };
  for (const name of references.members) {
    if (name === "name") continue;
    const type = Object.hasOwn(options, name) ? options[name] : undefined;
    if (type === undefined) {
      const suggestion = suggestionForUnknownKey(
        name,
        Object.entries(options).flatMap(([key, option]) =>
          option !== undefined && option.kind !== "secret" ? [key] : [],
        ),
      );
      return {
        message: `Expression reads undeclared recipe option '${name}'.`,
        suggestion: suggestion ?? `Declare '${name}' under options, or read a declared option.`,
      };
    }
    if (type.kind === "secret") return { message: `Expression reads secret recipe option '${name}'.` };
  }
  return undefined;
};
