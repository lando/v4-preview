import { Schema, type SchemaAST, SchemaTransformation } from "effect";
import { isLandofileOverride, isLandofileReset, override, reset } from "../landofile/merge-directives.ts";
import { isPlainRecord } from "../landofile/record.ts";
import { recordDirectiveUnion } from "./authoring-issue-metadata.ts";
import {
  LandofileLiteralWire,
  LandofileOverride,
  LandofileOverrideWire,
  LandofileReset,
  LandofileResetWire,
} from "./landofile-directive.ts";

const envelope = (value: Record<string, unknown>): boolean =>
  (value._tag === "LandofileReset" && Object.keys(value).length === 1) ||
  (["LandofileOverride", "LandofileLiteral"].includes(String(value._tag)) &&
    Object.hasOwn(value, "value") &&
    Object.keys(value).length === 2);

export const encodeLandofileSourceValue = (value: unknown): unknown => {
  if (isLandofileReset(value)) return { _tag: "LandofileReset" };
  if (isLandofileOverride(value))
    return { _tag: "LandofileOverride", value: encodeLandofileSourceValue(value.value) };
  if (Array.isArray(value)) return value.map(encodeLandofileSourceValue);
  if (!isPlainRecord(value)) return value;
  const mapping = Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, encodeLandofileSourceValue(entry)]),
  );
  return envelope(value) ? { _tag: "LandofileLiteral", value: mapping } : mapping;
};

export const decodeLandofileSourceValue = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(decodeLandofileSourceValue);
  if (!isPlainRecord(value)) return value;
  if (envelope(value)) {
    switch (value._tag) {
      case "LandofileReset":
        return reset();
      case "LandofileOverride":
        return override(decodeLandofileSourceValue(value.value));
      case "LandofileLiteral":
        if (isPlainRecord(value.value))
          return Object.fromEntries(
            Object.entries(value.value).map(([key, entry]) => [key, decodeLandofileSourceValue(entry)]),
          );
    }
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, decodeLandofileSourceValue(entry)]),
  );
};

export const SchemaExtensionValueAnnotationId = "lando/schema/ExtensionValue" as const;

const isOpaqueExtensionValue = (ast: SchemaAST.AST): boolean =>
  ast._tag === "Unknown" ||
  ast._tag === "Any" ||
  ast.annotations?.[SchemaExtensionValueAnnotationId] === true;

const opaqueFor = (value: Schema.Top): Schema.Top => {
  const target = value.ast._tag === "Unknown" || value.ast._tag === "Any" ? Schema.Unknown : value;
  const decodedTarget =
    target === Schema.Unknown
      ? Schema.Unknown
      : Schema.Union([LandofileOverride(target), LandofileReset, target]);
  return Schema.Union([LandofileLiteralWire, Schema.Unknown]).pipe(
    Schema.decodeTo(
      decodedTarget,
      SchemaTransformation.transform({
        decode: decodeLandofileSourceValue,
        encode: encodeLandofileSourceValue,
      }),
    ),
  );
};

const remove = LandofileResetWire.pipe(
  Schema.decodeTo(
    LandofileReset,
    SchemaTransformation.transform({
      decode: () => reset(),
      encode: () => ({ _tag: "LandofileReset" as const }),
    }),
  ),
);
const nativeMembers = new WeakMap<SchemaAST.AST, Schema.Top>();
const wireMembers = new WeakMap<SchemaAST.AST, Schema.Top>();

/** Derive a member codec once per value AST and directive representation. */
export const directiveMember = (value: Schema.Top, native: boolean): Schema.Top => {
  const cache = native ? nativeMembers : wireMembers;
  const cached = cache.get(value.ast);
  if (cached !== undefined) return cached;
  const member = makeDirectiveMember(value, native);
  cache.set(value.ast, member);
  return member;
};

const makeDirectiveMember = (value: Schema.Top, native: boolean): Schema.Top => {
  if (native) {
    const member = Schema.Union([LandofileOverride(value), LandofileReset, value]);
    recordDirectiveUnion(member.ast, value.ast);
    return member;
  }
  if (isOpaqueExtensionValue(value.ast)) return opaqueFor(value);
  const replace = LandofileOverrideWire(value).pipe(
    Schema.decodeTo(
      LandofileOverride(Schema.toType(value)),
      SchemaTransformation.transform({
        decode: (input) => override(input.value),
        encode: (input) => ({ _tag: "LandofileOverride" as const, value: input.value }),
      }),
    ),
  );
  const member = Schema.Union([replace, remove, value]);
  recordDirectiveUnion(member.ast, value.ast);
  return member;
};
