import { expect, test } from "bun:test";
import { yamlRoundTripCorpus, yamlRoundTripRecord } from "@lando/sdk/test";
import {
  PLAIN_YAML_POLICY,
  YamlEmitError,
  emitYamlDocument,
  readYamlDocument,
  yamlDocumentValue,
} from "@lando/sdk/yaml";
import { Arbitrary, Schema } from "effect";
import { parse } from "yaml";
import { checkProperty } from "../../../test/property.ts";
import { yamlKey, yamlText } from "./property-inputs.ts";

test("emitYamlDocument preserves YAML 1.1 strings, numbers, and oversized mapping keys", () => {
  const plain = "A".repeat(1025);
  const escaped = "\u0085".repeat(175);
  const value = {
    values: [
      "off",
      "On",
      "yes",
      "no",
      "y",
      "n",
      "2026-12-01",
      "2026-12-01T10:00:00.000Z",
      "0b1",
      "0b_",
      "0X1F",
      "0x_",
      "1:30",
      "e0",
      "a\u007fb",
      1e21,
      1e-7,
    ],
    nested: [{ [plain]: { [escaped]: "value" }, sibling: true }],
  };
  const document = emitYamlDocument(value);
  expect(parse(document, { version: "1.1" })).toEqual(value);
  expect(parse(document)).toEqual(value);
  expect(Bun.YAML.parse(document)).toEqual(value);
});

test("emitYamlDocument round-trips scalar, array, and record roots through Bun.YAML.parse", () => {
  // Given: every root shape and mixed nested values.
  const values: ReadonlyArray<unknown> = [
    yamlRoundTripRecord(),
    [...yamlRoundTripCorpus],
    { a: { b: [{ c: "foo:" }] } },
    {},
    [],
    "True",
    "",
    42,
    null,
    true,
    false,
    -1.5,
    1e30,
    { text: "[redacted]", count: 3, enabled: false, absent: null, empty: {}, items: [[], {}, ["True"]] },
    Object.fromEntries(yamlRoundTripCorpus.map((key) => [key, "value"])),
  ];
  for (const value of values) {
    // When: a whole document is emitted.
    const document = emitYamlDocument(value);
    // Then: its root round-trips and it has exactly one terminal newline.
    expect(Bun.YAML.parse(document)).toEqual(value);
    expect(document.endsWith("\n")).toBe(true);
    expect(document.endsWith("\n\n")).toBe(false);
  }
});

test("emitYamlDocument aligns compact array records with two-space indentation", () => {
  // Given: a record item with scalar and nested continuation fields.
  const value = { items: [{ name: "db", nested: { ports: ["8080:80"] }, empty: [] }] };
  // When: emitting the document.
  const document = emitYamlDocument(value);
  // Then: the first key shares the dash line and continuations align.
  expect(document).toBe(
    "items:\n  - name: db\n    nested:\n      ports:\n        - 8080:80\n    empty: []\n",
  );
});

test("emitYamlDocument rejects non-JSON values", () => {
  // Given: unsupported roots, descendants, sparse arrays, and cycles.
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  const cyclicArray: unknown[] = [];
  cyclicArray.push(cyclicArray);
  class Custom {}
  const values = [
    undefined,
    () => 1,
    Symbol("x"),
    1n,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    new Date(),
    new Map(),
    /x/u,
    new Custom(),
    cyclic,
    cyclicArray,
    { nested: undefined },
    [undefined],
    Array(1),
  ];
  // When / Then: every unsupported value fails through the public error class.
  for (const value of values) expect(() => emitYamlDocument(value)).toThrow(YamlEmitError);
});

test.each(["\ud800", { "\udfff": "value" }, { nested: "\udfff" }])(
  "rejects malformed UTF-16 in %j",
  (value) => {
    expect(() => emitYamlDocument(value)).toThrow(YamlEmitError);
  },
);

test("emitYamlDocument permits shared acyclic objects and null-prototype records", () => {
  // Given: the same object in two branches, not an ancestor cycle.
  const shared = { value: "foo:" };
  const record: Record<string, unknown> = Object.create(null);
  record.first = shared;
  record.second = shared;
  // When: emitting both branches.
  const document = emitYamlDocument(record);
  // Then: each branch is represented independently.
  expect(Bun.YAML.parse(document)).toEqual({ first: shared, second: shared });
});

test("yamlRoundTripRecord maps stable corpus indices into fresh records", () => {
  // Given: the public corpus.
  // When: constructing a record for an emitter's round-trip test.
  const record = yamlRoundTripRecord();
  // Then: each stable key has its corresponding value, without shared mutable records.
  expect(Object.keys(record)).toEqual(yamlRoundTripCorpus.map((_, index) => `v${index}`));
  expect(Object.values(record)).toEqual([...yamlRoundTripCorpus]);
  expect(yamlRoundTripRecord()).not.toBe(record);
});

test.each([1e-7, 1e-6, 1e20, 1e21, Number.MAX_VALUE, Number.MIN_VALUE, -0, 0.1 + 0.2])(
  "emits %p without exponent notation",
  (value) => {
    const text = emitYamlDocument(value).trim();
    expect(text).toMatch(/^-?\d+(?:\.\d+)?$/);
    expect(Object.is(Number(text), value)).toBe(true);
  },
);

test("emitYamlDocument round-trips generated finite JSON documents across YAML readers", () => {
  type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };
  const scalar = Arbitrary.schema(
    Schema.Union([
      Schema.Finite,
      Schema.Boolean,
      Schema.Null,
      Schema.Literals([-0, 0, 1e21, 1e-7, Number.MAX_VALUE, Number.MIN_VALUE]),
    ]),
  );
  const leaf: Arbitrary.Arbitrary<Json> = Arbitrary.schema(Schema.Boolean).pipe(
    Arbitrary.flatMap((text): Arbitrary.Arbitrary<Json> => (text ? yamlText : scalar)),
  );
  const tree = (depth: number): Arbitrary.Arbitrary<Json> => {
    if (depth === 0) return leaf;
    const child = tree(depth - 1);
    const array = Arbitrary.array(child, { maxLength: 4 });
    const object = Arbitrary.array(Arbitrary.all([yamlKey, child]), { maxLength: 5 }).pipe(
      Arbitrary.map((entries) =>
        Object.fromEntries(entries.map(([{ key }, value]) => [key, value] as const)),
      ),
    );
    const branches = { leaf, array, object };
    return Arbitrary.schema(Schema.Literals(["leaf", "array", "object"])).pipe(
      Arbitrary.flatMap((kind): Arbitrary.Arbitrary<Json> => branches[kind]),
    );
  };
  const hasMergeKey = (value: Json): boolean =>
    value !== null &&
    typeof value === "object" &&
    (Object.hasOwn(value, "<<") || Object.values(value).some(hasMergeKey));
  return checkProperty(tree(2), { seed: 2604, runs: 1500 }, (value) => {
    const doc = emitYamlDocument(value);
    expect(doc.endsWith("\n") && !doc.endsWith("\n\n"), "single terminal newline").toBe(true);
    for (const version of ["1.2", "1.1"] as const) {
      expect(parse(doc, { version, uniqueKeys: false }), `YAML ${version}`).toStrictEqual(value);
    }
    // Bun.YAML has a known quoted merge-key limitation (#3286).
    if (!hasMergeKey(value)) expect(Bun.YAML.parse(doc), "Bun.YAML").toStrictEqual(value);
    if (typeof value === "number") {
      // Lando's authored YAML requires a mapping root.
      expect(yamlDocumentValue(readYamlDocument(`value: ${doc}`, PLAIN_YAML_POLICY)), "Lando").toStrictEqual({
        value,
      });
    }
  });
});

test("block text keeps generated strings unchanged below the root", () => {
  const piece = Arbitrary.schema(
    Schema.Literals([
      "\n",
      "\n\n",
      " ",
      "\t",
      "echo",
      "# x",
      "- y",
      "k: v",
      "'",
      '"',
      "---",
      "\r",
      "\u2028",
      "\ufeff",
    ]),
  );
  return checkProperty(
    Arbitrary.array(piece, { minLength: 2, maxLength: 9 }),
    { seed: 2410, runs: 1500 },
    (pieces) => {
      const text = pieces.join("");
      const value = { run: text, list: [text, [text], { "two words": text, after: 1 }] };
      const document = emitYamlDocument(value, { blockText: true });
      for (const version of ["1.2", "1.1"] as const)
        expect(parse(document, { version })).toStrictEqual(value);
      expect(Bun.YAML.parse(document)).toStrictEqual(value);
      return undefined;
    },
  );
});

test("block text is opt-in, and a string a block cannot hold stays quoted", () => {
  const script = "set -e\n\n  indented\n";
  expect(emitYamlDocument({ list: [{ run: script }] }, { blockText: true })).toBe(
    "list:\n  - run: |\n      set -e\n\n        indented\n",
  );
  expect(emitYamlDocument({ run: "a\nb" }, { blockText: true })).toBe("run: |-\n  a\n  b\n");
  expect(emitYamlDocument({ run: "a\nb" })).toBe('run: "a\\nb"\n');
  for (const text of ["\na", " a\nb", "a\n  \nb", "a\n\n", "a\r\nb"])
    expect(emitYamlDocument({ run: text }, { blockText: true })).toStartWith('run: "');
  expect(emitYamlDocument("a\nb", { blockText: true })).toBe('"a\\nb"\n');
});
