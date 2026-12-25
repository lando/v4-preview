import { describe, expect, test } from "bun:test";
import {
  JSON_SCHEMA_NAMES,
  assertPublicSchemaAnnotations,
  deprecateField,
  deprecateSchema,
  getJsonSchema,
  getJsonSchemaWithDeprecations,
  publicSchemaMetadataIndex,
  publicSchemaRegistry,
  renderPublicSchemaReferencePages,
  renderSchemaReferenceMarkdown,
  validatePublicSchemaAnnotations,
} from "@lando/sdk/schema";
import { Effect, Predicate, Schema, SchemaTransformation } from "effect";
import * as AST from "effect/SchemaAST";
import { authoredSchemaNames } from "./fixtures/authored-schema-names.ts";

const mutable = <T>(values: ReadonlyArray<T>): T[] => [...values];

const DESCRIBED = "A described field used to prove annotation resolution.";

// Correlate actual artifact nodes with their encoded source types. Effect emits
// Undefined as JSON null too, but only source types accepting null justify it.
const unexplainedNullPaths = (schema: Schema.Top, document: unknown): readonly string[] => {
  const visited = new WeakMap<AST.AST, WeakSet<object>>();
  const hasNullOrRef = (value: unknown): boolean => {
    if (Array.isArray(value)) return value.some(hasNullOrRef);
    if (!Predicate.isObject(value)) return false;
    return (
      typeof value.$ref === "string" ||
      value.type === "null" ||
      (Array.isArray(value.type) && value.type.includes("null")) ||
      Object.entries(value).some(
        ([key, child]) => !["enum", "const", "default", "examples"].includes(key) && hasNullOrRef(child),
      )
    );
  };
  const nullNodes = (
    value: unknown,
    path: string,
  ): ReadonlyArray<readonly [Record<string, unknown>, string]> => {
    if (Array.isArray(value)) return value.flatMap((child, index) => nullNodes(child, `${path}[${index}]`));
    if (!Predicate.isObject(value)) return [];
    return [
      ...(value.type === "null" || (Array.isArray(value.type) && value.type.includes("null"))
        ? [[value, path] as const]
        : []),
      ...Object.entries(value).flatMap(([key, child]) =>
        ["enum", "const", "default", "examples"].includes(key) ? [] : nullNodes(child, `${path}.${key}`),
      ),
    ];
  };
  const unexplained = new Map(nullNodes(document, "$"));
  const resolveRef = (ref: string): unknown => {
    let resolved: unknown = document;
    for (const segment of ref.slice(2).split("/")) {
      const key = decodeURIComponent(segment).replace(/~1/g, "/").replace(/~0/g, "~");
      resolved = Predicate.isObject(resolved) ? resolved[key] : undefined;
    }
    return resolved;
  };
  const visit = (ast: AST.AST, target: unknown, path: string): void => {
    if (!Predicate.isObject(target) || !hasNullOrRef(target)) return;
    if (typeof target.$ref === "string") {
      expect(target.$ref.startsWith("#/"), path).toBe(true);
      const resolved = resolveRef(target.$ref);
      expect(Predicate.isObject(resolved), `${path}: unresolved ${target.$ref}`).toBe(true);
      visit(ast, resolved, `${path}(${target.$ref})`);
      return;
    }
    const seen = visited.get(ast) ?? new WeakSet<object>();
    if (seen.has(target)) return;
    seen.add(target);
    visited.set(ast, seen);
    if (unexplained.has(target) && Schema.is(Schema.make(ast))(null)) unexplained.delete(target);
    if (Array.isArray(target.allOf)) {
      target.allOf.forEach((branch, index) => {
        visit(ast, branch, `${path}.allOf[${index}]`);
      });
      if (Object.keys(target).every((key) => key === "allOf")) return;
    }
    if (AST.isDeclaration(ast) && ast.annotations?.toCodecJson !== undefined) {
      visit(AST.toEncoded(Schema.toCodecJson(Schema.make(ast)).ast), target, path);
    } else if (AST.isSuspend(ast)) {
      visit(ast.thunk(), target, path);
    } else if (AST.isUnion(ast)) {
      const branches = target.anyOf ?? target.oneOf;
      // Effect retains Never as { not: {} }; only optional Undefined disappears.
      const unionMembers = (union: AST.Union): readonly AST.AST[] =>
        union.types.filter((member) => !(AST.isOptional(union) && AST.isUndefined(member)));
      const members = unionMembers(ast);
      const onlyMember = members.length === 1 ? members[0] : undefined;
      if (onlyMember !== undefined) {
        visit(onlyMember, target, path);
        return;
      }
      if (Array.isArray(branches)) {
        // Effect splices a nested union's alternatives into the parent anyOf, in place, unless it
        // emits that union as one schema: a named `$ref`, an annotated union, or a collapsed one.
        // The encoded AST no longer carries those names, so the emitted branch picks which reading
        // to try first, and an alignment must account for every branch exactly once.
        const unionBehind = (member: AST.AST): AST.Union | undefined => {
          let current = member;
          // A JSON codec can resolve to another declaration; stop once a step makes no progress.
          for (const passed = new Set<AST.AST>(); !passed.has(current); ) {
            passed.add(current);
            if (AST.isSuspend(current)) current = current.thunk();
            else if (current.encoding !== undefined) current = AST.toEncoded(current);
            else if (AST.isDeclaration(current) && current.annotations?.toCodecJson !== undefined)
              current = AST.toEncoded(Schema.toCodecJson(Schema.make(current)).ast);
            else return AST.isUnion(current) ? current : undefined;
          }
          return undefined;
        };
        const wholeUnion = (branch: unknown, refs: ReadonlySet<string> = new Set()): boolean => {
          if (!Predicate.isObject(branch)) return false;
          if (typeof branch.$ref === "string")
            return (
              !refs.has(branch.$ref) && wholeUnion(resolveRef(branch.$ref), new Set(refs).add(branch.$ref))
            );
          return Array.isArray(branch.anyOf) || Array.isArray(branch.enum) || "const" in branch;
        };
        // The queue is a shared linked list, so each (queue position, branch) pair is solved once.
        interface Queue {
          readonly member: AST.AST;
          readonly rest: Queue | undefined;
        }
        type Alignment = ReadonlyArray<readonly [AST.AST, number]> | undefined;
        const solved = new WeakMap<Queue, Map<number, Alignment>>();
        const enqueue = (list: readonly AST.AST[], rest: Queue | undefined): Queue | undefined =>
          list.reduceRight<Queue | undefined>((tail, member) => ({ member, rest: tail }), rest);
        const align = (queue: Queue | undefined, at: number): Alignment => {
          if (queue === undefined) return at === branches.length ? [] : undefined;
          if (at >= branches.length) return undefined;
          const memo = solved.get(queue) ?? new Map<number, Alignment>();
          solved.set(queue, memo);
          if (memo.has(at)) return memo.get(at);
          const { member, rest } = queue;
          const whole = (): Alignment => {
            const tail = align(rest, at + 1);
            return tail === undefined ? undefined : [[member, at] as const, ...tail];
          };
          const union = unionBehind(member);
          const split = (): Alignment =>
            union === undefined ? undefined : align(enqueue(unionMembers(union), rest), at);
          // The emitter leaves out reserved binding objects, so an object member never sits on text.
          const branch: unknown = branches[at];
          const onText = AST.isObjects(member) && Predicate.isObject(branch) && branch.type === "string";
          const result =
            union === undefined
              ? onText
                ? undefined
                : whole()
              : wholeUnion(branches[at])
                ? (whole() ?? split())
                : (split() ?? whole());
          memo.set(at, result);
          return result;
        };
        const aligned = align(enqueue(members, undefined), 0);
        expect(aligned, `${path}: union alignment`).toBeDefined();
        for (const [member, index] of aligned ?? [])
          visit(member, branches[index], `${path}.anyOf[${index}]`);
      } else {
        // Collapsed literal unions have no child schemas to inspect.
        expect(
          members.every((member) => !AST.isObjects(member) && !AST.isArrays(member)),
          path,
        ).toBe(true);
      }
    } else if (AST.isObjects(ast)) {
      for (const property of ast.propertySignatures) {
        if (typeof property.name !== "string") continue;
        const properties = target.properties;
        if (Predicate.isObject(properties))
          visit(property.type, properties[property.name], `${path}.${property.name}`);
      }
      for (const signature of ast.indexSignatures) {
        const patterns = target.patternProperties;
        const targets = Predicate.isObject(patterns)
          ? Object.values(patterns)
          : [target.additionalProperties];
        for (const child of targets) visit(signature.type, child, `${path}.*`);
      }
    } else if (AST.isArrays(ast)) {
      ast.elements.forEach((element, index) => {
        visit(element, Array.isArray(target.items) ? target.items[index] : target.items, `${path}[${index}]`);
      });
      for (const rest of ast.rest) {
        visit(rest, Array.isArray(target.items) ? target.additionalItems : target.items, `${path}[]`);
      }
    }
  };
  visit(AST.toEncoded(schema.ast), document, "$");
  return [...unexplained.values()];
};

describe("schema snapshot", () => {
  test("authored-input schemas advertise null only where the encoded source accepts it", () => {
    for (const name of authoredSchemaNames) {
      expect(unexplainedNullPaths(publicSchemaRegistry[name], getJsonSchema(name)), name).toEqual([]);
    }
    // Then optional undefined cannot masquerade as null, while explicit Null remains legal.
    expect([...authoredSchemaNames]).toEqual(
      expect.arrayContaining([
        "LandofileShape",
        "GlobalConfig",
        "PluginManifest",
        "RecipeManifest",
        "IncludeEntry",
        "ToolingIncludeShape",
      ]),
    );
  });

  test("artifact null guard distinguishes explicit null from optional undefined", () => {
    const schema = Schema.Struct({
      exact: Schema.optionalKey(Schema.String),
      optional: Schema.optional(Schema.String),
      nullable: Schema.optionalKey(Schema.NullOr(Schema.String)),
    });
    const artifact = getJsonSchemaWithDeprecations(schema);
    expect(unexplainedNullPaths(schema, artifact)).toEqual([]);
  });

  test("artifact null guard detects a manually corrupted optional union", () => {
    const schema = Schema.Struct({ optional: Schema.optional(Schema.String) });
    const artifact = {
      type: "object",
      properties: { optional: { anyOf: [{ type: "string" }, { type: "null" }] } },
    };
    expect(unexplainedNullPaths(schema, artifact)).toEqual(["$.properties.optional.anyOf[1]"]);
  });

  test("artifact null guard aligns Never branches without accepting a substituted null", () => {
    const schema = Schema.Struct({ value: Schema.Union([Schema.String, Schema.Null, Schema.Never]) });
    const artifact = getJsonSchemaWithDeprecations(schema);
    expect(unexplainedNullPaths(schema, artifact)).toEqual([]);
    const corrupted = {
      type: "object",
      properties: { value: { anyOf: [{ type: "string" }, { type: "null" }, { type: "null" }] } },
    };
    expect(unexplainedNullPaths(schema, corrupted)).toEqual(["$.properties.value.anyOf[2]"]);
  });

  test("explicit projections do not emit abandoned definitions from the replaced source", () => {
    const hidden = Schema.Struct({ value: Schema.NullOr(Schema.String) }).annotate({
      identifier: "ReplacedSource",
    });
    const schema = Schema.declareConstructor<unknown>()([hidden], () => (value) => Effect.succeed(value), {
      toCodecJson: () => new AST.Link(Schema.String.ast, SchemaTransformation.passthrough()),
    });
    const artifact = getJsonSchemaWithDeprecations(schema);
    expect(artifact).toMatchObject({ type: "string" });
    expect(artifact.$defs).toBeUndefined();
    expect(unexplainedNullPaths(schema, artifact)).toEqual([]);
  });

  test.each([
    { value: Schema.NullOr(Schema.String), paths: [] },
    { value: Schema.String, paths: ["$.additionalProperties.anyOf[1]"] },
  ])("artifact null guard checks declared JSON map codecs (%#)", ({ value, paths }) => {
    const map = Schema.Record(Schema.String, value);
    const schema = Schema.declare(Schema.is(map), {
      toCodecJson: () => new AST.Link(map.ast, SchemaTransformation.passthrough()),
    });
    const artifact = {
      type: "object",
      additionalProperties: { anyOf: [{ type: "string" }, { type: "null" }] },
    };
    expect(unexplainedNullPaths(schema, artifact)).toEqual(paths);
  });

  test.each(["value", "unexpected"])("artifact null guard detects nullable type arrays on %s", (field) => {
    const schema = Schema.Struct({ value: Schema.optionalKey(Schema.String) });
    const artifact = { type: "object", properties: { [field]: { type: ["string", "null"] } } };
    expect(unexplainedNullPaths(schema, artifact)).toEqual([`$.properties.${field}`]);
  });

  test("public registry and metadata index agree on the public schema names", () => {
    expect(Object.keys(publicSchemaRegistry)).toEqual(mutable(JSON_SCHEMA_NAMES));
    expect(publicSchemaMetadataIndex.map((entry) => entry.id)).toEqual(mutable(JSON_SCHEMA_NAMES));
  });

  test("public registry drives generated reference page inputs", () => {
    const pages = renderPublicSchemaReferencePages();

    expect(pages.map((page) => page.id)).toEqual(mutable(JSON_SCHEMA_NAMES));
    expect(pages.map((page) => page.docsPath)).toEqual(
      publicSchemaMetadataIndex.map((entry) => entry.docsPath),
    );
    expect(pages.find((page) => page.id === "DeprecationNotice")).toMatchObject({
      docsPath: "docs/reference/schemas/deprecation-notice.mdx",
      content: expect.stringContaining("# Deprecation Notice"),
    });
  });

  test("generated reference pages include Starlight frontmatter, artifact links, and field details", () => {
    const pages = renderPublicSchemaReferencePages();
    const page = pages.find((entry) => entry.id === "DeprecationNotice");

    expect(page?.content).toContain("---\ntitle: Deprecation Notice");
    expect(page?.content).toContain(
      "description: A structured deprecation declaration attached to a public surface.",
    );
    expect(page?.content).toContain("[JSON Schema artifact](../../../dist/schemas/deprecation-notice.json)");
    expect(page?.content).toContain(
      "| Field | Required | Type | Description | Default | Accepted values | Examples | Deprecation |",
    );
    expect(page?.content).toMatch(/\| `since` \| Yes \| `string` \| (?!— \|)[^|]+ \|/u);
    expect(page?.content).toMatch(
      /\| `severity` \| No \| `string` \| [^|]+ \| `warn` \| `info`, `warn`, `error` \|/u,
    );

    const primitivePage = renderSchemaReferenceMarkdown(
      "AppId",
      Schema.String.annotate({
        identifier: "AppId",
        title: "App Id",
        description:
          "Branded application identifier used to refer to an application in plans and state records.",
      }),
    );
    expect(primitivePage).toContain("---\ntitle: App Id");
    const primitiveDescription =
      "Branded application identifier used to refer to an application in plans and state records.";
    expect(primitivePage).toContain(`description: ${primitiveDescription}\n---`);
    expect(primitivePage).toContain(`# App Id\n\n${primitiveDescription}`);

    const enumPage = renderSchemaReferenceMarkdown(
      "BootstrapLevel",
      Schema.Literals([
        "none",
        "minimal",
        "plugins",
        "commands",
        "tooling",
        "provider",
        "global",
        "scratch",
        "app",
      ]),
    );
    expect(enumPage).toContain("| Type | Default | Accepted values | Examples |");
    expect(enumPage).toContain(
      "`none`, `minimal`, `plugins`, `commands`, `tooling`, `provider`, `global`, `scratch`, `app`",
    );
  });

  test("reference renderer keeps empty structs in the field table shape", () => {
    const rendered = renderSchemaReferenceMarkdown("EmptyShape", Schema.Struct({}));

    expect(rendered).toContain(
      "| Field | Required | Type | Description | Default | Accepted values | Examples | Deprecation |",
    );
    expect(rendered).not.toContain("## Schema details");
  });

  test("reference renderer documents root record schemas", () => {
    const rendered = renderSchemaReferenceMarkdown("StringMap", Schema.Record(Schema.String, Schema.String));

    expect(rendered).toContain(
      "| Field | Required | Type | Description | Default | Accepted values | Examples | Deprecation |",
    );
    expect(rendered).toContain("## Schema details");
    expect(rendered).toContain("| Keys | Values |");
    expect(rendered).toContain("| `string` | `string` |");
  });

  test("reference renderer uses provided JSON Schema field metadata", () => {
    const rendered = renderSchemaReferenceMarkdown(
      "ArtifactBackedShape",
      Schema.Struct({
        value: Schema.String.annotate({ description: "Documented value." }),
        note: Schema.optionalKey(Schema.String).annotate({ description: "Optional note." }),
      }),
      {
        jsonSchema: {
          type: "object",
          properties: {
            value: { type: "number", allOf: [{ description: "Published value.", default: 7 }], enum: [7] },
            note: { type: "string" },
          },
        },
      },
    );

    expect(rendered).toContain("| `value` | Yes | `number` | Published value. | `7` | `7` | — | — |");
    expect(rendered).toContain("| `note` | No | `string` | — | — | — | — | — |");
  });

  test("reference renderer resolves property refs against the full JSON Schema document", () => {
    const rendered = renderSchemaReferenceMarkdown(
      "RefBackedShape",
      Schema.Struct({
        value: Schema.String.annotate({ description: "Documented value." }),
      }),
      {
        jsonSchema: {
          type: "object",
          properties: {
            value: { $ref: "#/$defs/NamedValue" },
          },
          $defs: {
            NamedValue: {
              type: "string",
              description: "Published value.",
              default: "alpha",
              enum: ["alpha", "beta"],
            },
          },
        },
      },
    );

    expect(rendered).toContain(
      "| `value` | Yes | `string` | Published value. | `alpha` | `alpha`, `beta` | — | — |",
    );
    expect(rendered).not.toContain('`"alpha"`');
  });

  test("reference renderer formats examples without double-encoding strings", () => {
    const fieldRendered = renderSchemaReferenceMarkdown(
      "ExampleShape",
      Schema.Struct({
        value: Schema.Unknown.annotate({
          description: "Documented value.",
          examples: ["alpha", { nested: true }],
        }),
      }),
      {
        jsonSchema: {
          type: "object",
          properties: { value: { type: "string" } },
        },
      },
    );
    const rootRendered = renderSchemaReferenceMarkdown(
      "RootExample",
      Schema.Unknown.annotate({ examples: ["root", { nested: true }] }),
      { jsonSchema: { type: "string" } },
    );

    expect(fieldRendered).toContain(
      '| `value` | Yes | `string` | — | — | — | `alpha`, `{"nested":true}` | — |',
    );
    expect(rootRendered).toContain('| `string` | — | — | `root`, `{"nested":true}` |');
    expect(fieldRendered).not.toContain('`"alpha"`');
    expect(rootRendered).not.toContain('`"root"`');
  });

  test("reference renderer escapes MDX-significant body and field text", () => {
    const rendered = renderSchemaReferenceMarkdown(
      "MdxUnsafeShape",
      Schema.Struct({
        value: Schema.String.annotate({ description: "Field <Value> uses {template} | pipes." }),
      }),
      {
        title: "Alpha <Guide> {shape} & docs",
        description: "Body <Guide> uses {children} & props.",
      },
    );
    const body = rendered.split("---").slice(2).join("---");

    expect(body).toContain("# Alpha &lt;Guide&gt; &#123;shape&#125; &amp; docs");
    expect(body).toContain("Body &lt;Guide&gt; uses &#123;children&#125; &amp; props.");
    expect(body).toContain(
      "| `value` | Yes | `string` | Field &lt;Value&gt; uses &#123;template&#125; \\| pipes. | — | — | — | — |",
    );
    expect(body).not.toContain("<Guide>");
    expect(body).not.toContain("{children}");
    expect(body).not.toContain("<Value>");
  });

  test("reference renderer derives field metadata from JSON Schema union branches", () => {
    const rendered = renderSchemaReferenceMarkdown(
      "UnionBackedShape",
      Schema.Struct({
        value: Schema.Union([
          Schema.Literal(false),
          Schema.String,
          Schema.Struct({ id: Schema.String }),
        ]).annotate({
          description: "Documented union value.",
        }),
      }),
      {
        jsonSchema: {
          type: "object",
          properties: {
            value: {
              description: "Published union value.",
              anyOf: [
                { const: false },
                { enum: ["ready", "done"] },
                { type: "object", properties: { id: { type: "string" } } },
              ],
            },
          },
        },
      },
    );

    expect(rendered).toContain(
      "| `value` | Yes | `boolean`, `string`, `object` | Published union value. | — | — | — | — |",
    );
  });

  test("reference renderer surfaces root union branch types", () => {
    const rendered = renderSchemaReferenceMarkdown(
      "CommandLike",
      Schema.Union([Schema.String, Schema.Array(Schema.String)]),
      {
        jsonSchema: {
          anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }],
        },
      },
    );

    expect(rendered).toContain("## Schema details");
    expect(rendered).toContain("| `string`, `array` | — | — | — |");
  });

  test("reference renderer surfaces root union object branch fields as optional when branch-specific", () => {
    const rendered = renderSchemaReferenceMarkdown(
      "RunLike",
      Schema.Union([
        Schema.Struct({
          command: Schema.String.annotate({ description: "Command to execute." }),
        }),
        Schema.Struct({
          shell: Schema.String.annotate({ description: "Shell command to execute." }),
        }),
      ]),
      {
        jsonSchema: {
          anyOf: [
            {
              type: "object",
              required: ["command"],
              properties: { command: { type: "string" } },
            },
            {
              type: "object",
              required: ["shell"],
              properties: { shell: { type: "string" } },
            },
          ],
        },
      },
    );

    expect(rendered).not.toContain("## Schema details");
    expect(rendered).toContain(
      "| Field | Required | Type | Description | Default | Accepted values | Examples | Deprecation |",
    );
    expect(rendered).toContain("| `command` | No | `string` | — | — | — | — | — |");
    expect(rendered).toContain("| `shell` | No | `string` | — | — | — | — | — |");
  });

  test("reference renderer marks root union fields required only when present and required in every branch", () => {
    const rendered = renderSchemaReferenceMarkdown(
      "VariantLike",
      Schema.Union([
        Schema.Struct({
          shared: Schema.String.annotate({ description: "Shared field." }),
          requiredOnly: Schema.String.annotate({ description: "Required variant field." }),
        }),
        Schema.Struct({
          shared: Schema.optionalKey(Schema.String).annotate({ description: "Shared field." }),
          optionalOnly: Schema.optionalKey(Schema.String).annotate({
            description: "Optional variant field.",
          }),
        }),
      ]),
      {
        jsonSchema: {
          anyOf: [
            {
              type: "object",
              required: ["shared", "requiredOnly"],
              properties: {
                shared: { type: "string" },
                requiredOnly: { type: "string" },
              },
            },
            {
              type: "object",
              required: [],
              properties: {
                shared: { type: "string" },
                optionalOnly: { type: "string" },
              },
            },
          ],
        },
      },
    );

    expect(rendered).toContain("| `shared` | No | `string` | — | — | — | — | — |");
    expect(rendered).toContain("| `requiredOnly` | No | `string` | — | — | — | — | — |");
    expect(rendered).toContain("| `optionalOnly` | No | `string` | — | — | — | — | — |");
  });

  test("reference renderer surfaces deprecated schema and field callouts", () => {
    const notice = {
      since: "4.2.0",
      note: "Use the replacement schema instead.",
      replacement: "ReplacementSchema",
      severity: "warn" as const,
    };
    const DeprecatedShape = deprecateSchema(
      Schema.Struct({
        oldField: deprecateField(
          Schema.String.annotate({ description: "Deprecated field retained for compatibility." }),
          notice,
        ),
      }).annotate({
        identifier: "DeprecatedShape",
        title: "Deprecated Shape",
        description: "A schema used to prove deprecation reference rendering.",
      }),
      notice,
    );

    const rendered = renderSchemaReferenceMarkdown("DeprecatedShape", DeprecatedShape, {
      jsonSchemaPath: "dist/schemas/deprecated-shape.json",
    });

    expect(rendered).toContain("> [!WARNING]\n> Deprecated since 4.2.0");
    expect(rendered).toContain(
      "| `oldField` | Yes | `string` | Deprecated field retained for compatibility. | — | — | — | Deprecated since 4.2.0",
    );
  });

  test("public schema registry entries carry required annotations", () => {
    expect(validatePublicSchemaAnnotations()).toEqual([]);
  });

  test("schema annotation gate names missing top-level annotations", () => {
    const MissingTopLevelAnnotations = Schema.Struct({ id: Schema.String }).annotate({
      identifier: "MissingTopLevelAnnotations",
    });

    expect(() => assertPublicSchemaAnnotations({ MissingTopLevelAnnotations })).toThrow(
      /MissingTopLevelAnnotations: Missing required title annotation/,
    );
  });

  test("schema annotation gate names undescribed public fields", () => {
    const MissingFieldDescription = Schema.Struct({ id: Schema.String }).annotate({
      identifier: "MissingFieldDescription",
      title: "Missing Field Description",
      description: "A schema used to prove field annotation enforcement.",
    });

    expect(() => assertPublicSchemaAnnotations({ MissingFieldDescription })).toThrow(
      /MissingFieldDescription\.id: Missing field description annotation/,
    );
  });

  test("schema annotation gate accepts a description carried on an encoded transform", () => {
    const EncodedTransformDescription = Schema.Struct({
      names: Schema.optionalKey(
        Schema.Array(Schema.String)
          .annotate({ description: DESCRIBED })
          .pipe(
            Schema.decodeTo(
              Schema.Array(Schema.String),
              SchemaTransformation.transform({ decode: (entries) => entries, encode: (entries) => entries }),
            ),
          ),
      ),
    });

    const encoded = Schema.toEncoded(EncodedTransformDescription).annotate({
      identifier: "EncodedTransformDescription",
      title: "Encoded Transform Description",
      description: "A schema used to prove encoded transform descriptions are recognized.",
    });

    expect(
      validatePublicSchemaAnnotations({ EncodedTransformDescription: encoded }, { fields: new Set() }),
    ).toEqual([]);
  });

  test("schema annotation gate names an encoded transform field whose description was removed", () => {
    const UndescribedTransform = Schema.Struct({
      names: Schema.optionalKey(
        Schema.Array(Schema.String).pipe(
          Schema.decodeTo(
            Schema.Array(Schema.String),
            SchemaTransformation.transform({ decode: (entries) => entries, encode: (entries) => entries }),
          ),
        ),
      ),
    });

    const encoded = Schema.toEncoded(UndescribedTransform).annotate({
      identifier: "UndescribedTransform",
      title: "Undescribed Transform",
      description: "A schema used to prove removed transform descriptions still fail.",
    });

    expect(() =>
      assertPublicSchemaAnnotations({ UndescribedTransform: encoded }, { fields: new Set() }),
    ).toThrow(/UndescribedTransform\.names: Missing field description annotation/);
  });

  test("schema annotation gate rejects a partially described multi-variant union", () => {
    const PartiallyDescribedUnion = Schema.Struct({
      value: Schema.optionalKey(
        Schema.Union([Schema.String.annotate({ description: DESCRIBED }), Schema.Number]),
      ),
    }).annotate({
      identifier: "PartiallyDescribedUnion",
      title: "Partially Described Union",
      description: "A schema used to prove one documented variant does not document the field.",
    });

    expect(() => assertPublicSchemaAnnotations({ PartiallyDescribedUnion }, { fields: new Set() })).toThrow(
      /PartiallyDescribedUnion\.value: Missing field description annotation/,
    );
  });

  test("schema annotation gate validates attached examples", () => {
    const InvalidExample = Schema.Struct({
      mode: Schema.String.pipe(Schema.check(Schema.isPattern(/^valid$/u))).annotate({
        description: "Allowed mode literal.",
      }),
    }).annotate({
      identifier: "InvalidExample",
      title: "Invalid Example",
      description: "A schema used to prove example validation.",
      examples: [{ mode: "invalid" }],
    });

    expect(() => assertPublicSchemaAnnotations({ InvalidExample })).toThrow(
      /InvalidExample\.examples\[0\]: Example does not decode successfully/,
    );
  });

  test("schema annotation gate validates attached field examples", () => {
    const InvalidFieldExample = Schema.Struct({
      mode: Schema.String.pipe(Schema.check(Schema.isPattern(/^valid$/u))).annotate({
        description: "Allowed mode literal.",
        examples: ["invalid"],
      }),
    }).annotate({
      identifier: "InvalidFieldExample",
      title: "Invalid Field Example",
      description: "A schema used to prove field-level example validation.",
    });

    expect(() => assertPublicSchemaAnnotations({ InvalidFieldExample })).toThrow(
      /InvalidFieldExample\.mode\.examples\[0\]: Example does not decode successfully/,
    );
  });

  test("publishes the curated external contract schemas", () => {
    expect(JSON_SCHEMA_NAMES).toEqual(
      expect.arrayContaining([
        "LandofileShape",
        "GlobalConfig",
        "PluginManifest",
        "RecipeManifest",
        "CommandResultEnvelope",
        "AppPlan",
      ]),
    );
  });
});
