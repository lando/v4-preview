import { expect, test } from "bun:test";
import { Effect } from "effect";
import { document, documentSet } from "./fixtures/fake-decomposers.ts";
import { testTranslator } from "./fixtures/test-ports.ts";

const layoutOf = async (files: Readonly<Record<string, string>>, layer: string) => {
  const input = documentSet(Object.entries(files).map(([path, text]) => document(path, text)));
  const { outputs } = await Effect.runPromise(testTranslator.translate(input));
  const output = outputs.find(({ targetLayer }) => targetLayer === layer);
  if (output === undefined) throw new Error(`Expected a ${layer} output.`);
  const layout = output.layout ?? [];
  return {
    fragment: output.fragment,
    comments: layout
      .filter(({ above, inline, below }) => above || inline || below)
      .map(({ path, ...notes }) => [path.join("."), notes] as const),
    keys: layout.slice(layout.findIndex(({ path }) => path.length === 0)).map(({ path }) => path.join(".")),
  };
};

test("comments follow their settings to where conversion puts them", async () => {
  const { fragment, comments, keys } = await layoutOf(
    {
      ".lando.yml": `# Shop

services:
  # the site
  web:
    type: php:8.3
    # leaves with the dropped key
    bogus: true

    # one level up
    overrides:
      environment:

        # only here
        MODE: dev # for now
    # all steps
    build:
      # tools first
      - apt-get update
      - composer install # then vendor
      # - npm ci
# defaults
env_file:
  # shared
  - .env
`,
    },
    "canonical",
  );
  expect(fragment).toMatchObject({
    serviceDefaults: { env_file: [".env"] },
    services: { web: { environment: { MODE: "dev" }, build: {} } },
  });
  expect(comments).toEqual([
    ["services.web.environment.MODE", { above: ["# only here"], inline: "# for now" }],
    ["services.web.build.prepare.0.run", { above: ["# tools first"] }],
    ["services.web.build.prepare.1.run", { inline: "# then vendor" }],
    ["serviceDefaults.env_file", { above: ["# defaults"] }],
    ["serviceDefaults.env_file.0", { above: ["# shared"] }],
    ["", { above: ["# Shop", ""] }],
    ["services.web", { above: ["# the site", "# one level up"] }],
    ["services.web.build", { above: ["# all steps"], below: ["# - npm ci"] }],
  ]);
  expect(keys).toEqual(["", "services", "services.web", "services.web.type", "services.web.build"]);
});

test("the recipe layer's comments join the dist file, and a changed list item keeps its neighbours honest", async () => {
  const { comments } = await layoutOf(
    {
      ".lando.dist.yml": "name: shop\n# from dist\nservices:\n  cache:\n    type: redis:7\n",
      ".lando.recipe.yml":
        "# from recipe\nservices:\n  cache:\n    # not a number\n    portforward: true # any\n",
      ".lando.yml": "# elsewhere\nname: shop\n",
    },
    "dist",
  );
  expect(comments[0]?.[1]).toBeDefined();
  expect(JSON.stringify(comments)).not.toContain("elsewhere");
  expect(comments).toContainEqual(["services", { above: ["# from dist", "# from recipe"] }]);
});
