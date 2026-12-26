import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { layerWith as pluginRegistryLayer } from "@lando/engine/plugins/registry";
import * as BunFileSystem from "@lando/engine/services/file-system";
import { makeConfigTranslators } from "@lando/lando3";
import { configTranslators } from "@lando/lando4";
import { createRedactor } from "@lando/sdk/secrets";
import type { ConfigTranslatorShape } from "@lando/sdk/services";
import { Effect, Layer } from "effect";
import {
  type AppConfigTranslateOptions,
  appConfigTranslate,
} from "../../src/cli/commands/app-config-translate.ts";
import { bundledRecipe } from "../_support/bundled-recipe.ts";

const { decomposer: lampDecomposer } = bundledRecipe("lamp");

import { ownerOnlyFileAccess } from "../_support/private-file-access.ts";
import { withEnvVar } from "../_support/temp-cwd.ts";

// The bundled service catalog and the file system the CLI supplies through its plugin bootstrap.
const bundledCatalog = Layer.merge(pluginRegistryLayer({ user: false, app: false }), BunFileSystem.layer);

export const originals = {
  ".lando.yml": "name: commit-test\nrecipe: lamp\nconfig: {php: '8.3'}\n",
  ".lando.recipe.yml": "services:\n  cache:\n    type: redis:7\n",
  ".lando.local.yml": "services:\n  cache:\n    overrides:\n      environment: {LOCAL: yes}\n",
};
export const snapshot = async (root: string) =>
  Object.fromEntries(
    await Promise.all(
      (await readdir(root))
        .filter((name) => name.endsWith(".yml"))
        .sort()
        .map(async (name) => [name, await Bun.file(join(root, name)).text()] as const),
    ),
  );
export const withFixture = async (
  body: (fixture: {
    readonly root: string;
    readonly journalRoot: () => string;
    readonly translators: readonly ConfigTranslatorShape[];
    readonly run: (options?: AppConfigTranslateOptions) => ReturnType<typeof appConfigTranslate>;
  }) => Promise<void>,
  files: Readonly<Record<string, string>> = originals,
) => {
  const root = await mkdtemp(join(tmpdir(), "lando3-commit-"));
  const loader = configTranslators.get("lando4");
  if (loader === undefined) throw new Error("missing lando4 encoder");
  const legacyLoader = makeConfigTranslators({
    serviceFacts: serviceTypeFacts(),
    decomposers: new Map([["lamp", lampDecomposer]]),
    recipeOptions: BUILTIN_RECIPE_SNAPSHOTS,
    redactor: createRedactor("secrets"),
  }).get("lando3");
  if (legacyLoader === undefined) throw new Error("missing lando3 translator");
  const translators = [await legacyLoader(), await loader()];
  try {
    for (const [name, bytes] of Object.entries(files)) await Bun.write(join(root, name), bytes);
    await withEnvVar("LANDO_USER_DATA_ROOT", join(root, "journal"), () =>
      body({
        root,
        journalRoot: () => join(root, "journal"),
        translators,
        run: (options = {}) =>
          appConfigTranslate({
            cwd: root,
            from: "lando3",
            translators,
            privateFileAccess: ownerOnlyFileAccess,
            ...options,
          }).pipe(Effect.provide(bundledCatalog)),
      }),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};
export const failure = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.result(effect));

import { serviceTypeFacts } from "@lando/service-lando";
import { BUILTIN_RECIPE_SNAPSHOTS } from "../../src/recipes/builtin/snapshots.ts";
