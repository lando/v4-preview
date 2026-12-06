import { expect, test } from "bun:test";
import { encodeLandofileSourceValue, reset } from "@lando/sdk/landofile";
import { compileRecipeSource } from "@lando/sdk/recipes";

const context = { sourceKind: "local", packageName: "example", assets: [] } as const;
const base = { id: "example", title: "Example", description: "Example", version: "1.0.0", config: {} };

test("keeps the authored list index when materialization consumes an earlier reset", () => {
  const config = encodeLandofileSourceValue({ "x-values": [reset(), "{{ args.name }}"] });
  expect(compileRecipeSource({ ...base, config }, context)).toMatchObject({
    _tag: "Failure",
    failure: {
      issues: [
        {
          path: ["config", "x-values", 1],
          message: 'Expression scope "args" is not available at this field.',
          suggestion: "Scopes this field can read: app, proxy, recipe, env, services.",
        },
      ],
    },
  });
});

test.each([
  [
    { config: { services: { web: { webroot: false } } } },
    ["config", "services", "web", "webroot"],
    "Expected string",
  ],
  [
    { variants: [{ when: "true", config: { services: { web: { webroot: false } } } }] },
    ["variants", 0, "config", "services", "web", "webroot"],
    "Expected string",
  ],
  [
    { variants: [{ when: "options.missing", config: {} }] },
    ["variants", 0, "when"],
    "Condition reads undeclared option 'missing'.",
  ],
  [
    { variants: [{ when: "{{ options.missing }} or more", config: {} }] },
    ["variants", 0, "when"],
    "This field does not take text, but this template builds text.",
  ],
  [
    { config: { "x-value": "{{ recipe.missing }}" } },
    ["config", "x-value"],
    "Expression reads undeclared recipe option 'missing'.",
  ],
  [
    { config: { "x-value": "{{ args.name }}" } },
    ["config", "x-value"],
    'Expression scope "args" is not available at this field.',
  ],
  [
    { config: { services: { web: { command: "echo ${HOME}" } } } },
    ["config", "services", "web", "command"],
    "`${HOME}` is shell syntax Lando does not expand.",
  ],
  [
    { config: { "x-value": "{{ which('php') }}" } },
    ["config", "x-value"],
    'Expression helper "which" does not run at this field.',
  ],
  [
    { config: { services: { web: { command: "run ${secret:TOKEN}" } } } },
    ["config", "services", "web", "command"],
    "Secret references are not available at this field.",
  ],
  [
    { variants: [{ when: "optons.flavor", config: {} }] },
    ["variants", 0, "when"],
    'Expression references unknown scope "optons".',
  ],
])("reports the authored path and message for a rejected declaration %#", (extra, path, message) => {
  expect(compileRecipeSource({ ...base, ...extra }, context)).toMatchObject({
    _tag: "Failure",
    failure: { issues: [{ path, message }] },
  });
});

test.each([
  [{ files: [{ src: "readme.txt", dest: "readme.txt", when: "env.HOME" }] }, ["files", 0, "when"]],
  [{ postInit: [{ type: "message", text: "Done", when: "env.HOME" }] }, ["postInit", 0, "when"]],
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

const login = { type: "command", cmd: "login", stdin: { prompt: "token" } };
const stdinSecret = { type: { kind: "secret" }, disposition: { kind: "init-only", sink: { kind: "stdin" } } };

test.each([
  [
    { options: { token: stdinSecret } },
    ["options", "token", "disposition"],
    "Secret disposition does not resolve to a matching sink.",
  ],
  [
    { options: { token: stdinSecret }, postInit: [login, login] },
    ["options", "token", "disposition"],
    "Secret disposition matches more than one action sink.",
  ],
  [
    {
      options: { token: { type: { kind: "secret" }, disposition: { kind: "secret-store", field: "db" } } },
      postInit: [login],
    },
    ["options", "token", "disposition"],
    "Secret option has conflicting dispositions or action bindings.",
  ],
  [
    {
      options: { token: { type: { kind: "string" } } },
      postInit: [{ type: "command", cmd: "login", secretEnv: { TOKEN: "token" } }],
    },
    ["postInit", 0, "secretEnv", "TOKEN"],
    "Secret action binding must name a declared secret option.",
  ],
])("reports the authored secret declaration a disposition failure names %#", (extra, path, message) => {
  expect(compileRecipeSource({ ...base, ...extra }, context)).toMatchObject({
    _tag: "Failure",
    failure: { reason: "secret-invalid", issues: [{ path, message }] },
  });
});

test.each([
  [
    { variants: [{ when: "options.flavr", config: {} }] },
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
  // Given mistakes in options, the base config, a variant, a file, and an action, authored out of check order
  const source = {
    ...base,
    postInit: [{ type: "message", text: "Done", when: "options.nope" }],
    files: [{ src: "a.txt", dest: "a.txt", when: "env.HOME" }],
    variants: [{ when: "options.missing", config: { "x-a": "{{ args.name }}" } }],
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
      { path: ["postInit", 0, "when"], reason: "condition-invalid" },
    ],
  });
});

test("keeps the shared reason when every issue has the same reason", () => {
  expect(
    issueCoordinates({
      ...base,
      config: { services: { web: { webroot: false } } },
      variants: [{ when: "true", config: { "x-a": "{{ args.name }}" } }],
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
        token: { type: { kind: "secret" }, disposition: { kind: "init-only", sink: { kind: "stdin" } } },
      },
    },
    [{ path: ["options", "flavor", "default"], reason: "option-default" }],
  ],
] as const)("%s", (_case, source, issues) => {
  expect(issueCoordinates(source).issues).toEqual([...issues]);
});

test("reports an exceeded variant budget alongside a layer mistake without expanding branches", () => {
  // Given nine conditional layers, one of them invalid
  const variants = Array.from({ length: 9 }, () => ({ when: "options.enabled", config: {} }));
  const source = {
    ...base,
    options: { enabled: { type: { kind: "boolean" } } },
    variants: [...variants.slice(0, 8), { when: "options.enabld", config: {} }],
  };
  // When / Then
  expect(issueCoordinates(source)).toEqual({
    reason: "multiple",
    message: "Recipe source is invalid (2 issues).",
    issues: [
      { path: ["variants"], reason: "variant-budget" },
      { path: ["variants", 8, "when"], reason: "condition-invalid" },
    ],
  });
});

test("reports every independent secret declaration failure at its authored path", () => {
  // Given one secret without a sink, one bound twice, and an action binding an undeclared secret
  const bindB = { type: "command", cmd: "login", stdin: { prompt: "b" } };
  const source = {
    ...base,
    options: { a: stdinSecret, b: stdinSecret },
    postInit: [bindB, bindB, { type: "command", cmd: "deploy", secretEnv: { KEY: "c" } }],
  };
  // When
  const result = compileRecipeSource(source, context);
  // Then
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      reason: "secret-invalid",
      issues: [
        {
          path: ["options", "a", "disposition"],
          message: "Secret disposition does not resolve to a matching sink.",
        },
        {
          path: ["options", "b", "disposition"],
          message: "Secret disposition matches more than one action sink.",
        },
        {
          path: ["postInit", 2, "secretEnv", "KEY"],
          message: "Secret action binding must name a declared secret option.",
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
