import { expect, test } from "bun:test";
import { InteractionService, RuntimeCwd } from "@lando/sdk/services";
import { Effect } from "effect";
import { recipeInspectionOptions } from "../../src/cli/commands/recipe-ts-authorization";
import { makeTestInteractionService } from "../../src/testing/interaction";

// Inspection asks whenever the calling fiber can prompt: a machine --format no longer silences it.
test.each([
  ["native, interactive, text", { hostIo: "cli", resultFormat: "text", flags: {} }, true, { _tag: "ask" }],
  ["native, interactive, json", { hostIo: "cli", resultFormat: "json", flags: {} }, true, { _tag: "ask" }],
  ["native --trust", { hostIo: "cli", flags: { trust: true } }, false, { _tag: "granted" }],
  [
    "native --no-interactive",
    { hostIo: "cli", flags: { "no-interactive": true } },
    true,
    { _tag: "refused", reason: "non-interactive" },
  ],
  [
    "native, no terminal",
    { hostIo: "cli", flags: {} },
    false,
    { _tag: "refused", reason: "non-interactive" },
  ],
  [
    "MCP or event step with --trust",
    { flags: { trust: true } },
    true,
    { _tag: "refused", reason: "caller-not-authorized" },
  ],
] as const)("recipe inspection consent: %s", async (_case, input, interactive, expected) => {
  const { service } = makeTestInteractionService();
  const options = await Effect.runPromise(
    recipeInspectionOptions(input).pipe(
      Effect.provideService(InteractionService, { ...service, isInteractive: Effect.succeed(interactive) }),
      Effect.provideService(RuntimeCwd, "/workspace"),
    ),
  );
  expect(options.recipeTsConsent).toMatchObject(expected);
});
