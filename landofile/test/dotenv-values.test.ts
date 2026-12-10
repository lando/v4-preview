import { expect, test } from "bun:test";
import { LandofileValidationError } from "@lando/sdk/errors";
import { Effect, Result } from "effect";
import { consumeSites } from "../src/compiled-sites.ts";
import { resolveLandofileLoadExpressions } from "../src/load-expression.ts";
import { DEFAULT_LANDOFILE_LOAD_POLICY } from "../src/load-expression-file.ts";
import { PLAN_IDENTITY_EXPRESSION_SCOPES } from "../src/recipe-expressions.ts";

const source = {
  appRoot: "/tmp/dotenv-values",
  sourceRoot: "/tmp/dotenv-values",
  sourcePath: "/tmp/dotenv-values/.lando.yml",
  layer: "canonical" as const,
};

const resolve = (value: unknown) =>
  Effect.runPromise(
    Effect.result(resolveLandofileLoadExpressions({ value, source, policy: DEFAULT_LANDOFILE_LOAD_POLICY })),
  );

test("refuses a secret reference in a dotenv value with project-file guidance", async () => {
  // Given a secret that cannot be written into a project file.
  const value = {
    services: { web: { type: "php:8.3", dotenv: { values: { DB_PASSWORD: "${secret:DB}" } } } },
  };
  // When the Landofile load resolves expressions.
  const result = await resolve(value);
  // Then the refusal names the dotenv path and offers the environment delivery or literal text.
  expect(Result.isFailure(result)).toBe(true);
  if (!Result.isFailure(result)) throw new Error("Expected a secret refusal");
  const failure = result.failure;
  expect(failure).toBeInstanceOf(LandofileValidationError);
  if (!(failure instanceof LandofileValidationError)) throw failure;
  const suggestion = failure.issues[0]?.suggestion ?? "";
  expect(suggestion).toContain("Lando never writes secret values into project files.");
  expect(suggestion).toContain("services.web.environment.DB_PASSWORD");
  expect(failure.issues).toMatchObject([
    {
      path: ["services", "web", "dotenv", "values", "DB_PASSWORD"],
      rule: "unsupported-secret-reference",
    },
  ]);
});

test("refuses a literal route fact in a dotenv value as a misplaced read", async () => {
  // Given a public route fact read at a site Lando writes to disk.
  const value = {
    services: { web: { type: "php:8.3", dotenv: { values: { APP_URL: "{{ services.web.url }}" } } } },
  };
  // When the Landofile load resolves expressions.
  const result = await resolve(value);
  // Then the route fact is refused before planning can lower it to a descriptor.
  expect(Result.isFailure(result)).toBe(true);
  if (!Result.isFailure(result)) throw new Error("Expected a route-fact refusal");
  if (!(result.failure instanceof LandofileValidationError)) throw result.failure;
  expect(result.failure.issues).toMatchObject([
    {
      path: ["services", "web", "dotenv", "values", "APP_URL"],
      rule: "unsupported-expression",
      message: expect.stringContaining(
        "services.web.url is not supported at services.web.dotenv.values.APP_URL",
      ),
    },
  ]);
});

test("coerces numeric and boolean load-time results to dotenv text", async () => {
  // Given a dotenv value that resolves to a recipe scalar at the load-time scope.
  const compiled = await resolve({
    services: {
      web: {
        type: "php:8.3",
        dotenv: {
          values: { PORT: "{{ recipe.port }}", DEBUG: "{{ recipe.debug }}", RATIO: "{{ recipe.ratio }}" },
        },
      },
    },
  });
  if (Result.isFailure(compiled)) throw compiled.failure;
  // When the identity-scope site pass runs without renderText.
  const consumed = consumeSites({
    document: compiled.success.value,
    pendingSites: compiled.success.pendingSites,
    context: { recipe: { port: 8080, debug: true, ratio: 1e-7 } },
    scopes: PLAN_IDENTITY_EXPRESSION_SCOPES,
  });
  if (Result.isFailure(consumed)) throw consumed.failure;
  // Then the schema's scalar stringification is applied, not the value refused.
  expect(consumed.success.document).toMatchObject({
    services: { web: { dotenv: { values: { PORT: "8080", DEBUG: "true", RATIO: "0.0000001" } } } },
  });
  expect(consumed.success.pendingSites).toEqual([]);
});

test("refuses a non-scalar dotenv result with the scalar message", async () => {
  const compiled = await resolve({
    services: { web: { type: "php:8.3", dotenv: { values: { LIST: "{{ recipe.list }}" } } } },
  });
  if (Result.isFailure(compiled)) throw compiled.failure;
  const consumed = consumeSites({
    document: compiled.success.value,
    pendingSites: compiled.success.pendingSites,
    context: { recipe: { list: ["a"] } },
    scopes: PLAN_IDENTITY_EXPRESSION_SCOPES,
  });
  expect(Result.isFailure(consumed)).toBe(true);
  if (!Result.isFailure(consumed)) throw new Error("Expected a refusal");
  expect(consumed.failure.message).toBe("A dotenv value must be text, a finite number, or a boolean.");
});
