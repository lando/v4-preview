import { expect, test } from "bun:test";
import { parseLandofile } from "@lando/sdk/landofile";
import { Effect } from "effect";
import { authoredSelector, sourceCoordinates } from "../src/source-coordinates.ts";

const source = {
  form: "yaml" as const,
  content: `tooling:
  config:lint:
    cmd: echo first
  "apps:list":
    cmd: echo second
  'db:export':
    cmd: echo third
  "escaped\\x3akey": false
  'it''s:a key': false
commandAliases:
  custom:
    namespace:alias: app:other
`,
};

test.each([
  { key: "config:lint", line: 2 },
  { key: "apps:list", line: 4 },
  { key: "db:export", line: 6 },
  { key: "escaped:key", line: 8 },
  { key: "it's:a key", line: 9 },
])("locates authored mapping key $key", ({ key, line }) => {
  expect(sourceCoordinates(source, ["tooling", key])).toEqual({ line, column: 3 });
});

test("locates descendants of colon keys", () => {
  expect(sourceCoordinates(source, ["tooling", "config:lint", "cmd"])).toEqual({ line: 3, column: 5 });
  expect(sourceCoordinates(source, ["commandAliases", "custom", "namespace:alias"])).toEqual({
    line: 12,
    column: 5,
  });
});

test("does not mistake malformed quoted keys inside scalar text for a diagnostic failure", () => {
  expect(
    sourceCoordinates({ form: "yaml", content: 'text: |\n  "bad\\q": value\n"next:key": false\n' }, [
      "next:key",
    ]),
  ).toEqual({ line: 3, column: 1 });
});

test("locates scalar-valued keys in a CRLF Landofile", () => {
  const crlf = { form: "yaml" as const, content: source.content.replaceAll("\n", "\r\n") };
  expect(sourceCoordinates(crlf, ["tooling", "config:lint", "cmd"])).toEqual({ line: 3, column: 5 });
  expect(sourceCoordinates(crlf, ["commandAliases", "custom", "namespace:alias"])).toEqual({
    line: 12,
    column: 5,
  });
});

test("locates the marker of a compact item and the key of its first field separately", () => {
  const doc = { form: "yaml" as const, content: "jobs:\n  -   name: report\n" };
  expect(sourceCoordinates(doc, ["jobs", 0])).toEqual({ line: 2, column: 3 });
  expect(sourceCoordinates(doc, ["jobs", 0, "name"])).toEqual({ line: 2, column: 7 });
});

test("locates the value of an inline list item, which has no marker", () => {
  const doc = { form: "yaml" as const, content: "base: &base web\njobs: [one, *base]\n" };
  expect(sourceCoordinates(doc, ["jobs", 0])).toEqual({ line: 2, column: 8 });
  expect(sourceCoordinates(doc, ["jobs", 1])).toEqual({ line: 2, column: 13 });
});

test("does not locate mapping-like text inside a block scalar", () => {
  expect(
    sourceCoordinates({ form: "yaml", content: "notes: |\n  pretend: key\n" }, ["notes", "pretend"]),
  ).toEqual({});
});

test.each([
  ["alias", "setting"],
  ["merged", "setting"],
] as const)("omits coordinates when %p.%p has no authored key", (key, child) => {
  const doc = {
    form: "yaml" as const,
    content: "base: &base\n  setting: no\nalias: *base\nmerged:\n  <<: *base\n",
  };
  expect(sourceCoordinates(doc, ["base", "setting"])).toEqual({ line: 2, column: 3 });
  expect(sourceCoordinates(doc, [key, child])).toEqual({});
});

test.each([
  ["schedule", "- name: report", "[name=report]"],
  ["ports", '- name: "api] v2"', '[name="api] v2"]'],
  ["logs", "- id: worker", "[id=worker]"],
  ["endpoints", "- name: grpc", "[name=grpc]"],
  ["schedule", "- name: report\n      - name: report", undefined],
  ["schedule", "- name: 42", undefined],
  ["schedule", "- name: invalid.name", undefined],
  ["ports", '- name: "${NAME}"', undefined],
  ["logs", "- path: /var/log/output", undefined],
  ["logs", "- id: worker\n      - path: /var/log/worker", undefined],
  ["endpoints", "- ui=http:3000", undefined],
  ["routes", "- hostname: web.lndo.site", undefined],
  ["x-custom", "- name: report", undefined],
] as const)("uses only a unique authored identity for %s %s", (list, yaml, match) => {
  const content = `services:\n  web:\n    ${list}:\n      ${yaml}\n`;
  const document = Effect.runSync(parseLandofile({ file: "/app/.lando.yml", cwd: "/app", content }));
  const path = ["services", "web", list, 0, "x.dotted", 1];
  expect(authoredSelector({ form: "yaml", content }, document, path)).toBe(
    match === undefined ? undefined : `services.web.${list}${match}["x.dotted"][1]`,
  );
});
