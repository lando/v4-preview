/** Which files `lando app:config:translate --from lando3` converts when some of them are already Lando 4. */
import { expect, test } from "bun:test";
import { rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { loadLandofileLayers } from "@lando/landofile/service";
import { StateStoreError } from "@lando/sdk/errors";
import { GlobalConfig, LANDOFILE_EDITOR_SCHEMA_URL } from "@lando/sdk/schema";
import { ConfigService, StateStore } from "@lando/sdk/services";
import { Effect, Result, Schema } from "effect";
import {
  type AppConfigTranslateOptions,
  renderConfigTranslateResult,
} from "../../src/cli/commands/app-config-translate.ts";
import { snapshot, withFixture } from "./translate-lando3-fixture.ts";

type Files = Readonly<Record<string, string>>;

const COMMAND = "lando app:config:translate --from lando3";
const PLAIN = `${COMMAND} --write`;
const HEADER = `# yaml-language-server: $schema=${LANDOFILE_EDITOR_SCHEMA_URL}\n`;
const NOTHING = "Already Lando 4, nothing to convert";

const MAIN = ".lando.yml";
const LOCAL = ".lando.local.yml";
const BASE = ".lando.base.yml";
const DIST = ".lando.dist.yml";
const UPSTREAM = ".lando.upstream.yml";
const RECIPE = ".lando.recipe.yml";
const USER = ".lando.user.yml";

/** Lando 3 ignored `ports` on a service. */
const lando4 =
  "name: a\nservices:\n  web:\n    type: php:8.3\n    via: apache\n    webroot: web\n    ports:\n      - 8080:80\n";
const lando4Recipe = "name: a\nrecipe:\n  id: lamp\n";
const lando3 = "services:\n  web:\n    overrides:\n      environment: {FOO: bar}\n";
const lando3Recipe = "name: a\nrecipe: lamp\nconfig: {php: '8.3'}\n";
const lando3Appserver = lando3.replace("web:", "appserver:");
const both = "services:\n  web:\n    type: node:24\n";
const lando3Task = "tooling:\n  hi:\n    service: appserver\n    cmd: echo hi\nexcludes: [tmp]\n";

/** Run the command on an app and say what happened to its files. */
const translate = async (files: Files, ...selections: readonly (readonly string[])[]) => {
  const outcomes: {
    readonly changed: readonly string[];
    readonly text: string;
    readonly notes: readonly string[];
  }[] = [];
  let after: Files = files;
  await withFixture(async ({ root, run }) => {
    for (const selected of selections) {
      const before = await snapshot(root);
      const options: AppConfigTranslateOptions = { write: true, files: selected };
      const result = await Effect.runPromise(Effect.result(run(options)));
      after = await snapshot(root);
      const names = [...new Set([...Object.keys(before), ...Object.keys(after)])];
      const changed = names.filter((name) => before[name] !== after[name]).toSorted();
      if (Result.isFailure(result)) {
        const { message, remediation = "" } = result.failure;
        outcomes.push({ changed, text: `${message}\n${remediation}`, notes: ["failed"] });
        continue;
      }
      if (result.success.mode !== "write") throw new Error("Expected a write.");
      outcomes.push({
        changed,
        text: renderConfigTranslateResult(result.success),
        notes: result.success.diagnostics.map(({ message }) => message),
      });
    }
  }, files);
  const [first] = outcomes;
  if (first === undefined) throw new Error("Expected at least one run.");
  return { ...first, outcomes, after };
};

test("a Lando 3 local file converts beside a Lando 4 .lando.yml, which stays as written", async () => {
  const files = { [MAIN]: lando4, [LOCAL]: lando3 };
  const plain = await translate(files, [], []);
  expect(plain.changed).toEqual([LOCAL]);
  expect(plain.after[MAIN]).toBe(lando4);
  expect(Bun.YAML.parse(plain.after[LOCAL] ?? "")).toEqual({
    services: { web: { environment: { FOO: "bar" } } },
  });
  expect(plain.outcomes[1]).toMatchObject({ changed: [], notes: [], text: expect.stringContaining(NOTHING) });
  const selected = await translate(files, [LOCAL]);
  expect(selected.after).toEqual(plain.after);
  expect(selected.notes).toEqual(plain.notes);
});

test("a Lando 4 local file stays as written above a Lando 3 .lando.yml, and the recipe keeps its variants", async () => {
  const local = "services:\n  appserver:\n    ports:\n      - 8080:80\n";
  const { changed, after, outcomes } = await translate({ [MAIN]: lando3Recipe, [LOCAL]: local }, [], []);
  expect(changed).toEqual([MAIN]);
  expect(after[LOCAL]).toBe(local);
  expect(Bun.YAML.parse(after[MAIN] ?? "")).toHaveProperty("variants");
  expect(outcomes[1]).toMatchObject({ changed: [], notes: [] });
});

test.each([
  ["with a recipe", { [MAIN]: lando3Recipe, [LOCAL]: "config: {php: '8.2'}\n" }],
  ["without a recipe", { [MAIN]: "name: a\nservices: {web: {type: node:24, api: 3}}\n", [LOCAL]: lando3 }],
  [
    "with a file that has no settings left",
    { [MAIN]: "name: a\nservices: {web: {type: node:24, api: 3}}\n", [LOCAL]: "excludes: []\n" },
  ],
  ["that is all Lando 4 already", { [MAIN]: lando4 }],
] as const)("a second run on an app %s writes nothing and succeeds", async (_name, files) => {
  const { outcomes } = await translate(files, [], [], [MAIN]);
  for (const outcome of outcomes.slice(1))
    expect(outcome).toMatchObject({ changed: [], notes: [], text: expect.stringContaining(NOTHING) });
});

test("a file valid in both versions converts unless another file is Lando 4", async () => {
  expect((await translate({ [MAIN]: `name: a\n${both}` }, [])).changed).toEqual([MAIN]);
  expect((await translate({ [MAIN]: `name: a\n${both}`, [LOCAL]: lando3 }, [])).changed).toEqual([
    LOCAL,
    MAIN,
  ]);
  const command = `${COMMAND} --file ${LOCAL} --write`;
  const newerPhp = "services:\n  web:\n    type: php:8.4\n";
  const beside = await translate({ [MAIN]: lando4, [LOCAL]: newerPhp }, [], [LOCAL], []);
  expect(beside.changed).toEqual([]);
  expect(beside.notes).toEqual([expect.stringContaining(command)]);
  expect(beside.text.split("\n").filter((line) => line.includes(command))).toHaveLength(1);
  expect(beside.outcomes[1]?.changed).toEqual([LOCAL]);
  expect(beside.outcomes[2]).toMatchObject({ changed: [], notes: [] });
});

test("the command for a file valid in both works when another such file loads below it", async () => {
  const files = { [BASE]: 'lando: "^4"\n', [MAIN]: `${both}    api: 3\n`, [LOCAL]: both, [USER]: both };
  const { notes } = await translate(files, []);
  const note = notes.find((text) => text.startsWith(USER)) ?? "";
  const commands = [...note.matchAll(/translate --from lando3((?: --file \S+)*) --write/gu)].map(([, args]) =>
    (args ?? "").split(" --file ").slice(1),
  );
  const { outcomes } = await translate(files, ...commands);
  expect(outcomes.map(({ changed }) => changed)).toEqual([[MAIN], [USER]]);
});

test("a .lando.recipe.yml with only comments doesn't replace a .lando.dist.yml that stays", async () => {
  const files = { [DIST]: `name: a\n${both}`, [RECIPE]: "# About the recipe\n", [MAIN]: lando4 };
  const { changed, after } = await translate(files, []);
  expect(changed).toEqual([]);
  expect(after).toEqual(files);
});

test.each<[string, Files, readonly string[]]>([
  ["a converted .lando.yml", { [MAIN]: lando3Recipe }, [LOCAL]],
  [
    "the .lando.yml that converts in the same run",
    { [DIST]: "services:\n  cache:\n    type: redis:7\n    ports: [6379]\n" },
    [LOCAL, MAIN],
  ],
])("a file valid in both converts when the app needs that, over %s", async (_name, below, changed) => {
  const start = below[MAIN] === undefined ? below : (await translate(below, [])).after;
  const local = "services:\n  appserver:\n    type: node:22\n    command: npm start\n";
  // An app's other YAML files say nothing about its Landofiles.
  const others = { "docker-compose.yml": "services: {}\n", "config/.lando.yml": "name: other\n" };
  const { outcomes, after } = await translate(
    { [MAIN]: lando3Recipe, ...start, ...others, [LOCAL]: local },
    [],
    [],
  );
  expect(outcomes[0]?.changed).toEqual(changed);
  // The recipe's web root stops the app from loading on Node.js.
  expect(after[LOCAL]).toContain("webroot: !reset");
  expect(outcomes[0]?.notes.filter((text) => text.includes("left alone"))).toEqual([]);
  expect(outcomes[1]).toMatchObject({ changed: [], notes: [], text: expect.stringContaining(NOTHING) });
});

test("a file valid in both stays as written when converting it would not make the app pass lint", async () => {
  const broken = `${lando4}    env_file: [missing.env]\n`;
  for (const local of ["services:\n  web:\n    type: node:24\n", "services:\n  web:\n    type: php:8.4\n"]) {
    const { changed, notes } = await translate({ [MAIN]: broken, [LOCAL]: local }, []);
    expect(changed).toEqual([]);
    expect(notes).toContainEqual(expect.stringContaining("The app doesn't pass lint"));
  }
});

test("conversion says so when it can't lint the app", async () => {
  const unreadable = new StateStoreError({ reason: "decode", operation: "get", remediation: "Restore it." });
  await withFixture(
    async ({ root, run }) => {
      const result = await Effect.runPromise(
        run({ write: true }).pipe(
          Effect.provideService(StateStore, {
            ...makeTestStateStore().service,
            open: () => Effect.fail(unreadable),
          }),
        ),
      );
      if (result.mode !== "write") throw new Error("Expected a write.");
      expect((await snapshot(root))[MAIN]).toContain("id: lamp");
      expect(result.diagnostics.filter(({ message }) => message.includes("couldn't lint"))).toEqual([
        expect.objectContaining({
          kind: "needs-review",
          remediation: expect.stringContaining("lando app:config:lint"),
        }),
      ]);
    },
    { [MAIN]: lando3Recipe },
  );
});

test("a service's healthcheck is Lando 3 unless it has the form only Lando 4 reads", async () => {
  const check = (value: string) =>
    `name: a\nservices:\n  db:\n    type: mysql:8.0\n    healthcheck: ${value}\n`;
  for (const value of ["mysql -uroot", "[mysql, -uroot]", "false", "\n      command: mysql -uroot"])
    expect((await translate({ [MAIN]: check(value) }, [])).changed).toEqual([MAIN]);
  for (const value of ["\n      test: [CMD, mysql]", "\n      command: mysql\n      intervalSeconds: 5"])
    expect((await translate({ [MAIN]: check(value) }, [])).text).toContain(NOTHING);
  const beside = { [MAIN]: lando3Recipe, [LOCAL]: "services:\n  database:\n    healthcheck: false\n" };
  expect((await translate(beside, [])).changed).toEqual([LOCAL, MAIN]);
});

test("an image doesn't make a file Lando 4 when Lando 4 needs a version its type lacks", async () => {
  const app = (type: string) => `name: a\nservices:\n  web:\n    type: ${type}\n    image: my/image:1\n`;
  for (const type of ["php", "node"])
    expect((await translate({ [MAIN]: app(type) }, [])).changed).toEqual([MAIN]);
  for (const type of ["php:8.4", "nginx"])
    expect((await translate({ [MAIN]: app(type) }, [])).text).toContain(NOTHING);
});

test("selecting a Lando 4 file says what is left to convert", async () => {
  const { changed, notes } = await translate({ [MAIN]: lando4, [LOCAL]: lando3 }, [MAIN]);
  expect(changed).toEqual([]);
  expect(notes).toEqual([expect.stringMatching(/^\.lando\.yml is already Lando 4\..*\.lando\.local\.yml/u)]);
  expect(notes[0]).toContain(PLAIN);
});

const byHand = (lower: string, upper: string) =>
  new RegExp(
    `Move the settings from ${lower} into ${upper} by hand in Lando 4 form`.replaceAll(".", "\\."),
    "u",
  );
test.each([
  [
    "a Lando 4 file above names the recipe",
    { [DIST]: lando3Task, [MAIN]: lando4Recipe },
    [],
    byHand(DIST, MAIN),
  ],
  [
    "a Lando 4 file with the recipe sits between two Lando 3 files",
    { [DIST]: lando3Task, [MAIN]: lando4Recipe, [LOCAL]: "config: {php: '8.2'}\n" },
    [],
    byHand(DIST, MAIN),
  ],
  [
    "the recipe is named above a Lando 4 file in between",
    { [DIST]: "config: {php: '8.2'}\n", [UPSTREAM]: lando4, [MAIN]: lando3Recipe },
    [],
    byHand(DIST, UPSTREAM),
  ],
  [
    ".lando.recipe.yml would change a Lando 4 .lando.dist.yml",
    { [DIST]: lando4, [RECIPE]: lando3, [UPSTREAM]: lando3, [MAIN]: "name: a\n" },
    [],
    byHand(RECIPE, DIST),
  ],
  [
    ".lando.recipe.yml still has settings below the selected file",
    { [DIST]: lando4, [RECIPE]: lando3, [LOCAL]: lando3 },
    [LOCAL],
    /Rename \.lando\.recipe\.yml to \.lando\.upstream\.yml/u,
  ],
] as const)("nothing is written when %s", async (_name, files, selected, advice) => {
  const { changed, notes, text } = await translate(files, selected);
  expect(changed).toEqual([]);
  expect(notes).toEqual(["failed"]);
  expect(text).toMatch(advice);
});

test("a Lando 4 file between two Lando 3 files gets commands that convert both", async () => {
  const files = {
    [DIST]: lando3Recipe,
    [UPSTREAM]: "services:\n  web:\n    type: node:24\n    ports:\n      - 8080:80\n",
    [LOCAL]: "config: {php: '8.2'}\n",
  };
  const { changed, text, outcomes, after } = await translate(files, [], [DIST], []);
  expect(changed).toEqual([]);
  for (const name of [DIST, UPSTREAM, LOCAL]) expect(text).toContain(name);
  expect(text).toContain(`${COMMAND} --file ${DIST} --write`);
  expect(outcomes.slice(1).map((outcome) => outcome.changed)).toEqual([[DIST], [LOCAL]]);
  expect(after[UPSTREAM]).toBe(files[UPSTREAM]);
});

test.each([
  ["unselected Lando 3 files below", { [MAIN]: lando3Recipe, [LOCAL]: lando3Appserver }, [LOCAL], MAIN],
  [
    "the recipe in an unselected Lando 3 file above",
    { [DIST]: lando3Task, [MAIN]: lando3Recipe },
    [DIST],
    MAIN,
  ],
  [
    "a port the converted file below decides",
    {
      [DIST]: "name: a\nservices:\n  web:\n    type: node:24\n    environment:\n      PORT: '4000'\n",
      [MAIN]: "services: {web: {portforward: true}}\n",
    },
    [MAIN],
    DIST,
  ],
  [
    ".lando.dist.yml without .lando.recipe.yml",
    { [DIST]: lando3Recipe, [RECIPE]: lando3Appserver },
    [DIST],
    RECIPE,
  ],
  [
    ".lando.recipe.yml without .lando.dist.yml",
    { [DIST]: lando3Recipe, [RECIPE]: lando3Appserver },
    [RECIPE],
    DIST,
  ],
] as const)("--file with %s names the plain command, which works", async (_name, files, selected, other) => {
  const { changed, notes, text, outcomes } = await translate(files, selected, []);
  expect(changed).toEqual([]);
  expect(notes).toEqual(["failed"]);
  expect(text).toContain(other);
  expect(text).toContain(PLAIN);
  expect(outcomes[1]?.changed).toEqual(Object.keys(files).toSorted());
});

test("an app whose files would not load together is left alone", async () => {
  const local = "recipe:\n  options:\n    php: '8.2'\n";
  const { changed, notes, text } = await translate(
    { [MAIN]: "name: a\nservices: {web: {type: node:24, api: 3}}\n", [LOCAL]: local },
    [],
  );
  expect({ changed, notes }).toEqual({ changed: [], notes: ["failed"] });
  expect(text).toContain(`${LOCAL} would not load`);
});

test("a Lando 4 file with an error is never converted as Lando 3", async () => {
  for (const broken of [`${HEADER}services:\n  web:\n    nope: true\n`, `${lando4Recipe}nope: true\n`]) {
    const { changed, text } = await translate({ [MAIN]: broken }, []);
    expect(changed).toEqual([]);
    expect(text).toContain("nope");
  }
});

test("routes under a service are Lando 4, and top-level `proxy` is Lando 3 unless the file has a `lando` range", async () => {
  const lines = "    - a.lndo.site\n    - a.lndo.site:3000/api\n";
  const routed = `${both}    routes:\n${lines.replaceAll("    -", "      -")}`;
  expect(await detected({ [MAIN]: `name: a\n${routed}` })).toEqual([]);
  expect(await translate({ [MAIN]: `name: a\n${routed}` }, [])).toMatchObject({ changed: [], notes: [] });
  const web = `${both}proxy:\n  web:\n${lines}`;
  expect(await detected({ [MAIN]: `name: a\n${web}` })).toEqual([["exact", [MAIN]]]);
  expect((await translate({ [MAIN]: `name: a\n${web}` }, [])).changed).toEqual([MAIN]);
  expect((await translate({ [MAIN]: lando4, [LOCAL]: web }, [])).changed).toEqual([LOCAL]);
  const withRoutes = `name: a\nservices: {web: {type: "node:24", routes: [web.test]}}\nproxy: {web: [old.test]}\n`;
  for (const broken of [`name: a\nlando: ^4\n${web}`, withRoutes]) {
    expect(await detected({ [MAIN]: broken })).toEqual([]);
    const refused = await translate({ [MAIN]: broken }, []);
    expect(refused.changed).toEqual([]);
    expect(refused.text).toContain("each service's routes");
  }
});

test("`lando: ^4` with a mistake is a broken Lando 4 file unless something in it is Lando 3", async () => {
  const typo = "name: a\nlando: ^4\nservices:\n  web:\n    type: node:24\n    prot: 3000\n";
  const { changed, notes, text } = await translate({ [MAIN]: typo }, []);
  expect({ changed, notes }).toEqual({ changed: [], notes: ["failed"] });
  expect(text).toContain(`${MAIN} is already Lando 4, but it has an error. services.web.prot: `);
  expect(await detected({ [MAIN]: typo })).toEqual([]);
  for (const legacy of ["    overrides: {environment: {A: b}}\n", "recipe: lamp\nconfig: {php: '8.3'}\n"])
    expect((await translate({ [MAIN]: typo + legacy }, [])).changed).toEqual([MAIN]);
});

/** What loading the app says about its main file. */
const loadError = async (content: string, others: Files = {}) => {
  let text = "";
  await withFixture(
    async ({ root }) => {
      const result = await Effect.runPromise(
        Effect.result(loadLandofileLayers(root, join(root, MAIN)).pipe(Effect.scoped)),
      );
      if (Result.isFailure(result)) text = JSON.stringify(result.failure);
    },
    { [MAIN]: content, ...others },
  );
  return text;
};

const API4 = "services:\n  web:\n    api: 4\n    type: lando\n    image: nginx\n";
const OVERRIDES = `${both}    overrides: {environment: {FOO: bar}}\n`;
const ROUTED = `${both}    routes: [a.lndo.site]\n`;

test.each([
  ["`runtime: 4` alone", "name: a\nruntime: 4\n", "lando3", "Remove runtime"],
  ["`runtime: 4` with a plain recipe", "name: a\nruntime: 4\nrecipe: lamp\n", "lando3", COMMAND],
  ["`runtime: 4` with a Lando 3 setting", `name: a\nruntime: 4\n${OVERRIDES}`, "lando3", COMMAND],
  ["`runtime: 4` with an API 4 service", `name: a\nruntime: 4\n${API4}`, "lando3", "Remove runtime"],
  ["an API 4 service", `name: a\n${API4}`, "lando3", "Remove api"],
  ["`runtime: 4` with Lando 4 routes", `name: a\nruntime: 4\n${ROUTED}`, "lando4", "Remove runtime"],
  ["`api: 4` with Lando 4 routes", `name: a\n${ROUTED}    api: 4\n`, "lando4", "Remove api"],
  ["`api: 4` on a catalog type", `name: a\n${both}    api: 4\n`, "lando4", "Remove api"],
  [
    "a version range with a plain recipe",
    "name: a\nlando: ^4\nrecipe: lamp\n",
    "lando4",
    "Remove the recipe",
  ],
  ["a version range with a Lando 3 setting", `name: a\nlando: ^4\n${OVERRIDES}`, "lando3", COMMAND],
])("loading and converting %s agree on which Lando it is for", async (_name, content, dialect, advice) => {
  const { changed, text, after } = await translate({ [MAIN]: content }, []);
  const load = await loadError(content);
  expect(load).toContain(advice);
  if (dialect === "lando3") {
    expect(changed).toEqual([MAIN]);
    expect(Bun.YAML.parse(after[MAIN] ?? "")).not.toHaveProperty("runtime");
    expect(await loadError(after[MAIN] ?? "")).toBe("");
  } else {
    expect(changed).toEqual([]);
    expect(text).toContain(`${MAIN} is already Lando 4, but it has an error.`);
    // Loading must not send the author to a conversion that refuses the file.
    expect(load).not.toContain(COMMAND);
  }
});

test("loading and converting agree that a failing .lando.yml beside .lando.recipe.yml is Lando 3", async () => {
  const main = "name: a\nruntime: 4\nservices:\n  web:\n    type: nginx\n    working_dir: /app\n";
  const others = { [RECIPE]: "# About the recipe\n" };
  expect(await loadError(main, others)).toContain(COMMAND);
  expect((await translate({ [MAIN]: main, ...others }, [])).changed).toContain(MAIN);
  expect(await loadError(main)).not.toContain(COMMAND);
  expect((await translate({ [MAIN]: main }, [])).changed).toEqual([]);
});

test("the refusal for a Lando 4 file with an error names the error, so fixing it is enough", async () => {
  const local = `${HEADER}config:\n  php: '8.2'\n`;
  const { changed, text } = await translate({ [MAIN]: lando3Recipe, [LOCAL]: local }, []);
  expect(changed).toEqual([]);
  expect(text).toContain(LOCAL);
  expect(text).toMatch(/config: /u);
  expect(text).toContain(PLAIN);
  expect(text).not.toContain("8.2");
  const unparsed = await translate({ [MAIN]: lando3Recipe, [LOCAL]: `${HEADER}name: a\nb: [1\n` }, []);
  expect(unparsed.text).toMatch(/line 3/iu);
});

test("a native compose service is Lando 4, because Lando 3 ignored its image", async () => {
  const native = "# Keep this\nname: a\nservices:\n  web:\n    type: compose\n    image: nginx:alpine\n";
  const { changed, notes } = await translate({ [MAIN]: native }, []);
  expect({ changed, notes }).toEqual({ changed: [], notes: [] });
});

test("a raw service's ignored image doesn't make a file with Lando 3 settings Lando 4", async () => {
  const main = "name: a\nservices:\n  web:\n    api: 3\n    type: compose\n    image: nginx:alpine\n";
  expect((await translate({ [MAIN]: main }, [])).changed).toEqual([MAIN]);
});

test("an API 4 service with the l337 type is Lando 3", async () => {
  const main = "name: a\nservices:\n  web:\n    api: 4\n    type: l337\n    image: nginx:alpine\n";
  const { changed } = await translate({ [MAIN]: main, [LOCAL]: HEADER }, []);
  expect(changed).toEqual([MAIN]);
});

test("a recipe under !override above the converted files is still found", async () => {
  const local = "recipe: !override\n  id: lamp\n  options:\n    php: '8.2'\n";
  const { changed, text } = await translate({ [MAIN]: lando3Recipe, [LOCAL]: local }, []);
  expect(changed).toEqual([]);
  expect(text).toMatch(byHand(MAIN, LOCAL));
});

test.each([
  ["true", {}],
  ["'{{ eq(env.COLORFUL, \"yes\") }}'", {}],
  ["'{{ eq(recipe.php, \"8.2\") }}'", { recipe: "recipe: lamp\n" }],
])(
  "a setting that a Lando 4 variant below changes when %s keeps the value the Lando 3 file gave it",
  async (when, extra) => {
    const native = (color: string, indent = "") =>
      `services:\n  web:\n    type: node:24\n    environment:\n      COLOR: ${color}\n      SIZE: big\n`
        .replace(/^/gmu, indent)
        .trimEnd();
    let dist = "name: a\n";
    if ("recipe" in extra) {
      const recipe = await translate({ [MAIN]: `name: a\n${extra.recipe}` }, []);
      dist = (recipe.after[MAIN] ?? "")
        .replace(/^services:[\s\S]*?(?=^\S)/mu, "")
        .replace(/^variants:[\s\S]*?(?=^[a-z]|(?![\s\S]))/mu, "");
    }
    dist += `${native("base")}\nvariants:\n  - when: ${when}\n    config:\n${native("variant", "      ")}\n`;
    const main = "services: {web: {overrides: {environment: {COLOR: base}}}}\n";
    const { changed, after, text } = await translate({ [DIST]: dist, [MAIN]: main }, []);
    expect(changed, text).toEqual([MAIN]);
    expect(Bun.YAML.parse(after[MAIN] ?? "")).toEqual({
      services: { web: { environment: { COLOR: "base" } } },
    });
  },
);

test("a Lando 4 file that includes a missing file stops the conversion", async () => {
  const missing = "includes:\n  - ./absent.yml\n";
  const { changed, text } = await translate({ [MAIN]: lando3Recipe, [LOCAL]: missing }, []);
  expect(changed).toEqual([]);
  expect(text).toMatch(/Include \.\/absent\.yml .* does not exist/u);
  for (const local of [
    missing.replace("absent", "present"),
    "includes:\n  - source: ./absent.yml\n    kind: tooling\n    flatten: true\n    optional: true\n",
    "includes:\n  - github:lando/absent@v1#lando.yml\n",
  ]) {
    const result = await translate(
      { [MAIN]: lando3Recipe, [LOCAL]: local, "present.yml": "services: {}\n" },
      [],
    );
    expect(result.changed, result.text).toEqual([MAIN]);
  }
});

test.each([
  ["an include", { [LOCAL]: "includes:\n  - ./absent.yml\n" }],
  [
    "a tooling include",
    { [LOCAL]: "includes:\n  - source: ./absent.yml\n    kind: tooling\n    flatten: true\n" },
  ],
  [
    "an include of an include",
    { [LOCAL]: "includes:\n  - ./a.yml\n", "a.yml": "includes:\n  - ./absent.yml\n" },
  ],
  [
    "a condition the converted recipe meets",
    { [LOCAL]: "includes:\n  - source: ./absent.yml\n    when: '{{ eq(recipe.php, \"8.3\") }}'\n" },
  ],
])("a missing file behind %s stops the conversion", async (_name, files) => {
  const { changed, text } = await translate({ [MAIN]: lando3Recipe, ...files }, []);
  expect(changed).toEqual([]);
  expect(text).toContain("absent.yml");
});

test("an include whose condition the converted recipe does not meet is not read", async () => {
  const local = "includes:\n  - source: ./absent.yml\n    when: '{{ eq(recipe.php, \"8.2\") }}'\n";
  const { changed, text } = await translate({ [MAIN]: lando3Recipe, [LOCAL]: local }, []);
  expect(changed, text).toEqual([MAIN]);
});

test.each([
  [`includes: [${RECIPE}]\n`, "services: {cache: {type: redis}}\n"],
  [`includes: [${RECIPE}]\n`, "recipe: lamp\n"],
  [`includes: [${RECIPE}]\n`, "config: {php: '8.3'}\n"],
  [
    `includes: [{source: ${RECIPE}, kind: tooling, flatten: true}]\n`,
    "tooling: {hello: {cmd: echo hi, service: appserver}}\n",
  ],
  ["includes: [layer.yml]\n", "services: {cache: {type: redis}}\n"],
])("a kept include prevents deleting its source during conversion: %s", async (include, fragment) => {
  const files = {
    "layer.yml": `includes: [${RECIPE}]\n`,
    [MAIN]: "name: example\nrecipe: lamp\n",
    [RECIPE]: fragment,
    [LOCAL]: `lando: ^4\n${include}`,
  };
  const { after, text, notes } = await translate(files, []);
  expect(notes).toEqual(["failed"]);
  expect(text).toContain(`includes ${RECIPE}, which this conversion removes`);
  expect(after).toEqual(files);
});

const BIG = `${lando3Recipe}# ${"x".repeat(1_048_576)}\n`;
test.each([
  ["the only file", { [MAIN]: BIG }],
  ["above the converted files", { [MAIN]: lando3Recipe, [LOCAL]: BIG }],
  ["below the converted files", { [DIST]: BIG, [MAIN]: lando3Recipe }],
  [".lando.recipe.yml", { [RECIPE]: BIG, [MAIN]: lando3Recipe }],
])("a Landofile too big to read stops detection and conversion: %s", async (_name, files) => {
  const { changed, text } = await translate(files, []);
  expect(changed).toEqual([]);
  expect(text).toContain("larger than 1 MiB");
  await expect(detected(files)).rejects.toThrow("larger than 1 MiB");
});

test.each([
  [LOCAL, true, null],
  [LOCAL, false, null],
  [".lando.local.ts", true, null],
  [LOCAL, false, "indirect.yml"],
])(
  "a Landofile linked outside the app stops conversion: %s, target exists: %s, through: %s",
  async (file, exists, via) => {
    await withFixture(
      async ({ root, run }) => {
        const outside = `${root}-outside${file.endsWith(".ts") ? ".ts" : ".yml"}`;
        try {
          if (exists)
            await Bun.write(
              outside,
              file.endsWith(".ts") ? 'throw new Error("Do not run");\n' : lando3Recipe,
            );
          if (via !== null) await symlink(outside, join(root, via));
          await symlink(via ?? outside, join(root, file));
          const result = await Effect.runPromise(Effect.result(run({ write: true })));
          if (Result.isSuccess(result))
            throw new Error(`Conversion wrote through with ${file} linked outside.`);
          expect(result.failure.message).toContain(`${file} is a link`);
          expect(await Bun.file(join(root, MAIN)).text()).toBe(lando3Recipe);
        } finally {
          if (exists) await rm(outside);
        }
      },
      { [MAIN]: lando3Recipe },
    );
  },
);

test("a kept TypeScript link inside the app and a non-Landofile link outside do not block conversion", async () => {
  await withFixture(
    async ({ root, run }) => {
      await Bun.write(join(root, "layer.ts"), 'throw new Error("Do not run");\n');
      await symlink("layer.ts", join(root, ".lando.local.ts"));
      await symlink("../absent.yml", join(root, "unrelated.yml"));
      const result = await Effect.runPromise(run({ write: true }));
      if (result.mode !== "write") throw new Error("Expected a write.");
      expect(result.written).toEqual([join(root, MAIN)]);
    },
    { [MAIN]: lando3Recipe },
  );
});

test("a link inside the app is named, because conversion would replace the file behind it", async () => {
  await withFixture(
    async ({ root, run }) => {
      await symlink("real.yml", join(root, MAIN));
      const result = await Effect.runPromise(Effect.result(run({ write: true })));
      if (Result.isSuccess(result)) throw new Error("Expected a refusal.");
      expect(result.failure.message).toContain(`${MAIN} is a link to real.yml`);
      expect(result.failure.remediation).toContain("copy of the file");
      expect(await Bun.file(join(root, "real.yml")).text()).toBe(lando3Recipe);
    },
    { "real.yml": lando3Recipe },
  );
});

test("a kept file's include is checked as a load checks it", async () => {
  const main = `${lando4}includes:\n  - ./part.yml\n`;
  const part = "services:\n  cache:\n    tpe: redis:7\n";
  const broken = await translate({ [MAIN]: main, [LOCAL]: lando3, "part.yml": part }, []);
  expect(broken.changed).toEqual([]);
  expect(broken.text).toContain("part.yml, services.cache.tpe");
  const fixed = await translate(
    { [MAIN]: main, [LOCAL]: lando3, "part.yml": part.replace("tpe", "type") },
    [],
  );
  expect(fixed.changed, fixed.text).toEqual([LOCAL]);
});

test("a kept file's include may read outside the app when the global config allows it", async () => {
  const main = `${lando4}includes:\n  - source: "{{ load('../outside-name.txt') }}"\n`;
  await withFixture(
    async ({ root, run }) => {
      const outside = join(root, "..", "outside-name.txt");
      await Bun.write(outside, "./part.yml");
      const config = Schema.decodeUnknownSync(GlobalConfig)({ landofileLoad: { allowOutsideRoot: true } });
      const attempt = run({ write: true });
      const refused = await Effect.runPromise(Effect.result(attempt));
      const allowed = await Effect.runPromise(
        attempt.pipe(
          Effect.provideService(ConfigService, {
            load: Effect.succeed(config),
            get: (key) => Effect.succeed(config[key]),
          }),
          Effect.result,
        ),
      );
      await rm(outside);
      expect(Result.isFailure(refused) && refused.failure.message).toContain("outside the app root");
      expect(Result.isSuccess(allowed)).toBe(true);
    },
    { [MAIN]: main, [LOCAL]: lando3, "part.yml": "services:\n  cache:\n    type: redis:7\n" },
  );
});

test("the files --file leaves as Lando 3 above are named once", async () => {
  const files = { [MAIN]: lando3Recipe, [LOCAL]: lando3Appserver, [USER]: lando3Appserver };
  const { changed, notes, outcomes } = await translate(files, [MAIN], []);
  expect(changed).toEqual([MAIN]);
  expect(notes.filter((text) => text.includes("Still Lando 3"))).toEqual([
    expect.stringContaining(`${LOCAL}, ${USER}`),
  ]);
  expect(outcomes[1]?.changed).toEqual([LOCAL, USER]);
});

test("the note for a file valid in both only gives a command that works", async () => {
  const redis = "services:\n  cache:\n    type: redis:7\n";
  const recipe = (await translate({ [MAIN]: lando3Recipe }, [])).after[MAIN] ?? "";
  // Before and after the recipe above it is converted.
  for (const main of [recipe, lando3Recipe]) {
    const files = { [DIST]: redis, [MAIN]: main, [LOCAL]: lando4.replace(/^name.*\n/u, "") };
    const { notes } = await translate(files, []);
    expect(notes.filter((text) => text.includes("is valid in both"))).toEqual([
      expect.stringMatching(/change it by hand/u),
    ]);
  }
});

test("selecting a file valid in both names every file that has to convert with it", async () => {
  const files = { [DIST]: lando3, [MAIN]: lando4, [LOCAL]: both };
  const { changed, text } = await translate(files, [LOCAL]);
  expect(changed).toEqual([]);
  expect(text).toContain(`--file ${DIST} --file ${LOCAL} --write`);
});

test("a TypeScript file above the converted ones gets a note, because Lando does not run it", async () => {
  const { changed, notes } = await translate(
    { [MAIN]: lando3Recipe, ".lando.local.ts": "export default { bogus: true };\n" },
    [],
  );
  expect(changed).toEqual([MAIN]);
  expect(notes).toContainEqual(expect.stringContaining(".lando.local.ts"));
});

const detected = async (files: Files) => {
  let matches: readonly (readonly [string, readonly string[]])[] = [];
  await withFixture(async ({ run }) => {
    const result = await Effect.runPromise(run({ detect: true }));
    if (result.mode !== "detect") throw new Error("Expected detection.");
    matches = result.matches
      .filter(({ translator }) => translator === "lando3")
      .map(({ confidence, sourceIds }) => [String(confidence), sourceIds.map(String)]);
  }, files);
  return matches;
};
test.each([
  ["the team case", { [MAIN]: lando4, [LOCAL]: lando3 }, [["exact", [LOCAL]]]],
  ["a Lando 4 file with a shorthand route", { [MAIN]: `${lando4}    routes:\n      - a.lndo.site\n` }, []],
  ["both valid beside Lando 3", { [MAIN]: `name: a\n${both}`, [LOCAL]: lando3 }, [["exact", [MAIN, LOCAL]]]],
  ["both valid beside Lando 4", { [MAIN]: lando4, [LOCAL]: both }, []],
  ["both valid alone", { [MAIN]: `name: a\n${both}` }, [["possible", [MAIN]]]],
] as const)("--detect reports what the plain command converts: %s", async (_name, files, expected) => {
  expect(await detected(files)).toEqual(expected.map(([confidence, names]) => [confidence, [...names]]));
});
