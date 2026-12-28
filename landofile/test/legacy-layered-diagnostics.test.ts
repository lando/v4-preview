import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { lintLandofile } from "../src/lint.ts";
import { loadLandofileLayers } from "../src/service.ts";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-dialect-diagnostics-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

test.each(["load", "lint"] as const)(
  "%s recommends converting the surviving legacy recipe despite an earlier layer's invalid key",
  async (surface) => {
    const file = join(root, ".lando.yml");
    await writeFile(join(root, ".lando.base.yml"), "runtime: 4\n");
    await writeFile(file, "name: example\nrecipe: lamp\n");

    if (surface === "load") {
      const error = await Effect.runPromise(Effect.flip(loadLandofileLayers(root, file)));
      expect(error).toMatchObject({ _tag: "Lando3LandofileDetected", sourceFile: file });
    } else {
      const { violations } = await Effect.runPromise(lintLandofile({ cwd: root }));
      expect(violations).toMatchObject([{ reason: "Lando3LandofileDetected", source: { file } }]);
    }
  },
);

test.each(["load", "lint"] as const)(
  "%s preserves the native catalog API error beside an empty legacy recipe layer",
  async (surface) => {
    const file = join(root, ".lando.yml");
    await writeFile(file, "name: example\nservices: {web: {api: 4, type: nginx}}\n");
    await writeFile(join(root, ".lando.recipe.yml"), "# empty recipe layer\n");

    const issue = { reason: "key.renamed", path: ["services", "web", "api"], source: { file } };
    if (surface === "load") {
      const error = await Effect.runPromise(Effect.flip(loadLandofileLayers(root, file)));
      expect(error).toMatchObject({ _tag: "LandofileValidationError", issues: [issue] });
    } else {
      const { violations } = await Effect.runPromise(lintLandofile({ cwd: root }));
      expect(violations).toMatchObject([issue]);
    }
  },
);
