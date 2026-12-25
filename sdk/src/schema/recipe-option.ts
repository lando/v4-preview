import { Schema } from "effect";

// ==== Ordinary scalar, array and optional descriptors

const StringOptionType = Schema.Struct({
  kind: Schema.Literal("string").annotate({ description: "String option discriminator." }),
  pattern: Schema.optionalKey(Schema.String.annotate({ description: "Anchored regular-expression source." })),
  minLength: Schema.optionalKey(Schema.Number.annotate({ description: "Minimum accepted length." })),
  maxLength: Schema.optionalKey(Schema.Number.annotate({ description: "Maximum accepted length." })),
});

const NumberOptionType = Schema.Struct({
  kind: Schema.Literal("number").annotate({ description: "Number option discriminator." }),
  min: Schema.optionalKey(Schema.Number.annotate({ description: "Minimum accepted value." })),
  max: Schema.optionalKey(Schema.Number.annotate({ description: "Maximum accepted value." })),
  integer: Schema.optionalKey(Schema.Boolean.annotate({ description: "Require an integer value." })),
});

const BooleanOptionType = Schema.Struct({
  kind: Schema.Literal("boolean").annotate({ description: "Boolean option discriminator." }),
});

const EnumOptionType = Schema.Struct({
  kind: Schema.Literal("enum").annotate({ description: "Enumerated option discriminator." }),
  values: Schema.NonEmptyArray(Schema.Union([Schema.String, Schema.Number, Schema.Boolean])).annotate({
    description: "Closed set of accepted scalar values.",
  }),
});

const ScalarOptionType = Schema.Union([
  StringOptionType,
  NumberOptionType,
  BooleanOptionType,
  EnumOptionType,
]);

const ArrayOptionType = Schema.Struct({
  kind: Schema.Literal("array").annotate({ description: "Array option discriminator." }),
  items: ScalarOptionType.annotate({ description: "Scalar descriptor every element must satisfy." }),
  minItems: Schema.optionalKey(Schema.Number.annotate({ description: "Minimum element count." })),
  maxItems: Schema.optionalKey(Schema.Number.annotate({ description: "Maximum element count." })),
});

const OptionalOptionType = Schema.Struct({
  kind: Schema.Literal("optional").annotate({ description: "Optional-wrapper discriminator." }),
  inner: Schema.Union([ScalarOptionType, ArrayOptionType]).annotate({
    description: "Descriptor applied when the option is present.",
  }),
});

/**
 * Closed ordinary value vocabulary, also used by historical snapshot carriers.
 * Authoring well-formedness is inspected separately from decoding this schema.
 */
export const RecipeOptionType = Schema.Union([
  StringOptionType,
  NumberOptionType,
  BooleanOptionType,
  EnumOptionType,
  ArrayOptionType,
  OptionalOptionType,
]).annotate({
  identifier: "RecipeOptionType",
  title: "RecipeOptionType",
  description: "Serializable descriptor for one persistable recipe option.",
});
export type RecipeOptionType = typeof RecipeOptionType.Type;

// ==== Authoring inspection and independent value membership

/** Return the first malformed authoring declaration; wire decoding stays structural. */
export const inspectRecipeOptionType = (type: RecipeOptionType): string | undefined => {
  switch (type.kind) {
    case "string": {
      if ((type.minLength ?? 0) < 0 || (type.maxLength ?? Number.POSITIVE_INFINITY) < (type.minLength ?? 0))
        return "String length bounds must be nonnegative and ordered.";
      if ([type.minLength, type.maxLength].some((bound) => bound !== undefined && !Number.isInteger(bound)))
        return "String length bounds must be integers.";
      if (type.pattern === undefined) return undefined;
      try {
        new RegExp(type.pattern);
        return undefined;
      } catch (error) {
        if (error instanceof SyntaxError) return "String pattern must be a valid regular expression.";
        throw error;
      }
    }
    case "number": {
      const min = type.min ?? Number.NEGATIVE_INFINITY;
      const max = type.max ?? Number.POSITIVE_INFINITY;
      if (!(max >= min)) return "Number maximum must not be less than its minimum.";
      if (
        type.integer &&
        (min === Number.POSITIVE_INFINITY ||
          max === Number.NEGATIVE_INFINITY ||
          Math.ceil(min) > Math.floor(max))
      )
        return "Integer number bounds must include an integer.";
      return undefined;
    }
    case "boolean":
      return undefined;
    case "enum":
      if (new Set(type.values).size !== type.values.length) return "Enum choices must be unique.";
      if (type.values.some((value) => typeof value === "number" && !Number.isFinite(value)))
        return "Enum numeric choices must be finite.";
      return undefined;
    case "array":
      if (!((type.minItems ?? 0) >= 0 && (type.maxItems ?? Number.POSITIVE_INFINITY) >= (type.minItems ?? 0)))
        return "Array item bounds must be nonnegative and ordered.";
      if ([type.minItems, type.maxItems].some((bound) => bound !== undefined && !Number.isInteger(bound)))
        return "Array item bounds must be integers.";
      return inspectRecipeOptionType(type.items);
    case "optional":
      return inspectRecipeOptionType(type.inner);
    default:
      return type satisfies never;
  }
};

/**
 * Match a value against the closed serializable option-descriptor vocabulary.
 * Invalid regular-expression sources are unsupported rather than thrown errors;
 * numeric options must be finite and optional descriptors alone accept absence.
 */
export const optionValueMatchesDescriptor = (descriptor: RecipeOptionType, value: unknown): boolean => {
  switch (descriptor.kind) {
    case "string": {
      if (
        typeof value !== "string" ||
        value.length < (descriptor.minLength ?? 0) ||
        value.length > (descriptor.maxLength ?? Number.POSITIVE_INFINITY)
      )
        return false;
      if (descriptor.pattern === undefined) return true;
      try {
        return new RegExp(descriptor.pattern).test(value);
      } catch (error) {
        if (error instanceof SyntaxError) return false;
        throw error;
      }
    }
    case "number":
      return (
        typeof value === "number" &&
        Number.isFinite(value) &&
        value >= (descriptor.min ?? Number.NEGATIVE_INFINITY) &&
        value <= (descriptor.max ?? Number.POSITIVE_INFINITY) &&
        (!descriptor.integer || Number.isInteger(value))
      );
    case "boolean":
      return typeof value === "boolean";
    case "enum":
      return descriptor.values.some((candidate) => candidate === value);
    case "array":
      return (
        Array.isArray(value) &&
        value.length >= (descriptor.minItems ?? 0) &&
        value.length <= (descriptor.maxItems ?? Number.POSITIVE_INFINITY) &&
        value.every((item: unknown) => optionValueMatchesDescriptor(descriptor.items, item))
      );
    case "optional":
      return value === undefined || optionValueMatchesDescriptor(descriptor.inner, value);
    default:
      return descriptor satisfies never;
  }
};
