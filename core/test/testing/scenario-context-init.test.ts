import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { ScenarioContextFactory } from "@lando/core/testing";
import { Effect } from "effect";

test("scenario init puts managed-file transaction state under its private data root", async () => {
  const journals = await Effect.runPromise(
    ScenarioContextFactory.scenario({ guideId: "init", scenarioId: "data-root-isolation" }, (context) =>
      Effect.gen(function* () {
        const result = yield* context.runCli(["init", "--name=isolated-init", "--full", "--yes"]);
        expect(result.exitCode, result.stderr).toBe(0);
        return yield* Effect.tryPromise(() =>
          readdir(join(context.testDir, "host", "data", "managed-files")),
        );
      }),
    ),
  );

  expect(journals).toHaveLength(1);
}, 30_000);
