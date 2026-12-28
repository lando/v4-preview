import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LandofileValidationError } from "@lando/sdk/errors";
import type { ExpressionNode } from "@lando/sdk/expressions";
import { compileRecipeSource, renderCompiledRecipeSnapshot } from "@lando/sdk/recipes";
import { AbsolutePath, type RecipeSnapshot } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { resolveLandofileLoadExpressions } from "../src/load-expression.ts";
import { DEFAULT_LANDOFILE_LOAD_POLICY } from "../src/load-expression-file.ts";
import { loadAuthoredDocuments } from "../src/root-compile.ts";
import { loadLandofileLayers } from "../src/service.ts";
import { makeTestLandofilePorts, makeTestLandofileStateStore } from "./support.ts";

const source = {
  appRoot: "/tmp/lando-secret-lowering",
  sourceRoot: "/tmp/lando-secret-lowering",
  sourcePath: "/tmp/lando-secret-lowering/.lando.yml",
  layer: "base" as const,
};

const load = (value: unknown) =>
  loadAuthoredDocuments([{ file: source.sourcePath, value }], {
    appRoot: source.appRoot,
    file: source.sourcePath,
  });

test.each([
  ["tooling cmd string", { tooling: { deploy: { cmd: "echo ${secret:A}" } } }, ["tooling", "deploy", "cmd"]],
  ["tooling string shorthand", { tooling: { deploy: "echo ${secret:A}" } }, ["tooling", "deploy", "cmd"]],
  [
    "tooling cmds string",
    { tooling: { deploy: { cmds: ["echo ${secret:A}"] } } },
    ["tooling", "deploy", "cmds", 0],
  ],
  [
    "tooling cmds object",
    { tooling: { deploy: { cmds: [{ cmd: "echo ${secret:A}" }] } } },
    ["tooling", "deploy", "cmds", 0, "cmd"],
  ],
  [
    "tooling var sh",
    { tooling: { deploy: { vars: { T: { sh: "echo ${secret:A}" } } } } },
    ["tooling", "deploy", "vars", "T", "sh"],
  ],
  ["event step shorthand", { events: { "post-start": ["echo ${secret:A}"] } }, ["events", "post-start", 0]],
  [
    "event step cmd",
    { events: { "post-start": [{ cmd: "echo ${secret:A}" }] } },
    ["events", "post-start", 0, "cmd"],
  ],
  [
    "event step defer",
    { events: { "post-start": [{ defer: "echo ${secret:A}" }] } },
    ["events", "post-start", 0, "defer"],
  ],
] as const)("%s loads and keeps the authored reference", async (_label, document, path) => {
  // When
  const compiled = await Effect.runPromise(load({ name: "probe", ...document }));
  // Then
  expect(compiled.pendingSites.map((site) => site.path)).toEqual([[...path]]);
  expect(JSON.stringify(compiled.document)).toContain("${secret:A}");
});

const refusals = [
  { name: "comment", command: "echo value # ${secret:A}", context: "a shell comment" },
  { name: "here-document", command: "cat <<EOF\n${secret:A}\nEOF", context: "a here-document" },
  { name: "backtick", command: "echo `printf %s ${secret:A}`", context: "a backtick" },
  { name: "arithmetic", command: "echo $((1 + ${secret:A}))", context: "arithmetic" },
  { name: "bracket arithmetic", command: "echo $[1 + ${secret:A}]", context: "arithmetic" },
  { name: "arithmetic command", command: "((1 + ${secret:A}))", context: "arithmetic" },
  { name: "conditional expression", command: "[[ ${secret:A} == x ]]", context: "conditional" },
  { name: "dollar-quote", command: "echo $'${secret:A}'", context: "quoted string" },
  { name: "escaped", command: "echo \\${secret:A}", context: "an escaped reference" },
  {
    name: "dollar before a line continuation",
    command: "echo $\\\n${secret:A} end",
    context: "an unescaped dollar sign",
  },
  {
    name: "case in a command substitution",
    command: 'echo "$(case x in x) echo ${secret:A};; esac)"',
    context: "a `case` statement",
  },
];

test.each(refusals)("refuses $name at load with site and context", async ({ command, context }) => {
  // When
  const failure = await Effect.runPromise(
    Effect.flip(
      resolveLandofileLoadExpressions({
        value: { name: "probe", tooling: { deploy: { cmd: command } } },
        source,
        policy: DEFAULT_LANDOFILE_LOAD_POLICY,
      }),
    ),
  );
  // Then
  expect(failure).toBeInstanceOf(LandofileValidationError);
  if (!(failure instanceof LandofileValidationError)) throw failure;
  expect(failure.issues).toMatchObject([
    { rule: "unsupported-secret-reference", path: ["tooling", "deploy", "cmd"] },
  ]);
  expect(failure.issues[0]?.message).toContain(context);
  expect(failure.issues[0]?.suggestion).toContain("tooling.deploy.env.A");
});

test.each([
  { label: "container task", task: { cmd: "echo x;# ${secret:A}" }, admitted: false },
  { label: "host task", task: { service: ":host", cmd: "echo x;# ${secret:A}" }, admitted: true },
  {
    label: "host cmds step",
    task: { service: "web", cmds: [{ cmd: "echo x;# ${secret:A}", service: ":host" }] },
    admitted: true,
  },
  {
    label: "container cmds step",
    task: { service: ":host", cmds: [{ cmd: "echo x;# ${secret:A}", service: "web" }] },
    admitted: false,
  },
  {
    label: "host var command",
    task: { service: "web", vars: { T: { sh: "echo x;# ${secret:A}", service: ":host" } } },
    admitted: true,
  },
] as const)(
  "checks a lowered secret in the site's shell dialect for a $label",
  async ({ task, admitted }) => {
    // When
    const result = await Effect.runPromise(Effect.result(load({ name: "probe", tooling: { deploy: task } })));
    // Then
    if (admitted) {
      expect(result).toMatchObject({ _tag: "Success" });
      if (result._tag === "Success") expect(JSON.stringify(result.success.document)).toContain("${secret:A}");
    } else {
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "LandofileValidationError",
          issues: [{ rule: "unsupported-secret-reference", message: expect.stringContaining("comment") }],
        },
      });
    }
  },
);

test.each([
  { label: "refuses a shape both dialects refuse", command: "echo `printf %s ${secret:A}`", admitted: false },
  { label: "defers a dialect-dependent shape to binding", command: "echo x;# ${secret:A}", admitted: true },
] as const)("a template service target $label at load", async ({ command, admitted }) => {
  // Given a service target that cannot be known until invocation.
  const task = { service: "{{ flags.target }}", flags: { target: {} }, cmd: command };
  // When
  const result = await Effect.runPromise(Effect.result(load({ name: "probe", tooling: { deploy: task } })));
  // Then
  if (admitted) {
    expect(result).toMatchObject({ _tag: "Success" });
    if (result._tag === "Success") expect(JSON.stringify(result.success.document)).toContain("${secret:A}");
  } else {
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "LandofileValidationError",
        issues: [
          {
            rule: "unsupported-secret-reference",
            path: ["tooling", "deploy", "cmd"],
            message: expect.stringContaining("backtick"),
          },
        ],
      },
    });
  }
});

test("an event step service template defers a dialect-dependent reference", async () => {
  // When
  const compiled = await Effect.runPromise(
    load({
      name: "probe",
      events: {
        "post-start": [{ service: "{{ event.target }}", cmd: "echo x;# ${secret:A}" }],
      },
    }),
  );
  // Then
  expect(JSON.stringify(compiled.document)).toContain("${secret:A}");
});

test("a here-string is a redirection, so a following lowered reference loads", async () => {
  // When
  const compiled = await Effect.runPromise(
    load({ name: "probe", tooling: { deploy: { cmd: "cat <<< E\n${secret:A}" } } }),
  );
  // Then
  expect(compiled.pendingSites.map((site) => site.path)).toEqual([["tooling", "deploy", "cmd"]]);
});

test("an escaped reference stays literal through the load walk", async () => {
  // When
  const compiled = await Effect.runPromise(
    load({ name: "probe", tooling: { deploy: { cmd: "echo '$${secret:A}'" } } }),
  );
  // Then
  expect(compiled.pendingSites).toEqual([]);
  expect(compiled.document.tooling?.deploy).toMatchObject({ cmd: "echo '${secret:A}'" });
});

test.each([
  [{ services: { app: { command: "echo ${secret:A}" } } }, ["services", "app", "command"]],
  [{ services: { app: { extraArgs: ["${secret:A}"] } } }, ["services", "app", "extraArgs", 0]],
  [{ services: { app: { build: { app: "echo ${secret:A}" } } } }, ["services", "app", "build", "app"]],
  [{ tooling: { deploy: { cmd: ["echo", "${secret:A}"] } } }, ["tooling", "deploy", "cmd", 1]],
  [{ events: { "post-start": [{ task: "echo ${secret:A}" }] } }, ["events", "post-start", 0, "task"]],
] as const)("still rejects a deferred command site outside D1: %j", async (document, path) => {
  // When
  const result = await Effect.runPromise(
    Effect.result(
      resolveLandofileLoadExpressions({
        value: { name: "probe", ...document },
        source,
        policy: DEFAULT_LANDOFILE_LOAD_POLICY,
      }),
    ),
  );
  // Then
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isFailure(result)) {
    expect(result.failure).toBeInstanceOf(LandofileValidationError);
    if (result.failure instanceof LandofileValidationError)
      expect(result.failure.issues[0]).toMatchObject({ rule: "unsupported-secret-reference", path });
  }
});

test("include fragments, conditional bodies, and tooling fragments admit D1 sites", async () => {
  // Given
  const root = await mkdtemp(join(tmpdir(), "lando-secret-lowering-"));
  try {
    await writeFile(
      join(root, ".lando.yml"),
      "name: probe\nincludes:\n  - source: ./fragment.yml\n    when: true\n  - source: ./task.yml\n    kind: tooling\n    namespace: extra\n",
    );
    await writeFile(join(root, "fragment.yml"), 'tooling:\n  deploy:\n    cmd: "echo ${secret:A}"\n');
    await writeFile(join(root, "task.yml"), 'tooling:\n  hello:\n    cmd: "echo ${secret:B}"\n');
    // When
    const compiled = await Effect.runPromise(
      loadLandofileLayers(root, join(root, ".lando.yml"), {
        ports: makeTestLandofilePorts(join(root, "cache"), join(root, "includes")),
        stateStore: makeTestLandofileStateStore(),
        templates: { modules: [] },
      }),
    );
    // Then
    const paths = compiled.pendingSites.map((site) => site.path);
    expect(paths).toHaveLength(2);
    expect(paths).toEqual(
      expect.arrayContaining([
        ["tooling", "deploy", "cmd"],
        ["tooling", "extra:hello", "cmd"],
      ]),
    );
    expect(JSON.stringify(compiled.document)).toContain("${secret:A}");
    expect(JSON.stringify(compiled.document)).toContain("${secret:B}");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// The snapshot renderer reads authored strings the way the source compiler encodes them.
const snapshotLiteral = (value: unknown): ExpressionNode =>
  typeof value === "string"
    ? { kind: "Literal", value: `lando:authoring:base64:${btoa(value)}` }
    : Array.isArray(value)
      ? { kind: "ArrayLiteral", elements: value.map(snapshotLiteral) }
      : value !== null && typeof value === "object"
        ? {
            kind: "ObjectLiteral",
            entries: Object.entries(value).map(([key, entry]) => ({ key, value: snapshotLiteral(entry) })),
          }
        : { kind: "Literal", value: value as boolean | number | null };

const snapshotOf = (config: Readonly<Record<string, unknown>>): RecipeSnapshot => ({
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
  template: { expression: snapshotLiteral(config) },
});

const verdicts = async (config: Readonly<Record<string, unknown>>) => {
  const recipe = { id: "example", title: "Example", description: "Example", version: "1.0.0", config };
  const compiled = compileRecipeSource(recipe, { sourceKind: "local", packageName: "example", assets: [] });
  const rendered = renderCompiledRecipeSnapshot(
    snapshotOf(config),
    {},
    {
      appRoot: AbsolutePath.make("/app"),
      env: {},
    },
  );
  const loaded = await Effect.runPromise(
    Effect.result(
      resolveLandofileLoadExpressions({
        value: { name: "probe", ...config },
        source,
        policy: DEFAULT_LANDOFILE_LOAD_POLICY,
      }),
    ),
  );
  return {
    compiler: Result.isSuccess(compiled),
    snapshot: Result.isSuccess(rendered),
    loader: Result.isSuccess(loaded),
  };
};

const secretRef = "$" + "{secret:A}";
test.each([
  ["a binding site", { services: { app: { environment: { TOKEN: secretRef } } } }, true],
  ["a list binding entry value", { services: { app: { environment: [`TOKEN=${secretRef}`] } } }, true],
  [
    "a secret in a list binding entry key",
    { services: { app: { environment: [`${secretRef}=plain`] } } },
    false,
  ],
  ["an expression in a label entry key", { services: { app: { labels: ["{{ app.name }}=x"] } } }, false],
  ["an expression in a label entry value", { services: { app: { labels: ["x={{ app.name }}"] } } }, true],
  ["a tooling cmd", { tooling: { deploy: { cmd: `echo ${secretRef}` } } }, true],
  ["a string task shorthand", { tooling: { deploy: `echo ${secretRef}` } }, true],
  ["a cmds entry", { tooling: { deploy: { cmds: [`echo ${secretRef}`] } } }, true],
  ["a cmds entry cmd", { tooling: { deploy: { cmds: [{ cmd: `echo ${secretRef}` }] } } }, true],
  [
    "a tooling var sh",
    { tooling: { deploy: { cmd: "echo", vars: { T: { sh: `echo ${secretRef}` } } } } },
    true,
  ],
  ["an event step shorthand", { events: { "post-start": [`echo ${secretRef}`] } }, true],
  ["an event step cmd", { events: { "post-start": [{ cmd: `echo ${secretRef}` }] } }, true],
  ["an event step defer", { events: { "post-start": [{ defer: `echo ${secretRef}` }] } }, true],
  [
    "a direct reference beside a secrets read",
    { tooling: { deploy: { cmd: `echo ${secretRef} {{ secrets.B }}` } } },
    true,
  ],
  [
    "a binding-site secrets read",
    { tooling: { deploy: { cmd: "echo", env: { T: "{{ secrets.A }}" } } } },
    true,
  ],
  [
    "an interpolation the binder checks later",
    { tooling: { deploy: { cmd: `echo {{ app.name }} # ${secretRef}` } } },
    true,
  ],
  ["a dotenv value", { services: { app: { type: "nginx", dotenv: { values: { K: secretRef } } } } }, false],
  ["a service command", { services: { app: { type: "nginx", command: `echo ${secretRef}` } } }, false],
  ["an argv tooling cmd", { tooling: { deploy: { cmd: ["echo", secretRef] } } }, false],
  ["a tooling description", { tooling: { deploy: { cmd: "echo", description: secretRef } } }, false],
  [
    "a secrets read without a direct reference",
    { tooling: { deploy: { cmd: "echo {{ secrets.A }}" } } },
    false,
  ],
  ["a shell comment", { tooling: { deploy: { cmd: `echo value # ${secretRef}` } } }, false],
  ["a here-document", { tooling: { deploy: { cmd: `cat <<EOF\n${secretRef}\nEOF` } } }, false],
] as const)(
  "recipe compiler, snapshot renderer, and loader agree on %s",
  async (_label, config, admitted) => {
    // When
    const result = await verdicts(config);
    // Then
    expect(result).toEqual({ compiler: admitted, snapshot: admitted, loader: admitted });
  },
);

test.each([
  ["a tooling cmd", { tooling: { deploy: { cmd: `echo ok # ${secretRef}` } } }],
  ["a string task shorthand", { tooling: { deploy: `cat <<EOF\n${secretRef}\nEOF` } }],
  ["a cmds entry cmd", { tooling: { deploy: { cmds: [{ cmd: `echo ok # ${secretRef}` }] } } }],
  [
    "a tooling var sh",
    { tooling: { deploy: { cmd: "echo", vars: { T: { sh: `echo ok # ${secretRef}` } } } } },
  ],
  ["an event step shorthand", { events: { "post-start": [`echo ok # ${secretRef}`] } }],
  ["an event step defer", { events: { "post-start": [{ defer: `echo ok # ${secretRef}` }] } }],
] as const)(
  "recipe compiler and loader give the same advice for a refused reference in %s",
  async (_label, config) => {
    // When
    const recipe = { id: "example", title: "Example", description: "Example", version: "1.0.0", config };
    const compiled = compileRecipeSource(recipe, { sourceKind: "local", packageName: "example", assets: [] });
    const loaded = await Effect.runPromise(
      Effect.flip(
        resolveLandofileLoadExpressions({
          value: { name: "probe", ...config },
          source,
          policy: DEFAULT_LANDOFILE_LOAD_POLICY,
        }),
      ),
    );
    // Then
    if (Result.isSuccess(compiled)) throw new Error("Expected the recipe compiler to refuse");
    expect(loaded).toBeInstanceOf(LandofileValidationError);
    expect(compiled.failure.issues.map((issue) => issue.suggestion)).toEqual(
      loaded instanceof LandofileValidationError ? loaded.issues.map((issue) => issue.suggestion) : [],
    );
  },
);
