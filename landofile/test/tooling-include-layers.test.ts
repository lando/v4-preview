import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { loadLandofileLayers } from "../src/service.ts";
import { makeTestLandofilePorts, makeTestLandofileStateStore } from "./support.ts";

let root: string;
const write = async (path: string, content: string) => {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
};
const entry = (source: string, ...fields: readonly string[]) =>
  [`  - source: ${source}`, "    kind: tooling", ...fields.map((field) => `    ${field}`), ""].join("\n");
const includes = (...entries: readonly string[]) => `includes:\n${entries.join("")}`;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-tooling-layers-"));
  for (const name of ["docs", "api", "mine"]) await write(`${name}.yml`, `tooling:\n  build: echo ${name}\n`);
  await write(
    ".lando.yml",
    `name: layers\n${includes(entry("./docs.yml", "namespace: docs", "aliases: [handbook]"), entry("./api.yml", "namespace: api"))}`,
  );
});
afterEach(() => rm(root, { recursive: true, force: true }));

const tasks = async (env: Readonly<Record<string, string>> = {}) => {
  const { document } = await Effect.runPromise(
    loadLandofileLayers(root, join(root, ".lando.yml"), {
      ports: makeTestLandofilePorts(root),
      stateStore: makeTestLandofileStateStore(),
      templates: { modules: [], context: { env, scope: "test", bootstrapLevel: "minimal" } },
    }),
  );
  return Object.fromEntries(
    Object.entries(document.tooling ?? {})
      .map(([id, task]) => [id, task.cmd] as const)
      .sort(([left], [right]) => left.localeCompare(right)),
  );
};
const team = { "api:build": "echo api", "docs:build": "echo docs", "handbook:build": "echo docs" };

test("a local file adds a tooling include without restating the team's list", async () => {
  await write(".lando.local.yml", includes(entry("./mine.yml", "namespace: mine")));
  expect(await tasks()).toEqual({ ...team, "mine:build": "echo mine" });
});

test("a local file redirects one tooling include and keeps its other options", async () => {
  await write(".lando.local.yml", includes(entry("./mine.yml", "namespace: docs")));
  expect(await tasks()).toEqual({ ...team, "docs:build": "echo mine", "handbook:build": "echo mine" });
});

test.each([
  ["a literal", "when: false", {}],
  ["an expression", "when: \"{{ boolean(default(env.DOCS, '1')) }}\"", { DOCS: "0" }],
])("a local file turns one tooling include off with %s", async (_form, when, env) => {
  await write(".lando.local.yml", includes(entry("./docs.yml", "namespace: docs", when)));
  expect(await tasks(env)).toEqual({ "api:build": "echo api" });
});

test("a higher file turns an include back on", async () => {
  await write(".lando.local.yml", includes(entry("./docs.yml", "namespace: docs", "when: false")));
  await write(".lando.user.yml", includes(entry("./docs.yml", "namespace: docs")));
  expect(await tasks()).toEqual({ "api:build": "echo api", "docs:build": "echo docs" });
});

test("a file turns off a tooling include that its own fragment brought in", async () => {
  await write("team/lando.yml", includes(entry("./tasks.yml", "namespace: team")));
  await write("team/tasks.yml", "tooling:\n  build: echo team\n");
  await write(".lando.yml", "name: layers\nincludes:\n  - ./team/lando.yml\n");
  expect(await tasks()).toEqual({ "team:build": "echo team" });
  await write(
    ".lando.yml",
    `name: layers\nincludes:\n  - ./team/lando.yml\n${entry("./team/tasks.yml", "namespace: team", "when: false")}`,
  );
  expect(await tasks()).toEqual({});
});

test.each([
  ["a literal", "when: false"],
  ["an expression", "when: \"{{ boolean(default(env.MINE, '0')) }}\""],
])("turning off one fragment with %s leaves another in the same namespace", async (_form, when) => {
  await write(".lando.local.yml", includes(entry("./mine.yml", "namespace: docs", when)));
  expect(await tasks()).toEqual(team);
});

test("entries of one file with opposite conditions load the one that holds", async () => {
  const either = (on: string, off: string) =>
    includes(
      entry(`./${on}.yml`, "namespace: docs", "when: \"{{ env.DOCS == 'on' }}\""),
      entry(`./${off}.yml`, "namespace: docs", "when: \"{{ env.DOCS != 'on' }}\""),
    );
  await write(".lando.yml", `name: layers\n${either("docs", "api")}`);
  expect(await tasks({ DOCS: "on" })).toEqual({ "docs:build": "echo docs" });
  expect(await tasks({ DOCS: "off" })).toEqual({ "docs:build": "echo api" });
  await write(".lando.local.yml", either("api", "mine"));
  expect(await tasks({ DOCS: "on" })).toEqual({ "docs:build": "echo api" });
  expect(await tasks({ DOCS: "off" })).toEqual({ "docs:build": "echo mine" });
  // The local entry that does not hold names the fragment the shared file skipped, not the one it loads.
  await write(".lando.local.yml", includes(entry("./api.yml", "namespace: docs", "when: false")));
  expect(await tasks({ DOCS: "on" })).toEqual({ "docs:build": "echo docs" });
  expect(await tasks({ DOCS: "off" })).toEqual({});
});

test("a source written as an expression is matched by the file it names", async () => {
  const source = "\"./{{ default(env.SECTION, 'docs') }}.yml\"";
  await write(".lando.yml", `name: layers\n${includes(entry(source, "namespace: docs"))}`);
  for (const spelling of [source, "docs.yml"]) {
    await write(".lando.local.yml", includes(entry(spelling, "namespace: docs", "when: false")));
    expect(await tasks()).toEqual({});
  }
  await write(".lando.local.yml", includes(entry('"{{ env.UNSET }}"', "namespace: docs", "when: false")));
  expect(await tasks()).toEqual({ "docs:build": "echo docs" });
});

test("a flattened include without a namespace is matched by its source", async () => {
  await write(".lando.yml", `name: layers\n${includes(entry("./docs.yml", "flatten: true"))}`);
  expect(await tasks()).toEqual({ build: "echo docs" });
  await write(".lando.local.yml", includes(entry("docs.yml", "flatten: true", "when: false")));
  expect(await tasks()).toEqual({});
});

test("disabled and enabled entries of one file stay independent", async () => {
  await write("extra.yml", "tooling:\n  extra: echo extra\n");
  await write(
    ".lando.yml",
    `name: layers\n${includes(entry("./docs.yml", "namespace: docs"), entry("./api.yml", "namespace: docs", "when: false"))}`,
  );
  await write(
    ".lando.local.yml",
    includes(entry("./docs.yml", "namespace: docs", "when: false"), entry("./extra.yml", "namespace: docs")),
  );
  expect(await tasks()).toEqual({ "docs:extra": "echo extra" });
});
