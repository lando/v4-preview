// @generated
// @source: docs/guides/second-guide.mdx:7
// @scenario: verifies
// @variant:
// @guide: second-guide
import { test } from "bun:test";
import { withScenarioContext } from "@lando/core/testing";
import { Cause, Effect, Exit } from "effect";

test("second-guide:verifies", async () => {
  const exit = await Effect.runPromiseExit(
    withScenarioContext({ guideId: "second-guide", scenarioId: "verifies" }, () =>
      Effect.gen(function* () {
        // @source: docs/guides/second-guide.mdx:10
        // @step: verify
        yield* Effect.succeed(undefined);
        // @source: docs/guides/second-guide.mdx:11
        throw new Error("seeded failure");
      }),
    ),
  );
  if (Exit.isFailure(exit)) throw new Error(Cause.pretty(exit.cause), { cause: exit.cause });
});
