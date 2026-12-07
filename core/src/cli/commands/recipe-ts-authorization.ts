import { Effect, Predicate } from "effect";
import { type RecipeTsAuthority, recipeTsConsent } from "../../recipes/ts-consent";
import { CliInvocation } from "../../runtime/invocation-context";
import { booleanFlag, specFlagsOf } from "../spec/input-coercion";
import { Flags } from "../spec/metadata";

export const recipeTrustFlag = () =>
  Flags.boolean({ description: "Allow a local recipe.ts and its imports to run on the host." });

/** Flags shared by recipe inspection commands; deliberately no `yes`, which would mark them destructive. */
export const recipeInspectionFlags = () => ({
  trust: recipeTrustFlag(),
  "no-interactive": Flags.boolean({
    aliases: ["non-interactive"],
    description: "Never ask before evaluating a local recipe.ts; without --trust, it is refused.",
    default: false,
  }),
});

/**
 * The one authority rule for local recipe.ts: native CLI input (`hostIo: "cli"`) grants with
 * `--trust` and otherwise may ask. MCP and Landofile event steps carry no `hostIo: "cli"`; a
 * sandboxed agent or a recipe of its own must neither grant itself host code execution nor
 * trigger a prompt, so they get no authority at all.
 */
export const cliRecipeTsAuthority = (input: unknown): RecipeTsAuthority | undefined => {
  if (!Predicate.isObject(input) || !("hostIo" in input) || input.hostIo !== "cli") return undefined;
  return booleanFlag(specFlagsOf(input), "trust") === true ? "granted" : "ask";
};

/** The scratch acquisition field for this input: present only when the caller has authority. */
export const withRecipeTsAuthority = (input: unknown): { readonly recipeTsConsent?: RecipeTsAuthority } => {
  const authority = cliRecipeTsAuthority(input);
  return authority === undefined ? {} : { recipeTsConsent: authority };
};

export const recipeInspectionOptions = Effect.fnUntraced(function* (input: unknown) {
  const { cwd } = yield* CliInvocation;
  const consent = yield* recipeTsConsent.forAuthority(cliRecipeTsAuthority(input), {
    nonInteractive: booleanFlag(specFlagsOf(input), "no-interactive") === true,
  });
  return { cwd, recipeTsConsent: consent };
});
