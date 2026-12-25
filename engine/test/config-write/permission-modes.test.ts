import { expect, test } from "bun:test";
import { parseLandofile } from "@lando/sdk/landofile";
import {
  LandofileAuthoringFragmentNative,
  type ValidationIssuePath,
  validationIssuesFromSchemaIssue,
} from "@lando/sdk/schema";
import { Effect, Result, Schema } from "effect";
import { landofileSyntax } from "../../src/config-write/document.ts";
import { getAtPath } from "../../src/config-write/dot-path.ts";
import { runSetVerb } from "../../src/config-write/verbs.ts";
import type { ValueType } from "../../src/config-write/write-core.ts";

const file = "/app/.lando.yml";
const parse = (content: string) => parseLandofile({ content, file, cwd: "/app" });

const document = (definition: string, use: string) =>
  `name: modes
configs:
  a:
    file: ./a
secrets:
  a:
    file: ./a
${definition}
services:
  web:
    type: compose
    image: alpine
${use}`;
const merge = "    configs:\n      - <<: *grant\n        target: /a\n";
const secret = "    secrets:\n      - *grant\n";
const tmpfs = "    volumes:\n      - type: tmpfs\n        target: /a\n        tmpfs: *grant\n";
const configMode = ["services", "web", "configs", 0, "mode"];
const secretMode = ["services", "web", "secrets", 0, "mode"];
const tmpfsMode = ["services", "web", "volumes", 0, "tmpfs", "mode"];
const grant = (mode: string) => `x-grant: &grant\n  source: a\n  mode: ${mode}`;
const tmpfsOptions = (mode: string) => `x-grant: &grant\n  mode: ${mode}`;

const edit = (content: string, key: string, value: { readonly raw: string; readonly type?: ValueType }) =>
  Effect.gen(function* () {
    let written = content;
    const result = yield* runSetVerb({
      file,
      syntax: landofileSyntax(file),
      configCommand: "lando app:config",
      readText: Effect.succeed(content),
      decode: (tree) =>
        Result.mapError(Schema.decodeUnknownResult(LandofileAuthoringFragmentNative)(tree), ({ issue }) =>
          validationIssuesFromSchemaIssue(issue),
        ),
      writeText: (_, text) =>
        Effect.sync(() => {
          written = text;
        }),
      dryRun: false,
      key,
      ...value,
    });
    return { result, actual: yield* parse(written) };
  });

test.each<{
  readonly name: string;
  readonly before: string;
  readonly handwritten: string;
  readonly path: ValidationIssuePath;
  readonly type?: ValueType;
}>([
  {
    name: "a config grant merge key",
    before: document(grant('"0444"'), merge),
    handwritten: document(grant("0600"), merge),
    path: configMode,
    type: "yaml",
  },
  {
    name: "a secret grant alias",
    before: document(grant('"0444"'), secret),
    handwritten: document(grant("0600"), secret),
    path: secretMode,
    type: "yaml",
  },
  {
    name: "a tmpfs alias with explicit YAML",
    before: document(tmpfsOptions("292"), tmpfs),
    handwritten: document(tmpfsOptions("0600"), tmpfs),
    path: tmpfsMode,
    type: "yaml",
  },
  {
    name: "a tmpfs alias with inferred YAML",
    before: document(tmpfsOptions("292"), tmpfs),
    handwritten: document(tmpfsOptions("0600"), tmpfs),
    path: tmpfsMode,
  },
  {
    name: "a config grant with the old decimal mode already stored",
    before: document(grant("600"), merge),
    handwritten: document(grant("0600"), merge),
    path: configMode,
    type: "yaml",
  },
])(
  "a definition edit matches hand-written octal through $name",
  async ({ before, handwritten, path, type }) => {
    const { actual, result } = await Effect.runPromise(
      edit(before, "x-grant.mode", { raw: "0600", ...(type === undefined ? {} : { type }) }),
    );
    const expected = await Effect.runPromise(parse(handwritten));

    expect(getAtPath(expected, path)).toBe(0o600);
    expect(getAtPath(actual, path)).toBe(getAtPath(expected, path));
    expect(result.changed).toBe(true);
  },
);

test("replacing a shared grant converts only the leaf used as a mode", async () => {
  const { actual } = await Effect.runPromise(
    edit(document(grant('"0444"'), merge), "x-grant", {
      raw: "{source: a, mode: 0600, x-number: 0600}",
      type: "yaml",
    }),
  );

  expect(getAtPath(actual, configMode)).toBe(0o600);
  expect(getAtPath(actual, ["x-grant", "x-number"])).toBe(600);
});

test("editing a definition without a mode consumer keeps its decimal value", async () => {
  const { actual } = await Effect.runPromise(
    edit(document(grant("292"), ""), "x-grant.mode", { raw: "0600", type: "yaml" }),
  );

  expect(getAtPath(actual, ["x-grant", "mode"])).toBe(600);
});

test.each([
  { key: "services.web.configs[0].mode", expected: 0o755 },
  { key: "services.web.mounts[0].mode", expected: 0o755 },
  { key: "x-count", expected: 755 },
])("--type number 0755 writes $expected at $key", async ({ key, expected }) => {
  const { actual } = await Effect.runPromise(
    edit(
      document(
        "x-count: 0",
        "    configs:\n      - source: a\n        mode: 292\n    mounts:\n      - type: inline\n        target: /b\n        content: b\n        mode: 292\n",
      ),
      key,
      {
        raw: "0755",
        type: "number",
      },
    ),
  );

  expect(getAtPath(actual, key)).toBe(expected);
});
