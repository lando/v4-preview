import { expect, test } from "bun:test";
import { yamlRoundTripCorpus, yamlRoundTripRecord } from "@lando/sdk/test";
import { YamlEmitError, emitYamlDocument } from "@lando/sdk/yaml";
import { Arbitrary, Effect, Schema } from "effect";
import { parse } from "yaml";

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
  "emits %s without exponent notation",
  (value) => {
    const text = emitYamlDocument(value).trim();
    expect(text).toMatch(/^-?\d+(?:\.\d+)?$/);
    expect(Object.is(Number(text), value)).toBe(true);
  },
);

test("emitYamlDocument round-trips generated finite JSON documents across YAML readers", async () => {
  type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };
  const fragment = Arbitrary.schema(
    Schema.Literals([...yamlRoundTripCorpus, "<<", "__proto__", "日本", ..."é🌿\0\u0085\u2028\u2029"]),
  );
  const ordinary = Arbitrary.schema(Schema.String).pipe(Arbitrary.map((value) => value.toWellFormed()));
  const adversarial = Arbitrary.array(fragment, { maxLength: 5 }).pipe(
    Arbitrary.map((parts) => parts.join("")),
  );
  const string = Arbitrary.schema(Schema.Boolean).pipe(
    Arbitrary.flatMap((special) => (special ? adversarial : ordinary)),
  );
  const scalar = Arbitrary.schema(
    Schema.Union([
      Schema.Finite,
      Schema.Boolean,
      Schema.Null,
      Schema.Literals([-0, 0, 1e21, 1e-7, Number.MAX_VALUE, Number.MIN_VALUE]),
    ]),
  );
  const leaf: Arbitrary.Arbitrary<Json> = Arbitrary.schema(Schema.Boolean).pipe(
    Arbitrary.flatMap((text): Arbitrary.Arbitrary<Json> => (text ? string : scalar)),
  );
  const tree = (depth: number): Arbitrary.Arbitrary<Json> => {
    if (depth === 0) return leaf;
    const child = tree(depth - 1);
    const array = Arbitrary.array(child, { maxLength: 4 });
    const object = Arbitrary.array(Arbitrary.all([string, child]), { maxLength: 5 }).pipe(
      Arbitrary.map((entries) => {
        const record: Record<string, Json> = Object.create(null);
        for (const [key, value] of entries) record[key] = value;
        return record;
      }),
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
  const result = await Effect.runPromise(
    Arbitrary.checkEffect(
      tree(2),
      (value) =>
        Effect.try({
          try: () => {
            const doc = emitYamlDocument(value);
            expect(doc.endsWith("\n") && !doc.endsWith("\n\n"), "single terminal newline").toBe(true);
            const expected = JSON.stringify(value);
            for (const version of ["1.2", "1.1"] as const) {
              expect(
                JSON.stringify(parse(doc, { version, uniqueKeys: false })),
                `YAML ${version}: ${doc}`,
              ).toBe(expected);
            }
            // Bun.YAML has a known quoted merge-key limitation (#3286).
            if (!hasMergeKey(value))
              expect(JSON.stringify(Bun.YAML.parse(doc)), `Bun.YAML: ${doc}`).toBe(expected);
            return true;
          },
          catch: (error) => (error instanceof Error ? error.message : String(error)),
        }),
      { seed: 2604, runs: 1500, concurrency: 1 },
    ),
  );
  expect(result._tag, Arbitrary.formatCheckFailure(result) ?? result._tag).toBe("Passed");
  expect(result).toMatchObject({ runs: 1500, discards: 0 });
});
