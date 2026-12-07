import { escapeDiagnosticText } from "@lando/sdk/renderer";
import { InteractionService, type ScratchAcquireInput } from "@lando/sdk/services";
import { Effect, Option, Predicate } from "effect";
import {
  RECIPE_TS_TRUST_PROMPT,
  type RecipeTsAuthorization,
  recipeTsTrustError,
} from "../../recipes/ts-loader";
import { CliInvocation } from "../../runtime/invocation-context";
import { isMachineResultFormat, isResultFormat } from "../format-flags";
import { booleanFlag, specFlagsOf } from "../spec/input-coercion";
import { Flags } from "../spec/metadata";

export const recipeTrustFlag = () =>
  Flags.boolean({ description: "Allow a local recipe.ts and its imports to run on the host." });

export const makeRecipeTsAuthorization = Effect.fnUntraced(function* (options: {
  readonly trust: boolean;
  readonly interactive: boolean;
}): Effect.fn.Return<RecipeTsAuthorization | undefined> {
  if (options.trust) return () => Effect.succeed(true);
  if (!options.interactive) return undefined;
  const interaction = yield* Effect.serviceOption(InteractionService);
  if (Option.isNone(interaction) || !(yield* interaction.value.isInteractive)) return undefined;
  const service = interaction.value;
  return (path) =>
    Effect.scoped(
      service.confirm({
        name: RECIPE_TS_TRUST_PROMPT,
        message: `Evaluate ${escapeDiagnosticText(path)} and its imports as trusted TypeScript on this host?`,
        default: false,
        mode: "interactive",
      }),
    );
});

// A sandboxed agent must not be able to grant itself host code execution.
const hostTerminalOnly: RecipeTsAuthorization = () => Effect.fail(recipeTsTrustError("host-terminal-only"));

type PromptSuppression = { readonly yes?: boolean; readonly nonInteractive?: boolean };

/** Only the native CLI holds host-terminal authority; its stdin decides whether it may ask. */
const cliRecipeTsAuthorityFromInput = Effect.fnUntraced(function* (
  input: unknown,
  options: PromptSuppression = {},
) {
  if (!Predicate.isObject(input) || !("hostIo" in input) || input.hostIo !== "cli") return "machine" as const;
  if (booleanFlag(specFlagsOf(input), "trust") === true) return "trusted" as const;
  const { io } = yield* CliInvocation;
  const confirm =
    options.yes !== true &&
    options.nonInteractive !== true &&
    io.stdinIsTTY === true &&
    "resultFormat" in input &&
    typeof input.resultFormat === "string" &&
    isResultFormat(input.resultFormat) &&
    !isMachineResultFormat(input.resultFormat) &&
    (!("rendererMode" in input) || input.rendererMode !== "json");
  return confirm ? ("confirm" as const) : ("unattended" as const);
});

/** The recipe.ts authority a native CLI invocation hands to a runtime that builds its own authorization. */
export const cliRecipeTsGrant = (input: unknown, options: PromptSuppression) =>
  Effect.map(cliRecipeTsAuthorityFromInput(input, options), (authority) =>
    authority === "machine" ? undefined : authority,
  );

/** Build the authorization for a scratch acquisition; omitted authority means no host terminal. */
export const scratchRecipeTsAuthorization = (recipeTs: ScratchAcquireInput["recipeTs"]) =>
  recipeTs === undefined
    ? Effect.succeed(hostTerminalOnly)
    : makeRecipeTsAuthorization({ trust: recipeTs === "trusted", interactive: recipeTs === "confirm" });

export const recipeInspectionOptions = Effect.fnUntraced(function* (input: unknown) {
  const { cwd } = yield* CliInvocation;
  const authority = yield* cliRecipeTsAuthorityFromInput(input);
  const authorizeRecipeTs =
    authority === "machine"
      ? hostTerminalOnly
      : yield* makeRecipeTsAuthorization({
          trust: authority === "trusted",
          interactive: authority === "confirm",
        });
  return { cwd, ...(authorizeRecipeTs === undefined ? {} : { authorizeRecipeTs }) };
});
