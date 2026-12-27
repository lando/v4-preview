import type { Schema } from "effect";
import * as AST from "effect/SchemaAST";
import { keyValueEntryPath } from "../landofile/key-value-entries.ts";
import { listLayerMergeRules } from "../landofile/layer-merge-trie.ts";
import { type DeprecationNotice, formatDeprecationNotice, getSchemaDeprecation } from "./deprecation.ts";
import { getJsonSchemaWithDeprecations } from "./json-schema-deprecations.ts";
import { getLayerMergeRule } from "./layer-merge.ts";

type JsonObject = Record<string, unknown>;
type SchemaLike = Schema.Top;

const jsonObject = (value: unknown): JsonObject | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : undefined;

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

const schemaReferenceAst = (ast: AST.AST): AST.AST => {
  if (AST.isSuspend(ast)) return schemaReferenceAst(ast.thunk());
  if (ast.encoding !== undefined) return schemaReferenceAst(AST.toEncoded(ast));
  return ast;
};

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

const findSchemaReferenceDeprecation = (ast: AST.AST): DeprecationNotice | undefined => {
  const notice = findSchemaDeprecation(ast);
  if (notice !== undefined) return notice;
  const referenceAst = schemaReferenceAst(ast);
  if (AST.isArrays(referenceAst)) {
    for (const element of [...referenceAst.elements, ...referenceAst.rest]) {
      const elementNotice = getSchemaDeprecation(element) ?? findSchemaReferenceDeprecation(element);
      if (elementNotice !== undefined) return elementNotice;
    }
  }
  return undefined;
};

const indexSignatureJsonSchema = (target: unknown, signature: AST.IndexSignature): unknown => {
  const outer = jsonObject(target);
  if (outer === undefined) return undefined;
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

const jsonValueType = (value: unknown): string =>
  value === null ? "null" : Array.isArray(value) ? "array" : typeof value;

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
    return branchObject === undefined ? [] : [resolveLocalSchemaRef(branchObject, root) ?? branchObject];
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

const fieldType = (
  property: AST.PropertySignature | undefined,
  jsonSchemas: ReadonlyArray<JsonObject | undefined>,
  jsonSchemaRoot: JsonObject,
): string => {
  const jsonTypes = uniqueValues(
    jsonSchemas.flatMap((jsonSchema) => jsonSchemaTypes(jsonSchema, jsonSchemaRoot)),
  );
  if (jsonTypes.length > 0) return jsonTypes.map(codeValue).join(", ");
  return property === undefined ? "—" : astDisplayType(property.type);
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
        mdxText(publishedFieldDescription(field.jsonSchemas, field.jsonSchemaRoot) ?? "—"),
        defaultValues(field.jsonSchemas, field.jsonSchemaRoot),
        acceptedValues(field.jsonSchemas, field.jsonSchemaRoot),
        field.property === undefined ? "—" : examples(field.property),
        propertyNotice === undefined ? "—" : mdxText(formatDeprecationNotice(propertyNotice)),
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

const LAYER_MERGE_ROOTS = new Map<string, readonly (string | number)[]>([
  ["LandofileShape", []],
  ["ServiceConfig", ["services", "*"]],
  ["ServiceConfigInput", ["services", "*"]],
  ["ToolingTaskShape", ["tooling", "*"]],
  ["IncludeEntry", ["includes", 0]],
  ["LandofileEvents", ["events"]],
]);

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
  if (options.jsonSchemaPath !== undefined) {
    lines.push(`[JSON Schema artifact](../../../${options.jsonSchemaPath})`, "");
  }

  const notice = getSchemaDeprecation(schema.ast);
  if (notice !== undefined) lines.push("> [!WARNING]", `> ${mdxText(formatDeprecationNotice(notice))}`, "");

  const jsonSchema =
    options.jsonSchema === undefined
      ? schemaReferenceJsonObject(schema)
      : resolveRootJsonSchemaRef(options.jsonSchema);
  const ast = schemaReferenceAst(schema.ast);
  const fields = AST.isObjects(ast) ? typeLiteralFields(ast, jsonSchema) : objectUnionFields(ast, jsonSchema);
  if (fields.length > 0 || AST.isObjects(ast)) lines.push(...renderFieldRows(fields), "");
  if (AST.isObjects(ast) && ast.indexSignatures.length > 0) {
    lines.push("## Schema details", "", ...renderIndexSignatureRows(ast, jsonSchema), "");
  }

  const root = LAYER_MERGE_ROOTS.get(name);
  if (root !== undefined) {
    const rules = listLayerMergeRules(schema);
    if (rules.length > 0) {
      lines.push(
        "## Layer merge rules",
        "",
        "Later layers deep-merge maps and override scalar values. For assignments, a map or a `KEY=value` list sets only the names it contains. Use `!override []` to clear them. For other lists, `[]` clears inherited entries. Step lists and opaque extension arrays replace as a whole.",
        "",
        "| Path | Rule |",
        "| --- | --- |",
      );
      for (const { path, rule } of rules) {
        const segments = path
          .split(".")
          .flatMap((part) => (part.endsWith("[]") ? [part.slice(0, -2), 0] : [part]));
        const policy = keyValueEntryPath([...root, ...segments, 0])
          ? "Merge by assignment name"
          : rule.kind === "replace"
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
    const row = [
      schemaTypes.length > 0 ? schemaTypes.map(codeValue).join(", ") : "—",
      defaultValue(jsonSchema),
      acceptedValues([jsonSchema], jsonSchema),
      exampleValues(AST.resolveAt("examples")(schema.ast)),
    ]
      .map(markdownCell)
      .join(" | ");
    lines.push(
      "## Schema details",
      "",
      "| Type | Default | Accepted values | Examples |",
      "| --- | --- | --- | --- |",
      `| ${row} |`,
      "",
    );
  }

  return `${lines.join("\n").trimEnd()}\n`;
};
