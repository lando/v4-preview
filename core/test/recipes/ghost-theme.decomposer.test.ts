import { expect, test } from "bun:test";
import { ServiceName } from "@lando/sdk/schema";
import { runRecipeDecomposerContractSuite } from "@lando/sdk/test";
import { Effect } from "effect";
import { bundledRecipe } from "../_support/bundled-recipe.ts";
import { loadBuiltinRecipe } from "../_support/recipe-output.ts";

const { decomposer, producer, manifest } = bundledRecipe("ghost-theme");

test("Ghost theme satisfies the provider-free decomposer contract", async () => {
  const validInput = { producer, options: {}, secrets: {} } as const;
  await Effect.runPromise(
    runRecipeDecomposerContractSuite({
      name: "ghost-theme",
      factory: decomposer,
      producer,
      validInput,
      typedOptionFailureInput: { ...validInput, options: { slug: "example" } },
      missingRecipeInput: { ...validInput, producer: { ...producer, recipeId: "missing" } },
    }),
  );
});

test("Ghost theme init owns no checkout files or runtime actions", async () => {
  const { document } = await loadBuiltinRecipe("ghost-theme");

  expect(manifest.files).toEqual([]);
  expect(document.events).toBeUndefined();
});

test("Ghost runs the existing theme with persistent SQLite and local SMTP", async () => {
  const { document } = await loadBuiltinRecipe("ghost-theme");
  const ghost = document.services?.[ServiceName.make("ghost")];

  expect(ghost).toMatchObject({
    type: "compose",
    image: "ghost:6-alpine",
    user: "1000:1000",
    appMount: { target: "/var/lib/ghost/content/themes/local-theme" },
    storage: ["/var/lib/ghost/content"],
    environment: {
      NODE_ENV: "development",
      url: "{{ service.url }}",
      database__connection__filename: "/var/lib/ghost/content/data/ghost-dev.db",
      mail__transport: "SMTP",
      mail__options__host: "inbox",
      mail__options__port: "{{ services.inbox.port }}",
    },
    readiness: {
      kind: "http",
      url: "http://127.0.0.1:2368/ghost/api/admin/authentication/setup/",
    },
  });
  expect(document.services?.[ServiceName.make("inbox")]?.type).toBe("mailpit");
  expect(document.pages).toEqual({ admin: "ghost/" });
});

test("gscan uses the image's scanner and checks the theme root from any directory", async () => {
  const { document } = await loadBuiltinRecipe("ghost-theme");

  expect(document.tooling?.gscan).toMatchObject({
    service: "ghost",
    cmd: ["/var/lib/ghost/current/node_modules/.bin/gscan", "--v6", "."],
    dir: "/var/lib/ghost/content/themes/local-theme",
    wrapper: true,
  });
});
