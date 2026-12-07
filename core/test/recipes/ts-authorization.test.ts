import { expect, test } from "bun:test";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { InteractionService } from "@lando/sdk/services";
import { Effect } from "effect";
import { recipeInspectionOptions } from "../../src/cli/commands/recipe-ts-authorization";
import { CliInvocation } from "../../src/runtime/invocation-context";
import { makeTestInteractionService } from "../../src/testing/interaction";

test("recipe inspection accepts explicit trust at the native CLI boundary", async () => {
  const options = await Effect.runPromise(recipeInspectionOptions({ hostIo: "cli", flags: { trust: true } }));
  expect(options.authorizeRecipeTs).toBeDefined();
  if (options.authorizeRecipeTs !== undefined) {
    expect(await Effect.runPromise(options.authorizeRecipeTs("/local/recipe.ts"))).toBe(true);
  }
});

test.each([
  ["text", "plain", true],
  ["table", "plain", true],
  ["text", "json", false],
  ["json", "plain", false],
  ["yaml", "plain", false],
  ["ndjson", "plain", false],
  [undefined, "plain", false],
] as const)(
  "recipe inspection uses the invocation's format (%s, %s)",
  async (resultFormat, rendererMode, allowed) => {
    const { service } = makeTestInteractionService({ answers: { trust: "true" } });
    const context = {
      cwd: "/local",
      env: {},
      io: { ...createBufferedRendererIO(), stdinIsTTY: true },
      setExitCode: () => undefined,
    };
    const options = await Effect.runPromise(
      recipeInspectionOptions({ hostIo: "cli", resultFormat, rendererMode }).pipe(
        Effect.provideService(CliInvocation, context),
        Effect.provideService(InteractionService, { ...service, isInteractive: Effect.succeed(true) }),
      ),
    );
    expect(options.authorizeRecipeTs !== undefined).toBe(allowed);
  },
);
