import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { plugin } from "@lando/lando4";
import { parseLandofile } from "@lando/sdk/landofile";
import type { ConfigTranslatorShape } from "@lando/sdk/services";
import { Cause, Effect, Exit, Option, Schema } from "effect";
import { RecipeFixtureError, renderRecipeFixture } from "../../src/recipes/recipe-fixture.ts";

const repositoryRoot = resolve(import.meta.dirname, "../../..");
const specPath = "docs/guides/test-app/fixtures/test-app/recipe-fixture.yml";
const loader = plugin.configTranslators?.get("lando4");
if (loader === undefined) throw new Error("Missing bundled lando4 encoder");
const encoder: ConfigTranslatorShape = await loader();

const parseRendered = async (content: string): Promise<Record<string, unknown>> => {
  const text = await Effect.runPromise(renderRecipeFixture({ specPath, content, repositoryRoot, encoder }));
  return Effect.runPromise(parseLandofile({ file: ".lando.yml", cwd: repositoryRoot, content: text }));
};

const failureFor = async (content: string): Promise<RecipeFixtureError> => {
  const exit = await Effect.runPromiseExit(
    renderRecipeFixture({ specPath, content, repositoryRoot, encoder }),
  );
  expect(exit._tag).toBe("Failure");
  if (Exit.isSuccess(exit)) throw new Error("Expected recipe fixture rendering to fail");
  const found = Cause.findErrorOption(exit.cause);
  expect(Option.isSome(found)).toBe(true);
  if (Option.isNone(found)) throw new Error("Expected a tagged RecipeFixtureError");
  expect(found.value).toBeInstanceOf(RecipeFixtureError);
  if (!(found.value instanceof RecipeFixtureError)) {
    throw new TypeError("Expected a tagged RecipeFixtureError");
  }
  return found.value;
};

const Rendered = Schema.Struct({
  name: Schema.String,
  recipe: Schema.Struct({
    id: Schema.String,
    options: Schema.Record(Schema.String, Schema.Unknown),
  }),
  services: Schema.Struct({
    appserver: Schema.Struct({
      environment: Schema.Record(Schema.String, Schema.String),
      uploadDirs: Schema.Array(Schema.String),
    }),
    worker: Schema.Struct({
      command: Schema.String,
      depends_on: Schema.Record(Schema.String, Schema.Struct({ condition: Schema.String })),
    }),
  }),
  tooling: Schema.Record(Schema.String, Schema.Unknown),
});

const NodeService = Schema.Struct({
  services: Schema.Struct({
    node: Schema.Record(Schema.String, Schema.Unknown),
  }),
});

describe("renderRecipeFixture", () => {
  test("renders the bundled recipe and merges an overlay with Landofile layer semantics", async () => {
    // Given: a spec that adds worker true, a map edit, a list replacement, and a reset.
    const spec = `recipe: laravel
name: fixture-merge
answers:
  worker: true
overlay:
  services:
    appserver:
      environment:
        APP_URL: "{{ services.appserver.url }}"
      uploadDirs:
        - public
    worker:
      command: php artisan queue:listen
      depends_on:
        database:
          condition: service_healthy
    node:
      endpoints: !reset
      port: 5173
`;

    // When: the fixture is rendered from the real init pipeline and merged.
    const raw = await parseRendered(spec);
    const rendered = Schema.decodeUnknownSync(Rendered)(raw);
    const { node } = Schema.decodeUnknownSync(NodeService)(raw).services;

    // Then: the recipe base, typed answers, and every merge rule are visible in the output.
    expect(rendered.name).toBe("fixture-merge");
    expect(rendered.recipe.id).toBe("laravel");
    expect(rendered.recipe.options.worker).toBe(true);
    expect(rendered.services.appserver.uploadDirs).toEqual(["public"]);
    expect(rendered.services.appserver.environment).toMatchObject({
      APP_URL: "{{ services.appserver.url }}",
      DB_PASSWORD: "{{ services.database.creds.password }}",
    });
    expect(rendered.services.worker.command).toBe("php artisan queue:listen");
    expect(rendered.services.worker.depends_on.database).toEqual({ condition: "service_healthy" });
    expect(rendered.services.worker.depends_on.cache).toEqual({ condition: "service_started" });
    expect(Object.keys(rendered.tooling)).toEqual(
      expect.arrayContaining(["artisan", "composer", "create-project"]),
    );
    expect(node.endpoints).toBeUndefined();
    expect(node.port).toBe(5173);
  });

  const brokenSpecs: ReadonlyArray<readonly [string, string, RecipeFixtureError["stage"]]> = [
    ["unknown recipe", "recipe: missing\nname: demo\n", "render"],
    ["excess spec key", "recipe: laravel\nname: demo\nmystery: true\n", "parse"],
    ["invalid overlay", "recipe: laravel\nname: demo\noverlay:\n  services: not-a-map\n", "encode"],
  ];
  test.each(brokenSpecs)(
    "fails a broken %s with a tagged error naming the spec",
    async (_label, content, stage) => {
      // When: a broken spec is rendered.
      const error = await failureFor(content);

      // Then: the tagged error names the spec file and provides a remediation.
      expect(error._tag).toBe("RecipeFixtureError");
      expect(error.specPath).toBe(specPath);
      expect(error.stage).toBe(stage);
      expect(error.message).toContain(specPath);
      expect(error.remediation).not.toBe("");
    },
  );
});
