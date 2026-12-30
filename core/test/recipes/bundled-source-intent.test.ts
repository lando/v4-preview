import { expect, test } from "bun:test";
import { getAtPath } from "@lando/engine/config-write/dot-path";
import { plugin } from "@lando/lando4";
import { parseLandofile } from "@lando/landofile/parser";
import { loadAuthoredDocuments } from "@lando/landofile/root-compile";
import { renderCompiledRecipeSnapshot } from "@lando/sdk/recipes";
import { AbsolutePath, ServiceName } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { bundledRecipe } from "../_support/bundled-recipe.ts";

const { decomposer: drupalDecomposer } = bundledRecipe("drupal");
const { decomposer: laravelDecomposer } = bundledRecipe("laravel");
const { decomposer: wordpressDecomposer } = bundledRecipe("wordpress");

import { previewRecipeLandofile } from "../../src/recipes/init-pipeline.ts";

test.each([
  {
    id: "wordpress",
    decomposer: wordpressDecomposer,
    options: { php: "8.1", redis: true },
    site: "services.appserver.type",
  },
  {
    id: "laravel",
    decomposer: laravelDecomposer,
    options: {
      php: "8.1",
      database: "postgres:16",
      composer: "2",
      webroot: "public",
      worker: true,
      scheduler: true,
    },
    site: "variants.0.when",
  },
  {
    id: "drupal",
    decomposer: drupalDecomposer,
    options: {
      drupal: "12",
      php: "8.5",
      webserver: "apache",
      database: "mariadb:11.4",
      composer: "2",
      webroot: "web",
    },
    site: "services.appserver.webroot",
  },
])(
  "retains authored intent after $id preview source is reloaded",
  async ({ id, decomposer, options, site }) => {
    // Given
    const { manifest } = bundledRecipe(id);
    const encoder = plugin.configTranslators?.get("lando4");
    if (encoder === undefined) throw new Error("Missing lando4 encoder");
    const root = `/tmp/bundled-source-${id}`;
    const file = `${root}/.lando.yml`;
    if (manifest.snapshot === undefined) throw new Error("Missing bundled snapshot");
    // When
    const compiled = Result.getOrThrow(
      renderCompiledRecipeSnapshot(manifest.snapshot, options, {
        appRoot: AbsolutePath.make(root),
        env: {},
      }),
    );
    const preview = await Effect.runPromise(
      previewRecipeLandofile({
        manifest,
        decomposer,
        answers: options,
        appName: "source-intent",
        encoder: await encoder(),
      }),
    );
    const value = await Effect.runPromise(parseLandofile({ file, cwd: root, content: preview.text }));
    const loaded = await Effect.runPromise(loadAuthoredDocuments([{ file, value }], { appRoot: root, file }));
    // Then
    expect(compiled.pendingSites.map((pending) => pending.path.join("."))).toContain(site);
    expect(loaded.document.services?.[ServiceName.make("appserver")]?.type).toBe(`php:${options.php}`);
    if (id === "drupal") {
      const appserverBuild = loaded.document.services?.[ServiceName.make("appserver")]?.build as {
        app?: ReadonlyArray<{ run?: string; user?: string }>;
      };
      expect(appserverBuild?.app).toEqual([
        { run: 'lando-drupal-scaffold 12 "$LANDO_WEBROOT" --testing=false' },
      ]);
      expect(loaded.document.tooling?.["drupal-scaffold"]).toBeUndefined();
    }
    if (id === "laravel") {
      expect(getAtPath(value, ["variants", 0, "when"])).toBe("{{ recipe.worker }}");
      expect(getAtPath(value, ["services", "appserver", "type"])).toBe("php:{{ recipe.php }}");
      expect(loaded.document.services?.[ServiceName.make("worker")]?.from).toBe(
        ServiceName.make("appserver"),
      );
      expect(loaded.document.services?.[ServiceName.make("appserver")]?.schedule).toEqual([
        {
          name: "laravel-scheduler",
          every: "* * * * *",
          run: ["php", "/app/artisan", "schedule:run"],
          user: "www-data",
        },
      ]);
    }
    expect(
      loaded.pendingSites.some(
        (pending) => pending.path.join(".") === "services.appserver.routes.0.hostname",
      ),
    ).toBe(true);
  },
);
