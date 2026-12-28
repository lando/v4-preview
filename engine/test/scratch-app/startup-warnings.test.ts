import { expect, test } from "bun:test";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import { MessageWarnEvent } from "@lando/sdk/events";
import { ScratchAppService } from "@lando/sdk/services";
import { Effect, Exit, Schema } from "effect";
import { withStartupFixture } from "./startup-fixture.ts";

test("scratch start reports a dotenv warning before apply, even without a warning collector", async () => {
  const trace: string[] = [];
  await withStartupFixture(
    {
      apply: () =>
        Effect.sync(() => trace.push("apply")).pipe(
          Effect.andThen(
            Effect.fail(
              new ProviderUnavailableError({
                providerId: "lando",
                operation: "apply",
                message: "Runtime is powered off",
                remediation: "Prepare the runtime before applying the plan.",
              }),
            ),
          ),
        ),
    },
    async (fixture) => {
      // When a scratch app whose web service declares a dotenv file starts.
      const exit = await Effect.runPromiseExit(
        Effect.flatMap(ScratchAppService, (scratch) =>
          scratch.acquire({ source: { kind: "fork" }, isolate: "cwd", detached: true }),
        ).pipe(Effect.scoped, Effect.provide(fixture.layer)),
      );
      // Then the start fails but its warning was already printed.
      expect(Exit.isFailure(exit)).toBe(true);
      expect(trace).toEqual(["LANDO_DOTENV_NOT_WRITTEN", "apply"]);
    },
    {
      web: { dotenv: { file: ".env", values: { A: "1" } } },
      onEvent: (event) => {
        if (Schema.is(MessageWarnEvent)(event) && event.code === "LANDO_DOTENV_NOT_WRITTEN") {
          trace.push(event.code);
        }
      },
    },
  );
});
