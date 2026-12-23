import { expect, test } from "bun:test";
import { type ExpressionNode, evaluateTemplateEither } from "@lando/sdk/expressions";
import { encodeLandofileSourceValue, reset } from "@lando/sdk/landofile";
import { compileRecipeSource, renderCompiledRecipeSnapshot } from "@lando/sdk/recipes";
import { AbsolutePath, RecipeSource } from "@lando/sdk/schema";
import { Result, Schema } from "effect";

const context = { sourceKind: "local", packageName: "example", assets: [] } as const;
const base = { id: "example", title: "Example", description: "Example", version: "1.0.0" };
const renderContext = { appRoot: AbsolutePath.make("/app"), env: { HOME: "/host-home" } };

test("carries the recipe's authored service port expressions to planning", () => {
  const command = ["redis-server", "--port", "{{ service.port }}"];
  const environment = { PORT: "{{ service.port }}" };
  const config = { services: { cache: { type: "redis", command, environment } } };
  const manifest = Result.getOrThrow(compileRecipeSource({ ...base, config }, context));
  const compiled = Result.getOrThrow(renderCompiledRecipeSnapshot(manifest.snapshot, {}, renderContext));
  expect(compiled.document).toEqual(config);
  expect(compiled.pendingSites.map((site) => site.path)).toEqual([
    ["services", "cache", "command", 2],
    ["services", "cache", "environment", "PORT"],
  ]);
});

test("carries invocation reads in a recipe tool's command to the generated Landofile", () => {
  // Given
  const cmd = ["wp", "search-replace", "{{ args.from }}", "{{ services.web.url }}"];
  const config = {
    services: { web: { type: "nginx" } },
    tooling: { replace: { service: "web", args: { from: { required: true } }, cmd } },
  };
  // When
  const manifest = Result.getOrThrow(compileRecipeSource({ ...base, config }, context));
  const compiled = Result.getOrThrow(renderCompiledRecipeSnapshot(manifest.snapshot, {}, renderContext));
  // Then
  expect(compiled.document).toEqual(config);
  expect(compiled.pendingSites.map((site) => site.path)).toEqual([
    ["tooling", "replace", "cmd", 2],
    ["tooling", "replace", "cmd", 3],
  ]);
});

test("rejects an invocation read outside an executable tooling or event position", () => {
  // Given
  const config = { tooling: { replace: { cmd: "echo", description: "{{ args.from }}" } } };
  // When
  const result = compileRecipeSource({ ...base, config }, context);
  // Then
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "RecipeSourceCompileError",
      reason: "config-invalid",
      issues: [{ path: ["config", "tooling", "replace", "description"] }],
    },
  });
});

test.each([
  [{ port: "{{ service.port }}" }, ["port"]],
  [{ command: ["redis-server", "--port", "{{ service.name }}"] }, ["command", 2]],
] as const)("rejects a recipe self expression at %j (%j)", (service, path) => {
  const config = { services: { cache: { type: "redis", ...service } } };
  expect(compileRecipeSource({ ...base, config }, context)).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "RecipeSourceCompileError",
      reason: "config-invalid",
      issues: [{ path: ["config", "services", "cache", ...path] }],
    },
  });
});

test.each(["${HOME}", "${HOME:-fallback}", "${HOME-fallback}", "${HOME:?required}", "${HOME:+alt}"])(
  "rejects active shell syntax %s before emitting an unrenderable snapshot",
  (parameter) => {
    // Given
    const config = { services: { app: { type: "nginx", command: `echo ${parameter}` } } };
    // When
    const result = compileRecipeSource({ ...base, config }, context);
    // Then
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "RecipeSourceCompileError",
        reason: "config-invalid",
        issues: [{ path: ["config", "services", "app", "command"] }],
      },
    });
  },
);

test("rejects active shell syntax even in an unselected binding-site variant", () => {
  // Given
  const source = {
    ...base,
    config: {},
    variants: [
      {
        when: "{{ false }}",
        config: { services: { app: { type: "nginx", environment: { HOME: "${HOME}" } } } },
      },
    ],
  };
  // When
  const result = compileRecipeSource(source, context);
  // Then
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "RecipeSourceCompileError",
      reason: "config-invalid",
      issues: [{ path: ["variants", 0, "config", "services", "app", "environment", "HOME"] }],
    },
  });
});

test.each([
  ["echo $HOME", "echo $HOME"],
  ["echo $${HOME}", "echo ${HOME}"],
  ["echo $${HOME:-fallback}", "echo ${HOME:-fallback}"],
  ["echo $${secret:DB}", "echo ${secret:DB}"],
  ["echo {{{{ app.name }}", "echo {{ app.name }}"],
])("compiles and renders authored inert text %s without creating a binding", (command, expected) => {
  // Given
  const source = { ...base, config: { services: { app: { type: "nginx", command } } } };
  // When
  const manifest = Result.getOrThrow(compileRecipeSource(source, context));
  const compiled = Result.getOrThrow(renderCompiledRecipeSnapshot(manifest.snapshot, {}, renderContext));
  // Then
  expect(compiled.document).toEqual({ services: { app: { type: "nginx", command: expected } } });
  expect(compiled.pendingSites).toEqual([]);
});

test("keeps escaped shell and secret text inert beside an authored interpolation", () => {
  // Given
  const command = "echo $HOME $${HOME} $${secret:DB} {{ app.name }}";
  const source = { ...base, config: { services: { app: { type: "nginx", command } } } };
  // When
  const manifest = Result.getOrThrow(compileRecipeSource(source, context));
  const compiled = Result.getOrThrow(renderCompiledRecipeSnapshot(manifest.snapshot, {}, renderContext));
  const values = compiled.pendingSites.map((site) =>
    Result.getOrThrow(
      evaluateTemplateEither(site.template, { app: { name: "example" }, env: renderContext.env }),
    ),
  );
  // Then
  expect(compiled.pendingSites.map((site) => site.path)).toEqual([["services", "app", "command"]]);
  expect(values).toEqual(["echo $HOME ${HOME} ${secret:DB} example"]);
});

const authored = (value: unknown): ExpressionNode => {
  if (typeof value === "string")
    return { kind: "Literal", value: `lando:authoring:base64:${Buffer.from(value).toString("base64")}` };
  if (Array.isArray(value)) return { kind: "ArrayLiteral", elements: value.map(authored) };
  if (value !== null && typeof value === "object")
    return {
      kind: "ObjectLiteral",
      entries: Object.entries(value).map(([key, child]) => ({ key, value: authored(child) })),
    };
  return { kind: "Literal", value: typeof value === "number" || typeof value === "boolean" ? value : null };
};

test.each([
  {
    site: "an event step env value",
    config: { events: { "post-start": [{ cmd: "seed", env: { TOKEN: "${secret:DB}" } }] } },
  },
  {
    site: "a tooling var env value",
    config: {
      tooling: { deploy: { cmd: "deploy", vars: { token: { sh: "echo", env: { TOKEN: "${secret:DB}" } } } } },
    },
  },
  { site: "a toolingDefaults env value", config: { toolingDefaults: { env: { TOKEN: "${secret:DB}" } } } },
  {
    site: "a service environment value",
    config: { services: { web: { environment: { TOKEN: "${secret:DB}" } } } },
  },
  {
    site: "a service command",
    config: { services: { web: { command: "run ${secret:DB}" } } },
    refusedAt: ["services", "web", "command"],
  },
  {
    site: "a tooling description",
    config: { tooling: { deploy: { cmd: "deploy", description: "{{ args.from }}" } } },
    refusedAt: ["tooling", "deploy", "description"],
  },
  {
    site: "a disabled tooling include's payload, which loading never reads",
    config: { toolingIncludes: { off: { when: false, file: "{{ services.web.hostname }}" } } },
  },
  {
    site: "an enabled tooling include's payload",
    config: { toolingIncludes: { on: { when: true, file: "{{ services.web.hostname }}" } } },
    refusedAt: ["toolingIncludes", "on", "file"],
  },
  {
    site: "a load() in an include whose when compilation cannot decide",
    config: { includes: [{ when: "{{ true }}", source: "{{ load('fixture.txt') }}" }] },
    refusedAt: ["includes", 0, "source"],
  },
  {
    site: "an undeclared option in a disabled include's payload",
    config: { toolingIncludes: { off: { when: false, file: "{{ recipe.missing }}.yml" } } },
    refusedAt: ["toolingIncludes", "off", "file"],
  },
  {
    site: "malformed text in a disabled include's payload",
    config: { toolingIncludes: { off: { when: false, file: "{{" } } },
    refusedAt: ["toolingIncludes", "off", "file"],
  },
  {
    site: "a shell parameter in a disabled include's payload",
    config: { toolingIncludes: { off: { when: false, file: "${HOME:-fallback}.yml" } } },
    refusedAt: ["toolingIncludes", "off", "file"],
  },
  {
    site: "an unconditional include's payload",
    config: { includes: [{ source: "{{ services.web.hostname }}" }] },
    refusedAt: ["includes", 0, "source"],
  },
] as const)("compilation and snapshot rendering agree on $site", (row) => {
  // Given the same authored config compiled from source and rendered from a snapshot
  const compiled = compileRecipeSource({ ...base, config: row.config }, context);
  const rendered = renderCompiledRecipeSnapshot(
    {
      identity: {
        sourceKind: "local",
        packageName: "example",
        recipeId: "example",
        manifestVersion: "1.0.0",
        contentDigest: `sha256:${"a".repeat(64)}`,
      },
      defaults: {},
      optionTypes: {},
      assets: [],
      template: { expression: authored(row.config) },
    },
    {},
    renderContext,
  );
  // Then both admit, or both refuse the same site for the same cause
  if (!("refusedAt" in row)) {
    expect([Result.isSuccess(compiled), Result.isSuccess(rendered)]).toEqual([true, true]);
    return;
  }
  if (Result.isSuccess(compiled) || Result.isSuccess(rendered)) throw new Error("Expected both to refuse");
  expect(compiled.failure.issues.map(({ path }) => path)).toEqual([["config", ...row.refusedAt]]);
  expect(rendered.failure.message).toBe(compiled.failure.issues[0].message);
  expect<string | undefined>(rendered.failure.remediation).toBe(compiled.failure.issues[0].suggestion);
});

test.each([
  { read: "a disabled", entry: { when: false }, value: "{{ service.port }}.yml" },
  { read: "a disabled", entry: { when: false }, value: "{{ service.url }}.yml" },
  {
    read: "an enabled",
    entry: { when: true },
    value: "{{ service.port }}.yml",
    message:
      "service.port is available only in a service's command, entrypoint, extraArgs, map-form environment, or container healthcheck or readiness command.",
  },
  {
    read: "an unconditional",
    entry: {},
    value: "{{ service.url }}.yml",
    message: "service.url is not supported at toolingIncludes.on.file.",
  },
] as const)("compilation and snapshot rendering agree on $value in $read include's payload", (row) => {
  // Given a self service read in a tooling include payload
  const config = { toolingIncludes: { on: { ...row.entry, file: row.value } } };
  // When
  const compiled = compileRecipeSource({ ...base, config }, context);
  const rendered = renderCompiledRecipeSnapshot(
    {
      identity: {
        sourceKind: "local",
        packageName: "example",
        recipeId: "example",
        manifestVersion: "1.0.0",
        contentDigest: `sha256:${"a".repeat(64)}`,
      },
      defaults: {},
      optionTypes: {},
      assets: [],
      template: { expression: authored(config) },
    },
    {},
    renderContext,
  );
  // Then a payload loading never reads is accepted; one it reads gets the loader's refusal
  if (!("message" in row)) {
    expect([Result.isSuccess(compiled), Result.isSuccess(rendered)]).toEqual([true, true]);
    return;
  }
  expect(compiled).toMatchObject({
    _tag: "Failure",
    failure: { issues: [{ path: ["config", "toolingIncludes", "on", "file"], message: row.message }] },
  });
  expect(rendered).toMatchObject({ _tag: "Failure", failure: { message: row.message } });
});

test.each([
  {
    value: "{{ services.web.hostname }}.yml",
    message: "services.web.hostname is not supported at toolingIncludes.maybe.file.",
  },
  {
    value: "{{ service.url }}.yml",
    message: "service.url is not supported at toolingIncludes.maybe.file.",
  },
  {
    value: "{{ service.port }}.yml",
    message:
      "service.port is available only in a service's command, entrypoint, extraArgs, map-form environment, or container healthcheck or readiness command.",
  },
])("refuses $value in an include whose when is an expression, as loading would once it is true", (row) => {
  // Given an include enabled by an option only init knows
  const config = { toolingIncludes: { maybe: { when: "{{ recipe.on }}", file: row.value } } };
  // When
  const compiled = compileRecipeSource(
    { ...base, options: { on: { type: { kind: "boolean" }, default: false } }, config },
    context,
  );
  const rendered = renderCompiledRecipeSnapshot(
    {
      identity: {
        sourceKind: "local",
        packageName: "example",
        recipeId: "example",
        manifestVersion: "1.0.0",
        contentDigest: `sha256:${"a".repeat(64)}`,
      },
      defaults: { on: false },
      optionTypes: { on: { kind: "boolean" } },
      assets: [],
      template: { expression: authored(config) },
    },
    {},
    renderContext,
  );
  // Then both refuse with the loader's wording
  expect(compiled).toMatchObject({
    _tag: "Failure",
    failure: { issues: [{ path: ["config", "toolingIncludes", "maybe", "file"], message: row.message }] },
  });
  expect(rendered).toMatchObject({ _tag: "Failure", failure: { message: row.message } });
});

const route = "{{ services.web.hostname }}.yml";

test.each([
  {
    site: "a child include payload under an inherited when: false",
    base: { toolingIncludes: { off: { when: false, file: "./unused.yml" } } },
    variant: { toolingIncludes: { off: { file: route } } },
    composed: { toolingIncludes: { off: { when: false, file: route } } },
  },
  {
    site: "a child include payload under an inherited when: true",
    base: { toolingIncludes: { on: { when: true, file: "./used.yml" } } },
    variant: { toolingIncludes: { on: { file: route } } },
    composed: { toolingIncludes: { on: { when: true, file: route } } },
    refusedAt: ["configLayers", 1, "config", "toolingIncludes", "on", "file"],
  },
  {
    site: "a child include that resets the inherited when",
    base: { toolingIncludes: { off: { when: false, file: "./unused.yml" } } },
    variant: encodeLandofileSourceValue({ toolingIncludes: { off: { when: reset(), file: route } } }),
    composed: { toolingIncludes: { off: { file: route } } },
    refusedAt: ["configLayers", 1, "config", "toolingIncludes", "off", "file"],
  },
] as const)("compilation and snapshot rendering agree on $site", (row) => {
  // Given a child composed over the base config, and a snapshot of that composition
  const compiled = compileRecipeSource(
    { ...base, config: row.base },
    {
      ...context,
      configLayers: [
        { config: row.base },
        { config: Schema.decodeUnknownSync(RecipeSource)({ ...base, config: row.variant }).config },
      ],
    },
  );
  const rendered = renderCompiledRecipeSnapshot(
    {
      identity: {
        sourceKind: "local",
        packageName: "example",
        recipeId: "example",
        manifestVersion: "1.0.0",
        contentDigest: `sha256:${"a".repeat(64)}`,
      },
      defaults: {},
      optionTypes: {},
      assets: [],
      template: { expression: authored(row.composed) },
    },
    {},
    renderContext,
  );
  // Then whether the payload is read follows the composed when, in both
  if (!("refusedAt" in row)) {
    expect([Result.isSuccess(compiled), Result.isSuccess(rendered)]).toEqual([true, true]);
    return;
  }
  if (Result.isSuccess(compiled) || Result.isSuccess(rendered)) throw new Error("Expected both to refuse");
  expect(compiled.failure.issues.map(({ path }) => path)).toEqual([row.refusedAt]);
  expect(rendered.failure.message).toBe(compiled.failure.issues[0].message);
});

test("keeps a disabled include's payload expression as authored intent", () => {
  // Given
  const config = { toolingIncludes: { off: { when: false, file: "{{ services.web.hostname }}.yml" } } };
  // When
  const manifest = Result.getOrThrow(compileRecipeSource({ ...base, config }, context));
  const compiled = Result.getOrThrow(renderCompiledRecipeSnapshot(manifest.snapshot, {}, renderContext));
  // Then
  expect(compiled.document).toEqual(config);
  expect(compiled.pendingSites.map((site) => site.path)).toEqual([["toolingIncludes", "off", "file"]]);
});

test.each([
  {
    row: "a derived service's command",
    config: {
      services: { web: { type: "nginx" }, worker: { from: "web", command: "run ${secret:TOKEN}" } },
    },
    advice: "Set environment.TOKEN on the parent service named by from to the ${secret:...} reference.",
  },
  {
    row: "a host readiness probe",
    config: {
      services: { web: { type: "nginx", readiness: { target: "host", command: "check ${secret:TOKEN}" } } },
    },
    advice: "A host readiness probe runs on the host and receives no Lando secret binding.",
  },
] as const)("advises a refused secret in $row from the authored recipe config", ({ config, advice }) => {
  // When the source compiles and a snapshot of the same config renders
  const compiled = compileRecipeSource({ ...base, config }, context);
  const rendered = renderCompiledRecipeSnapshot(
    {
      identity: {
        sourceKind: "local",
        packageName: "example",
        recipeId: "example",
        manifestVersion: "1.0.0",
        contentDigest: `sha256:${"a".repeat(64)}`,
      },
      defaults: {},
      optionTypes: {},
      assets: [],
      template: { expression: authored(config) },
    },
    {},
    renderContext,
  );
  // Then both name the field the generated Landofile accepts
  expect(compiled).toMatchObject({
    _tag: "Failure",
    failure: { issues: [{ suggestion: expect.stringContaining(advice) }] },
  });
  expect(rendered).toMatchObject({
    _tag: "Failure",
    failure: { remediation: expect.stringContaining(advice) },
  });
});

test("makes service command advice conditional when the layer cannot tell whether the service is derived", () => {
  // Given a variant that sets a command on a service whose from lives in the base config
  const source = {
    ...base,
    config: { services: { web: { type: "nginx" }, worker: { from: "web", command: "run" } } },
    variants: [{ when: "{{ true }}", config: { services: { worker: { command: "run ${secret:TOKEN}" } } } }],
  };
  // When
  const result = compileRecipeSource(source, context);
  // Then
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      issues: [
        {
          suggestion: expect.stringContaining(
            "If services.worker sets from, set environment.TOKEN on the parent service it names instead.",
          ),
        },
      ],
    },
  });
});

test.each([
  [
    { deploy: { cmd: "echo ok # ${secret:A}" } },
    ["tooling", "deploy", "cmd"],
    "Set tooling.deploy.env.A to the ${secret:...} reference and write $A in the command.",
  ],
  [
    { deploy: { cmd: "echo", vars: { T: { sh: "echo ok # ${secret:A}" } } } },
    ["tooling", "deploy", "vars", "T", "sh"],
    "Set tooling.deploy.vars.T.env.A to the ${secret:...} reference and write $A in the var command.",
  ],
  [
    { deploy: { cmds: [{ cmd: "echo ok # ${secret:A}" }] } },
    ["tooling", "deploy", "cmds", 0, "cmd"],
    "Set tooling.deploy.cmds[0].env.A to the ${secret:...} reference and write $A in the command. The shell reads it when the step runs.",
  ],
] as const)("names the binding that reaches a refused lowered command at %j", (tooling, path, binding) => {
  // When
  const result = compileRecipeSource({ ...base, config: { tooling } }, context);
  // Then
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { issues: [{ path: ["config", ...path], suggestion: expect.stringContaining(binding) }] },
  });
});

test("names the event step env for a refused event command", () => {
  // When
  const result = compileRecipeSource(
    { ...base, config: { events: { "post-start": ["echo ok # ${secret:A}"] } } },
    context,
  );
  // Then
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      issues: [
        {
          suggestion:
            "Use the object form: set events.post-start[0].cmd to this command with $A in place of the reference, and events.post-start[0].env.A to the ${secret:...} reference. The shell reads it when the step runs.",
        },
      ],
    },
  });
});

test("keeps a list entry's literal key and renders only its value part as an expression site", () => {
  // Given
  const environment = ["TOKEN=${secret:A}", "NAME=prefix-{{ app.name }}", "PLAIN=$${HOME}"];
  const config = { services: { app: { type: "nginx", environment } } };
  // When
  const manifest = Result.getOrThrow(compileRecipeSource({ ...base, config }, context));
  const compiled = Result.getOrThrow(renderCompiledRecipeSnapshot(manifest.snapshot, {}, renderContext));
  // Then
  expect(compiled.document).toEqual({
    services: { app: { type: "nginx", environment: [...environment.slice(0, 2), "PLAIN=${HOME}"] } },
  });
  expect(compiled.pendingSites.map((site) => site.path)).toEqual([
    ["services", "app", "environment", 0],
    ["services", "app", "environment", 1],
  ]);
});
