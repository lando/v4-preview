/** Text that Lando 4 would read as its own syntax, and text Compose changed before a container saw it. */
import { expect, test } from "bun:test";
import { evaluateTemplateEither, parseLandofileValueEither } from "@lando/sdk/expressions";
import { Effect, Result } from "effect";
import { mapping } from "../src/recipe-layer-choices.ts";
import { document, documentSet } from "./fixtures/fake-decomposers.ts";
import { makeTestTranslator } from "./fixtures/test-ports.ts";

const convert = async (settings: Readonly<Record<string, unknown>>, type = "node:22") => {
  const text = JSON.stringify({ services: { web: { type, ...settings } } });
  const { outputs, diagnostics } = await Effect.runPromise(
    makeTestTranslator().translate(documentSet([document(".lando.yml", text)])),
  );
  return {
    web: mapping(mapping(mapping(outputs[0]?.fragment).services).web),
    of: (kind: string) =>
      diagnostics.filter((note) => note.kind === kind).map(({ message, keyPath }) => ({ message, keyPath })),
  };
};

const PORT = "{{ default(env.PORT, '') }}";
test.each([
  ["node a.js --port $$PORT", "node a.js --port $PORT"],
  ["node a.js --port $PORT", `node a.js --port ${PORT}`],
  ["node ${PORT}", `node ${PORT}`],
  ["node ${PORT:-it's}", "node {{ default(env.PORT, 'it\\'s') }}"],
  ["node ${PORT:?set it}", "node {{ env.PORT }}"],
  ["node ${PORT:+other port}", "node {{ ne(default(env.PORT, ''), '') ? 'other port' : '' }}"],
  ["node ${PORT+other port}", "node {{ ne(default(env.PORT, null), null) ? 'other port' : '' }}"],
  ["node $${PORT} {{ x }} $1", "node $${PORT} {{{{ x }} $1"],
])("a command runs what Compose made of %s", async (command, expected) => {
  expect((await convert({ command })).web.command).toBe(expected);
  expect((await convert({ overrides: { command: ["sh", "-c", command] } })).web.command).toEqual([
    "sh",
    "-c",
    expected,
  ]);
  const { web } = await convert({ overrides: { environment: { A: command }, labels: { b: command } } });
  expect(web).toMatchObject({ environment: { A: expected }, labels: { b: expected } });
});

test("a command Compose split keeps a filled-in variable whole, and a note names it", async () => {
  const { web, of } = await convert({ overrides: { command: "node ${FILE:-a b.js} --x" } });
  expect(web.command).toEqual(["node", "{{ default(env.FILE, 'a b.js') }}", "--x"]);
  expect(of("rewritten")).toContainEqual({
    message: expect.stringContaining("filled in $FILE from your computer"),
    keyPath: ["services", "web", "overrides", "command"],
  });
});

test("split commands keep private-use characters and whole substitutions", async () => {
  const { web } = await convert({ overrides: { command: "echo \uE000 \uE001 ${FLAG:+some words}" } });
  expect(web.command).toEqual([
    "echo",
    "\uE000",
    "\uE001",
    "{{ ne(default(env.FLAG, ''), '') ? 'some words' : '' }}",
  ]);
});

test.each([
  [":+", "", "", "enabled"],
  ["+", "", "enabled", "enabled"],
])(
  "a Compose %s alternative distinguishes an unset variable from an empty one",
  async (operator, missing, empty, set) => {
    const { web } = await convert({ overrides: { environment: { MODE: `\${FLAG${operator}enabled}` } } });
    const source = mapping(web.environment).MODE;
    if (typeof source !== "string") throw new Error("Expected a converted environment value");
    const expression = Result.getOrThrow(parseLandofileValueEither(source, { filePath: ".lando.yml" }));
    expect(
      [{}, { FLAG: "" }, { FLAG: "yes" }].map((env) =>
        Result.getOrThrow(evaluateTemplateEither(expression, { env })),
      ),
    ).toEqual([missing, empty, set]);
  },
);

test("every setting Compose never read keeps its shell and template text", async () => {
  const text = "echo ${A} $$ {{ b }}";
  const escaped = "echo $${A} $$ {{{{ b }}";
  const { web, of } = await convert({ build_as_root: [text], build: [text], run: text, healthcheck: text });
  expect(web).toMatchObject({
    build: { artifact: [{ run: escaped }], prepare: [{ run: escaped }], app: [{ run: escaped }] },
    readiness: { command: escaped, user: "root" },
  });
  expect(of("rewritten")).toEqual([]);
});

test("an API 4 image is a Dockerfile, which reads its own variables", async () => {
  const image = "FROM alpine:3.22\nARG FOO\nRUN echo ${FOO}";
  expect((await convert({ api: 4, image }, "lando")).web.build).toMatchObject({
    dockerfile_inline: "FROM alpine:3.22\nARG FOO\nRUN echo $${FOO}",
  });
});

test("path and creds take the same text", async () => {
  expect((await convert({ path: ["${HOME}/bin"] })).web.environment).toMatchObject({
    PATH: expect.stringMatching(/^\{\{ default\(env\.HOME, ''\) \}\}\/bin:/u),
  });
  expect((await convert({ creds: { password: "a$$b" } }, "mysql:8.0")).web.creds).toMatchObject({
    password: "a$b",
  });
});

test.each(["", [], null])("the command %j is no command", async (command) => {
  for (const settings of [{ command }, { overrides: { command, entrypoint: command } }]) {
    const { web, of } = await convert(settings);
    expect(web).not.toHaveProperty("command");
    expect(web).not.toHaveProperty("entrypoint");
    expect(of("unsupported")).toEqual([]);
  }
});

test("a word or step that is not text is named", async () => {
  expect((await convert({ overrides: { command: ["node", null] } })).of("unsupported")).toEqual([
    {
      message: expect.stringContaining("Every word of command has to be text"),
      keyPath: ["services", "web", "overrides", "command"],
    },
  ]);
  expect((await convert({ build_as_root: ["ls", null] })).of("unsupported")).toEqual([
    {
      message: expect.stringContaining("This step holds nothing"),
      keyPath: ["services", "web", "build_as_root", 1],
    },
  ]);
});
