import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect } from "effect";
import { lintLandofileSnapshot } from "../src/lint.ts";
import { loadLandofileLayers } from "../src/service.ts";
import { makeTestLandofilePorts, makeTestLandofileStateStore } from "./support.ts";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-compose-include-key-"));
  await write(
    ".lando.yml",
    "name: compose-include\nincludes:\n  - source: ./infra/compose.yml\n    kind: compose\n",
  );
});
afterEach(() => rm(root, { recursive: true, force: true }));

const write = async (path: string, content: string) => {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
};
const inputs = (env: Readonly<Record<string, string>> = {}) => ({
  ports: makeTestLandofilePorts(root),
  stateStore: makeTestLandofileStateStore(),
  templates: { modules: [], context: { env, scope: "test", bootstrapLevel: "minimal" as const } },
});
const load = (env: Readonly<Record<string, string>> = {}) =>
  loadLandofileLayers(root, join(root, ".lando.yml"), inputs(env));
const service = (name: string, image: string) => `services:\n  ${name}:\n    image: ${image}\n`;

test("a Compose file includes others relative to itself, after its own includes entries", async () => {
  await write(
    "infra/compose.yml",
    `includes:\n  - source: ./first.yml\n    kind: compose\ninclude:\n  - db/compose.yml\n  - "{{ env.EXTRA }}.yml"\n`,
  );
  await write("infra/first.yml", service("db", "alpine:1"));
  await write("infra/db/compose.yml", `include: [../cache.yml]\n${service("db", "alpine:2")}`);
  await write("infra/cache.yml", service("cache", "alpine:3"));
  await write("infra/extra.yml", service("extra", "alpine:4"));

  const { document } = await Effect.runPromise(load({ EXTRA: "extra" }));

  expect(document.services).toMatchObject({
    db: { type: "compose", image: "alpine:2" },
    cache: { type: "compose", image: "alpine:3" },
    extra: { type: "compose", image: "alpine:4" },
  });
  expect(document).not.toHaveProperty("include");
  const { result } = await Effect.runPromise(
    lintLandofileSnapshot({ cwd: root }, inputs({ EXTRA: "extra" })),
  );
  expect(result.violations).toEqual([]);
});

test.each([
  ["a missing file", "include: [./absent.yml]\n", "fetch-failed"],
  ["a file outside the app", "include: [../../outside.yml]\n", "outside-root"],
  ["its own ancestor", "include: [./compose.yml]\n", "cycle"],
])("a Compose include of %s points at the include entry", async (_case, content, kind) => {
  await write("infra/compose.yml", content);
  const error = await Effect.runPromise(load().pipe(Effect.flip));
  expect(error).toMatchObject({
    _tag: "LandofileIncludeError",
    kind,
    file: join(root, "infra/compose.yml"),
    path: ["include", 0],
  });
});

test.each([
  ["include: ./db.yml\n", ["include"]],
  ["include:\n  - ./db.yml\n  - path: ./cache.yml\n", ["include", 1]],
])("an unsupported Compose include form fails where it is written: %j", async (content, path) => {
  await write("infra/compose.yml", content);
  const error = await Effect.runPromise(load().pipe(Effect.flip));
  expect(error).toMatchObject({
    _tag: "LandofileValidationError",
    file: join(root, "infra/compose.yml"),
    issues: [{ path, source: { file: join(root, "infra/compose.yml"), path } }],
  });
  const { result } = await Effect.runPromise(lintLandofileSnapshot({ cwd: root }, inputs()));
  expect(result.violations).toHaveLength(1);
  expect(result.violations[0]).toMatchObject({ path, line: path.length === 1 ? 1 : 3 });
});

test.each([
  [".lando.yml", "name: compose-include\ninclude: [./infra/compose.yml]\n"],
  ["infra/compose.yml", undefined],
])("a Landofile's own include in %s says to use includes", async (file, content) => {
  if (content === undefined) {
    await write(".lando.yml", "name: compose-include\nincludes: [./infra/compose.yml]\n");
    await write(file, "include: [./infra/compose.yml]\n");
  } else await write(file, content);
  const error = await Effect.runPromise(load().pipe(Effect.flip));
  expect(error).toMatchObject({
    _tag: "LandofileValidationError",
    issues: [
      {
        path: ["include"],
        reason: "key.renamed",
        suggestion: expect.stringContaining("kind: compose"),
        source: { file: join(root, file) },
      },
    ],
  });
});

test("a Compose file's version is ignored, and refused in a Landofile", async () => {
  await write("infra/compose.yml", `version: "3.9"\n${service("db", "alpine:1")}`);

  const { document } = await Effect.runPromise(load());
  expect(document.services).toMatchObject({ db: { type: "compose", image: "alpine:1" } });
  expect(document).not.toHaveProperty("version");
  const linted = await Effect.runPromise(lintLandofileSnapshot({ cwd: root }, inputs()));
  expect(linted.result.violations).toEqual([]);

  await write(".lando.yml", 'name: compose-include\nversion: "3.9"\n');
  const error = await Effect.runPromise(load().pipe(Effect.flip));
  expect(error).toMatchObject({
    _tag: "LandofileValidationError",
    issues: [{ path: ["version"], reason: "key.renamed" }],
  });
});
