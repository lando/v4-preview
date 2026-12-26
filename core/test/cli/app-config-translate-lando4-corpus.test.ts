/** A Lando 4 file must survive conversion, so this runs one on every valid Landofile this repo already has. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { makeConfigTranslators } from "@lando/lando3";
import { configTranslators } from "@lando/lando4";
import { BUNDLED_RECIPES } from "@lando/scaffold/bundled-recipes";
import { isPlainRecord, readLandofileFragment } from "@lando/sdk/landofile";
import { createRedactor } from "@lando/sdk/secrets";
import type { ConfigTranslatorShape } from "@lando/sdk/services";
import { serviceTypeFacts } from "@lando/service-lando";
import { Effect, Result } from "effect";
import { appConfigTranslate } from "../../src/cli/commands/app-config-translate.ts";
import { BUILTIN_RECIPE_SNAPSHOTS } from "../../src/recipes/builtin/snapshots.ts";
import { ownerOnlyFileAccess } from "../_support/private-file-access.ts";
import { previewBuiltinRecipe } from "../_support/recipe-output.ts";
import { withEnvVar } from "../_support/temp-cwd.ts";
import { snapshot } from "./translate-lando3-fixture.ts";

type App = Readonly<Record<string, string>>;

const REPO = resolve(import.meta.dir, "../../..");
let root = "";
let translators: readonly ConfigTranslatorShape[] = [];

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "lando4-corpus-"));
  const lando3 = makeConfigTranslators({
    serviceFacts: serviceTypeFacts(),
    decomposers: new Map(),
    recipeOptions: BUILTIN_RECIPE_SNAPSHOTS,
    redactor: createRedactor("secrets"),
  }).get("lando3");
  const lando4 = configTranslators.get("lando4");
  if (lando3 === undefined || lando4 === undefined) throw new Error("Missing a translator");
  translators = [await lando3(), await lando4()];
});
afterAll(() => rm(root, { recursive: true, force: true }));

/** The file with a mark that says Lando 4, or nothing when Lando 4 can't read it. */
const marked = (content: string): string | undefined => {
  const read = (text: string) =>
    Effect.runSync(
      Effect.result(readLandofileFragment({ file: ".lando.yml", content: text, cwd: "/tmp/lando4-corpus" })),
    );
  const value = read(content);
  if (Result.isFailure(value)) return undefined;
  // One fixture has a name that Lando 4 refuses on purpose, which only a whole app shows.
  if (content.includes("expect-invalid app:config:lint landofile.validation@name")) return undefined;
  if (value.success.runtime === 4 || isPlainRecord(value.success.recipe)) return content;
  const withRuntime = `runtime: 4\n${content}`;
  return Result.isSuccess(read(withRuntime)) ? withRuntime : undefined;
};

const convert = async (app: App) => {
  const cwd = await mkdtemp(join(root, "app-"));
  for (const [name, content] of Object.entries(app)) await Bun.write(join(cwd, name), content);
  const result = await withEnvVar("LANDO_USER_DATA_ROOT", join(root, "journal"), () =>
    Effect.runPromise(
      Effect.result(
        appConfigTranslate({
          cwd,
          from: "lando3",
          write: true,
          translators,
          privateFileAccess: ownerOnlyFileAccess,
        }),
      ),
    ),
  );
  const outcome = Result.isFailure(result)
    ? result.failure.message
    : result.success.mode === "write" && result.success.written.length === 0
      ? "nothing written"
      : "written";
  return { outcome, after: await snapshot(cwd) };
};

const expectUntouched = async (apps: ReadonlyMap<string, App>) => {
  const touched: unknown[] = [];
  for (const [label, app] of apps) {
    const { outcome, after } = await convert(app);
    if (outcome !== "nothing written" || !Bun.deepEquals(after, app)) touched.push({ label, outcome });
  }
  expect(touched).toEqual([]);
};

test("conversion leaves every Landofile init writes as it is", async () => {
  const apps = new Map<string, App>();
  for (const { id } of BUNDLED_RECIPES) {
    const { text } = await previewBuiltinRecipe(id, "corpus");
    expect(marked(text), id).toBe(text);
    apps.set(id, { ".lando.yml": text });
  }
  await expectUntouched(apps);
});

test("conversion leaves every Lando 4 guide fixture as it is", async () => {
  const apps = new Map<string, Record<string, string>>();
  for await (const file of new Bun.Glob("docs/guides/**/fixtures/**/.lando*.yml").scan({
    cwd: REPO,
    dot: true,
  })) {
    if (basename(file) === ".lando.recipe.yml") continue;
    const content = marked(await Bun.file(join(REPO, file)).text());
    if (content === undefined) continue;
    const app = apps.get(dirname(file)) ?? {};
    app[basename(file)] = content;
    apps.set(dirname(file), app);
  }
  for (const [dir, app] of apps) if (app[".lando.yml"] === undefined) apps.delete(dir);
  expect(apps.size).toBeGreaterThan(400);
  await expectUntouched(apps);
}, 30_000);
