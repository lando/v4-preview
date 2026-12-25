import { JsonSchema, Schema } from "effect";
import * as AST from "effect/SchemaAST";
import {
  type DeprecationNotice,
  SchemaDeprecationAnnotationId,
  getSchemaDeprecation,
  validateDeprecationNotice,
} from "./deprecation.ts";
import { pruneUnusedDefinitions } from "./json-schema-definitions.ts";
import { getLayerMergeRule } from "./layer-merge.ts";
import { propertyNameRecordProjection } from "./property-name-check.ts";

type JsonObject = Record<string, unknown>;
type SchemaLike = Schema.Top;

const jsonObject = (value: unknown): JsonObject | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : undefined;

const ownSchemaDeprecation = (ast: AST.AST): DeprecationNotice | undefined => {
  const raw = ast.annotations?.[SchemaDeprecationAnnotationId];
  return validateDeprecationNotice(raw) ? raw : undefined;
};

const hasKeyDeprecation = (ast: AST.AST): boolean =>
  ast.context?.annotations !== undefined &&
  Object.hasOwn(ast.context.annotations, SchemaDeprecationAnnotationId);

const extraSchemaAnnotations = (
  ast: AST.AST,
  inherited?: Record<string, unknown>,
  includeKeyAnnotations = false,
): Record<string, unknown> | undefined => {
  const notice = includeKeyAnnotations
    ? getSchemaDeprecation(ast)
    : ast.annotations?.["x-deprecation"] !== undefined
      ? undefined
      : ownSchemaDeprecation(ast);
  const merge = getLayerMergeRule(ast);
  if (notice === undefined && merge === undefined && inherited === undefined) return ast.annotations;
  const merged: Record<string, unknown> = { ...(inherited ?? {}), ...(ast.annotations ?? {}) };
  if (notice !== undefined) {
    merged.deprecated = true;
    merged["x-deprecation"] = notice;
  }
  if (merge !== undefined) {
    merged["x-lando-merge"] = merge;
  }
  return merged;
};

const withInheritedAnnotations = (
  ast: AST.AST,
  inherited: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined => {
  const notice = getSchemaDeprecation(ast);
  const merge = getLayerMergeRule(ast);
  if (notice === undefined && merge === undefined) return inherited;
  return {
    ...(inherited ?? {}),
    ...(notice === undefined ? {} : { deprecated: true, "x-deprecation": notice }),
    ...(merge === undefined ? {} : { "x-lando-merge": merge }),
  };
};

const copyAnnotations = (
  base: Record<string, unknown> | undefined,
  extra: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined => {
  if (extra === undefined) return base;
  return { ...extra, ...(base ?? {}) };
};

const makeJsonInputAst = () => {
  const plainMemo = new WeakMap<AST.AST, AST.AST>();

  const visit = (rawAst: AST.AST, inherited?: Record<string, unknown>, promoteKey = false): AST.AST => {
    const canMemo = inherited === undefined && !promoteKey;
    if (canMemo) {
      const cached = plainMemo.get(rawAst);
      if (cached !== undefined) return cached;
    }

    // Preserve deprecation / merge annotations declared on the decoded side before encoding.
    if (rawAst.encoding !== undefined) {
      const carried = withInheritedAnnotations(rawAst, inherited);
      const encoded = AST.toEncoded(rawAst);
      const result = visit(encoded, carried, false);
      if (canMemo) plainMemo.set(rawAst, result);
      return result;
    }

    const annotations = extraSchemaAnnotations(rawAst, inherited, promoteKey);
    const context =
      promoteKey && rawAst.context !== undefined
        ? new AST.Context(
            rawAst.context.isOptional,
            rawAst.context.isMutable,
            rawAst.context.constructorDefault,
            undefined,
          )
        : rawAst.context;

    let result: AST.AST;
    switch (rawAst._tag) {
      case "String":
        result = new AST.String(annotations, rawAst.checks, undefined, context);
        break;
      case "Number":
        // JSON numbers are finite; do not widen file artifacts to Effect's non-finite string codec.
        result = new AST.Number(
          annotations,
          [
            ...(rawAst.checks ?? []),
            Schema.isFinite({
              identifier: AST.resolveIdentifier(rawAst),
              title: AST.resolveTitle(rawAst),
              description: AST.resolveDescription(rawAst),
            }),
          ],
          undefined,
          context,
        );
        break;
      case "Objects":
        result = new AST.Objects(
          rawAst.propertySignatures.map((property) => {
            const type = property.type;
            const encodedType = type.encoding !== undefined ? AST.toEncoded(type) : type;
            const propInherited =
              type.encoding !== undefined ? withInheritedAnnotations(type, undefined) : undefined;
            const input =
              AST.isOptional(encodedType) && AST.isUnion(encodedType)
                ? new AST.Union(
                    encodedType.types.filter((member) => !AST.isUndefined(member)),
                    encodedType.options,
                    encodedType.annotations,
                    encodedType.checks,
                    undefined,
                    encodedType.context,
                    encodedType.encodingChecks,
                  )
                : encodedType;
            const onlyMember =
              AST.isUnion(input) &&
              input.types.length === 1 &&
              input.checks === undefined &&
              input.encodingChecks === undefined
                ? input.types[0]
                : undefined;
            const projected =
              input !== encodedType && onlyMember !== undefined
                ? Schema.optionalKey(
                    Schema.make<Schema.Codec<unknown>>(visit(onlyMember, propInherited)).annotate(
                      copyAnnotations(input.annotations, propInherited) ?? {},
                    ),
                  ).annotateKey(input.context?.annotations ?? {}).ast
                : visit(input, propInherited);
            return new AST.PropertySignature(property.name, projected);
          }),
          rawAst.indexSignatures.map(
            (index) =>
              new AST.IndexSignature(
                visit(index.parameter),
                visit(index.type, undefined, hasKeyDeprecation(index.type)),
              ),
          ),
          annotations,
          rawAst.checks,
          undefined,
          context,
          rawAst.encodingChecks,
        );
        break;
      case "Arrays": {
        // Authoring replaces container checks with semantic replay. Publish opted-in
        // cardinality checks on the literal array arm, not on the expression alternative.
        const check = rawAst.annotations?.["lando/authoring-array-check"];
        const checks =
          check instanceof AST.Filter && !rawAst.checks?.includes(check)
            ? ([check, ...(rawAst.checks ?? [])] satisfies AST.Checks)
            : rawAst.checks;
        result = new AST.Arrays(
          rawAst.isMutable,
          rawAst.elements.map((element) => visit(element, undefined, hasKeyDeprecation(element))),
          rawAst.rest.map((rest) => visit(rest, undefined, hasKeyDeprecation(rest))),
          annotations,
          checks,
          undefined,
          context,
          rawAst.encodingChecks,
        );
        break;
      }
      case "Union": {
        // If a nested union carries a merge rule or deprecation without an identifier, Effect
        // flattens its arms into the parent union; forward those annotations onto its arms.
        const nonTrivialMembers = rawAst.types.filter(
          (member) => !AST.isUndefined(member) && !AST.isNever(member),
        );
        const forwardToMembers =
          nonTrivialMembers.length === 1 ? withInheritedAnnotations(rawAst, inherited) : undefined;
        result = new AST.Union(
          rawAst.types.map((member) => {
            const memberEncoded = member.encoding !== undefined ? AST.toEncoded(member) : member;
            const nestedUnionAnnotations =
              AST.isUnion(memberEncoded) && AST.resolveIdentifier(memberEncoded) === undefined
                ? withInheritedAnnotations(member, withInheritedAnnotations(memberEncoded, forwardToMembers))
                : forwardToMembers;
            return visit(member, nestedUnionAnnotations);
          }),
          rawAst.options,
          annotations,
          rawAst.checks,
          undefined,
          context,
          rawAst.encodingChecks,
        );
        break;
      }
      case "Suspend":
        result = new AST.Suspend(
          () => visit(rawAst.thunk(), inherited, false),
          annotations,
          rawAst.checks,
          undefined,
          context,
        );
        break;
      default: {
        const projection = AST.isDeclaration(rawAst) ? propertyNameRecordProjection(rawAst) : undefined;
        if (projection !== undefined) {
          const metadata = { ...AST.resolve(rawAst), ...annotations };
          const carried = Object.fromEntries(
            Object.entries(metadata).filter(([key]) => NATIVE_ANNOTATION_KEYS.has(key)),
          );
          // Keep per-use metadata on a transparent wrapper so aliases share one record definition.
          result =
            Object.keys(carried).length === 0 && context === undefined
              ? visit(projection)
              : new AST.Suspend(() => visit(projection), carried, undefined, undefined, context);
          break;
        }
        result =
          annotations === rawAst.annotations && context === rawAst.context
            ? rawAst
            : Schema.make<Schema.Codec<unknown>>(rawAst).annotate(annotations ?? {}).ast;
      }
    }

    if (canMemo) plainMemo.set(rawAst, result);
    return result;
  };

  return (root: AST.AST) => visit(root);
};

const jsonInputAst = makeJsonInputAst();

const KEY_DEPRECATION_KEYS = new Set(["deprecated", "x-deprecation"]);

const isOnlyKeyDeprecation = (value: unknown): value is JsonObject => {
  const object = jsonObject(value);
  if (object === undefined) return false;
  const keys = Object.keys(object);
  return keys.length > 0 && keys.every((key) => KEY_DEPRECATION_KEYS.has(key));
};

/**
 * Effect emits property-key annotations (`annotateKey`) as an `allOf` member alongside the
 * property schema. Flatten deprecation-only `allOf` entries onto the owning node so consumers
 * read `deprecated` and `x-deprecation` directly on the property.
 */
const flattenDeprecationAllOf = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(flattenDeprecationAllOf);
  const object = jsonObject(value);
  if (object === undefined) return value;
  const flattened: Record<string, unknown> = {};
  const mergedDeprecations: Record<string, unknown> = {};
  let nextAllOf: unknown[] | undefined;
  let hadAllOf = false;
  if (Array.isArray(object.allOf)) {
    hadAllOf = true;
    const remaining: unknown[] = [];
    for (const member of object.allOf) {
      if (isOnlyKeyDeprecation(member)) {
        Object.assign(mergedDeprecations, member);
      } else {
        remaining.push(flattenDeprecationAllOf(member));
      }
    }
    if (remaining.length > 0) nextAllOf = remaining;
  }
  for (const [key, child] of Object.entries(object)) {
    if (key === "allOf" && hadAllOf) {
      if (nextAllOf !== undefined) flattened.allOf = nextAllOf;
      continue;
    }
    flattened[key] = flattenDeprecationAllOf(child);
  }
  return Object.assign(flattened, mergedDeprecations);
};

const defaultJsonSchemaOptions = { onExcessProperty: "error" } as const;

const NATIVE_ANNOTATION_KEYS = new Set(["acceptsImportRef", "deprecated", "x-deprecation", "x-lando-merge"]);

export const getJsonSchemaWithDeprecations = <S extends SchemaLike>(
  schema: S,
  options: Schema.ToJsonSchemaOptions = defaultJsonSchemaOptions,
): JsonSchema.JsonSchema => {
  const input = jsonInputAst(schema.ast);
  const rootIdentifier = AST.resolveIdentifier(input);
  const document = Schema.toJsonSchemaDocument(Schema.make(input), {
    referencePolicy: ({ identifier }) => (identifier === rootIdentifier ? undefined : identifier),
    ...options,
    includeAnnotationKey: (key) =>
      NATIVE_ANNOTATION_KEYS.has(key) || options.includeAnnotationKey?.(key) === true,
  });
  const root: JsonSchema.JsonSchema = {
    $schema: JsonSchema.META_SCHEMA_URI_DRAFT_2020_12,
    ...document.schema,
    ...(Object.keys(document.definitions).length === 0 ? {} : { $defs: document.definitions }),
  };
  const flattened = flattenDeprecationAllOf(root) as JsonSchema.JsonSchema;
  return pruneUnusedDefinitions(flattened);
};

const validateJsonSchemaDeprecations = (value: unknown, path: string, invalidPaths: string[]): void => {
  if (Array.isArray(value)) {
    value.forEach((child, index) => {
      validateJsonSchemaDeprecations(child, `${path}[${index}]`, invalidPaths);
    });
    return;
  }
  const record = jsonObject(value);
  if (record === undefined) return;
  if (Object.hasOwn(record, "x-deprecation") && !validateDeprecationNotice(record["x-deprecation"])) {
    invalidPaths.push(path);
  }
  for (const [key, child] of Object.entries(record)) {
    validateJsonSchemaDeprecations(child, path === "$" ? `$.${key}` : `${path}.${key}`, invalidPaths);
  }
};

export const assertJsonSchemaDeprecationsValid = (jsonSchema: unknown): readonly string[] => {
  const invalidPaths: string[] = [];
  validateJsonSchemaDeprecations(jsonSchema, "$", invalidPaths);
  return invalidPaths;
};

export interface SchemaDeprecationEntry {
  readonly path: string;
  readonly notice: DeprecationNotice;
}

const collectJsonSchemaDeprecations = (
  value: unknown,
  path: string,
  entries: Array<SchemaDeprecationEntry>,
): void => {
  if (Array.isArray(value)) {
    value.forEach((child, index) => {
      collectJsonSchemaDeprecations(child, `${path}[${index}]`, entries);
    });
    return;
  }
  const record = jsonObject(value);
  if (record === undefined) return;
  const notice = record["x-deprecation"];
  if (validateDeprecationNotice(notice)) entries.push({ path, notice });
  for (const [key, child] of Object.entries(record)) {
    collectJsonSchemaDeprecations(child, path === "$" ? `$.${key}` : `${path}.${key}`, entries);
  }
};

export const schemaDeprecationsFromJsonSchema = (
  jsonSchema: unknown,
): ReadonlyArray<SchemaDeprecationEntry> => {
  const entries: Array<SchemaDeprecationEntry> = [];
  collectJsonSchemaDeprecations(jsonSchema, "$", entries);
  return entries;
};
