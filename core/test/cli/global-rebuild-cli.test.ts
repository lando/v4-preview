import { expect, test } from "bun:test";
import { withScenarioContext } from "@lando/core/testing";
import { CommandResultEnvelope } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";

const decodeEnvelope = Schema.decodeUnknownSync(Schema.fromJsonString(CommandResultEnvelope));

test("global:rebuild leaves a running global app alone until --yes answers", async () => {
  await Effect.runPromise(
    withScenarioContext(
      { guideId: "global-rebuild-cli", scenarioId: "confirmation", render: false },
      (context) =>
        Effect.gen(function* () {
          const started = yield* context.runCli(["global:start", "--format=json"]);
          expect(started.exitCode, started.stdout + started.stderr).toBe(0);

          const refused = yield* context.runCli(["global:rebuild", "--format=json"]);

          expect(refused.exitCode).not.toBe(0);
          expect(decodeEnvelope(refused.stdout)).toMatchObject({
            ok: false,
            error: {
              _tag: "CommandConfirmationError",
              commandId: "meta:global:rebuild",
              reason: "non-interactive",
              steps: expect.arrayContaining([expect.stringContaining("traefik")]),
            },
          });

          const rebuilt = yield* context.runCli(["global:rebuild", "--yes", "--format=json"]);
          expect(rebuilt.exitCode, rebuilt.stdout + rebuilt.stderr).toBe(0);
        }),
    ),
  );
}, 60_000);
