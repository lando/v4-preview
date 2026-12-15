import { expect, test } from "bun:test";
import { parseLandofile } from "@lando/sdk/landofile";
import { Effect } from "effect";
import { fragmentIssues } from "../src/lint-fragments.ts";
import type { SourceDocument } from "../src/provenance.ts";
import { landofileSourceDigest } from "../src/source-file.ts";

const file = "/app/.lando.yml";
const fragment = (body: string): SourceDocument => {
  const content = `name: demo\nservices:\n  web:\n    type: compose\n    image: alpine\n${body}\n`;
  return {
    file,
    form: "yaml",
    layer: "canonical",
    document: Effect.runSync(parseLandofile({ file, cwd: "/app", content })),
    content,
    digest: landofileSourceDigest(new TextEncoder().encode(content)),
  };
};

const shellWarnings = (source: SourceDocument) =>
  fragmentIssues(source).filter(({ rule }) => rule === "env.literal-shell-parameter");

test.each([
  ["map value", "    environment:\n      DB_HOST: $DB_HOST", "DB_HOST", 7, 16],
  ["block list assignment", "    environment:\n      - A=$_b2", 0, 7, 9],
  ["flow list assignment", "    environment: [A=$B]", 0, 6, 19],
  ["override value", '    environment:\n      DB_HOST: !override "$DB_HOST"', "DB_HOST", 7, 26],
  ["override map", "    environment: !override\n      A: $B", "A", 7, 10],
] as const)("locates the authored scalar in a service environment %s", (_label, body, key, line, column) => {
  const path = ["services", "web", "environment", key];
  expect(shellWarnings(fragment(body))).toEqual([
    expect.objectContaining({
      severity: "warning",
      scopes: ["fragment"],
      path,
      source: { file, layer: "canonical", path },
      line,
      column,
    }),
  ]);
});

test.each([
  ["host expression", '    environment:\n      DB_HOST: "{{ env.DB_HOST }}"'],
  ["mixed text", '    environment:\n      GREETING: "hi $HOME"'],
  ["escaped parameter", '    environment:\n      DB_HOST: "$${DB_HOST}"'],
  ["trailing newline", '    environment:\n      DB_HOST: "$DB_HOST\\n"'],
  ["invalid identifier", '    environment:\n      DB_HOST: "$9HOST"'],
  ["list entry without equals", "    environment:\n      - $HOME"],
  ["list entry with another equals", "    environment:\n      - A=$B=C"],
  ["command", "    command: echo $HOME"],
  ["command argv", "    command: [echo, $HOME]"],
  ["service defaults", "serviceDefaults:\n  environment:\n    DB_HOST: $DB_HOST"],
] as const)("ignores a bare parameter outside whole service environment values: %s", (_label, body) => {
  expect(shellWarnings(fragment(body))).toEqual([]);
});

test.each([
  ["Compose", { include: { kind: "compose", location: "app" } }],
  ["user include", { include: { kind: "landofile", location: "user" } }],
  ["remote include", { include: { kind: "landofile", location: "remote" } }],
  ["TypeScript", { form: "typescript" }],
  ["template-directed YAML", { content: "template: test\n" }],
] as const)("does not scan a %s source", (_label, metadata) => {
  const source = fragment("    environment:\n      DB_HOST: $DB_HOST");
  expect(shellWarnings({ ...source, ...metadata })).toEqual([]);
});
