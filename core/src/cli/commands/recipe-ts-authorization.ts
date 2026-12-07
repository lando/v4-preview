import { escapeDiagnosticText } from "@lando/sdk/renderer";
import { InteractionService } from "@lando/sdk/services";
import { Effect, Option, Predicate } from "effect";
import type { RecipeTsAuthorization } from "../../recipes/ts-loader";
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
        name: "trust",
        message: `Evaluate ${escapeDiagnosticText(path)} and its imports as trusted TypeScript on this host?`,
        default: false,
        mode: "interactive",
      }),
    );
});

export const recipeInspectionOptions = Effect.fnUntraced(function* (input: unknown) {
  const { cwd, io } = yield* CliInvocation;
  // MCP and other machine callers have no native CLI host-I/O authority.
  const nativeCli = Predicate.isObject(input) && "hostIo" in input && input.hostIo === "cli";
  const interactive =
    nativeCli &&
    io.stdinIsTTY === true &&
    "resultFormat" in input &&
    typeof input.resultFormat === "string" &&
    isResultFormat(input.resultFormat) &&
    !isMachineResultFormat(input.resultFormat) &&
    (!("rendererMode" in input) || input.rendererMode !== "json");
  const authorizeRecipeTs = yield* makeRecipeTsAuthorization({
    trust: nativeCli && booleanFlag(specFlagsOf(input), "trust") === true,
    interactive,
  });
  return { cwd, ...(authorizeRecipeTs === undefined ? {} : { authorizeRecipeTs }) };
});
