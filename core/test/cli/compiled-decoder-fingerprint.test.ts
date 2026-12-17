import { describe, expect, test } from "bun:test";

import { Schema, type SchemaAST } from "effect";

import { fingerprintCompiledDecoderAsts } from "../../src/cli/compiled-decoder-fingerprint.ts";

const baseSchema = () =>
  Schema.Struct({
    first: Schema.String,
    kind: Schema.Literal("alpha"),
    count: Schema.Number,
    tags: Schema.Union([Schema.String, Schema.Number]),
    last: Schema.Boolean,
  });

const baseFingerprint = fingerprintCompiledDecoderAsts([baseSchema().ast]);

const shapeChanges: ReadonlyArray<readonly [string, ReadonlyArray<SchemaAST.AST>]> = [
  [
    "inserts a property mid-struct",
    [
      Schema.Struct({
        first: Schema.String,
        inserted: Schema.String,
        kind: Schema.Literal("alpha"),
        count: Schema.Number,
        tags: Schema.Union([Schema.String, Schema.Number]),
        last: Schema.Boolean,
      }).ast,
    ],
  ],
  [
    "renames a property",
    [
      Schema.Struct({
        first: Schema.String,
        kind: Schema.Literal("alpha"),
        total: Schema.Number,
        tags: Schema.Union([Schema.String, Schema.Number]),
        last: Schema.Boolean,
      }).ast,
    ],
  ],
  [
    "makes a property optional",
    [
      Schema.Struct({
        first: Schema.String,
        kind: Schema.Literal("alpha"),
        count: Schema.optionalKey(Schema.Number),
        tags: Schema.Union([Schema.String, Schema.Number]),
        last: Schema.Boolean,
      }).ast,
    ],
  ],
  [
    "changes a literal",
    [
      Schema.Struct({
        first: Schema.String,
        kind: Schema.Literal("beta"),
        count: Schema.Number,
        tags: Schema.Union([Schema.String, Schema.Number]),
        last: Schema.Boolean,
      }).ast,
    ],
  ],
  [
    "adds a union member",
    [
      Schema.Struct({
        first: Schema.String,
        kind: Schema.Literal("alpha"),
        count: Schema.Number,
        tags: Schema.Union([Schema.String, Schema.Number, Schema.Boolean]),
        last: Schema.Boolean,
      }).ast,
    ],
  ],
];

describe("compiled decoder fingerprint", () => {
  test.each(shapeChanges)("changes when the schema %s", (_name, asts) => {
    // Given the base schema and one schema-shape change.
    // When the changed schema is fingerprinted.
    const changed = fingerprintCompiledDecoderAsts(asts);

    // Then the changed schema produces a different fingerprint.
    expect(changed).not.toBe(baseFingerprint);
  });

  test("changes when AST order changes", () => {
    // Given two distinct schemas in both array orders.
    const first = baseSchema().ast;
    const second = Schema.Struct({ other: Schema.String }).ast;

    // When each order is fingerprinted.
    const forward = fingerprintCompiledDecoderAsts([first, second]);
    const reversed = fingerprintCompiledDecoderAsts([second, first]);

    // Then install order is part of the fingerprint.
    expect(forward).not.toBe(reversed);
  });

  test("ignores annotation-only changes", () => {
    // Given the same schema with annotations on the root and an unshared field.
    const annotated = Schema.Struct({
      first: Schema.String,
      kind: Schema.Literal("alpha"),
      count: Schema.Number,
      tags: Schema.Union([Schema.String, Schema.Number]),
      last: Schema.Boolean.annotate({ description: "Last field." }),
    }).annotate({ description: "Annotated root." });

    // When it is fingerprinted.
    const annotatedFingerprint = fingerprintCompiledDecoderAsts([annotated.ast]);

    // Then descriptions do not affect the generated decoder contract.
    expect(annotatedFingerprint).toBe(baseFingerprint);
  });

  test("is equal for independently constructed identical schemas", () => {
    // Given two separately constructed copies of the same schema.
    const rebuilt = baseSchema();

    // When both are fingerprinted.
    const rebuiltFingerprint = fingerprintCompiledDecoderAsts([rebuilt.ast]);

    // Then structurally identical ASTs share a fingerprint.
    expect(rebuiltFingerprint).toBe(baseFingerprint);
  });

  test("is stable after decoding a value with the schema", () => {
    // Given a schema and a value it accepts.
    const schema = Schema.Struct({ name: Schema.String, tags: Schema.Array(Schema.String) });
    const before = fingerprintCompiledDecoderAsts([schema.ast]);

    // When the value is decoded with that schema.
    expect(Schema.decodeUnknownSync(schema)({ name: "demo", tags: ["a"] })).toEqual({
      name: "demo",
      tags: ["a"],
    });

    // Then the live ASTs still fingerprint identically.
    expect(fingerprintCompiledDecoderAsts([schema.ast])).toBe(before);
  });
});
