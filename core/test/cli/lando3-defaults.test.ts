/** What a Lando 3 file leaves out stays what Lando 3 ran. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeConfigTranslators } from "@lando/lando3";
import { loadLandofileLayers } from "@lando/landofile/service";
import { isPlainRecord } from "@lando/sdk/landofile";
import { type ConfigTranslateOutput, ConfigTranslateSourceId } from "@lando/sdk/schema";
import { serviceTypeFacts } from "@lando/service-lando";
import { Effect, Result } from "effect";
import { loadLando3TranslatorPorts } from "../../src/recipes/lando3-ports.ts";
import { convertedFileName, emitConverted, legacyDocumentSet } from "./lando3-corpus-fixture.ts";

type Files = Readonly<Record<string, string>>;
type Mapping = Readonly<Record<string, unknown>>;
const mapping = (value: unknown): Mapping => (isPlainRecord(value) ? value : {});

const loader = makeConfigTranslators(await loadLando3TranslatorPorts(serviceTypeFacts, undefined, {})).get(
  "lando3",
);
if (loader === undefined) throw new Error("Missing production lando3 translator");
const translator = await loader();

let root = "";
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "lando3-defaults-"));
});
afterAll(() => rm(root, { recursive: true, force: true }));

/** Convert Lando 3 files over ones that are already Lando 4, and load the app the two make. */
const convert = async (files: Files, established: readonly ConfigTranslateOutput[] = []) => {
  const texts = (outputs: readonly ConfigTranslateOutput[]): Files =>
    Object.fromEntries(
      outputs.map(({ targetLayer, fragment }) => [
        convertedFileName(targetLayer),
        Result.getOrThrow(emitConverted(fragment)),
      ]),
    );
  const { outputs, diagnostics } = await Effect.runPromise(
    translator.translate({
      ...legacyDocumentSet(
        Object.entries({ ...texts(established), ...files }).map(([name, text]) => ({
          sourceId: name,
          name,
          bytes: new TextEncoder().encode(text),
        })),
      ),
      currentLowerV4Fragments: established.map(({ targetLayer, fragment }) => ({
        layerId: targetLayer,
        fragment,
      })),
    }),
  );
  const app = await mkdtemp(join(root, "app-"));
  await Promise.all(
    Object.entries(texts([...established, ...outputs])).map(([name, text]) =>
      Bun.write(join(app, name), text),
    ),
  );
  const { document } = await Effect.runPromise(loadLandofileLayers(app, join(app, ".lando.yml")));
  return { outputs, diagnostics, services: mapping(document.services) };
};
const service = async (
  text: string,
  name = "db",
): Promise<Mapping & { readonly notes: readonly string[] }> => {
  const { services, diagnostics } = await convert({ ".lando.yml": `name: app\n${text}\n` });
  return { ...mapping(services[name]), notes: diagnostics.map(({ kind, message }) => `${kind}: ${message}`) };
};
const established = (fragment: ConfigTranslateOutput["fragment"]): readonly ConfigTranslateOutput[] => [
  { targetLayer: "canonical", sourceIds: [ConfigTranslateSourceId.make(".lando.yml")], fragment },
];

test.each([
  ["mysql:8.0", { user: "mysql", password: "mysql", database: "database" }],
  ["mariadb:11.4", { user: "mariadb", password: "mariadb", database: "database" }],
  ["postgres:16", { user: "postgres", database: "database" }],
  ["mssql", { password: "he11oTHERE" }],
])("%s keeps the login its Lando 3 type gave it", async (type, creds) => {
  expect(await service(`services: {db: {type: "${type}"}}`)).toMatchObject({ creds });
});

test("postgres still takes connections without a password, unless the app sets one", async () => {
  expect(await service("services: {db: {type: postgres:16}}")).toMatchObject({
    environment: { POSTGRES_HOST_AUTH_METHOD: "trust" },
  });
  const own = await service(
    "services: {db: {type: postgres:16, overrides: {environment: {POSTGRES_PASSWORD: mine}}}}",
  );
  expect(own).toMatchObject({ environment: { POSTGRES_PASSWORD: "mine" } });
  expect(own).not.toHaveProperty("environment.POSTGRES_HOST_AUTH_METHOD");
});

test("mongodb gets no invented login, and the note says what the app needs", async () => {
  const db = await service("services: {db: {type: mongodb:7}}");
  expect(db).not.toHaveProperty("creds");
  expect(db.notes).toContain(
    "needs-review: Lando 3 ran db without a login. Lando 4 always gives MongoDB one.",
  );
});

test.each([
  ["lamp", "lamp"],
  ["lemp", "lemp"],
  ["laravel", "laravel"],
  ["symfony", "symfony"],
  ["wordpress", "wordpress"],
  ["joomla", "joomla"],
  ["backdrop", "backdrop"],
  ["drupal", "drupal"],
  ["drupal11", "drupal11"],
])("recipe: %s keeps its own name as the database login", async (recipe, name) => {
  const { creds, notes } = await service(`recipe: ${recipe}`, "database");
  expect(creds).toEqual({ user: name, password: name, database: name });
  expect(notes.filter((note) => note.includes("login"))).toEqual([
    "needs-review: Kept the login Lando 3 gave database where this app sets none. Its root user had no password in Lando 3, and has the password lando in Lando 4.",
  ]);
});

test.each([
  ["creds: {user: me}", { user: "me", password: "lamp", database: "lamp" }],
  ["creds: {password: secret, database: shop}", { user: "lamp", password: "secret", database: "shop" }],
  ["overrides: {environment: {MYSQL_USER: me}}", { password: "lamp", database: "lamp" }],
])("what the app sets wins, field by field: %s", async (own, creds) => {
  expect(await service(`recipe: lamp\nservices: {database: {${own}}}`, "database")).toMatchObject({ creds });
});

test("a second database in a recipe app keeps its own type's login", async () => {
  expect(await service("recipe: lamp\nservices: {db: {type: mariadb:11.4}}")).toMatchObject({
    creds: { user: "mariadb", password: "mariadb", database: "database" },
  });
});

test("a database whose type a higher file changes has the login of the type that wins", async () => {
  const files = {
    ".lando.yml": "name: app\nservices: {db: {type: mysql:8.0}}\n",
    ".lando.local.yml": "services: {db: {type: postgres:16}}\n",
  };
  const expected = {
    creds: { user: "postgres", database: "database" },
    environment: { POSTGRES_HOST_AUTH_METHOD: "trust" },
  };
  const together = await convert(files);
  expect(together.services.db).toMatchObject(expected);
  expect(together.services.db).not.toHaveProperty("creds.password");
  const first = await convert({ ".lando.yml": files[".lando.yml"] });
  const later = await convert({ ".lando.local.yml": files[".lando.local.yml"] }, first.outputs);
  expect(later.services.db).toEqual(together.services.db);
});

test("a Lando 4 file below keeps its login, or its lack of one", async () => {
  for (const creds of [undefined, { user: "theirs", password: "secret" }]) {
    const db = { type: "mysql:8.0", ...(creds === undefined ? {} : { creds }) };
    const { services, diagnostics } = await convert(
      { ".lando.local.yml": "services: {db: {overrides: {environment: {A: b}}}}\n" },
      established({ name: "app", runtime: 4, services: { db } }),
    );
    expect(services.db).toEqual({ ...db, environment: { A: "b" } });
    expect(diagnostics.filter(({ message }) => message.includes("login"))).toEqual([]);
  }
});

test.each([
  ["database: {type: mysql:8.0}, admin: {type: phpmyadmin:5.2}", "lando"],
  ["db: {type: mariadb:11.4}, admin: {type: phpmyadmin:5.2, hosts: [db]}", "lando"],
  [
    "db: {type: mysql:8.0, overrides: {environment: {MYSQL_ROOT_PASSWORD: root}}}, admin: {type: phpmyadmin:5.2, hosts: [db]}",
    "root",
  ],
])("phpMyAdmin still signs in as root: %s", async (services, password) => {
  expect(await service(`services: {${services}}`, "admin")).toMatchObject({
    creds: { user: "root", password },
  });
});

test("the settings a recipe generates follow a recipe app's login", async () => {
  expect(await service("recipe: backdrop", "appserver")).toMatchObject({
    environment: { BACKDROP_SETTINGS: expect.stringContaining("services.database.creds.user") },
  });
});
