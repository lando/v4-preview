import { expect, test } from "bun:test";
import { dispatchTool } from "@lando/mcp/dispatch";
import { createStandaloneRedactor } from "@lando/redaction/service";
import { RecipeManifestValidationError } from "@lando/sdk/errors";
import { CommandResultEnvelope } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";

test("keeps authored recipe diagnostics in the bounded MCP failure envelope", async () => {
  const path = ["variants", 0, "config", "services", "web", "webroot"];
  const issue = {
    path,
    kind: "type" as const,
    message: "Expected string",
    source: { layer: "recipe" as const, recipe: "parent", file: "/recipes/parent/recipe.yml", path },
  };
  const error = new RecipeManifestValidationError({
    source: "example",
    message: "Recipe configuration is invalid.",
    issues: [issue],
  });
  const entry = {
    kind: "command" as const,
    spec: {
      id: "meta:recipes:validate",
      summary: "Validate recipe",
      resultSchema: Schema.Void,
      run: () => Effect.fail(error),
    },
  };
  const result = await Effect.runPromise(
    dispatchTool(
      { toolId: entry.spec.id },
      {
        registry: new Map([[entry.spec.id, entry]]),
        effective: new Set([entry.spec.id]),
        allowlistSource: "defaults",
        redactor: createStandaloneRedactor("secrets"),
        resultRedactor: () => Effect.succeed(createStandaloneRedactor("secrets")),
        execute: () => Effect.succeed({ _tag: "failure", error, additionalErrors: [] }),
        publish: () => Effect.void,
      },
    ),
  );
  expect(result.ok).toBe(false);
  expect(Schema.decodeUnknownSync(CommandResultEnvelope)(result.envelope).error).toMatchObject({
    _tag: "RecipeManifestValidationError",
    issues: [issue],
  });
});
