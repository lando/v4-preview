import { Equal, JsonSchema, Schema } from "effect";
import * as AST from "effect/SchemaAST";
import { listLayerMergeRules } from "../landofile/layer-merge-trie.ts";
import {
  type DeprecationNotice,
  formatDeprecationNotice,
  getSchemaDeprecation,
  validateDeprecationNotice,
} from "./deprecation.ts";
import { jsonSchemaAnnotationSites } from "./json-schema-annotation-sites.ts";
import { pruneUnusedDefinitions } from "./json-schema-definitions.ts";
import { getLayerMergeRule } from "./layer-merge.ts";
import { propertyNameRecordProjection } from "./property-name-check.ts";

type JsonObject = Record<string, unknown>;
type SchemaLike = Schema.Top;
type TupleElement = AST.AST;
type TraversalContext = {
  readonly resolveRef: (target: unknown) => unknown;
  readonly annotationSites: WeakSet<AST.AST>;
  readonly matchesBranch: (target: unknown, ast: AST.AST) => boolean;
  readonly edits: Array<() => void>;
  /**
   * Guard against recursive schemas. A `Suspend` unrolls to the same AST node
   * every time, so a self-referential grammar would otherwise re-enter the same
   * target forever instead of terminating at its emitted reference.
   */
  readonly visited: WeakMap<object, WeakSet<object>>;
};

const alreadyVisited = (target: unknown, ast: AST.AST, context: TraversalContext): boolean => {
  if (target === null || typeof target !== "object") return false;
  const seen = context.visited.get(target as object);
  if (seen === undefined) {
    context.visited.set(target as object, new WeakSet([ast as unknown as object]));
    return false;
  }
  if (seen.has(ast as unknown as object)) return true;
  seen.add(ast as unknown as object);
  return false;
};

const cloneJson = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const jsonObject = (value: unknown): JsonObject | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : undefined;

const findSchemaDeprecation = (ast: AST.AST): DeprecationNotice | undefined => {
  const notice = getSchemaDeprecation(ast);
  if (notice !== undefined) return notice;

  if (AST.isSuspend(ast)) return findSchemaDeprecation(ast.thunk());
  if (ast.encoding !== undefined) return findSchemaDeprecation(AST.toEncoded(ast));
  if (AST.isUnion(ast)) {
    for (const member of ast.types) {
      const memberNotice = findSchemaDeprecation(member);
      if (memberNotice !== undefined) return memberNotice;
    }
  }

  return undefined;
};

const findJsonNodeDeprecation = (ast: AST.AST): DeprecationNotice | undefined => {
  const notice = getSchemaDeprecation(ast);
  if (notice !== undefined) return notice;

  if (AST.isSuspend(ast)) return findJsonNodeDeprecation(ast.thunk());
  if (ast.encoding !== undefined) return findJsonNodeDeprecation(AST.toEncoded(ast));
  return undefined;
};

const findTupleElementDeprecation = (element: TupleElement): DeprecationNotice | undefined =>
  getSchemaDeprecation(element) ?? findSchemaDeprecation(element);

const schemaReferenceAst = (ast: AST.AST): AST.AST => {
  if (AST.isSuspend(ast)) return schemaReferenceAst(ast.thunk());
  if (ast.encoding !== undefined) return schemaReferenceAst(AST.toEncoded(ast));
  return ast;
};

const findSchemaReferenceDeprecation = (ast: AST.AST): DeprecationNotice | undefined => {
  const notice = findSchemaDeprecation(ast);
  if (notice !== undefined) return notice;

  const referenceAst = schemaReferenceAst(ast);
  if (AST.isArrays(referenceAst)) {
    for (const element of referenceAst.elements) {
      const elementNotice = getSchemaDeprecation(element) ?? findSchemaReferenceDeprecation(element);
      if (elementNotice !== undefined) return elementNotice;
    }
    for (const rest of referenceAst.rest) {
      const restNotice = getSchemaDeprecation(rest) ?? findSchemaReferenceDeprecation(rest);
      if (restNotice !== undefined) return restNotice;
    }
  }

  return undefined;
};

const setDeprecation = (target: unknown, notice: DeprecationNotice | undefined): void => {
  if (target === null || typeof target !== "object") return;
  if (notice === undefined) return;
  const record = target as JsonObject;
  record.deprecated = true;
  record["x-deprecation"] = notice;
};

const queueDeprecation = (
  target: unknown,
  notice: DeprecationNotice | undefined,
  context: TraversalContext,
): void => {
  if (notice !== undefined) context.edits.push(() => setDeprecation(target, notice));
};

const queueMergeRule = (target: unknown, ast: AST.AST, context: TraversalContext): void => {
  const object = jsonObject(target);
  const rule = getLayerMergeRule(ast);
  if (object !== undefined && rule !== undefined)
    context.edits.push(() => {
      object["x-lando-merge"] = rule;
    });
};

const decodeJsonPointerSegment = (segment: string): string => {
  const decoded = segment.includes("%") ? decodeURIComponent(segment) : segment;
  return decoded.replace(/~1/g, "/").replace(/~0/g, "~");
};

const localRefTarget = (target: unknown, root: JsonObject): unknown => {
  const ref = jsonObject(target)?.$ref;
  if (typeof ref !== "string" || !ref.startsWith("#/")) return undefined;

  let current: unknown = root;
  for (const segment of ref.slice(2).split("/").map(decodeJsonPointerSegment)) {
    const currentObject = jsonObject(current);
    if (currentObject === undefined) return undefined;
    current = currentObject[segment];
  }
  return current;
};

const jsonSchemaTarget = (target: unknown, context: TraversalContext): unknown =>
  context.resolveRef(target) ?? target;

const memoizedRefTarget = (root: JsonObject) => {
  const refs = new Map<string, unknown>();
  return (target: unknown): unknown => {
    const ref = jsonObject(target)?.$ref;
    if (typeof ref !== "string") return undefined;
    if (refs.has(ref)) return refs.get(ref);
    const resolved = localRefTarget(target, root);
    refs.set(ref, resolved);
    return resolved;
  };
};

const schemaStructureMatcher = (
  leftRef: (target: unknown) => unknown,
  rightRef: (target: unknown) => unknown,
): ((left: unknown, right: unknown) => boolean) => {
  const memo = new WeakMap<JsonObject, WeakMap<JsonObject, boolean>>();
  const remember = (x: JsonObject, y: JsonObject, result: boolean): void => {
    let known = memo.get(x);
    if (known === undefined) {
      known = new WeakMap();
      memo.set(x, known);
    }
    known.set(y, result);
  };
  return (left, right) => {
    const seen = new Map<JsonObject, Set<JsonObject>>();
    const same = (a: unknown, b: unknown): boolean => {
      if (a === b) return true;
      if (Array.isArray(a) && Array.isArray(b))
        return a.length === b.length && a.every((item, index) => same(item, b[index]));
      const x = jsonObject(a);
      const y = jsonObject(b);
      if (x === undefined || y === undefined) return Equal.equals(a, b);
      const cached = memo.get(x)?.get(y);
      if (cached !== undefined) return cached;
      const keys = Object.keys(x);
      const yKeys = Object.keys(y);
      if (
        keys.length === 1 &&
        yKeys.length === 1 &&
        typeof x.$ref === "string" &&
        x.$ref === y.$ref &&
        Object.hasOwn(x, "$ref") &&
        Object.hasOwn(y, "$ref")
      )
        return true;
      let pairs = seen.get(x);
      if (pairs === undefined) {
        pairs = new Set();
        seen.set(x, pairs);
      }
      if (pairs.has(y)) return true;
      pairs.add(y);
      const xRef = keys.length === 1 ? leftRef(x) : undefined;
      const yRef = yKeys.length === 1 ? rightRef(y) : undefined;
      const matches =
        xRef !== undefined || yRef !== undefined
          ? same(xRef ?? x, yRef ?? y)
          : keys.length === yKeys.length &&
            keys.every((key) => Object.hasOwn(y, key) && same(x[key], y[key]));
      if (!matches) remember(x, y, false);
      return matches;
    };
    const result = same(left, right);
    // A revisited pair is only provisionally equal until the whole comparison succeeds.
    if (result) {
      for (const [x, pairs] of seen) for (const y of pairs) remember(x, y, true);
    }
    return result;
  };
};

const schemaProperties = (target: unknown): Record<string, unknown> | undefined => {
  const properties = jsonObject(target)?.properties;
  return properties !== null && typeof properties === "object" && !Array.isArray(properties)
    ? (properties as Record<string, unknown>)
    : undefined;
};

const unionBranchSchemas = (target: unknown): readonly unknown[] | undefined => {
  const targetObject = jsonObject(target);
  if (targetObject === undefined) return undefined;
  if (Array.isArray(targetObject.anyOf)) return targetObject.anyOf;
  if (Array.isArray(targetObject.oneOf)) return targetObject.oneOf;
  return undefined;
};

const applyTupleElementDeprecations = (
  target: unknown,
  element: TupleElement,
  context: TraversalContext,
): void => {
  queueDeprecation(target, findTupleElementDeprecation(element), context);
  applyDeprecationsFromAst(target, element, context);
};

const applyTupleDeprecations = (target: unknown, ast: AST.Arrays, context: TraversalContext): void => {
  const targetObject = jsonObject(target);
  if (targetObject === undefined) return;

  const fixedItems = Array.isArray(targetObject.prefixItems)
    ? targetObject.prefixItems
    : Array.isArray(targetObject.items)
      ? targetObject.items
      : undefined;

  if (fixedItems !== undefined) {
    for (const [index, element] of ast.elements.entries()) {
      const itemSchema = fixedItems[index];
      if (itemSchema !== undefined) applyTupleElementDeprecations(itemSchema, element, context);
    }
  }

  const restSchema = Array.isArray(targetObject.items) ? targetObject.additionalItems : targetObject.items;
  const rest = ast.rest[0];
  if (rest !== undefined && restSchema !== undefined)
    applyTupleElementDeprecations(restSchema, rest, context);
};

const applyUnionDeprecations = (target: unknown, ast: AST.Union, context: TraversalContext): void => {
  const members = ast.types.filter((member) => !AST.isNever(member) && !AST.isUndefined(member));
  if (members.length === 1 && members[0] !== undefined) {
    applyDeprecationsFromAst(target, members[0], context);
    return;
  }

  const candidates = (node: unknown): readonly unknown[] => [
    node,
    ...(unionBranchSchemas(node) ?? []).flatMap(candidates),
  ];
  const branches = (unionBranchSchemas(target) ?? []).flatMap(candidates);
  if (branches.length === 0) return;
  const visit = (member: AST.AST, ancestors: ReadonlySet<AST.AST>, inherited: boolean): void => {
    if (ancestors.has(member) || AST.isNever(member) || AST.isUndefined(member)) return;
    if (!inherited && !context.annotationSites.has(member)) return;
    const matches = branches.filter((branch) => context.matchesBranch(branch, member));
    if (matches.length > 0) {
      for (const branch of matches) {
        // A flattened union's annotations belong to its alternatives, not the enclosing union.
        for (const ancestor of ancestors) {
          queueMergeRule(branch, ancestor, context);
          queueDeprecation(branch, getSchemaDeprecation(ancestor), context);
        }
        applyDeprecationsFromAst(branch, member, context);
      }
      return;
    }
    const input = schemaReferenceAst(member);
    if (AST.isUnion(input)) {
      const seen = new Set(ancestors).add(member).add(input);
      const inheritsAnnotations =
        inherited ||
        [member, input].some(
          (node) => getLayerMergeRule(node) !== undefined || getSchemaDeprecation(node) !== undefined,
        );
      for (const child of input.types) visit(child, seen, inheritsAnnotations);
    }
  };
  for (const member of members) visit(member, new Set(), false);
};

const indexSignatureJsonSchema = (target: unknown, signature: AST.IndexSignature): unknown => {
  const outer = jsonObject(target);
  if (outer === undefined) return undefined;
  // A struct with rest signatures emits its record under `allOf`, beside the explicit properties.
  const targetObject =
    outer.additionalProperties === undefined &&
    outer.patternProperties === undefined &&
    Array.isArray(outer.allOf)
      ? (outer.allOf
          .map(jsonObject)
          .find(
            (member) => member?.additionalProperties !== undefined || member?.patternProperties !== undefined,
          ) ?? outer)
      : outer;

  switch (signature.parameter._tag) {
    case "String":
    case "Symbol":
      return signature.parameter.checks === undefined
        ? targetObject.additionalProperties
        : Object.values(jsonObject(targetObject.patternProperties) ?? {})[0];
    case "TemplateLiteral":
      return Object.values(jsonObject(targetObject.patternProperties) ?? {})[0];
  }
};

const applyIndexSignatureDeprecations = (
  target: unknown,
  ast: AST.Objects,
  context: TraversalContext,
): void => {
  for (const signature of ast.indexSignatures) {
    const indexSchema = indexSignatureJsonSchema(target, signature);
    if (indexSchema !== undefined) applyDeprecationsFromAst(indexSchema, signature.type, context);
  }
};

const applyDeprecationsFromAst = (target: unknown, ast: AST.AST, context: TraversalContext): void => {
  if (!context.annotationSites.has(ast)) return;
  const targetSchema = jsonSchemaTarget(target, context);
  if (alreadyVisited(targetSchema, ast, context)) return;

  const targetObject = jsonObject(targetSchema);
  queueMergeRule(targetObject, ast, context);

  if (AST.isUnion(ast)) {
    queueDeprecation(targetSchema, getSchemaDeprecation(ast), context);
    applyUnionDeprecations(targetSchema, ast, context);
    return;
  }

  queueDeprecation(targetSchema, findJsonNodeDeprecation(ast), context);

  if (AST.isSuspend(ast)) {
    applyDeprecationsFromAst(targetSchema, ast.thunk(), context);
    return;
  }

  if (ast.encoding !== undefined) {
    applyDeprecationsFromAst(targetSchema, AST.toEncoded(ast), context);
    return;
  }

  if (AST.isDeclaration(ast)) {
    const input = propertyNameRecordProjection(ast);
    if (input !== undefined) applyDeprecationsFromAst(targetSchema, input, context);
    return;
  }

  if (AST.isArrays(ast)) {
    applyTupleDeprecations(targetSchema, ast, context);
    return;
  }

  if (AST.isObjects(ast)) {
    const properties = schemaProperties(targetSchema);
    if (properties !== undefined) {
      for (const property of ast.propertySignatures) {
        if (typeof property.name !== "string") continue;
        const propertySchema = properties[property.name];
        if (propertySchema === undefined) continue;
        queueDeprecation(propertySchema, getSchemaDeprecation(property), context);
        applyDeprecationsFromAst(propertySchema, property.type, context);
      }
    }
    applyIndexSignatureDeprecations(targetSchema, ast, context);
  }
};

export const withSchemaDeprecations = <S extends SchemaLike, T>(schema: S, jsonSchema: T): T =>
  annotateJsonSchema(schema, jsonSchema, branchProjector(schema.ast, defaultJsonSchemaOptions));

const annotateJsonSchema = <S extends SchemaLike, T>(
  schema: S,
  jsonSchema: T,
  projectBranch: (ast: AST.AST) => BranchDocument,
): T => {
  const copy = cloneJson(jsonSchema);
  const root = jsonObject(copy);
  if (root !== undefined) {
    const annotationSites = jsonSchemaAnnotationSites(schema.ast);
    if (!annotationSites.has(schema.ast)) return copy;
    const resolveRef = memoizedRefTarget(root);
    const comparators = new WeakMap<BranchDocument, ReturnType<typeof schemaStructureMatcher>>();
    const matchesBranch = (target: unknown, ast: AST.AST): boolean => {
      const branch = projectBranch(ast);
      let same = comparators.get(branch);
      if (same === undefined) {
        same = schemaStructureMatcher(resolveRef, memoizedRefTarget({ $defs: branch.definitions }));
        comparators.set(branch, same);
      }
      return same(target, branch.schema);
    };
    const edits: Array<() => void> = [];
    applyDeprecationsFromAst(root, schema.ast, {
      resolveRef,
      annotationSites,
      visited: new WeakMap(),
      matchesBranch,
      edits,
    });
    for (const edit of edits) edit();
  }
  return copy;
};

const makeJsonInputAst = () => {
  const memo = new WeakMap<AST.AST, AST.AST>();
  const visit = (ast: AST.AST): AST.AST => {
    const cached = memo.get(ast);
    if (cached !== undefined) return cached;
    let result: AST.AST;
    switch (ast._tag) {
      case "String":
        result = new AST.String(ast.annotations, ast.checks, undefined, ast.context);
        break;
      case "Number":
        // JSON numbers are finite; do not widen file artifacts to Effect's non-finite string codec.
        result = new AST.Number(
          ast.annotations,
          [
            ...(ast.checks ?? []),
            Schema.isFinite({
              identifier: AST.resolveIdentifier(ast),
              title: AST.resolveTitle(ast),
              description: AST.resolveDescription(ast),
            }),
          ],
          undefined,
          ast.context,
        );
        break;
      case "Objects":
        result = new AST.Objects(
          ast.propertySignatures.map((property) => {
            const type = property.type;
            const input =
              AST.isOptional(type) && AST.isUnion(type)
                ? new AST.Union(
                    type.types.filter((member) => !AST.isUndefined(member)),
                    type.options,
                    type.annotations,
                    type.checks,
                    undefined,
                    type.context,
                    type.encodingChecks,
                  )
                : type;
            const onlyMember =
              AST.isUnion(input) &&
              input.types.length === 1 &&
              input.checks === undefined &&
              input.encodingChecks === undefined
                ? input.types[0]
                : undefined;
            const projected =
              input !== type && onlyMember !== undefined
                ? Schema.optionalKey(
                    Schema.make<Schema.Codec<unknown>>(visit(onlyMember)).annotate(input.annotations ?? {}),
                  ).annotateKey(input.context?.annotations ?? {}).ast
                : visit(input);
            return new AST.PropertySignature(property.name, projected);
          }),
          ast.indexSignatures.map(
            (index) => new AST.IndexSignature(visit(index.parameter), visit(index.type)),
          ),
          ast.annotations,
          ast.checks,
          undefined,
          ast.context,
          ast.encodingChecks,
        );
        break;
      case "Arrays": {
        // Authoring replaces container checks with semantic replay. Publish opted-in
        // cardinality checks on the literal array arm, not on the expression alternative.
        const check = ast.annotations?.["lando/authoring-array-check"];
        const checks =
          check instanceof AST.Filter && !ast.checks?.includes(check)
            ? ([check, ...(ast.checks ?? [])] satisfies AST.Checks)
            : ast.checks;
        result = new AST.Arrays(
          ast.isMutable,
          ast.elements.map(visit),
          ast.rest.map(visit),
          ast.annotations,
          checks,
          undefined,
          ast.context,
          ast.encodingChecks,
        );
        break;
      }
      case "Union":
        result = new AST.Union(
          ast.types.map(visit),
          ast.options,
          ast.annotations,
          ast.checks,
          undefined,
          ast.context,
          ast.encodingChecks,
        );
        break;
      case "Suspend":
        result = new AST.Suspend(
          () => visit(ast.thunk()),
          ast.annotations,
          ast.checks,
          undefined,
          ast.context,
        );
        break;
      case "Declaration": {
        const projection = propertyNameRecordProjection(ast);
        if (projection === undefined) {
          result = ast;
        } else {
          const input = Schema.make<Schema.Codec<unknown>>(visit(AST.toEncoded(projection)));
          result = AST.isOptional(ast) ? Schema.optionalKey(input).ast : input.ast;
        }
        break;
      }
      default:
        result = ast;
    }
    memo.set(ast, result);
    return result;
  };
  return (root: AST.AST) => visit(AST.toEncoded(root));
};

const jsonInputAst = makeJsonInputAst();

type BranchDocument = JsonSchema.Document<"draft-2020-12">;
type BranchProjection = {
  readonly document: BranchDocument;
  readonly identifiers: ReadonlySet<string>;
};
const defaultBranchProjections = new WeakMap<AST.AST, BranchProjection>();
const namedBranchProjections = new WeakMap<AST.AST, Map<string, BranchDocument>>();
const defaultJsonSchemaOptions = { onExcessProperty: "error" } as const;

const branchProjector = (root: AST.AST, options: Schema.ToJsonSchemaOptions) => {
  const rootIdentifier = AST.resolveIdentifier(jsonInputAst(root));
  const projected = new WeakMap<AST.AST, BranchDocument>();
  return (ast: AST.AST): BranchDocument => {
    const cached = projected.get(ast);
    if (cached !== undefined) return cached;
    const input = jsonInputAst(ast);
    if (options === defaultJsonSchemaOptions) {
      const base = defaultBranchProjections.get(input);
      const variants = namedBranchProjections.get(input);
      const named = rootIdentifier === undefined ? undefined : variants?.get(rootIdentifier);
      if (named !== undefined) return named;
      if (base !== undefined && (rootIdentifier === undefined || !base.identifiers.has(rootIdentifier))) {
        return base.document;
      }
      const identifiers = new Set<string>();
      const document = Schema.toJsonSchemaDocument(Schema.make(input), {
        ...jsonSchemaOptions(rootIdentifier, options),
        referencePolicy: ({ identifier }) => {
          if (identifier !== undefined) identifiers.add(identifier);
          return identifier === rootIdentifier ? undefined : identifier;
        },
      });
      // Only the built-in options are shared across calls. If the excluded identifier
      // wasn't encountered, this projection is also valid under other root identifiers.
      if (rootIdentifier === undefined || !identifiers.has(rootIdentifier)) {
        defaultBranchProjections.set(input, { document, identifiers });
      } else if (variants === undefined) {
        namedBranchProjections.set(input, new Map([[rootIdentifier, document]]));
      } else {
        variants.set(rootIdentifier, document);
      }
      return document;
    }
    const document = Schema.toJsonSchemaDocument(
      Schema.make(input),
      jsonSchemaOptions(rootIdentifier, options),
    );
    projected.set(ast, document);
    return document;
  };
};

const jsonSchemaOptions = (
  rootIdentifier: string | undefined,
  options: Schema.ToJsonSchemaOptions,
): Schema.ToJsonSchemaOptions => {
  return {
    referencePolicy: ({ identifier }) => (identifier === rootIdentifier ? undefined : identifier),
    ...options,
    includeAnnotationKey: (key) => key === "acceptsImportRef" || options.includeAnnotationKey?.(key) === true,
  };
};

export const getJsonSchemaWithDeprecations = <S extends SchemaLike>(
  schema: S,
  options: Schema.ToJsonSchemaOptions = defaultJsonSchemaOptions,
): JsonSchema.JsonSchema => {
  const projectBranch = branchProjector(schema.ast, options);
  const document = projectBranch(schema.ast);
  return pruneUnusedDefinitions(
    annotateJsonSchema(
      schema,
      {
        $schema: JsonSchema.META_SCHEMA_URI_DRAFT_2020_12,
        ...document.schema,
        ...(Object.keys(document.definitions).length === 0 ? {} : { $defs: document.definitions }),
      },
      projectBranch,
    ),
  );
};

const validateJsonSchemaDeprecations = (value: unknown, path: string, invalidPaths: string[]): void => {
  if (Array.isArray(value)) {
    value.forEach((child, index) => {
      validateJsonSchemaDeprecations(child, `${path}[${index}]`, invalidPaths);
    });
    return;
  }
  if (value === null || typeof value !== "object") return;

  const record = value as JsonObject;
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
  if (value === null || typeof value !== "object") return;

  const record = value as JsonObject;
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

const schemaTitle = (name: string, ast: AST.AST): string => {
  const title = AST.resolveTitle(ast);
  return typeof title === "string" ? title : name;
};

const schemaDescription = (ast: AST.AST): string | undefined => {
  const description = AST.resolveDescription(ast);
  return typeof description === "string" ? description : undefined;
};

const frontmatterString = (value: string): string =>
  /^[A-Za-z0-9 ._-]+$/.test(value) ? value : JSON.stringify(value);

const mdxText = (value: string): string =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/{/g, "&#123;")
    .replace(/}/g, "&#125;");

const markdownCell = (value: string): string => value.replace(/\|/g, "\\|").replace(/\n+/g, " ");

const markdownTextCell = (value: string): string => mdxText(value);

const codeValue = (value: unknown): string => `\`${String(value)}\``;

const resolveLocalSchemaRef = (target: JsonObject, root: JsonObject): JsonObject | undefined => {
  const resolved = jsonObject(localRefTarget(target, root));
  if (resolved === undefined) return undefined;
  const defs = jsonObject(root.definitions ?? root.$defs);
  return defs === undefined ? resolved : { ...resolved, definitions: defs, $defs: defs };
};

const resolveRootJsonSchemaRef = (jsonSchema: JsonObject): JsonObject => {
  const resolved = resolveLocalSchemaRef(jsonSchema, jsonSchema);
  if (resolved === undefined) return jsonSchema;
  const defs = jsonObject(jsonSchema.definitions ?? jsonSchema.$defs);
  return defs === undefined ? resolved : { ...resolved, definitions: defs, $defs: defs };
};

const schemaReferenceJsonObject = (schema: SchemaLike): JsonObject =>
  resolveRootJsonSchemaRef(getJsonSchemaWithDeprecations(schema) as JsonObject);

const unwrapUndefinedUnion = (ast: AST.AST): AST.AST => {
  if (!AST.isUnion(ast)) return ast;
  const nonUndefined = ast.types.filter((member) => member._tag !== "Undefined");
  return nonUndefined.length === 1 ? (nonUndefined[0] as AST.AST) : ast;
};

const jsonValueType = (value: unknown): string => {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
};

const jsonSchemaEnumValues = (jsonSchema: JsonObject | undefined): ReadonlyArray<unknown> => {
  if (jsonSchema === undefined) return [];
  const values = Array.isArray(jsonSchema.enum) ? [...jsonSchema.enum] : [];
  if (Object.hasOwn(jsonSchema, "const")) values.push(jsonSchema.const);
  return values;
};

const unionBranches = (
  jsonSchema: JsonObject | undefined,
  root: JsonObject = jsonSchema ?? {},
): ReadonlyArray<JsonObject> => {
  const branches = Array.isArray(jsonSchema?.anyOf)
    ? jsonSchema.anyOf
    : Array.isArray(jsonSchema?.oneOf)
      ? jsonSchema.oneOf
      : [];
  return branches.flatMap((branch) => {
    const branchObject = jsonObject(branch);
    if (branchObject === undefined) return [];
    return [resolveLocalSchemaRef(branchObject, root) ?? branchObject];
  });
};

const descriptionOf = (
  node: JsonObject,
  root: JsonObject,
  seen = new Set<JsonObject>(),
): string | undefined => {
  if (seen.has(node)) return undefined;
  const next = new Set(seen).add(node);
  if (typeof node.description === "string" && node.description.trim() !== "") return node.description;
  const ref = jsonObject(localRefTarget(node, root));
  if (ref !== undefined && ref !== node) {
    const description = descriptionOf(ref, root, next);
    if (description !== undefined) return description;
  }
  if (Array.isArray(node.allOf)) {
    for (const branch of node.allOf) {
      const member = jsonObject(branch);
      if (member === undefined) continue;
      const description = descriptionOf(member, root, next);
      if (description !== undefined) return description;
    }
  }
  const branches = unionBranches(node, root).filter(
    (branch) => typeof branch.pattern !== "string" || !branch.pattern.includes("\\{\\{"),
  );
  const descriptions = branches.map((branch) => descriptionOf(branch, root, next));
  return descriptions.every((description) => description !== undefined)
    ? [...new Set(descriptions)].join(" / ") || undefined
    : undefined;
};

const uniqueValues = (values: ReadonlyArray<unknown>): ReadonlyArray<unknown> => {
  const seen = new Set<string>();
  const unique: unknown[] = [];
  for (const value of values) {
    const key = JSON.stringify(value) ?? String(value);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(value);
  }
  return unique;
};

type FiniteChoices = {
  values: ReadonlyArray<unknown>;
  hasLiteral: boolean;
};

const combineFiniteChoices = (
  choices: ReadonlyArray<FiniteChoices | undefined>,
): FiniteChoices | undefined => {
  if (choices.some((choice) => choice === undefined)) return undefined;
  return {
    values: uniqueValues(choices.flatMap((choice) => choice?.values ?? [])),
    hasLiteral: choices.some((choice) => choice?.hasLiteral === true),
  };
};

// Only list a finite set of literal choices. An open branch prevents an
// exhaustive list, but a boolean branch is finite and a never branch adds
// no values. Leave plain boolean fields to the Type column.
const jsonSchemaAcceptedValues = (
  input: unknown,
  root: JsonObject,
  seen: ReadonlySet<JsonObject> = new Set(),
): FiniteChoices | undefined => {
  if (input === false) return { values: [], hasLiteral: false };
  const schema = jsonObject(input);
  if (schema === undefined || seen.has(schema)) return undefined;
  const forbidden = jsonObject(schema.not);
  if (schema.not === true || (forbidden !== undefined && Object.keys(forbidden).length === 0))
    return { values: [], hasLiteral: false };

  const next = new Set(seen).add(schema);
  const literals = jsonSchemaEnumValues(schema);
  if (literals.length > 0) return { values: uniqueValues(literals), hasLiteral: true };

  const ref = localRefTarget(schema, root);
  if (ref !== undefined) return jsonSchemaAcceptedValues(ref, root, next);

  const branches = Array.isArray(schema.anyOf) ? schema.anyOf : schema.oneOf;
  if (Array.isArray(branches) && branches.length > 0)
    return combineFiniteChoices(branches.map((branch) => jsonSchemaAcceptedValues(branch, root, next)));
  if (
    schema.type === "boolean" &&
    schema.not === undefined &&
    schema.allOf === undefined &&
    schema.if === undefined
  )
    return { values: [true, false], hasLiteral: false };
  return undefined;
};

const jsonSchemaTypes = (
  jsonSchema: JsonObject | undefined,
  root: JsonObject = jsonSchema ?? {},
): ReadonlyArray<string> => {
  const types = new Set<string>();
  const collect = (schema: JsonObject): void => {
    const resolved = resolveLocalSchemaRef(schema, root) ?? schema;
    if (typeof resolved.type === "string") types.add(resolved.type);
    for (const value of jsonSchemaEnumValues(resolved)) types.add(jsonValueType(value));
    for (const branch of unionBranches(resolved, root)) collect(branch);
  };
  if (jsonSchema !== undefined) collect(jsonSchema);
  return [...types];
};

const astDisplayType = (ast: AST.AST, options: { readonly showUnknown?: boolean } = {}): string => {
  const unwrapped = schemaReferenceAst(unwrapUndefinedUnion(ast));
  if (AST.isUnion(unwrapped) && unwrapped.types.every((member) => member._tag === "Literal"))
    return "literal";
  if (unwrapped._tag === "String") return "`string`";
  if (unwrapped._tag === "Number") return "`number`";
  if (unwrapped._tag === "Boolean") return "`boolean`";
  if (options.showUnknown === true && unwrapped._tag === "Unknown") return "`unknown`";
  if (AST.isArrays(unwrapped)) return "`array`";
  if (AST.isObjects(unwrapped)) return "`object`";
  return "—";
};

const astFieldType = (property: AST.PropertySignature): string => {
  const ast = schemaReferenceAst(unwrapUndefinedUnion(property.type));
  if (AST.isUnion(ast) && ast.types.every((member) => member._tag === "Literal")) return "literal";
  return astDisplayType(property.type);
};

const fieldType = (
  property: AST.PropertySignature | undefined,
  jsonSchemas: ReadonlyArray<JsonObject | undefined>,
  jsonSchemaRoot: JsonObject,
): string => {
  const jsonTypes = uniqueValues(
    jsonSchemas.flatMap((jsonSchema) => jsonSchemaTypes(jsonSchema, jsonSchemaRoot)),
  );
  if (jsonTypes.length > 0) return jsonTypes.map(codeValue).join(", ");
  return property === undefined ? "—" : astFieldType(property);
};

const acceptedValues = (
  jsonSchemas: ReadonlyArray<JsonObject | undefined>,
  jsonSchemaRoot: JsonObject,
): string => {
  const choices = combineFiniteChoices(
    jsonSchemas.map((schema) => jsonSchemaAcceptedValues(schema, jsonSchemaRoot)),
  );
  return choices?.hasLiteral && choices.values.length > 0 ? choices.values.map(codeValue).join(", ") : "—";
};

const formattedJsonValue = (value: unknown): string =>
  typeof value === "string" ? String(value) : JSON.stringify(value);

const jsonSchemaDefault = (jsonSchema: JsonObject | undefined): unknown => {
  if (jsonSchema === undefined) return undefined;
  if (Object.hasOwn(jsonSchema, "default")) return jsonSchema.default;
  // withDefaultKey publishes default as an annotation-only allOf member.
  if (Array.isArray(jsonSchema.allOf)) {
    for (const member of jsonSchema.allOf) {
      const object = jsonObject(member);
      if (object !== undefined && Object.hasOwn(object, "default")) return object.default;
    }
  }
  return undefined;
};

const defaultValue = (jsonSchema: JsonObject | undefined): string => {
  const value = jsonSchemaDefault(jsonSchema);
  return value !== undefined ? codeValue(formattedJsonValue(value)) : "—";
};

const exampleValue = (value: unknown): string =>
  typeof value === "string" ? codeValue(value) : codeValue(JSON.stringify(value));

const exampleValues = (values: unknown): string =>
  !Array.isArray(values) || values.length === 0 ? "—" : values.map(exampleValue).join(", ");

const examples = (property: AST.PropertySignature): string =>
  exampleValues(property.type.context?.annotations?.examples ?? AST.resolveAt("examples")(property.type));

const defaultValues = (
  jsonSchemas: ReadonlyArray<JsonObject | undefined>,
  jsonSchemaRoot: JsonObject,
): string => {
  const values = uniqueValues(
    jsonSchemas.flatMap((jsonSchema) => {
      const resolved =
        jsonSchema === undefined
          ? undefined
          : (resolveLocalSchemaRef(jsonSchema, jsonSchemaRoot) ?? jsonSchema);
      const found = jsonSchemaDefault(resolved);
      return found !== undefined ? [formattedJsonValue(found)] : [];
    }),
  );
  return values.length > 0 ? values.map(codeValue).join(", ") : "—";
};

const schemaExamples = (ast: AST.AST): string => exampleValues(AST.resolveAt("examples")(ast));

type SchemaReferenceField = {
  readonly name: string;
  readonly required: boolean;
  readonly property?: AST.PropertySignature;
  readonly jsonSchemas: ReadonlyArray<JsonObject | undefined>;
  readonly jsonSchemaRoot: JsonObject;
};

const publishedFieldDescription = (
  schemas: ReadonlyArray<JsonObject | undefined>,
  root: JsonObject,
): string | undefined => {
  const descriptions = schemas.map((schema) =>
    schema === undefined ? undefined : descriptionOf(schema, root),
  );
  return descriptions.every((description) => description !== undefined)
    ? [...new Set(descriptions)].join(" / ") || undefined
    : undefined;
};

export const publishedFieldMetadata = (schema: SchemaLike, name: string, artifact?: unknown) => {
  const document = jsonObject(artifact);
  const root =
    document === undefined ? schemaReferenceJsonObject(schema) : resolveRootJsonSchemaRef(document);
  const branches = jsonObject(root.properties) === undefined ? unionBranches(root, root) : [root];
  const fields = branches.flatMap((branch) => {
    const property = jsonObject(jsonObject(branch.properties)?.[name]);
    const forbidden = jsonObject(property?.not);
    return property === undefined || (forbidden !== undefined && Object.keys(forbidden).length === 0)
      ? []
      : [property];
  });
  return {
    description: publishedFieldDescription(fields, root),
    defaults: fields.map(
      (field) => jsonSchemaDefault(field) ?? jsonSchemaDefault(resolveLocalSchemaRef(field, root)),
    ),
  };
};

const isRequiredJsonSchemaProperty = (jsonSchema: JsonObject, name: string): boolean =>
  Array.isArray(jsonSchema.required) && jsonSchema.required.includes(name);

const typeLiteralFields = (ast: AST.Objects, jsonSchema: JsonObject): ReadonlyArray<SchemaReferenceField> => {
  const properties = jsonObject(jsonSchema.properties);
  return ast.propertySignatures.flatMap((property) => {
    if (typeof property.name !== "string") return [];
    return [
      {
        name: property.name,
        required: !AST.isOptional(AST.toEncoded(property.type)),
        property: new AST.PropertySignature(property.name, AST.toEncoded(property.type)),
        jsonSchemas: [properties === undefined ? undefined : jsonObject(properties[property.name])],
        jsonSchemaRoot: jsonSchema,
      },
    ];
  });
};

const unionTypeLiterals = (ast: AST.AST): ReadonlyArray<AST.Objects> => {
  const referenceAst = schemaReferenceAst(ast);
  if (AST.isObjects(referenceAst)) return [referenceAst];
  if (!AST.isUnion(referenceAst)) return [];
  return referenceAst.types.flatMap((member) => {
    const memberAst = schemaReferenceAst(member);
    return AST.isObjects(memberAst) ? [memberAst] : [];
  });
};

const objectUnionFields = (ast: AST.AST, jsonSchema: JsonObject): ReadonlyArray<SchemaReferenceField> => {
  const propertiesByName = new Map<string, AST.PropertySignature>();
  for (const typeLiteral of unionTypeLiterals(ast)) {
    for (const property of typeLiteral.propertySignatures) {
      if (typeof property.name === "string" && !propertiesByName.has(property.name)) {
        propertiesByName.set(property.name, property);
      }
    }
  }

  const objectBranches = unionBranches(jsonSchema, jsonSchema).filter((branch) => branch.type === "object");
  const fields = new Map<
    string,
    { appearances: number; requiredInPresentBranches: boolean; jsonSchemas: Array<JsonObject | undefined> }
  >();
  for (const branch of objectBranches) {
    const properties = jsonObject(branch.properties);
    if (properties === undefined) continue;
    for (const name of Object.keys(properties)) {
      const branchRequiresField = isRequiredJsonSchemaProperty(branch, name);
      const existing = fields.get(name) ?? {
        appearances: 0,
        requiredInPresentBranches: true,
        jsonSchemas: [],
      };
      existing.appearances += 1;
      existing.requiredInPresentBranches = existing.requiredInPresentBranches && branchRequiresField;
      existing.jsonSchemas.push(jsonObject(properties[name]));
      fields.set(name, existing);
    }
  }
  return [...fields.entries()].map(([name, field]) => {
    const property = propertiesByName.get(name);
    return {
      name,
      required: field.appearances === objectBranches.length && field.requiredInPresentBranches,
      ...(property === undefined ? {} : { property }),
      jsonSchemas: field.jsonSchemas,
      jsonSchemaRoot: jsonSchema,
    };
  });
};

const renderFieldRows = (fields: ReadonlyArray<SchemaReferenceField>): ReadonlyArray<string> => {
  const rows: string[] = [
    "| Field | Required | Type | Description | Default | Accepted values | Examples | Deprecation | Layer merge |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const field of fields) {
    const propertyNotice =
      field.property === undefined
        ? undefined
        : (getSchemaDeprecation(field.property) ?? findSchemaReferenceDeprecation(field.property.type));
    rows.push(
      [
        codeValue(field.name),
        field.required ? "Yes" : "No",
        fieldType(field.property, field.jsonSchemas, field.jsonSchemaRoot),
        markdownTextCell(publishedFieldDescription(field.jsonSchemas, field.jsonSchemaRoot) ?? "—"),
        defaultValues(field.jsonSchemas, field.jsonSchemaRoot),
        acceptedValues(field.jsonSchemas, field.jsonSchemaRoot),
        field.property === undefined ? "—" : examples(field.property),
        propertyNotice === undefined ? "—" : markdownTextCell(formatDeprecationNotice(propertyNotice)),
        field.property === undefined || getLayerMergeRule(field.property.type) === undefined
          ? "—"
          : codeValue(JSON.stringify(getLayerMergeRule(field.property.type))),
      ]
        .map(markdownCell)
        .join(" | ")
        .replace(/^/, "| ")
        .replace(/$/, " |"),
    );
  }
  return rows;
};

const indexSignatureKeyType = (signature: AST.IndexSignature): string => {
  switch (signature.parameter._tag) {
    case "String":
    case "Symbol":
      return signature.parameter.checks === undefined ? "`string`" : "patterned `string`";
    case "TemplateLiteral":
      return "patterned `string`";
    default:
      return "—";
  }
};

const renderIndexSignatureRows = (ast: AST.Objects, jsonSchema: JsonObject): ReadonlyArray<string> => {
  if (ast.indexSignatures.length === 0) return [];
  const rows = ["| Keys | Values |", "| --- | --- |"];
  for (const signature of ast.indexSignatures) {
    const indexSchema = jsonObject(indexSignatureJsonSchema(jsonSchema, signature));
    const jsonTypes = jsonSchemaTypes(indexSchema, jsonSchema);
    const valueType =
      jsonTypes.length > 0
        ? jsonTypes.map(codeValue).join(", ")
        : astDisplayType(signature.type, { showUnknown: true });
    rows.push(`| ${indexSignatureKeyType(signature)} | ${valueType} |`);
  }
  return rows;
};

export const renderSchemaReferenceMarkdown = <S extends SchemaLike>(
  name: string,
  schema: S,
  options: {
    readonly jsonSchema?: JsonObject;
    readonly jsonSchemaPath?: string;
    readonly title?: string;
    readonly description?: string;
  } = {},
): string => {
  const title = options.title ?? schemaTitle(name, schema.ast);
  const description = options.description ?? schemaDescription(schema.ast);
  const jsonSchemaPath = options.jsonSchemaPath;
  const lines: string[] = [
    "---",
    `title: ${frontmatterString(title)}`,
    ...(description === undefined ? [] : [`description: ${frontmatterString(description)}`]),
    "---",
    "",
    `# ${mdxText(title)}`,
    "",
  ];
  if (description !== undefined) lines.push(mdxText(description), "");
  if (jsonSchemaPath !== undefined) {
    lines.push(`[JSON Schema artifact](../../../${jsonSchemaPath})`, "");
  }

  const notice = getSchemaDeprecation(schema.ast);
  if (notice !== undefined) lines.push("> [!WARNING]", `> ${mdxText(formatDeprecationNotice(notice))}`, "");

  const jsonSchema =
    options.jsonSchema === undefined
      ? schemaReferenceJsonObject(schema)
      : resolveRootJsonSchemaRef(options.jsonSchema);
  const ast = schemaReferenceAst(schema.ast);
  const fields = AST.isObjects(ast) ? typeLiteralFields(ast, jsonSchema) : objectUnionFields(ast, jsonSchema);
  if (fields.length > 0 || AST.isObjects(ast)) {
    lines.push(...renderFieldRows(fields), "");
  }

  if (AST.isObjects(ast) && ast.indexSignatures.length > 0) {
    lines.push("## Schema details", "", ...renderIndexSignatureRows(ast, jsonSchema), "");
  }

  if (
    [
      "LandofileShape",
      "ServiceConfig",
      "ServiceConfigInput",
      "ToolingTaskShape",
      "IncludeEntry",
      "LandofileEvents",
    ].includes(name)
  ) {
    const rules = listLayerMergeRules(schema);
    if (rules.length > 0) {
      lines.push(
        "## Layer merge rules",
        "",
        "Later layers deep-merge maps and override scalar values. An empty array clears inherited entries. Opaque extension arrays replace.",
        "",
        "| Path | Rule |",
        "| --- | --- |",
      );
      for (const { path, rule } of rules) {
        const policy =
          rule.kind === "replace"
            ? "Replace wholesale"
            : `Keyed by ${rule.identity}; unkeyed entries replace; matches ${rule.onMatch}`;
        lines.push(`| ${codeValue(path)} | ${policy} |`);
      }
      lines.push("");
    }
  }

  const schemaTypes = jsonSchemaTypes(jsonSchema, jsonSchema);
  const hasNonObjectRootBranch = schemaTypes.some((type) => type !== "object");
  if (!AST.isObjects(ast) && (fields.length === 0 || hasNonObjectRootBranch)) {
    const rows = [
      "| Type | Default | Accepted values | Examples |",
      "| --- | --- | --- | --- |",
      [
        schemaTypes.length > 0 ? schemaTypes.map(codeValue).join(", ") : "—",
        defaultValue(jsonSchema),
        acceptedValues([jsonSchema], jsonSchema),
        schemaExamples(schema.ast),
      ]
        .map(markdownCell)
        .join(" | ")
        .replace(/^/, "| ")
        .replace(/$/, " |"),
    ];
    lines.push("## Schema details", "", ...rows, "");
  }

  return `${lines.join("\n").trimEnd()}\n`;
};
