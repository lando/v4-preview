import { describe, expect, test } from "bun:test";
import {
  CommandConfirmationError,
  InteractionCancelledError,
  InteractionRequiredError,
  InteractionUnavailableError,
  PromptValidationError,
} from "@lando/sdk/errors";
import type { InteractionError } from "@lando/sdk/services";
import { Cause, Effect, Option } from "effect";

import { confirmOrFail, confirmWithInteraction } from "../src/progress.ts";

const steps = [{ id: "reset", label: "reset database", target: "database", destructive: true }];
const message = "Reset will destroy data in database.";

const run = (confirm: (message: string) => Effect.Effect<boolean, InteractionError>, yes = false) =>
  Effect.runPromiseExit(confirmOrFail({ yes }, confirm, steps, message));

const failureOf = async (
  confirm: (message: string) => Effect.Effect<boolean, InteractionError>,
): Promise<CommandConfirmationError> => {
  const exit = await run(confirm);
  if (exit._tag !== "Failure") throw new Error("expected confirmation failure");
  const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
  if (!(error instanceof CommandConfirmationError))
    throw new Error(`expected confirmation error, got ${error}`);
  return error;
};

describe("confirmOrFail", () => {
  test("yes skips the prompt entirely", async () => {
    const exit = await run(() => Effect.die("must not prompt"), true);
    expect(exit._tag).toBe("Success");
  });

  test("an accepted prompt proceeds", async () => {
    const exit = await run(() => Effect.succeed(true));
    expect(exit._tag).toBe("Success");
  });

  test("a declined prompt fails declined and lists the steps", async () => {
    const error = await failureOf(() => Effect.succeed(false));
    expect(error.reason).toBe("declined");
    expect(error.message).toContain("Reset will destroy");
    expect(error.message).toContain("reset database (destructive)");
    expect(error.remediation).toContain("--yes");
  });

  test.each([
    new InteractionCancelledError({ message: "cancelled", remediation: "Retry." }),
    new PromptValidationError({
      message: "invalid",
      promptName: "confirm",
      promptType: "confirm",
      issue: "not a boolean",
      remediation: "Retry.",
    }),
  ])("a cancelled or invalid prompt fails declined, not non-interactive", async (promptError) => {
    const error = await failureOf(() => Effect.fail(promptError));
    expect(error.reason).toBe("declined");
  });

  test.each([
    new InteractionRequiredError({
      message: "required",
      promptName: "confirm",
      remediation: "Run interactively.",
    }),
    new InteractionUnavailableError({ message: "unavailable", remediation: "Run interactively." }),
  ])("an unavailable prompt fails non-interactive, not declined", async (promptError) => {
    const error = await failureOf(() => Effect.fail(promptError));
    expect(error.reason).toBe("non-interactive");
    expect(error.message).toContain("reset database (destructive)");
  });
});

describe("confirmWithInteraction (production wiring)", () => {
  test("a non-interactive surface fails non-interactive, not declined", async () => {
    // The raw interaction confirm resolves its default (false) when it cannot
    // paint; the wiring must refuse before that reads as a decline.
    let prompts = 0;
    const confirm = confirmWithInteraction({
      isInteractive: Effect.succeed(false),
      confirm: () =>
        Effect.sync(() => {
          prompts += 1;
          return false;
        }),
    });
    const error = await failureOf(confirm);
    expect(error.reason).toBe("non-interactive");
    expect(prompts).toBe(0);
  });

  test("an interactive decline still fails declined", async () => {
    const confirm = confirmWithInteraction({
      isInteractive: Effect.succeed(true),
      confirm: () => Effect.succeed(false),
    });
    const error = await failureOf(confirm);
    expect(error.reason).toBe("declined");
  });
});
