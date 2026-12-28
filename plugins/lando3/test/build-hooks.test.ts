import { expect, test } from "bun:test";
import { createRedactor } from "@lando/sdk/secrets";
import { Effect } from "effect";
import { mapping } from "../src/recipe-layer-choices.ts";
import { document, documentSet, fakeDecomposers } from "./fixtures/fake-decomposers.ts";
import { makeTestTranslator } from "./fixtures/test-ports.ts";

const convert = async (hooks: Readonly<Record<string, unknown>>) => {
  const translator = makeTestTranslator({
    decomposers: fakeDecomposers().decomposers,
    redactor: createRedactor("secrets"),
  });
  const { outputs, diagnostics } = await Effect.runPromise(
    translator.translate(
      documentSet([
        document(".lando.yml", JSON.stringify({ services: { web: { type: "node:22", ...hooks } } })),
      ]),
    ),
  );
  return {
    build: mapping(mapping(mapping(outputs[0]?.fragment).services).web).build,
    notes: diagnostics.map(({ kind, message }) => `${kind}: ${message}`),
  };
};
const root = (...runs: readonly string[]) => runs.map((run) => ({ run, user: "root" }));

test("a root build step that reads the project runs in the service, with the ones after it", async () => {
  const { build, notes } = await convert({
    build_as_root: ["apt-get update", "cp /app/my.ini /etc/", "echo done"],
    build: ["npm ci"],
    run_as_root: ["id"],
  });
  // Lando 3 ran build_as_root before build, and both before run_as_root.
  expect(build).toEqual({
    artifact: root("apt-get update"),
    app: [...root("cp /app/my.ini /etc/", "echo done"), { run: "npm ci" }, ...root("id")],
  });
  expect(notes).toEqual([expect.stringContaining("what it makes: cp /app/my.ini /etc/, echo done, npm ci.")]);
});

test("a step that reads the project moves every later hook, not only the ones beside it", async () => {
  const { build, notes } = await convert({
    build_as_root_internal: ["cp /app/tool /usr/local/bin/tool"],
    build_as_root: ["tool --setup"],
    build_internal: ["tool --internal"],
    build: ["tool --user"],
  });
  expect(build).toEqual({
    app: [
      ...root("cp /app/tool /usr/local/bin/tool", "tool --setup"),
      { run: "tool --internal" },
      { run: "tool --user" },
    ],
  });
  expect(notes).toHaveLength(1);
});

test.each([
  ["bash /app", true],
  ['sh "$LANDO_MOUNT/x.sh"', true],
  ["cd $LANDO_MOUNT && ls", true],
  ["cat </app/x", true],
  ["mkdir /application", false],
  ["mkdir /srv/app /opt/app-data", false],
  ["mkdir /app-data", false],
  ["curl https://example.com/app", false],
])("whether %s reads the project: %s", async (run, reads) => {
  const { build } = await convert({ build_as_root: [run] });
  expect(build).toEqual({ [reads ? "app" : "artifact"]: root(run) });
});

test.each([null, "", []])("a hook set to %j is no hook, as in Lando 3", async (empty) => {
  expect(await convert({ run_as_root: empty, build: empty })).toEqual({ build: undefined, notes: [] });
});

test("a command written as a list runs as its words joined, as in Lando 3", async () => {
  const { build } = await convert({ run: [["npm", "run", "seed"]] });
  expect(build).toEqual({ app: [{ run: "npm run seed" }] });
});
