import { describe, expect, test } from "bun:test";
import { InteractionService } from "@lando/sdk/services";
import { Effect } from "effect";
import { requireConfirmation } from "../../src/cli/require-confirmation";
import { makeTestInteractionService } from "../../src/testing/interaction";

describe("requireConfirmation", () => {
  test.each([
    { yes: true, interactive: false, answer: "false", proceeds: true, prompts: 0 },
    { yes: true, interactive: true, answer: "false", proceeds: true, prompts: 0 },
    { yes: false, interactive: true, answer: "true", proceeds: true, prompts: 1 },
    { yes: false, interactive: true, answer: "false", proceeds: false, prompts: 1 },
    { yes: false, interactive: false, answer: "true", proceeds: false, prompts: 0 },
    { yes: false, interactive: true, answer: "invalid", proceeds: false, prompts: 1 },
  ])("gates mutation for %j", async ({ yes, interactive, answer, proceeds, prompts }) => {
    // Given
    const interaction = makeTestInteractionService({ answers: { confirm: answer } });
    let mutations = 0;
    // When
    const result = await Effect.runPromise(
      Effect.scoped(
        requireConfirmation({ commandId: "app:storage:reset", yes, message: "Confirm?" }).pipe(
          Effect.andThen(
            Effect.sync(() => {
              mutations += 1;
            }),
          ),
          Effect.provideService(
            InteractionService,
            InteractionService.of({
              ...interaction.service,
              isInteractive: Effect.succeed(interactive),
            }),
          ),
          Effect.result,
        ),
      ),
    );
    // Then
    expect(mutations).toBe(proceeds ? 1 : 0);
    expect(interaction.transcript()).toHaveLength(prompts);
    if (!proceeds) {
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "CommandConfirmationError",
          reason: interactive ? "declined" : "non-interactive",
          remediation: expect.stringContaining("--yes"),
        },
      });
    } else {
      expect(result._tag).toBe("Success");
    }
  });

  test("fails non-interactively when InteractionService is absent", async () => {
    // Given / When
    const error = await Effect.runPromise(
      Effect.scoped(
        requireConfirmation({ commandId: "app:storage:reset", yes: false, message: "Confirm?" }).pipe(
          Effect.flip,
        ),
      ),
    );
    // Then
    expect(error.reason).toBe("non-interactive");
  });

  test("skips even interaction discovery when yes is supplied", async () => {
    // Given / When
    const result = await Effect.runPromise(
      Effect.scoped(requireConfirmation({ commandId: "app:storage:reset", yes: true, message: "Confirm?" })),
    );
    // Then
    expect(result).toBeUndefined();
  });

  const asked = async (message: string) => {
    const interaction = makeTestInteractionService({ answers: { confirm: "true" } });
    const result = await Effect.runPromise(
      requireConfirmation({ commandId: "app:storage:prune", yes: false, message }).pipe(
        Effect.provideService(
          InteractionService,
          InteractionService.of({ ...interaction.service, isInteractive: Effect.succeed(true) }),
        ),
        Effect.result,
      ),
    );
    return { result, questions: interaction.transcript().map(({ message }) => message) };
  };

  test("a question is shown whole or refused, never cut", async () => {
    const fits = `Delete these?\n${"x".repeat(16_384 - 14)}`;
    expect(await asked(fits)).toMatchObject({ result: { _tag: "Success" }, questions: [fits] });
    const { result, questions } = await asked(`${fits}y`);
    expect(questions).toEqual([]);
    expect(result).toMatchObject({
      failure: {
        reason: "non-interactive",
        message: expect.stringContaining("too long"),
        remediation: expect.stringContaining("--yes"),
      },
    });
  });

  test("a path or name in the question or steps cannot drive the terminal", async () => {
    const name = "/apps/\u001b[2K\rsafe";
    const { questions } = await asked(`Delete ${name}?\nIts data is lost.`);
    expect(questions).toEqual(["Delete /apps/\\u001b[2K\\u000dsafe?\nIts data is lost."]);
    const refused = await Effect.runPromise(
      requireConfirmation({
        commandId: "apps:gc",
        yes: false,
        message: "Confirm?",
        steps: [`Delete ${name}.`],
      }).pipe(Effect.flip),
    );
    expect(refused.steps).toEqual(["Delete /apps/\\u001b[2K\\u000dsafe."]);
  });

  test("bounds the steps on the refusal and counts the ones left out", async () => {
    const refusedWith = (steps: ReadonlyArray<string>) =>
      Effect.runPromise(
        requireConfirmation({ commandId: "app:storage:prune", yes: false, message: "Confirm?", steps }).pipe(
          Effect.flip,
        ),
      );
    const steps = Array.from({ length: 50 }, (_, index) => `Delete volume v${index}.`);
    expect((await refusedWith(steps)).steps).toEqual(steps);
    const over = await refusedWith([...steps, "Delete volume v50."]);
    expect(over.steps).toEqual([...steps.slice(0, 49), "and 2 more"]);
    const long = await refusedWith(["é".repeat(2000)]);
    expect(Buffer.byteLength(long.steps?.[0] ?? "")).toBe(1024);
  });
});
