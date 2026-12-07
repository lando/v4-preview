import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Result } from "effect";
import { prepareRecipeInit } from "../../src/recipes/prepared-init.ts";
import { validateRecipeSourceObject } from "../../src/recipes/source-parse.ts";
import { runRecipeInitPipeline } from "../_support/recipe-pipeline.ts";
import { pipelineSourceFixture } from "./fixtures/pipeline-source.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test.each([
  [{ postInit: [{ type: "gitInit" }] }, "project templates"],
  [{ postInit: [{ type: "message", text: "done" }] }, "messages entries"],
  [{ runs: ["app:start"] }, "project templates"],
  [{ fetchAllowlist: ["https://example.invalid/**"] }, "project templates"],
])("retired author keys fail closed with migration remediation (%o)", async (retired, hint) => {
  const value = {
    id: "sample",
    title: "Sample",
    description: "Sample",
    version: "1.0.0",
    config: {},
    ...retired,
  };
  const result = await Effect.runPromise(Effect.result(validateRecipeSourceObject("recipe.yml", value)));
  if (Result.isSuccess(result)) throw new Error("Expected recipe validation to fail");
  expect(result.failure.remediation).toContain(hint);
});

test.each([
  [{ src: "README.md", dest: "README.md", template: true }],
  [{ src: "README.md", dest: "README.md", engine: "lando" }],
])("retired file rendering keys name the template suffix that replaces them (%o)", async (file) => {
  const value = {
    id: "sample",
    title: "Sample",
    description: "Sample",
    version: "1.0.0",
    config: {},
    files: [file],
  };
  const result = await Effect.runPromise(Effect.result(validateRecipeSourceObject("recipe.yml", value)));
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) expect(result.failure.remediation).toContain(".tmpl");
});

test("conditional messages retain order and are returned only after publication", async () => {
  const root = await mkdtemp(join(tmpdir(), "recipe-messages-"));
  roots.push(root);
  const fixture = await pipelineSourceFixture(root, {
    messages: [
      { text: "always" },
      { text: "selected", when: "options.enabled" },
      { text: "not selected", when: "not(options.enabled)" },
    ],
    options: { enabled: { type: { kind: "boolean" }, default: true } },
  });
  const plan = await Effect.runPromise(prepareRecipeInit(fixture.request));
  if (plan.status !== "ready") throw new Error("fixture requires answers");
  expect(plan.messages).toEqual(["always", "selected"]);
  expect(await readdir(root)).toEqual(["asset"]);
  const result = await Effect.runPromise(runRecipeInitPipeline({ ...fixture.publication, prepared: plan }));
  expect(result.messages).toEqual(["always", "selected"]);
  expect(await Bun.file(join(fixture.request.appRoot, ".lando.yml")).exists()).toBe(true);
});

test("failed publication does not return messages", async () => {
  const root = await mkdtemp(join(tmpdir(), "recipe-message-conflict-"));
  roots.push(root);
  const fixture = await pipelineSourceFixture(root, { messages: [{ text: "not published" }] });
  const plan = await Effect.runPromise(prepareRecipeInit(fixture.request));
  if (plan.status !== "ready") throw new Error("fixture requires answers");
  await mkdir(fixture.request.appRoot);
  await Bun.write(join(fixture.request.appRoot, ".lando.yml"), "occupant");
  const result = await Effect.runPromise(
    Effect.result(runRecipeInitPipeline({ ...fixture.publication, prepared: plan })),
  );
  expect(Result.isFailure(result)).toBe(true);
  expect(await Bun.file(join(fixture.request.appRoot, ".lando.yml")).text()).toBe("occupant");
});
