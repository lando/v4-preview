import { expect, test } from "bun:test";
import { emitLandofileYaml, override, parseLandofile } from "@lando/sdk/landofile";
import { Arbitrary, Effect, Schema } from "effect";
import { parse } from "yaml";
import { checkProperty } from "../../../test/property.ts";

const readLandofile = (content: string) =>
  Effect.runSync(parseLandofile({ file: ".lando.yml", cwd: "/app", content }));

test.each([
  { items: ["database"], spelling: "[database]" },
  { items: [":drupal-local", "drush"], spelling: '[":drupal-local", drush]' },
  { items: [true, -0, "1e3"], spelling: '[true, -0, "1e3"]' },
  { items: [true, null, -0], spelling: "\n    - true\n    - null\n    - -0" },
  {
    items: ["a,b", "a[b]", "{a}", "a#b", "{{env.X}}"],
    spelling: '["a,b", "a[b]", "{a}", "a#b", "{{env.X}}"]',
  },
  { items: ["a: b"], spelling: '\n    - "a: b"' },
  { items: ["echo hi", "ls"], spelling: '\n    - "echo hi"\n    - ls' },
  { items: ["one\ntwo"], spelling: '\n    - "one\\ntwo"' },
  { items: [{ name: "database" }], spelling: "\n    - name: database" },
  { items: ["x".repeat(68)], spelling: `[${"x".repeat(68)}]` },
  { items: ["x".repeat(69)], spelling: `\n    - ${"x".repeat(69)}` },
  { items: [], spelling: "[]" },
])("emits the intended list style for $items", ({ items, spelling }) => {
  const value = { root: { values: items } };
  const content = emitLandofileYaml(value, { compactLists: true });
  const separator = spelling.startsWith("\n") ? "" : " ";
  expect(content).toBe(`root:\n  values:${separator}${spelling}\n`);
  expect(readLandofile(content)).toStrictEqual(value);
  expect(parse(content)).toStrictEqual(value);
});

test("keeps tagged lists and the default block format unchanged", () => {
  const list = ["old", "new"];
  expect(emitLandofileYaml({ values: list })).toBe("values:\n  - old\n  - new\n");
  const value = { tagged: override(list), empty: override([]) };
  const emitted = emitLandofileYaml(value, { compactLists: true });
  expect(emitted).toBe("tagged: !override\n  - old\n  - new\nempty: !override []\n");
  expect(readLandofile(emitted)).toStrictEqual(value);
});

test("short scalars in flow sequences round-trip in both YAML readers", () =>
  checkProperty(
    Arbitrary.array(
      Arbitrary.schema(
        Schema.Literals([
          "",
          "true",
          "007",
          ".nan",
          "2026-12-23",
          "-0",
          ":name",
          "8080:80",
          "abc:",
          "x,y",
          "x#y",
          "x[y]",
          "x{y}",
          "{{env.X}}",
          "a'b",
          'a"b',
          "a\\b",
          "é🦎",
          "\0",
          "\u007f",
          "\ufeff",
          1e-7,
          1.5,
          -0,
          false,
        ]),
      ),
      { minLength: 1, maxLength: 4 },
    ),
    { seed: 2612, runs: 192 },
    (items) => {
      const value = { items };
      const content = emitLandofileYaml(value, { compactLists: true });
      expect(content).toStartWith("items: [");
      expect(readLandofile(content)).toStrictEqual(value);
      expect(parse(content)).toStrictEqual(value);
    },
  ));
