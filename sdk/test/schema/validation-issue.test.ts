import { describe, expect, test } from "bun:test";
import { LandofileValidationError } from "@lando/sdk/errors";
import { override } from "@lando/sdk/landofile";
import {
  ConfigLintViolation,
  LandofileAuthoringFragment,
  LandofileAuthoringFragmentNative,
  LandofileShape,
  ValidationIssue,
  authoringExpressionSlot,
  closestKeys,
  deriveAuthoringAst,
  formatValidationIssueLine,
  formatValidationIssuePath,
  parseConfigSelector,
  parseValidationIssuePath,
  schemaIssueLeaves,
  suggestionForUnknownKey,
  validationIssuesFromSchemaIssue,
} from "@lando/sdk/schema";
import { Result, Schema, SchemaIssue } from "effect";

const authoredDecode = { onExcessProperty: "error", errors: "all" } as const;

describe("validation issues", () => {
  test("retains the shared rule through validation error encoding", () => {
    // Given
    const issue = {
      rule: "landofile.event",
      path: ["events", "pre-buidl"],
      message: "Unknown app event pre-buidl.",
    } satisfies ValidationIssue;
    const error = new LandofileValidationError({
      file: ".lando.yml",
      message: "Invalid events.",
      remediation: "Fix events.",
      issues: [issue],
    });
    // When
    const encoded = Schema.encodeSync(LandofileValidationError)(error);
    // Then
    expect(encoded.issues).toEqual([issue]);
  });

  test("encodes a single config-lint defect with both scopes", () => {
    // Given
    const finding = {
      rule: "landofile.validation",
      severity: "error",
      path: ["imagee"],
      message: "Expected no excess property",
      scopes: ["fragment", "effective"],
    } satisfies typeof ConfigLintViolation.Encoded;
    // When
    const decoded = Schema.decodeUnknownSync(ConfigLintViolation)(finding, authoredDecode);
    // Then
    expect(Schema.encodeSync(ConfigLintViolation)(decoded)).toEqual(finding);
  });
  test("round-trips a load finding's machine-readable reason", () => {
    // Given
    const finding = {
      rule: "landofile.load",
      reason: "unsupported-secret-reference",
      severity: "error",
      path: ["services", "app", "build", "args", "TOKEN"],
      message: "Secret references are not supported at services.app.build.args.TOKEN.",
    } satisfies typeof ConfigLintViolation.Encoded;
    // When
    const decoded = Schema.decodeUnknownSync(ConfigLintViolation)(finding, authoredDecode);
    // Then
    expect(decoded.reason).toBe("unsupported-secret-reference");
    expect(Schema.encodeSync(ConfigLintViolation)(decoded)).toEqual(finding);
  });
  test("preserves an issue's authored source independently of its effective path", () => {
    // Given
    const issue = {
      path: ["services", "web", "dependsOn", 1, "condition"],
      message: "Invalid dependency condition.",
      line: 12,
      column: 9,
      source: {
        file: ".lando.local.yml",
        layer: "local",
        path: ["services", "web", "depends_on", "database", "condition"],
      },
    } satisfies typeof ValidationIssue.Encoded;
    // When
    const decoded = Schema.decodeUnknownSync(ValidationIssue)(issue, authoredDecode);
    // Then
    expect(Schema.encodeSync(ValidationIssue)(decoded)).toEqual(issue);
  });

  test("round-trips a project-file source independently of its Landofile path", () => {
    // Given
    const issue = {
      path: ["services", "web"],
      message: '.nvmrc constraint "lts/*" conflicts with package.json engines.node "^24".',
      source: { file: "/app/apps/web/.nvmrc", layer: "project-file", path: [] },
    } satisfies typeof ValidationIssue.Encoded;
    // When
    const decoded = Schema.decodeUnknownSync(ValidationIssue)(issue, authoredDecode);
    // Then
    expect(Schema.encodeSync(ValidationIssue)(decoded)).toEqual(issue);
  });

  test.each([
    { layer: "recipe", recipe: "lamp", path: ["variants", 0, "when"] },
    {
      layer: "recipe",
      recipe: "base",
      file: "/recipes/base/recipe.yml",
      path: ["options", "php", "default"],
    },
  ])("round-trips a recipe declaration source with or without its file %j", (source) => {
    // Given
    const issue = {
      path: source.path,
      reason: "config-invalid",
      message: "Expected string",
      source,
    } satisfies typeof ValidationIssue.Encoded;
    // When
    const decoded = Schema.decodeUnknownSync(ValidationIssue)(issue, authoredDecode);
    // Then
    expect(Schema.encodeSync(ValidationIssue)(decoded)).toEqual(issue);
  });

  test.each([
    { layer: "local", path: [] },
    { file: ".lando.yml", path: [] },
    { file: ".lando.yml", layer: "canonical" },
    { file: ".lando.yml", layer: "unknown", path: [] },
    { layer: "recipe", file: "/recipes/base/recipe.yml", path: [] },
  ])("rejects an incomplete or unknown source location %j", (source) => {
    // Given / When
    const result = Schema.decodeUnknownResult(ValidationIssue)(
      { path: [], message: "Invalid value.", source },
      authoredDecode,
    );
    // Then
    expect(Result.isFailure(result)).toBe(true);
  });

  test("requires remediation in a serialized LandofileValidationError", () => {
    // Given
    const wire = {
      _tag: "LandofileValidationError",
      file: ".lando.yml",
      message: "Invalid value.",
      issues: [],
    };
    // When
    const result = Schema.decodeUnknownResult(LandofileValidationError)(wire);
    // Then
    expect(Result.isFailure(result)).toBe(true);
  });

  // A typed name of four characters or fewer allows one edit and a longer one two.
  test.each([
    ["imgae", ["image", "type"], "image"],
    ["lowr", ["lower", "upper"], "lower"],
    ["enviroment", ["environment", "entrypoint"], "environment"],
    ["servce", ["service", "services"], "service"],
    ["tpye", ["type", "image"], "type"],
    ["webrot", ["webroot", "webserver"], "webroot"],
    ["nope", ["ne", "not"], undefined],
    ["settt", ["set", "get", "unset"], "set"],
    ["ab", ["xy", "cd"], undefined],
    ["zzzzzz", ["image", "type"], undefined],
  ])("suggests for %s among %j: %s", (unknown, allowed, expected) => {
    expect(suggestionForUnknownKey(unknown, allowed)).toBe(
      expected === undefined ? undefined : `Did you mean "${expected}"?`,
    );
  });

  test("closestKeys ranks candidates within the distance cap, ties lexically", () => {
    expect(closestKeys("strat", ["start", "status", "stop", "strat"])).toEqual(["start"]);
    expect(closestKeys("stp", ["stop", "ssh"], 1)).toEqual(["stop"]);
    expect(closestKeys("sart", ["start", "sort"], 1)).toEqual(["sort", "start"]);
    expect(closestKeys("ls", ["ssh", "x"], 1)).toEqual([]);
    expect(closestKeys("abcdef", ["a", "ab", "abc", "abcd"], Number.POSITIVE_INFINITY, 2)).toEqual([
      "abcd",
      "abc",
    ]);
  });

  test("matches Standard Schema paths and messages for the same decode options", () => {
    const input = {
      name: "demo",
      services: { web: { imgae: "nginx", type: 1, image: "nginx" } },
    };
    const decoded = Schema.decodeUnknownResult(LandofileShape)(input, authoredDecode);
    if (!Result.isFailure(decoded)) throw new Error("expected schema failure");
    const standard = Schema.toStandardSchemaV1(LandofileShape.annotate({}), { parseOptions: authoredDecode });
    const validated = standard["~standard"].validate(input);
    if (validated instanceof Promise) throw new Error("expected a synchronous Standard Schema result");
    if (!("issues" in validated) || validated.issues === undefined)
      throw new Error("expected Standard Schema issues");

    const ours = validationIssuesFromSchemaIssue(decoded.failure.issue);
    expect(ours.map(({ path, message }) => ({ path, message }))).toEqual(
      validated.issues.map((issue) => ({
        path: (issue.path ?? []).map((segment) => (typeof segment === "number" ? segment : String(segment))),
        message: issue.message,
      })),
    );
    const image = ours.find((issue) => issue.path.at(-1) === "imgae");
    expect(image?.suggestion).toBe('Did you mean "image"?');
    expect(formatValidationIssueLine(image ?? { path: [], message: "" })).toContain("services.web.imgae:");
  });

  test.each([
    ["", []],
    ["services.web-app.ports[0]", ["services", "web-app", "ports", 0]],
    ['services.web.environment["x.dotted"]', ["services", "web", "environment", "x.dotted"]],
    ['["8.3"].routes[0]', ["8.3", "routes", 0]],
    ['["8web"]', ["8web"]],
    ['["0"][0]', ["0", 0]],
    ['[0]["0"]', [0, "0"]],
    [String.raw`["quote\"and\\bracket]"]`, ['quote"and\\bracket]']],
    ['["日本語"][""]', ["日本語", ""]],
    [String.raw`["key\n"]`, ["key\n"]],
  ] as const)("round-trips %j without changing segment identity", (text, path) => {
    expect(formatValidationIssuePath(path)).toBe(text);
    expect(parseValidationIssuePath(text)).toEqual(path);
  });

  test.each([
    "services..web",
    "services.",
    'services.["x"]',
    'services["\\q"]',
    "services[0]routes",
    "list[+]",
  ])("rejects malformed path %j", (text) => expect(parseValidationIssuePath(text)).toBeUndefined());

  test.each([
    ["list[+]", [{ _tag: "Key", key: "list", bare: true }, { _tag: "Append" }]],
    [
      'a.0["1"][2][+]',
      [
        { _tag: "Key", key: "a", bare: true },
        { _tag: "Key", key: "0", bare: true },
        { _tag: "Key", key: "1", bare: false },
        { _tag: "Index", index: 2 },
        { _tag: "Append" },
      ],
    ],
    ['["+"]', [{ _tag: "Key", key: "+", bare: false }]],
    [
      "list.+",
      [
        { _tag: "Key", key: "list", bare: true },
        { _tag: "Key", key: "+", bare: true },
      ],
    ],
    [
      "schedule[name=report].every",
      [
        { _tag: "Key", key: "schedule", bare: true },
        { _tag: "Match", field: "name", value: "report" },
        { _tag: "Key", key: "every", bare: true },
      ],
    ],
    ["[hostname=api.lndo.site]", [{ _tag: "Match", field: "hostname", value: "api.lndo.site" }]],
    ["[name=a=b c]", [{ _tag: "Match", field: "name", value: "a=b c" }]],
    ["[x-id=[1]", [{ _tag: "Match", field: "x-id", value: "[1" }]],
    [String.raw`["a.b\"c"=v]`, [{ _tag: "Match", field: 'a.b"c', value: "v" }]],
    [String.raw`[name="x]\"y \u0041"]`, [{ _tag: "Match", field: "name", value: 'x]"y A' }]],
    ['[name=""]', [{ _tag: "Match", field: "name", value: "" }]],
    ['["name=x"]', [{ _tag: "Key", key: "name=x", bare: false }]],
    [
      "list[name=a][0][name=b]",
      [
        { _tag: "Key", key: "list", bare: true },
        { _tag: "Match", field: "name", value: "a" },
        { _tag: "Index", index: 0 },
        { _tag: "Match", field: "name", value: "b" },
      ],
    ],
  ] as const)("reads the written segments of selector %j", (text, segments) => {
    expect(parseConfigSelector(text)).toEqual(segments);
  });

  test.each([
    "list.[+]",
    "list[ + ]",
    "list[+1]",
    "list[+]x",
    "list.[name=a]",
    "list[name=]",
    "list[name= a]",
    "list[name=a ]",
    'list[name=a"b]',
    "list[=a]",
    "list[0name=a]",
    "list[na.me=a]",
    'list[name="a]',
    String.raw`list[name="\q"]`,
    "list[name=a]x",
  ])("rejects malformed selector %j", (text) => expect(parseConfigSelector(text)).toBeUndefined());

  test.each(["list[name=a]", "list[name=a].every", 'list["name"="a"]'])(
    "gives %j no diagnostic path until a document resolves it",
    (text) => expect(parseValidationIssuePath(text)).toBeUndefined(),
  );
});

const issuesFor = (schema: Schema.ConstraintDecoder<unknown, never>, input: unknown) => {
  const decoded = Schema.decodeUnknownResult(schema)(input, authoredDecode);
  if (Result.isSuccess(decoded)) throw new Error("Expected schema failure");
  return decoded.failure.issue;
};

describe("schema issue traversal", () => {
  test.each([
    ["primitive", Schema.Struct({ count: Schema.Number }), { count: false }],
    ["literal", Schema.Struct({ kind: Schema.Literal("web") }), { kind: false }],
    ["filter", Schema.Struct({ count: Schema.Number.check(Schema.isGreaterThan(0)) }), { count: -1 }],
  ] as const)("matches Effect byte-for-byte for a %s", (_name, schema, input) => {
    // Given
    const issue = issuesFor(schema, input);
    // When
    const leaves = schemaIssueLeaves(issue).map(({ path, message }) => ({ path, message }));
    // Then
    expect(JSON.stringify(leaves)).toBe(
      JSON.stringify(SchemaIssue.makeFormatterStandardSchemaV1()(issue).issues),
    );
  });

  test("preserves member-specific InvalidType messages in an unmarked union", () => {
    // Given
    const left = Schema.String.annotate({ message: "Left member" });
    const right = Schema.Number.annotate({ message: "Right member" });
    const union = Schema.Union([left, right]);
    const issue = new SchemaIssue.AnyOf(union.ast, [
      new SchemaIssue.InvalidType(left.ast),
      new SchemaIssue.InvalidType(right.ast),
    ]);
    // When
    const messages = validationIssuesFromSchemaIssue(issue);
    // Then
    expect(messages).toEqual([
      { path: [], message: "Left member", kind: "type" },
      { path: [], message: "Right member", kind: "type" },
    ]);
  });

  test.each([
    ["environment", { services: { api: { environment: 5 } } }],
    ["appMount", { services: { api: { appMount: 7 } } }],
    ["healthcheck", { services: { api: { healthcheck: 5 } } }],
    ["empty healthcheck", { services: { api: { healthcheck: "" } } }],
    ["refined user", { services: { api: { user: "" } } }],
    ["command", { tooling: { bar: { cmd: 5 } } }],
    ["arguments", { tooling: { bar: { arguments: true } } }],
    ["boolean", { services: { api: { allowOverride: "maybe" } } }],
    ["service", { services: { web: "nginx" } }],
    ["enum", { services: { api: { mounts: [{ type: "invalid", source: "data", target: "/data" }] } } }],
    ["task", { tooling: { foo: true } }],
  ])("reports the effective expectation for an unchanged %s defect", (_name, input) => {
    // Given
    const effective = issuesFor(LandofileShape, input);
    const fragment = issuesFor(LandofileAuthoringFragmentNative, input);
    // When
    const messages = validationIssuesFromSchemaIssue(fragment);
    // Then
    expect(messages).toEqual(validationIssuesFromSchemaIssue(effective));
    expect(messages).toHaveLength(1);
  });

  test.each([
    [LandofileAuthoringFragmentNative, { tooling: { foo: override(5) } }],
    [LandofileAuthoringFragment, { tooling: { foo: { _tag: "LandofileOverride", value: 5 } } }],
  ])("reports only the bad directive payload for %j", (schema, input) => {
    // Given
    const issue = issuesFor(schema, input);
    // When
    const messages = validationIssuesFromSchemaIssue(issue);
    // Then
    expect(messages).toEqual([
      {
        path: ["tooling", "foo"],
        message: "Expected false, a non-empty command string, or a tooling task object",
      },
    ]);
  });

  test("retains malformed wire-envelope diagnostics", () => {
    // Given
    const issue = issuesFor(LandofileAuthoringFragment, {
      tooling: { foo: { _tag: "LandofileOverride", extra: true } },
    });
    // When
    const messages = validationIssuesFromSchemaIssue(issue);
    // Then
    expect(messages).toEqual([
      { path: ["tooling", "foo", "extra"], message: "Expected no excess property", kind: "unexpected" },
      { path: ["tooling", "foo", "value"], message: "Missing key", kind: "missing" },
    ]);
  });

  test.each([
    [LandofileAuthoringFragmentNative, override("")],
    [LandofileAuthoringFragment, { _tag: "LandofileOverride", value: "" }],
  ])("keeps only a real refinement failure inside an override for %j", (schema, user) => {
    // Given
    const effective = issuesFor(LandofileShape, { services: { api: { user: "" } } });
    const fragment = issuesFor(schema, { services: { api: { user } } });
    // When
    const messages = validationIssuesFromSchemaIssue(fragment);
    // Then
    expect(messages).toEqual(validationIssuesFromSchemaIssue(effective));
    expect(messages).toHaveLength(1);
  });

  test("strips the wrapper value segment but retains a descendant value key and its suggestion", () => {
    // Given
    const source = Schema.Struct({
      setting: Schema.Struct({ value: Schema.Struct({ image: Schema.String }) }),
    });
    const schema = Schema.make<Schema.Codec<unknown>>(
      deriveAuthoringAst(source.ast, {
        partial: true,
        nativeDirectives: true,
        directives: true,
        rootExpression: false,
        slotFor: (kind) => authoringExpressionSlot(kind).ast,
      }),
    );
    const issue = issuesFor(schema, { setting: override({ value: { imgae: "nginx" } }) });
    // When
    const messages = validationIssuesFromSchemaIssue(issue);
    // Then
    expect(messages).toEqual([
      {
        path: ["setting", "value", "imgae"],
        kind: "unexpected",
        message: "Expected no excess property",
        suggestion: 'Did you mean "image"?',
      },
    ]);
  });

  test("preserves a source union's message when its authoring candidates are exhausted", () => {
    // Given
    const source = Schema.Union([Schema.Literal(false), Schema.Literal(1)]).annotate({
      message: "Use false or one",
    });
    const schema = Schema.make<Schema.Codec<unknown>>(
      deriveAuthoringAst(source.ast, {
        partial: true,
        slotFor: (kind) => authoringExpressionSlot(kind).ast,
      }),
    );
    // When
    const messages = validationIssuesFromSchemaIssue(issuesFor(schema, true));
    // Then
    expect(messages).toEqual([{ path: [], message: "Use false or one" }]);
  });

  test("preserves source metadata when partial keys clone a derived union without directives", () => {
    // Given
    const source = Schema.Struct({ enabled: Schema.Boolean });
    const schema = Schema.make<Schema.Codec<unknown>>(
      deriveAuthoringAst(source.ast, {
        partial: true,
        rootExpression: false,
        slotFor: (kind) => authoringExpressionSlot(kind).ast,
      }),
    );
    // When
    const messages = validationIssuesFromSchemaIssue(issuesFor(schema, { enabled: "maybe" }));
    // Then
    expect(messages).toEqual([{ path: ["enabled"], message: "Expected boolean", kind: "type" }]);
  });

  // Issue #3170: a site with several value kinds must not repeat one expression defect per kind.
  const expressionSites = {
    "an environment value": {
      path: ["environment", "NOTE"],
      at: (value: string) => ({ environment: { NOTE: value } }),
    },
    "a boolean field": { path: ["allowOverride"], at: (value: string) => ({ allowOverride: value }) },
  } as const;
  const checkScope = "Check the scope name. Common scopes are env, app, recipe, and services.";
  test.each(
    (
      [
        ["{{ env.FLAG +}}", 'Unexpected token "+" in expression.', undefined],
        ["${FLAG:=x}", 'Unsupported shell parameter operator ":=".', undefined],
        ['{{ default(env.FLAG, "a\\q") }}', "Invalid escape in expression string.", undefined],
        ["x {{ unknown.flag }}", 'Expression references unknown scope "unknown".', checkScope],
        [
          "{{ srvices.db.url }}",
          'Expression references unknown scope "srvices".',
          'Did you mean "services"?',
        ],
        ["{{ lowr(app.name) }}", 'Expression calls unknown helper "lowr".', 'Did you mean "lower"?'],
      ] as const
    ).flatMap(([source, message, suggestion]) =>
      (["an environment value", "a boolean field"] as const).flatMap((site) =>
        [true, false].map((withInput) => [source, site, withInput, message, suggestion] as const),
      ),
    ),
  )("reports %s once at %s (input given: %p)", (source, site, withInput, message, suggestion) => {
    // Given
    const input = { services: { api: expressionSites[site].at(source) } };
    const issue = issuesFor(LandofileAuthoringFragmentNative, input);
    // When
    const messages = validationIssuesFromSchemaIssue(issue, withInput ? { input } : undefined);
    // Then
    expect(messages.map(({ path, message, suggestion }) => ({ path, message, suggestion }))).toEqual([
      { path: ["services", "api", ...expressionSites[site].path], message, suggestion },
    ]);
  });

  const composite = [
    "This field does not take text, but this template builds text.",
    "Use one {{ }} with nothing around it.",
  ] as const;
  const planTimeFix = "Use a literal, or an expression that reads only recipe and env.";
  const convert = "Convert the result with a helper such as number(), boolean(), or join().";
  test.each([
    [
      "environment",
      '{{ split(env.FLAG, ",") }}',
      "The expression returns an array, which this field does not accept.",
      convert,
    ],
    [
      "environment",
      '{{ eq(app.name, "web") }}',
      'Plan-time scope "app" can only fill text fields, but the expression returns a boolean.',
      planTimeFix,
    ],
    ["mailFrom", "x {{ env.FLAG }}", ...composite],
    ["mailFrom", "{{ app.name }}", 'Plan-time scope "app" can only fill text fields.', planTimeFix],
    [
      "mailFrom",
      "{{ lower(env.FLAG) }}",
      "The expression returns a string, which this field does not accept.",
      convert,
    ],
    ["allowOverride", "x {{ env.FLAG }}", ...composite],
    ["allowOverride", "{{ app.name }}", 'Plan-time scope "app" can only fill text fields.', planTimeFix],
    [
      "allowOverride",
      "{{ lower(app.name) }}",
      'Plan-time scope "app" can only fill text fields.',
      planTimeFix,
    ],
    [
      "allowOverride",
      "{{ length(app.name) }}",
      'Plan-time scope "app" can only fill text fields.',
      planTimeFix,
    ],
    [
      "allowOverride",
      "{{ length(env.FLAG) }}",
      "The expression returns a number, which this field does not accept.",
      convert,
    ],
  ] as const)("reports a %s value kind mismatch once for %s", (field, value, message, suggestion) => {
    // Given: environment and mailFrom accept several value kinds; allowOverride accepts one.
    const service = field === "environment" ? { environment: { NOTE: value } } : { [field]: value };
    const input = { services: { api: service } };
    const issue = issuesFor(LandofileAuthoringFragmentNative, input);
    // When
    const messages = validationIssuesFromSchemaIssue(issue, { input });
    // Then
    expect(messages.map(({ path, message, suggestion }) => ({ path, message, suggestion }))).toEqual([
      { path: ["services", "api", field, ...(field === "environment" ? ["NOTE"] : [])], message, suggestion },
    ]);
  });

  // A planner text site renders a finite number as text.
  test.each([[{ environment: { NOTE: "{{ length(app.name) }}" } }], [{ webroot: "{{ length(app.name) }}" }]])(
    "accepts a plan-time number at a text field: %j",
    (service) => {
      // Given / When
      const result = Schema.decodeUnknownResult(LandofileAuthoringFragmentNative)(
        { services: { api: service } },
        authoredDecode,
      );
      // Then
      expect(Result.isSuccess(result)).toBe(true);
    },
  );
});
