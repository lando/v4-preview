import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import type { ConfigLintViolation, ValidationIssuePath } from "@lando/sdk/schema";
import { PathsService, RuntimeCwd, StateStore } from "@lando/sdk/services";
import { makeStateStore } from "@lando/state-store/service";
import { Effect } from "effect";
import { recipesValidate } from "../../src/cli/commands/recipes.ts";
import { recipeTsConsent } from "../../src/recipes/ts-consent";

let root = "";
let cache = "";
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "lando-recipe-candidate-lint-")));
  cache = await mkdtemp(join(tmpdir(), "lando-recipe-candidate-cache-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(cache, { recursive: true, force: true });
});

const recipe = async (id: string, body: string, files: Record<string, string> = {}) => {
  await mkdir(join(root, id), { recursive: true });
  await writeFile(
    join(root, id, "recipe.yml"),
    `id: ${id}\ntitle: ${id}\ndescription: Fixture\nversion: 1.0.0\n${body}`,
  );
  for (const [name, content] of Object.entries(files)) await writeFile(join(root, id, name), content);
  return join(root, id);
};

const web = (extra: string) =>
  `config:\n  runtime: 4\n  services:\n    web:\n      type: lando\n      image: busybox:1.37\n      command: sleep infinity\n${extra}`;

const validate = (path: string, cwd: string, consent = recipeTsConsent.refuse("caller-not-authorized")) =>
  Effect.runPromise(
    recipesValidate(path, { cwd, recipeTsConsent: consent }).pipe(
      Effect.provideService(RuntimeCwd, cwd),
      Effect.provideService(
        PathsService,
        makeLandoPaths({ userDataRoot: cache, userCacheRoot: cache, userConfRoot: cache }),
      ),
      Effect.provideService(
        StateStore,
        makeStateStore({
          privateFileAccess: { enforce: async () => undefined, verify: async () => undefined },
          roots: { userConfRoot: cache, userCacheRoot: cache, userDataRoot: cache, systemPluginRoot: cache },
        }),
      ),
    ),
  );

const childWithVariant = (selected: boolean, webroot: string) =>
  `extends: ../parent\nconfig:\noptions:\n  docroot:\n    type:\n      kind: boolean\n    default: ${selected}\n    prompt:\n      message: Docroot\nvariants:\n  - when: '{{ recipe.docroot }}'\n    config:\n      services:\n        web:\n          webroot: ${webroot}\n`;

test.each([
  {
    name: "the parent declares the value",
    child: "extends: ../parent\nconfig:\n  services:\n    web:\n      environment:\n        A: b\n",
    declaring: "parent",
    path: ["config", "services", "web", "webroot"],
    line: 12,
  },
  {
    name: "the child replaces the parent's value",
    child: "extends: ../parent\nconfig:\n  services:\n    web:\n      webroot: docroot\n",
    declaring: "child",
    path: ["config", "services", "web", "webroot"],
    line: 9,
  },
  {
    name: "a selected child variant declares the value",
    child: childWithVariant(true, "docroot"),
    declaring: "child",
    path: ["variants", 0, "config", "services", "web", "webroot"],
    line: 19,
  },
  {
    name: "a no-op child variant's condition reads an omitted optional answer",
    child:
      "extends: ../parent\nconfig:\noptions:\n  extra:\n    type:\n      kind: optional\n      inner:\n        kind: boolean\n    prompt:\n      message: Extra\nvariants:\n  - when: '{{ default(recipe.extra, false) }}'\n    config:\n      services:\n        web:\n          image: busybox:1.37\n",
    declaring: "parent",
    path: ["config", "services", "web", "webroot"],
    line: 12,
  },
  {
    name: "the parent supplies the same value as an unselected child variant",
    child: childWithVariant(false, "public"),
    declaring: "parent",
    path: ["config", "services", "web", "webroot"],
    line: 12,
  },
])(
  "a finding on the generated Landofile names the recipe when $name",
  async ({ child, declaring, path, line }) => {
    await recipe("parent", web("      webroot: public\n"));
    const childPath = await recipe("child", child);
    const destination = join(root, "app");
    await mkdir(destination);

    const result = await validate(childPath, destination);

    if (result.lint.status === "not-checked") throw new Error("Expected a linted candidate");
    const finding = result.lint.result.violations.find(
      ({ rule, path }) => rule === "landofile.service" && path.at(-1) === "webroot",
    );
    expect(finding).toMatchObject({
      path: ["services", "web", "webroot"],
      source: { layer: "recipe", recipe: declaring, file: join(root, declaring, "recipe.yml"), path },
      line,
    });
  },
);

test("a child base split into a generated entry keeps its own source coordinates", async () => {
  await recipe(
    "parent",
    `${web("")}variants:
  - when: "{{ true }}"
    config:
      services:
        web:
          webroot: public
`,
  );
  const path = await recipe(
    "child",
    `extends: ../parent
config:
  runtime: 4
  services:
    web:
      command: sleep 60
      webroot: child
`,
  );
  const result = await validate(path, join(root, "app"));
  if (result.lint.status === "not-checked") throw new Error("Expected a linted candidate");
  expect(result.lint.result.violations.find(({ path }) => path.at(-1) === "webroot")).toMatchObject({
    source: {
      layer: "recipe",
      recipe: "child",
      file: join(path, "recipe.yml"),
      path: ["config", "services", "web", "webroot"],
    },
    line: 11,
    column: 7,
  });
});

test("an answer with no default leaves the candidate not checked, which is not a failure", async () => {
  const path = await recipe(
    "asks",
    `options:\n  docroot:\n    type:\n      kind: string\n    prompt:\n      message: Docroot\n${web('      webroot: "{{ recipe.docroot }}"\n')}`,
  );

  const result = await validate(path, root);

  expect(result).toMatchObject({
    valid: true,
    readiness: "requires-input",
    missingAnswers: ["docroot"],
    lint: { status: "not-checked" },
  });
});

test.each([
  ["", "app"],
  [" whose name holds $& and $$", "a$&b$$c"],
])("an absent destination%s is linted as empty and is not created", async (_name, directory) => {
  const path = await recipe("absent", web("      webroot: public\n"));
  const destination = join(root, "missing", directory);

  const result = await validate(path, destination);

  expect(result).toMatchObject({
    valid: false,
    readiness: "ready",
    lint: { status: "partial", result: { file: join(destination, ".lando.yml") } },
  });
  expect(await readdir(root)).toEqual(["absent"]);
});

test("a materialized override keeps the generated file location when its source value differs", async () => {
  const path = join(root, "materialized");
  await mkdir(path);
  await writeFile(
    join(path, "recipe.ts"),
    `import { override } from "@lando/sdk/landofile";
    export default {
      id: "materialized", title: "Materialized", description: "Fixture", version: "1.0.0",
      config: { runtime: 4, services: { web: { type: "lando", image: "alpine:3.21" } } },
      variants: [{ when: "{{ true }}", config: { services: {
        web: override({ type: "lando", image: "busybox:1.37", command: "sleep infinity", webroot: "public" })
      } } }]
    };`,
  );
  const destination = join(root, "app");
  const result = await validate(path, destination, recipeTsConsent.granted);
  if (result.lint.status === "not-checked") throw new Error("Expected a linted candidate");
  expect(result.lint.result.violations.find(({ path }) => path.at(-1) === "webroot")).toMatchObject({
    source: {
      file: join(destination, ".lando.yml"),
      layer: "canonical",
      path: ["variants", 0, "config", "services", "web", "webroot"],
    },
  });
});

test("a defaulted optional condition attributes the unchanged value to the parent", async () => {
  await recipe("parent", web("      webroot: public\n"));
  const path = await recipe(
    "child",
    "extends: ../parent\nconfig:\noptions:\n  extra:\n    type:\n      kind: optional\n      inner:\n        kind: boolean\n    prompt:\n      message: Extra\nvariants:\n  - when: '{{ default(recipe.extra, false) }}'\n    config:\n      services:\n        web:\n          webroot: public\n",
  );
  const destination = join(root, "app");

  const result = await validate(path, destination);

  if (result.lint.status === "not-checked") throw new Error("Expected a linted candidate");
  expect(result.lint.result.violations).toContainEqual(
    expect.objectContaining({
      path: ["services", "web", "webroot"],
      source: {
        file: join(root, "parent", "recipe.yml"),
        layer: "recipe",
        recipe: "parent",
        path: ["config", "services", "web", "webroot"],
      },
    }),
  );
});

test("an env file outside the candidate is unavailable even when an expression supplies its path", async () => {
  const outside = join(root, "outside.env");
  await writeFile(outside, "BROKEN LINE\n");
  const path = await recipe(
    "materialized",
    `options:\n  envfile:\n    type:\n      kind: string\n    default: ${JSON.stringify(outside)}\n    prompt:\n      message: Env file\n${web('      env_file: ["{{ recipe.envfile }}"]\n')}`,
  );

  const result = await validate(path, join(root, "app"));

  if (result.lint.status === "not-checked") throw new Error("Expected a linted candidate");
  expect(result.lint.result.violations.filter(({ severity }) => severity === "error")).toEqual([]);
  expect(result.lint.result.skipped).toContainEqual(
    expect.objectContaining({ stage: "resolve", reason: "unavailable", path: ["services", "web"] }),
  );
});

test.each<{ name: string; files: string; findings: ValidationIssuePath[] }>([
  {
    name: "ships them",
    files:
      "files:\n  - src: my.cnf\n    dest: my.cnf\n  - src: solrconfig.xml\n    dest: config/solr/solrconfig.xml\n",
    findings: [],
  },
  { name: "does not ship the server file", files: "", findings: [["services", "db", "config", "server"]] },
  {
    name: "does not ship the config directory",
    files: "files:\n  - src: my.cnf\n    dest: my.cnf\n",
    findings: [["services", "search", "config", "dir"]],
  },
])(
  "planning reads config.server and config.dir from the files: a recipe that $name",
  async ({ files, findings }) => {
    const path = await recipe(
      "configured",
      `${files}config:\n  runtime: 4\n  services:\n    db:\n      type: mysql\n      config:\n        server: ./my.cnf\n    search:\n      type: solr\n      config:\n        dir: ./config/solr\n`,
      { "my.cnf": "[mysqld]\n", "solrconfig.xml": "<config/>\n" },
    );
    const destination = join(root, "app");
    await mkdir(join(destination, "config", "solr"), { recursive: true });
    await writeFile(join(destination, "my.cnf"), "[mysqld]\n");

    const result = await validate(path, destination);

    if (result.lint.status === "not-checked") throw new Error("Expected a linted candidate");
    expect(result.lint.status).toBe("checked");
    expect(
      result.lint.result.violations.filter(({ severity }) => severity === "error").map(({ path }) => path),
    ).toEqual(findings);
  },
);

test("an unselected keyed overlay does not take ownership of a parent's route", async () => {
  await recipe(
    "parent",
    "config:\n  runtime: 4\n  services:\n    web:\n      type: lando\n      image: busybox:1.37\n      command: sleep infinity\n      routes:\n        - hostname: a.lndo.site\n        - hostname: b.lndo.site\n          endpoint: nope\n",
  );
  // Keyed merging matches the variant's only route to the parent's second one.
  const path = await recipe(
    "child",
    "extends: ../parent\nconfig:\noptions:\n  extra:\n    type:\n      kind: optional\n      inner:\n        kind: boolean\n    prompt:\n      message: Extra\nvariants:\n  - when: '{{ default(recipe.extra, false) }}'\n    config:\n      services:\n        web:\n          routes:\n            - hostname: b.lndo.site\n              endpoint: nope\n",
  );
  const destination = join(root, "app");

  const result = await validate(path, destination);

  if (result.lint.status === "not-checked") throw new Error("Expected a linted candidate");
  expect(result.lint.result.violations).toContainEqual(
    expect.objectContaining({
      path: ["services", "web", "routes", 1],
      source: {
        file: join(root, "parent", "recipe.yml"),
        layer: "recipe",
        recipe: "parent",
        path: ["config", "services", "web", "routes", 1],
      },
    }),
  );
});

test("nested scaffold files are read at the paths host preparation keys them by", async () => {
  const path = await recipe(
    "nested",
    `files:\n  - src: extra.yml\n    dest: lando/extra.yml\n  - src: app.env\n    dest: config/app.env\n${web("      env_file: [config/app.env]\n")}  includes:\n    - ./lando/extra.yml\n`,
    { "extra.yml": "services:\n  web:\n    init: wrong\n", "app.env": "KEY=value\n" },
  );
  const destination = join(root, "app");

  const result = await validate(path, destination);

  if (result.lint.status === "not-checked") throw new Error("Expected a linted candidate");
  expect(result.lint.result.violations.filter(({ severity }) => severity === "error")).toEqual([
    expect.objectContaining({
      path: ["services", "web", "init"],
      source: expect.objectContaining({ file: join(destination, "lando", "extra.yml") }),
    }),
  ]);
});

test("a destination that already holds an app is reported as a conflict, and only the candidate is linted", async () => {
  const path = await recipe("clean", web(""));
  const destination = join(root, "app");
  await mkdir(destination);
  await writeFile(join(destination, ".lando.yml"), "services:\n  bad: [\n");
  await writeFile(join(destination, ".lando.local.yml"), "services:\n  web:\n    init: wrong\n");

  const result = await validate(path, destination);

  expect(result).toMatchObject({
    valid: true,
    readiness: "conflict",
    lint: { status: "checked", result: { valid: true, violations: [] } },
  });
});

test.each<{ name: string; files: string; existing?: true; findings: ConfigLintViolation["rule"][] }>([
  { name: "ships the env file", files: "files:\n  - src: env\n    dest: .env\n", findings: [] },
  {
    name: "ships it while the destination already holds one",
    files: "files:\n  - src: env\n    dest: .env\n",
    existing: true,
    findings: [],
  },
  { name: "does not ship the env file", files: "", findings: ["env-file.read"] },
])(
  "a candidate that $name reads its env file from the recipe's files",
  async ({ files, existing, findings }) => {
    const path = await recipe("envs", `${files}${web("      env_file: [.env]\n")}`, { env: "KEY=value\n" });
    const destination = join(root, "app");
    await mkdir(destination);
    if (existing === true) await writeFile(join(destination, ".env"), "KEY=value\n");

    const result = await validate(path, destination);

    if (result.lint.status === "not-checked") throw new Error("Expected a linted candidate");
    expect(
      result.lint.result.violations.filter(({ severity }) => severity === "error").map(({ rule }) => rule),
    ).toEqual(findings);
  },
);

test("a nondefault child variant invalidates a clean default and names its declaration", async () => {
  await recipe("parent", web(""));
  const path = await recipe("child", childWithVariant(false, "docs"));
  const result = await validate(path, join(root, "app"));
  expect(result).toMatchObject({
    valid: false,
    readiness: "ready",
    lint: { status: "checked", answers: { docroot: false }, result: { valid: true } },
    variants: [
      {
        status: "partial",
        answers: { docroot: true },
        result: {
          valid: false,
          violations: expect.arrayContaining([
            expect.objectContaining({
              source: expect.objectContaining({
                layer: "recipe",
                file: join(path, "recipe.yml"),
                path: ["variants", 0, "config", "services", "web", "webroot"],
              }),
              line: 19,
            }),
          ]),
        },
      },
    ],
  });
});

test("missing finite answers allow lint without implying readiness or inventing a default", async () => {
  await recipe("parent", web(""));
  const path = await recipe("child", childWithVariant(false, "docs").replace("    default: false\n", ""));
  const result = await validate(path, root);
  expect(result).toMatchObject({
    valid: false,
    readiness: "requires-input",
    missingAnswers: ["docroot"],
    lint: { status: "not-checked" },
    variants: [
      { status: "checked", answers: { docroot: false }, result: { valid: true } },
      { status: "partial", answers: { docroot: true }, result: { valid: false } },
    ],
  });
  expect(result.preview).toBeUndefined();
});

test("a variant that still sets certs or security names the tls settings to write", async () => {
  const path = await recipe(
    "variant",
    `${web("")}variants:\n  - when: '{{ true }}'\n    config:\n      services:\n        web:\n          certs: true\n          security:\n            inheritNetworkProxy: true\n`,
  );

  const at = ["variants", 0, "config", "services", "web"];
  await expect(validate(path, join(root, "app"))).rejects.toMatchObject({
    issues: [
      { path: [...at, "certs"], suggestion: expect.stringMatching(/ tls: .*\n {2}cert: true$/u) },
      {
        path: [...at, "security"],
        suggestion: expect.stringMatching(/ outboundProxy: .*\n {2}inherit: true$/u),
      },
    ],
  });
});
