import { expect, test } from "bun:test";
import { compileRecipeSource, validateOptionValues } from "@lando/sdk/recipes";
import { type RecipeOptionType, RecipeSnapshot } from "@lando/sdk/schema";
import { Result, Schema } from "effect";

const source = {
  id: "ordinary-values",
  title: "Values",
  description: "Values",
  version: "1.0.0",
  config: {},
};
const context = { sourceKind: "local", packageName: "ordinary-values", assets: [] } as const;
const integerPoint = { kind: "number", integer: true, min: 0.5, max: 0.5 } as const;
const compile = (type: RecipeOptionType) =>
  compileRecipeSource({ ...source, options: { value: { type, prompt: {} } } }, context);

test.each([
  integerPoint,
  { kind: "number", integer: true, min: -0.5, max: -0.5 },
  { kind: "number", integer: true, min: Number.POSITIVE_INFINITY },
  { kind: "number", integer: true, max: Number.NEGATIVE_INFINITY },
  { kind: "optional", inner: integerPoint },
  { kind: "array", items: integerPoint },
  { kind: "optional", inner: { kind: "array", items: integerPoint } },
] satisfies RecipeOptionType[])("rejects an empty integer interval before deriving a question %#", (type) => {
  expect(compile(type)).toMatchObject({
    _tag: "Failure",
    failure: {
      reason: "option-descriptor",
      issues: [
        { path: ["options", "value", "type"], message: "Integer number bounds must include an integer." },
      ],
    },
  });
});

test.each([
  { type: { kind: "number", integer: true, min: 0.5, max: 1 }, value: 1 },
  { type: { kind: "number", integer: true, min: -1, max: -0.5 }, value: -1 },
  { type: { kind: "number", integer: true, min: 0.5 }, value: 1 },
  { type: { kind: "number", integer: true, max: 0.5 }, value: 0 },
  { type: { kind: "number", integer: true }, value: 0 },
  {
    type: { kind: "number", integer: true, min: Number.NEGATIVE_INFINITY, max: Number.POSITIVE_INFINITY },
    value: 0,
  },
  { type: { kind: "number", integer: false, min: 0.5, max: 0.5 }, value: 0.5 },
] as const)("accepts inhabited integer intervals and fractional numeric values %#", ({ type, value }) => {
  const manifest = Result.getOrThrow(
    compileRecipeSource({ ...source, options: { value: { type, default: value, prompt: {} } } }, context),
  );
  expect(manifest.prompts?.[0]?.default).toBe(value);
  expect(
    Result.getOrThrow(validateOptionValues(manifest.snapshot.optionTypes, manifest.snapshot.defaults, {})),
  ).toEqual({ value });
});

test.each([
  { min: 2, max: 1 },
  { min: Number.NaN, max: 1 },
])("retains the existing unorderable-bound diagnostic %#", (bounds) => {
  expect(compile({ kind: "number", integer: true, ...bounds })).toMatchObject({
    _tag: "Failure",
    failure: { issues: [{ message: "Number maximum must not be less than its minimum." }] },
  });
});

test.each([
  { type: { kind: "string", minLength: 0.5, maxLength: 1.5 }, defaults: { value: "x" } },
  { type: { kind: "optional", inner: integerPoint }, defaults: {} },
] as const)(
  "keeps historical carrier decoding and value membership separate from authoring inspection %#",
  (entry) => {
    const wire = {
      identity: {
        sourceKind: context.sourceKind,
        packageName: context.packageName,
        recipeId: source.id,
        manifestVersion: source.version,
        contentDigest: `sha256:${"a".repeat(64)}`,
      },
      optionTypes: { value: entry.type },
      defaults: entry.defaults,
      template: { expression: { kind: "Literal", value: "ok" } },
      assets: [],
    } satisfies typeof RecipeSnapshot.Encoded;
    const decoded = Result.getOrThrow(
      Schema.decodeUnknownResult(RecipeSnapshot)(wire, { onExcessProperty: "error" }),
    );
    expect(Result.getOrThrow(Schema.encodeUnknownResult(RecipeSnapshot)(decoded))).toEqual(wire);
    expect(Result.getOrThrow(validateOptionValues(decoded.optionTypes, decoded.defaults, {}))).toEqual(
      entry.defaults,
    );
  },
);
