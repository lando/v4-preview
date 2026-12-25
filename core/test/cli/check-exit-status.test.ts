import { expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withScenarioContext } from "@lando/core/testing";
import { CheckAppResult, CommandResultEnvelope } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";

const decodeEnvelope = Schema.decodeUnknownSync(Schema.fromJsonString(CommandResultEnvelope));

test("lando check exits 0 with ok: true when a URL check is unreachable", async () => {
  await Effect.runPromise(
    withScenarioContext(
      { guideId: "app-check-cli", scenarioId: "unreachable-exit", render: false },
      (context) =>
        Effect.gen(function* () {
          // Given a running app whose only URL the scenario scanner reports no response for.
          yield* Effect.promise(() =>
            writeFile(
              join(context.testDir, ".lando.yml"),
              [
                "name: check-exit",
                "services:",
                "  web:",
                "    type: node:22",
                "    routes:",
                "      - hostname: web.check-exit.lndo.site",
                "        scheme: http",
                "",
              ].join("\n"),
            ),
          );
          const started = yield* context.runCli(["start", "--format=json"]);
          expect(started.exitCode, started.stdout + started.stderr).toBe(0);

          // When the checks are rerun through the built-in command.
          const run = yield* context.runCli(["check", "--format=json"]);

          // Then the unreachable verdict is result data: the command succeeds and exits 0.
          expect(run.exitCode, run.stdout + run.stderr).toBe(0);
          const envelope = decodeEnvelope(run.stdout);
          expect(envelope).toMatchObject({ ok: true, command: "app:check" });
          const result = Schema.decodeUnknownSync(CheckAppResult)(envelope.result);
          expect(result.checks).toEqual([
            expect.objectContaining({ service: "web", verdict: "lando-error" }),
          ]);
          expect(envelope.warnings?.map(({ code }) => code)).toContain("LANDO_URL_UNREACHABLE");
        }),
    ),
  );
});
