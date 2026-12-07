import { Effect, Predicate } from "effect";
import { type PromptSuppression, recipeTsConsent } from "../../recipes/ts-consent";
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

// MCP and Landofile event steps carry no `hostIo: "cli"`: a sandboxed agent or a recipe of its own
// must not be able to grant itself host code execution, so their --trust is never honored.
const hasHostTerminalAuthority = (input: unknown): boolean =>
  Predicate.isObject(input) && "hostIo" in input && input.hostIo === "cli";

/** The explicit `--trust` grant, honored only from the native CLI. */
export const cliRecipeTrustGrant = (input: unknown): boolean =>
  hasHostTerminalAuthority(input) && booleanFlag(specFlagsOf(input), "trust") === true;

export const recipeInspectionOptions = Effect.fnUntraced(function* (input: unknown) {
  const { cwd } = yield* CliInvocation;
  const suppression: PromptSuppression = {
    nonInteractive: booleanFlag(specFlagsOf(input), "no-interactive") === true,
  };
  const consent = hasHostTerminalAuthority(input)
    ? yield* recipeTsConsent.fromCaller({ ...suppression, trust: cliRecipeTrustGrant(input) })
    : recipeTsConsent.refuse("caller-not-authorized");
  return { cwd, recipeTsConsent: consent };
});
