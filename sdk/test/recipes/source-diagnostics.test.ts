import { expect, test } from "bun:test";
import { encodeLandofileSourceValue, reset } from "@lando/sdk/landofile";
import { compileRecipeSource } from "@lando/sdk/recipes";

const context = { sourceKind: "local", packageName: "example", assets: [] } as const;
const base = { id: "example", title: "Example", description: "Example", version: "1.0.0", config: {} };

const condition = (expression: string) =>
  compileRecipeSource(
    {
      ...base,
      options: {
        first: { type: { kind: "string" } },
        second: { type: { kind: "string" } },
        flag: { type: { kind: "boolean" } },
      },
      variants: [{ when: `{{ ${expression} }}`, config: {} }],
    },
    context,
  );

test.each([
  'and(recipe.flag, eq(recipe.first, "x"))',
  'or(recipe.flag, ne(recipe.first, "x"))',
  "not(recipe.first)",
  "default(fromJson(recipe.first), false)",
])("admits logical conditions and unknown results: %s", (expression) => {
  expect(condition(expression)._tag).toBe("Success");
});

test.each([
  ["and(recipe.first, recipe.flag)", "recipe.first"],
  ["or(recipe.flag, recipe.second)", "recipe.second"],
  ["default(recipe.first, false)", "recipe.first"],
  ["default(recipe.flag, recipe.second)", "recipe.second"],
  ["recipe.flag ? recipe.first : false", "recipe.first"],
  ["recipe.flag ? true : default(recipe.flag, recipe.second)", "recipe.second"],
])("names the non-boolean result in %s", (expression, operand) => {
  expect(condition(expression)).toMatchObject({
    _tag: "Failure",
    failure: {
      issues: [
        {
          path: ["variants", 0, "when"],
          reason: "condition-invalid",
          message: expect.stringContaining(operand),
        },
      ],
    },
  });
});

test("keeps the authored list index when materialization consumes an earlier reset", () => {
  const config = encodeLandofileSourceValue({ "x-values": [reset(), "{{ args.name }}"] });
  expect(compileRecipeSource({ ...base, config }, context)).toMatchObject({
    _tag: "Failure",
    failure: {
      issues: [
        {
          path: ["config", "x-values", 1],
          message: 'Expression scope "args" is not available at this field.',
          suggestion: "Scopes this field can read: app, router, recipe, env, services.",
        },
      ],
    },
  });
});

test.each([
  [
    { config: { services: { web: { webroot: false } } } },
    { path: ["config", "services", "web", "webroot"], message: "Expected string" },
  ],
  [
    { variants: [{ when: "{{ true }}", config: { services: { web: { webroot: false } } } }] },
    { path: ["variants", 0, "config", "services", "web", "webroot"], message: "Expected string" },
  ],
  [
    { variants: [{ when: "{{ recipe.missing }}", config: {} }] },
    { path: ["variants", 0, "when"], message: "Condition reads undeclared option 'missing'." },
  ],
  [
    { variants: [{ when: "{{ recipe.missing }} or more", config: {} }] },
    {
      path: ["variants", 0, "when"],
      message: "This field does not take text, but this template builds text.",
    },
  ],
  [
    { config: { "x-value": "{{ recipe.missing }}" } },
    { path: ["config", "x-value"], message: "Expression reads undeclared recipe option 'missing'." },
  ],
  [
    { config: { "x-value": "{{ args.name }}" } },
    { path: ["config", "x-value"], message: 'Expression scope "args" is not available at this field.' },
  ],
  [
    { config: { services: { web: { command: "echo ${HOME}" } } } },
    {
      path: ["config", "services", "web", "command"],
      message: "`${HOME}` is shell syntax Lando does not expand.",
      suggestion:
        "Write $${HOME} to pass it to the service's shell, or {{ env.HOME }} for your host's value.",
    },
  ],
  [
    { config: { "x-value": "{{ which('php') }}" } },
    { path: ["config", "x-value"], message: 'Expression helper "which" does not run at this field.' },
  ],
  [
    { config: { services: { web: { command: "run ${secret:TOKEN}" } } } },
    {
      path: ["config", "services", "web", "command"],
      message: "Secret references are not supported at services.web.command.",
    },
  ],
  [
    { variants: [{ when: "{{ optons.flavor }}", config: {} }] },
    { path: ["variants", 0, "when"], message: 'Expression references unknown scope "optons".' },
  ],
])("reports the authored path and diagnostic for a rejected declaration %#", (extra, issue) => {
  expect(compileRecipeSource({ ...base, ...extra }, context)).toMatchObject({
    _tag: "Failure",
    failure: { issues: [issue] },
  });
});

test.each([
  [{ files: [{ src: "readme.txt", dest: "readme.txt", when: "env.HOME" }] }, ["files", 0, "when"]],
  [{ messages: [{ text: "Done", when: "env.HOME" }] }, ["messages", 0, "when"]],
])("reports the field for a disallowed condition %#", (extra, path) => {
  const asset = { dest: "readme.txt", digest: `sha256:${"0".repeat(64)}` };
  expect(compileRecipeSource({ ...base, ...extra }, { ...context, assets: [asset] })).toMatchObject({
    _tag: "Failure",
    failure: {
      issues: [
        {
          path,
          message: 'Expression scope "env" is not available at this field.',
          suggestion: "Scopes this field can read: options.",
        },
      ],
    },
  });
});

const blankSecret = { type: { kind: "secret" }, disposition: { kind: "secret-store", field: " " } };

test("reports the authored secret declaration a disposition failure names", () => {
  expect(compileRecipeSource({ ...base, options: { token: blankSecret } }, context)).toMatchObject({
    _tag: "Failure",
    failure: {
      reason: "secret-invalid",
      issues: [
        {
          path: ["options", "token", "disposition", "field"],
          message: "Secret-store field must not be blank.",
        },
      ],
    },
  });
});

test.each([
  [
    { variants: [{ when: "{{ recipe.flavr }}", config: {} }] },
    ["variants", 0, "when"],
    "Condition reads undeclared option 'flavr'.",
  ],
  [
    { config: { "x-value": "{{ recipe.flavr }}" } },
    ["config", "x-value"],
    "Expression reads undeclared recipe option 'flavr'.",
  ],
])("suggests a close declared option at its authored reference %#", (extra, path, message) => {
  expect(
    compileRecipeSource(
      {
        ...base,
        options: { flavor: { type: { kind: "string" } }, faraway: { type: { kind: "boolean" } } },
        ...extra,
      },
      context,
    ),
  ).toMatchObject({
    _tag: "Failure",
    failure: { issues: [{ path, message, suggestion: 'Did you mean "flavor"?' }] },
  });
});

const issueCoordinates = (input: unknown) => {
  const result = compileRecipeSource(input, context);
  if (result._tag !== "Failure") throw new Error("Expected a compile failure");
  return {
    reason: result.failure.reason,
    message: result.failure.message,
    issues: result.failure.issues.map(({ path, reason }) => ({ path, reason })),
  };
};

test("reports every independent mistake in one compile, each with its reason, in authored order", () => {
  // Given mistakes in options, the base config, a variant, a file, and a message, authored out of check order
  const source = {
    ...base,
    messages: [{ text: "Done", when: "options.nope" }],
    files: [{ src: "a.txt", dest: "a.txt", when: "env.HOME" }],
    variants: [{ when: "{{ recipe.missing }}", config: { "x-a": "{{ args.name }}" } }],
    config: { services: { web: { webroot: false } } },
    options: {
      flavor: { type: { kind: "string" }, default: 5 },
      size: { type: { kind: "number", min: 5, max: 1 } },
    },
  };
  // When / Then
  expect(issueCoordinates(source)).toEqual({
    reason: "multiple",
    message: "Recipe source is invalid (8 issues).",
    issues: [
      { path: ["options", "flavor", "default"], reason: "option-default" },
      { path: ["options", "size", "type"], reason: "option-descriptor" },
      { path: ["config", "services", "web", "webroot"], reason: "config-invalid" },
      { path: ["variants", 0, "config", "x-a"], reason: "config-invalid" },
      { path: ["variants", 0, "when"], reason: "condition-invalid" },
      { path: ["files", 0, "dest"], reason: "asset-invalid" },
      { path: ["files", 0, "when"], reason: "condition-invalid" },
      { path: ["messages", 0, "when"], reason: "condition-invalid" },
    ],
  });
});

test("keeps the shared reason when every issue has the same reason", () => {
  expect(
    issueCoordinates({
      ...base,
      config: { services: { web: { webroot: false } } },
      variants: [{ when: "{{ true }}", config: { "x-a": "{{ args.name }}" } }],
    }),
  ).toEqual({
    reason: "config-invalid",
    message: "Recipe source is invalid (2 issues).",
    issues: [
      { path: ["config", "services", "web", "webroot"], reason: "config-invalid" },
      { path: ["variants", 0, "config", "x-a"], reason: "config-invalid" },
    ],
  });
});

test.each([
  [
    "a source decode failure stops every compile check",
    { id: "example", description: "Example", config: { services: { web: { webroot: false } } } },
    [
      { path: ["title"], reason: "source-invalid" },
      { path: ["version"], reason: "source-invalid" },
    ],
  ],
  [
    "a layer schema failure skips that layer's expression checks",
    { ...base, config: { services: { web: { webroot: false, command: "echo ${HOME}" } } } },
    [{ path: ["config", "services", "web", "webroot"], reason: "config-invalid" }],
  ],
  [
    "an invalid descriptor skips the option's default check",
    { ...base, options: { size: { type: { kind: "number", min: 5, max: 1 }, default: "big" } } },
    [{ path: ["options", "size", "type"], reason: "option-descriptor" }],
  ],
  [
    "an option failure skips the secret checks that need compiled prompts",
    {
      ...base,
      options: {
        flavor: { type: { kind: "string" }, default: 5 },
        token: blankSecret,
      },
    },
    [{ path: ["options", "flavor", "default"], reason: "option-default" }],
  ],
] as const)("%s", (_case, source, issues) => {
  expect(issueCoordinates(source).issues).toEqual([...issues]);
});

test("reports a layer mistake beyond the eighth condition", () => {
  // Given nine conditional layers, one of them invalid
  const variants = Array.from({ length: 9 }, () => ({ when: "{{ recipe.enabled }}", config: {} }));
  const source = {
    ...base,
    options: { enabled: { type: { kind: "boolean" } } },
    variants: [...variants.slice(0, 8), { when: "{{ recipe.enabld }}", config: {} }],
  };
  // When / Then
  expect(issueCoordinates(source).issues).toEqual([
    { path: ["variants", 8, "when"], reason: "condition-invalid" },
  ]);
});

test("reports every independent secret declaration failure at its authored path", () => {
  // Given two secrets whose store fields are blank
  const source = { ...base, options: { a: blankSecret, b: blankSecret } };
  // When
  const result = compileRecipeSource(source, context);
  // Then
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      reason: "secret-invalid",
      issues: [
        {
          path: ["options", "a", "disposition", "field"],
          message: "Secret-store field must not be blank.",
        },
        {
          path: ["options", "b", "disposition", "field"],
          message: "Secret-store field must not be blank.",
        },
      ],
    },
  });
});

test("keeps a schema producer's reason on its issue while the error reason follows the compile check", () => {
  // Given an empty environment name, which the shared schema projection gives its own reason, beside a type error
  const source = { ...base, config: { services: { web: { environment: { "": "x" }, webroot: false } } } };
  // When / Then both failed the config check, so the error keeps that one reason
  expect(issueCoordinates(source)).toEqual({
    reason: "config-invalid",
    message: "Recipe source is invalid (2 issues).",
    issues: [
      { path: ["config", "services", "web", "environment", ""], reason: "environment.empty-name" },
      { path: ["config", "services", "web", "webroot"], reason: "config-invalid" },
    ],
  });
});
