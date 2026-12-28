import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LandofileValidationError, NotImplementedError } from "@lando/sdk/errors";
import type { ExpressionNode } from "@lando/sdk/expressions";
import { override, reset } from "@lando/sdk/landofile";
import { compileRecipeSource, renderCompiledRecipeSnapshot } from "@lando/sdk/recipes";
import { AbsolutePath } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { resolveLandofileLoadExpressions } from "../src/load-expression.ts";
import { DEFAULT_LANDOFILE_LOAD_POLICY } from "../src/load-expression-file.ts";
import {
  loadTestLandofileFile as loadLandofileFile,
  loadTestLandofileLayers as loadLandofileLayers,
  makeTestLandofilePorts,
  makeTestLandofileStateStore,
} from "./support.ts";

const source = {
  appRoot: "/tmp/authoring-policy",
  sourceRoot: "/tmp/authoring-policy",
  sourcePath: "/tmp/authoring-policy/.lando.base.yml",
  layer: "base" as const,
};
const resolve = (value: unknown) =>
  resolveLandofileLoadExpressions({ value, source, policy: DEFAULT_LANDOFILE_LOAD_POLICY });

test.each([
  [{ services: { web: { command: ["echo", "${HOME}"] } } }, ["services", "web", "command", 1]],
  [{ services: { web: { command: override(["${HOME}"]) } } }, ["services", "web", "command", 0]],
  [{ "x-${HOME}": "inert" }, ["x-${HOME}"]],
  [{ "{{ load('./missing') }}": "inert" }, ["{{ load('./missing') }}"]],
  [{ tooling: { test: { cmd: "echo ${HOME}" } } }, ["tooling", "test", "cmd"]],
] as const)("rejects active authored syntax at its member path: %j", async (value, path) => {
  // Given / When
  const result = await Effect.runPromise(Effect.result(resolve(value)));
  // Then
  expect(Result.isFailure(result)).toBe(true);
  if (!Result.isFailure(result)) throw new Error("Expected authored policy failure");
  expect(result.failure).toBeInstanceOf(LandofileValidationError);
  if (!(result.failure instanceof LandofileValidationError)) throw result.failure;
  expect(result.failure.issues).toMatchObject([
    {
      path,
      rule: "unsupported-expression",
      source: { file: source.sourcePath, layer: "base", path },
    },
  ]);
  expect(result.failure.issues[0]?.suggestion).toBeString();
});

test.each([
  ['{{ lowr("X") }}', 'Expression calls unknown helper "lowr".', 'Did you mean "lower"?', undefined],
  [
    "prefix-{{ frobnicate(1) }}",
    'Expression calls unknown helper "frobnicate".',
    "Check the helper name. Built-in helpers include default, lower, upper, join, and replace.",
    undefined,
  ],
  [
    "{{ srvices.db.url }}",
    'Expression references unknown scope "srvices".',
    'Did you mean "services"?',
    undefined,
  ],
  [
    '{{ which("x") }}',
    'Expression helper "which" does not run at this field.',
    "This field runs only pure helpers, such as default, lower, upper, join, and replace.",
    "unsupported-expression",
  ],
  [
    "{{ load(env.CA_FILE) | text }}",
    'Expression helpers "text", "load" do not run at this field.',
    "Use load() or import() as the whole value, with a literal path and no scope reads.",
    "unsupported-expression",
  ],
  [
    '{{ lowr(load("note.txt")) }}',
    'Expression calls unknown helper "lowr".',
    'Did you mean "lower"?',
    undefined,
  ],
  [
    '{{ load("note.txt") | which }}',
    'Expression helpers "which", "load" do not run at this field.',
    "Use load() or import() as the whole value, with a literal path and no scope reads.",
    "unsupported-expression",
  ],
  [
    "{{ host.os }}",
    'Expression scope "host" is not available at this field.',
    "Scopes this field can read: app, router, recipe, env, services, secrets.",
    "unsupported-expression",
  ],
] as const)("words a refused value expression by its cause: %s", async (NOTE, message, suggestion, rule) => {
  // Given
  const path = ["services", "web", "environment", "NOTE"];
  // When
  const failure = await Effect.runPromise(
    resolve({ services: { web: { environment: { NOTE } } } }).pipe(Effect.flip),
  );
  // Then: unknown names keep the validation rule the fragment decode reports them under.
  expect(failure).toMatchObject({ issues: [{ path, message, suggestion }] });
  expect(failure instanceof LandofileValidationError ? failure.issues[0]?.rule : failure).toBe(rule);
});

test("still evaluates a whole load of a literal path the deferred admission refuses", async () => {
  // Given
  const root = await mkdtemp(join(tmpdir(), "lando-load-admission-"));
  try {
    await writeFile(join(root, "note.txt"), "from file");
    // When
    const resolved = await Effect.runPromise(
      resolveLandofileLoadExpressions({
        value: { services: { web: { environment: { NOTE: "{{ load('note.txt') | text }}" } } } },
        source: { appRoot: root, sourceRoot: root, sourcePath: join(root, ".lando.yml"), layer: "base" },
        policy: DEFAULT_LANDOFILE_LOAD_POLICY,
      }),
    );
    // Then
    expect(resolved.value).toEqual({ services: { web: { environment: { NOTE: "from file" } } } });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each([
  [{ services: { app: { build: { args: { TOKEN: "${secret:TOKEN}" } } } } }, "TOKEN"],
  [{ services: { app: { build: { args: ["TOKEN=prefix-${secret:TOKEN}"] } } } }, 0],
] as const)("rejects a build argument secret with image-history guidance: %j", async (value, key) => {
  // Given
  const path = ["services", "app", "build", "args", key];
  // When
  const failure = await Effect.runPromise(resolve(value).pipe(Effect.flip));
  // Then
  expect(failure).toBeInstanceOf(LandofileValidationError);
  expect(failure).toMatchObject({
    file: source.sourcePath,
    message: expect.stringContaining("image history"),
    issues: [
      {
        path,
        rule: "unsupported-secret-reference",
        suggestion: expect.stringContaining("services.app.build.secrets"),
        source: { file: source.sourcePath, layer: "base", path },
      },
    ],
  });
});

test.each([
  ["prefix-${secret:TEST}", "TEST"],
  ["${HOME}-${secret:TOKEN}", "TOKEN"],
])(
  "rejects an unauthorized secret with secret-specific guidance, even beside a shell parameter: %s",
  async (command, name) => {
    // Given
    const value = { services: { web: { command } } };
    // When
    const failure = await Effect.runPromise(resolve(value).pipe(Effect.flip));
    // Then
    expect(failure).toMatchObject({
      _tag: "LandofileValidationError",
      remediation: expect.stringContaining(`services.web.environment.${name}`),
      issues: [{ path: ["services", "web", "command"], rule: "unsupported-secret-reference" }],
    });
  },
);

test.each([
  [
    { services: { app: { build: { app: "fetch ${secret:TOKEN}" } } } },
    ["services", "app", "build", "app"],
    "Set services.app.environment.TOKEN",
  ],
  [
    { services: { app: { build: { artifact: { run: "fetch ${secret:TOKEN}" } } } } },
    ["services", "app", "build", "artifact", "run"],
    "Instead, list '${secret:TOKEN}' under services.app.build.secrets",
  ],
  [
    { tooling: { deploy: { cmd: ["deploy", "${secret:TOKEN}"] } } },
    ["tooling", "deploy", "cmd", 1],
    "Set tooling.deploy.env.TOKEN",
  ],
  [
    { services: { app: { entrypoint: "/start ${secret:TOKEN}" } } },
    ["services", "app", "entrypoint"],
    "Set services.app.environment.TOKEN",
  ],
  [
    { services: { app: { build: { dockerfile_inline: "FROM node\nRUN fetch ${secret:TOKEN}" } } } },
    ["services", "app", "build", "dockerfile_inline"],
    "Instead, list '${secret:TOKEN}' under services.app.build.secrets",
  ],
  [
    { events: { "post-stop": [{ task: "notify ${secret:TOKEN}" }] } },
    ["events", "post-stop", 0, "task"],
    "Lando command inputs cannot carry secrets",
  ],
] as const)(
  "reports the authored shorthand path for site-aware guidance: %j",
  async (value, path, suggestion) => {
    // Given / When
    const failure = await Effect.runPromise(resolve(value).pipe(Effect.flip));
    // Then
    expect(failure).toMatchObject({
      _tag: "LandofileValidationError",
      issues: [{ path, rule: "unsupported-secret-reference" }],
    });
    if (!(failure instanceof LandofileValidationError)) throw failure;
    expect(failure.issues[0]?.suggestion).toStartWith(suggestion);
  },
);

test("decodes an escaped build argument secret as literal text through the full loader", async () => {
  // Given
  const root = await mkdtemp(join(tmpdir(), "lando-build-arg-escape-"));
  try {
    const file = join(root, ".lando.yml");
    await writeFile(
      file,
      'name: literal\nservices:\n  app:\n    type: node\n    build:\n      context: .\n      args:\n        TOKEN: "$${secret:TOKEN}"\n',
    );
    // When
    const loaded = await Effect.runPromise(loadLandofileLayers(root, file));
    // Then
    expect(loaded).toMatchObject({ services: { app: { build: { args: { TOKEN: "${secret:TOKEN}" } } } } });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("keeps loaded secret-shaped text in a build argument as literal data", async () => {
  // Given
  const root = await mkdtemp(join(tmpdir(), "lando-build-arg-loaded-"));
  try {
    const file = join(root, ".lando.yml");
    await writeFile(join(root, "token.txt"), "${secret:TOKEN}");
    await writeFile(
      file,
      "name: loaded\nservices:\n  app:\n    type: node\n    build:\n      context: .\n      args:\n        TOKEN: \"{{ load('./token.txt') }}\"\n",
    );
    // When
    const loaded = await Effect.runPromise(loadLandofileLayers(root, file));
    // Then
    expect(loaded).toMatchObject({ services: { app: { build: { args: { TOKEN: "${secret:TOKEN}" } } } } });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each([
  [".lando.yml", "name: integrity\ntooling:\n  task:\n    cmd: echo ${HOME}\n", "canonical"],
  [".lando.base.yml", 'tooling:\n  task:\n    cmd: !override "echo ${HOME}"\n', "base"],
  ["fragment.yml", "tooling:\n  task:\n    cmd: echo ${HOME}\n", "canonical"],
  ["tasks.yml", "tooling:\n  task:\n    cmd: echo ${HOME}\n", "canonical"],
] as const)("retains authored policy source attribution from %s", async (filename, content, layer) => {
  // Given
  const root = await mkdtemp(join(tmpdir(), "lando-authoring-source-"));
  try {
    const includes =
      filename === "fragment.yml"
        ? "includes: [./fragment.yml]\n"
        : filename === "tasks.yml"
          ? "includes:\n  - source: ./tasks.yml\n    kind: tooling\n    namespace: tasks\n"
          : "";
    await writeFile(join(root, ".lando.yml"), `name: integrity\n${includes}`);
    await writeFile(join(root, filename), content);
    // When
    const result = await Effect.runPromise(
      Effect.result(
        loadLandofileLayers(root, join(root, ".lando.yml"), {
          ports: makeTestLandofilePorts(join(root, "cache"), join(root, "includes")),
          stateStore: makeTestLandofileStateStore(),
          templates: { modules: [] },
        }),
      ),
    );
    // Then
    expect(Result.isFailure(result)).toBe(true);
    if (!Result.isFailure(result)) throw new Error("Expected authored source failure");
    expect(result.failure).toMatchObject({
      _tag: "LandofileValidationError",
      issues: [
        {
          path: ["tooling", "task", "cmd"],
          source: {
            file: join(root, filename),
            layer,
            path: ["tooling", "task", "cmd"],
          },
        },
      ],
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("loads unquoted shell escapes without a file-wide load/import bypass and discards reset syntax", async () => {
  // Given
  const root = await mkdtemp(join(tmpdir(), "lando-authoring-escape-"));
  try {
    const file = join(root, ".lando.yml");
    await writeFile(
      file,
      [
        "name: integrity",
        "services:",
        "  web:",
        "    command: echo $${HOME}",
        "    environment:",
        "      TOKEN: $${secret:TEST}",
        'tooling: !reset "{{ invalid syntax ${HOME}"',
      ].join("\n"),
    );
    // When
    const loaded = await Effect.runPromise(loadLandofileFile(file));
    // Then
    expect(loaded).toMatchObject({
      services: {
        web: {
          command: "echo ${HOME}",
          environment: { TOKEN: "${secret:TEST}" },
        },
      },
    });
    expect(loaded.tooling).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("preserves escapes, bare shell parameters, genuine environment secrets and reset payloads", async () => {
  // Given
  const value = {
    services: { web: { command: "echo $HOME $${HOME}", environment: { TOKEN: "${secret:TEST}" } } },
    "x-reset": reset(),
    "x-literal": "{{{{ not an expression",
  };
  // When
  const result = await Effect.runPromise(resolve(value));
  // Then
  expect(result.value).toEqual({
    ...value,
    services: { web: { ...value.services.web, command: "echo $HOME ${HOME}" } },
    "x-literal": "{{ not an expression",
  });
});

const recipeBase = { id: "example", title: "Example", description: "Example", version: "1.0.0" };
const recipeContext = { sourceKind: "local", packageName: "example", assets: [] } as const;
const authoredNode = (value: unknown): ExpressionNode => {
  if (typeof value === "string")
    return { kind: "Literal", value: `lando:authoring:base64:${Buffer.from(value).toString("base64")}` };
  if (Array.isArray(value)) return { kind: "ArrayLiteral", elements: value.map(authoredNode) };
  if (value !== null && typeof value === "object")
    return {
      kind: "ObjectLiteral",
      entries: Object.entries(value).map(([key, child]) => ({ key, value: authoredNode(child) })),
    };
  return { kind: "Literal", value: typeof value === "number" || typeof value === "boolean" ? value : null };
};
const snapshotOf = (config: unknown) => ({
  identity: {
    sourceKind: "local" as const,
    packageName: "example",
    recipeId: "example",
    manifestVersion: "1.0.0",
    contentDigest: `sha256:${"a".repeat(64)}`,
  },
  defaults: {},
  optionTypes: {},
  assets: [],
  template: { expression: authoredNode(config) },
});

const routeAdvice =
  "Read a public route fact with {{ services.<name>.<fact> }} (url, hostname, origin, publicPort, scheme) in a tooling command, cmds step, env value, or var, or in an event step's cmd, defer, env, or if, where Lando resolves it when the step runs. A service's map-form environment also accepts these facts as {{ service.<fact> }}. Placement fields (service, user, dir), Lando command inputs, and include conditions cannot read them.";
const portAdvice =
  "Use {{ service.port }} in a service command, entrypoint, extraArgs, map-form environment, or container healthcheck or readiness command.";

test.each([
  {
    row: "a self route fact in a map-form environment",
    path: ["services", "web", "environment", "URL"],
    value: "{{ service.url }}",
  },
  {
    row: "a self port in a service command",
    path: ["services", "web", "command"],
    value: "serve --port {{ service.port }}",
  },
  {
    row: "an invocation route read in a tooling command",
    path: ["tooling", "open", "cmd"],
    value: "open {{ services.web.url }}",
  },
  {
    row: "a route read in a tooling placement field",
    path: ["tooling", "open", "dir"],
    value: "/srv/{{ services.web.hostname }}",
    refusal: {
      message: "services.web.hostname is not supported at tooling.open.dir.",
      suggestion: routeAdvice,
    },
  },
  {
    row: "a self route fact in a service command",
    path: ["services", "web", "command"],
    value: "serve {{ service.url }}",
    refusal: {
      message: "service.url is not supported at services.web.command.",
      suggestion:
        "{{ service.url }} is only available in a service's map-form environment. Name the service instead: {{ services.<name>.url }}.",
    },
  },
  {
    row: "a self port in a label",
    path: ["services", "web", "labels", "PORT"],
    value: "{{ service.port }}",
    refusal: {
      message:
        "service.port is available only in a service's command, entrypoint, extraArgs, map-form environment, or container healthcheck or readiness command.",
      suggestion: portAdvice,
    },
  },
  {
    row: "a deferred invocation scope in a tooling command",
    path: ["tooling", "build", "cmd"],
    value: "make {{ sources.main }}",
    refusal: {
      message: "Invocation scope sources is not implemented.",
      suggestion:
        "Replace sources at tooling.build.cmd with declared flags, args, task identity, raw input, or a tooling var; sources invocation metadata is not available yet.",
    },
  },
  {
    row: "an expression in a KEY=value entry's value",
    path: ["services", "web", "environment", 0],
    value: "NAME={{ app.name }}",
  },
  {
    row: "an expression in a KEY=value entry's key",
    path: ["services", "web", "environment", 0],
    value: "{{ env.KEY }}=value",
    refusal: {
      message: "Key expressions are not supported at services.web.environment.0.",
      suggestion: "Write the key before = as plain text; only the value after = can hold an expression.",
    },
  },
  {
    row: "an expression in a bare label's key",
    path: ["services", "web", "labels", 0],
    value: "{{ env.LABEL }}",
    refusal: {
      message: "Key expressions are not supported at services.web.labels.0.",
      suggestion: "Write the key before = as plain text; only the value after = can hold an expression.",
    },
  },
  {
    row: "a plan-time extra_hosts address",
    path: ["services", "web", "extra_hosts", 0],
    value: "peer.test={{ app.name }}",
  },
  {
    row: "a host-environment extra_hosts hostname",
    path: ["services", "web", "extra_hosts", 0],
    value: "{{ env.PEER }}=192.0.2.1",
  },
  {
    row: "a plan-time extra_hosts hostname",
    path: ["services", "web", "extra_hosts", 0],
    value: "{{ app.name }}.test=192.0.2.1",
    refusal: {
      message: "Key expressions are not supported at services.web.extra_hosts.0.",
      suggestion:
        "Build the hostname before = or : from literal text, recipe, and env; only the address after it can read plan-time scopes.",
    },
  },
  {
    row: "a secret in an ordinary command word",
    path: ["tooling", "deploy", "cmd"],
    value: "deploy ${secret:TOKEN}",
  },
  {
    row: "a secret in a command substitution",
    path: ["tooling", "deploy", "cmd"],
    value: "deploy `${secret:TOKEN}`",
    refusal: {
      message:
        "Secret references are not supported at tooling.deploy.cmd in a backtick command substitution.",
      suggestion:
        "Set tooling.deploy.env.TOKEN to the ${secret:...} reference and write $TOKEN in the command. The shell reads it when the task runs.",
    },
  },
  {
    row: "a secret in a service command",
    path: ["services", "web", "command"],
    value: "serve ${secret:TOKEN}",
    refusal: {
      message: "Secret references are not supported at services.web.command.",
      suggestion:
        "Set services.web.environment.TOKEN to the ${secret:...} reference. Write $TOKEN in the command when the service type runs that string as a shell script. On type: compose, the string is split into arguments and is not a shell, so write sh -c with $TOKEN inside one quoted argument. To keep the value out of the environment, list '${secret:TOKEN}' under services.web.secrets, then read /run/secrets/TOKEN instead. If services.web sets from, set environment.TOKEN on the parent service it names instead.",
    },
  },
  {
    // Loading defers this check until composition, so a higher layer can still replace the entry.
    row: "a plan-time extra_hosts entry without a separator, checked after composition",
    path: ["services", "web", "extra_hosts", 0],
    value: "{{ app.name }}",
  },
  {
    row: "a value with both a route read and a secret (the route read is decided first)",
    path: ["tooling", "open", "dir"],
    value: "/srv/{{ services.web.hostname }}/${secret:TOKEN}",
    refusal: {
      message: "services.web.hostname is not supported at tooling.open.dir.",
      suggestion: routeAdvice,
    },
  },
  {
    row: "an unescaped shell parameter",
    path: ["services", "web", "command"],
    value: "echo ${HOME}",
    refusal: {
      message: "`${HOME}` is shell syntax Lando does not expand.",
      suggestion:
        "Write $${HOME} to pass it to the service's shell, or {{ env.HOME }} for your host's value.",
    },
  },
] satisfies ReadonlyArray<{
  readonly row: string;
  readonly path: ReadonlyArray<string | number>;
  readonly value: string;
  readonly refusal?: { readonly message: string; readonly suggestion: string };
}>)("recipe compilation, snapshot rendering, and loading agree on $row", async ({ path, value, ...row }) => {
  // Given the same authored value at the same Landofile path of a complete service or task
  const [root, name, field, ...rest] = path;
  const entry = {
    [String(field)]: rest.reduceRight<unknown>(
      (child, key) => (typeof key === "number" ? [child] : { [key]: child }),
      value,
    ),
  };
  const config =
    root === "services"
      ? { services: { [String(name)]: entry } }
      : { tooling: { [String(name)]: { cmd: "echo", ...entry } } };
  // When a recipe compiles it, a snapshot renders it, and the loader reads it
  const compiled = compileRecipeSource({ ...recipeBase, config }, recipeContext);
  const rendered = renderCompiledRecipeSnapshot(
    snapshotOf(config),
    {},
    {
      appRoot: AbsolutePath.make("/app"),
      env: {},
    },
  );
  const loaded = await Effect.runPromise(Effect.result(resolve(config)));
  // Then all three admit it, or all three refuse it with one message and suggestion
  if (!("refusal" in row)) {
    if (!Result.isSuccess(compiled) || !Result.isSuccess(rendered) || !Result.isSuccess(loaded))
      throw new Error("Expected all three to admit");
    // Each keeps the authored text and an expression site for it, not an evaluated value.
    expect<unknown>(rendered.success.document).toEqual(config);
    expect(loaded.success.value).toEqual(config);
    expect(rendered.success.pendingSites.map((site) => site.path)).toEqual([path]);
    expect(loaded.success.pendingSites.map((site) => site.path)).toEqual([path]);
    return;
  }
  const { message, suggestion } = row.refusal;
  expect(compiled).toMatchObject({
    _tag: "Failure",
    failure: { issues: [{ path: ["config", ...path], message, suggestion }] },
  });
  expect(rendered).toMatchObject({ _tag: "Failure", failure: { message, remediation: suggestion } });
  if (!Result.isFailure(loaded)) throw new Error("Expected the loader to refuse");
  const failure = loaded.failure;
  if (failure instanceof NotImplementedError) {
    expect(failure.message).toBe(`${path.join(".")} in ${source.sourcePath}: ${message}`);
    expect(failure.remediation).toBe(suggestion);
    return;
  }
  expect(failure).toMatchObject({ issues: [{ path, message, suggestion }] });
});

test("runs a whole load() only while loading; a recipe value refuses it as an impure helper", async () => {
  // Given a whole load of a literal path
  const root = await mkdtemp(join(tmpdir(), "lando-load-only-"));
  try {
    await writeFile(join(root, "note.txt"), "from file");
    const config = { services: { web: { environment: { NOTE: "{{ load('note.txt') }}" } } } };
    // When
    const loaded = await Effect.runPromise(
      resolveLandofileLoadExpressions({
        value: config,
        source: { ...source, appRoot: root, sourceRoot: root, sourcePath: join(root, ".lando.yml") },
        policy: DEFAULT_LANDOFILE_LOAD_POLICY,
      }),
    );
    const compiled = compileRecipeSource({ ...recipeBase, config }, recipeContext);
    // Then
    expect(loaded.value).toEqual({ services: { web: { environment: { NOTE: "from file" } } } });
    expect(compiled).toMatchObject({
      _tag: "Failure",
      failure: {
        issues: [
          {
            message: 'Expression helper "load" does not run at this field.',
            suggestion:
              "This field runs only pure helpers, such as default, lower, upper, join, and replace.",
          },
        ],
      },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
