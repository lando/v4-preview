import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { ScenarioContextFactory } from "@lando/core/testing";
import { Effect } from "effect";

test("scenario init puts managed-file transaction state under its private data root", async () => {
  const journals = await Effect.runPromise(
    ScenarioContextFactory.scenario({ guideId: "init", scenarioId: "data-root-isolation" }, (context) =>
      Effect.gen(function* () {
        const result = yield* context.runCli(["init", "--name=isolated-init", "--yes"]);
        expect(result.exitCode, result.stderr).toBe(0);
        return yield* Effect.tryPromise(() =>
          readdir(join(context.testDir, "host", "data", "managed-files")),
        );
      }),
    ),
  );

  expect(journals).toHaveLength(1);
}, 30_000);

test("guide commands enter the created project only on success", async () => {
  await Effect.runPromise(
    ScenarioContextFactory.scenario({ guideId: "mean", scenarioId: "enter-created-project" }, (context) =>
      Effect.gen(function* () {
        const created = yield* context.runCli(["create", "mean", "example", "--yes"], { enter: "example" });
        expect(created.exitCode, created.stderr).toBe(0);
        const refused = yield* context.runCli(["create", "mean", ".", "--yes"], { enter: ".." });
        expect(refused.exitCode).not.toBe(0);
        const config = yield* context.runCli(["app:config", "--format=json"]);
        expect(config.exitCode, config.stderr).toBe(0);
        expect(JSON.parse(config.stdout).result.landofile.name).toBe("example");
      }),
    ),
  );
}, 30_000);

test("guide commands reject a working directory outside the scenario", async () => {
  await expect(
    Effect.runPromise(
      ScenarioContextFactory.scenario(
        { guideId: "mean", scenarioId: "reject-outside-directory" },
        (context) => context.runCli(["version"], { enter: ".." }),
      ),
    ),
  ).rejects.toThrow("relative path inside the scenario workspace");
}, 30_000);

test("a deferred guide command enters relative to its execution directory", async () => {
  await Effect.runPromise(
    ScenarioContextFactory.scenario({ guideId: "mean", scenarioId: "deferred-enter" }, (context) =>
      Effect.gen(function* () {
        const createChild = context.runCli(["create", "mean", "child", "--yes"], { enter: "child" });
        const parent = yield* context.runCli(["create", "mean", "parent", "--yes"], { enter: "parent" });
        expect(parent.exitCode, parent.stderr).toBe(0);
        const child = yield* createChild;
        expect(child.exitCode, child.stderr).toBe(0);
        const config = yield* context.runCli(["app:config", "--format=json"]);
        expect(config.exitCode, config.stderr).toBe(0);
        expect(JSON.parse(config.stdout).result.landofile.name).toBe("child");
      }),
    ),
  );
}, 30_000);
