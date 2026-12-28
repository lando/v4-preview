import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { lintLandofileSnapshot } from "../src/lint.ts";
import { createLoadFailureRecorder } from "../src/load-failures.ts";
import { authoredDocumentFrom } from "../src/provenance.ts";
import { composeLandofileRootLayers, loadLandofileLayers } from "../src/service.ts";
import { resolveToolingIncludes } from "../src/tooling-includes.ts";
import { makeTestLandofilePorts, makeTestLandofileStateStore } from "./support.ts";

let root = "";
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-load-aggregate-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
const authored = (value: Record<string, unknown>) =>
  authoredDocumentFrom(value, { file: join(root, ".lando.yml"), layer: "canonical", path: [] });

const inputs = () => ({
  ports: makeTestLandofilePorts(root),
  stateStore: makeTestLandofileStateStore(),
  templates: { modules: [], context: { env: {}, scope: "test", bootstrapLevel: "minimal" as const } },
});
const failure = () =>
  Effect.runPromise(Effect.flip(loadLandofileLayers(root, join(root, ".lando.yml"), inputs())));

test("reports missing includes from both layers without effective validation (#1646)", async () => {
  await writeFile(
    join(root, ".lando.yml"),
    "name: aggregate\nincludes: [./missing-a.yml]\nservices:\n  web:\n    imgae: typo\n",
  );
  await writeFile(join(root, ".lando.local.yml"), "includes: [./missing-b.yml]\n");
  const error = await failure();
  expect(error._tag).toBe("LandofileLoadError");
  if (error._tag !== "LandofileLoadError") throw error;
  expect(error.failures).toHaveLength(2);
  expect(error.failures).toMatchObject([
    { _tag: "LandofileIncludeError", file: join(root, ".lando.yml"), path: ["includes", 0] },
    { _tag: "LandofileIncludeError", file: join(root, ".lando.local.yml"), path: ["includes", 0] },
  ]);
});

test("preserves a single include failure", async () => {
  await writeFile(join(root, ".lando.yml"), "name: aggregate\nincludes: [./missing.yml]\n");
  expect(await failure()).toMatchObject({
    _tag: "LandofileIncludeError",
    file: join(root, ".lando.yml"),
    path: ["includes", 0],
    kind: "fetch-failed",
  });
});

test.each([
  ["a.yml, a.yml", ["a.yml"]],
  ["a.yml, b.yml", ["a.yml", "b.yml"]],
] as const)(
  "reports invalid assignment entries from each distinct include in %s",
  async (includes, files) => {
    await writeFile(join(root, ".lando.yml"), `name: aggregate\nincludes: [${includes}]\n`);
    for (const file of files)
      await writeFile(join(root, file), 'services:\n  web:\n    environment: ["{{ env.X }}", BAD]\n');
    const expected = (file: string) => ({
      _tag: "LandofileValidationError",
      file: join(root, file),
      issues: [
        { path: ["services", "web", "environment", 0], rule: "unsupported-expression" },
        { path: ["services", "web", "environment", 1], reason: "environment.bare-entry" },
      ],
    });
    expect(await failure()).toMatchObject(
      files.length === 1 ? expected(files[0]) : { _tag: "LandofileLoadError", failures: files.map(expected) },
    );
  },
);

test("retains nested attribution for independent sibling failures", async () => {
  await writeFile(join(root, ".lando.yml"), "name: aggregate\nincludes: [./fragment.yml]\n");
  await writeFile(join(root, "fragment.yml"), "includes: [./a.yml, ./b.yml]\n");
  const error = await failure();
  if (error._tag !== "LandofileLoadError") throw error;
  expect(error.failures).toMatchObject([
    { file: join(root, "fragment.yml"), path: ["includes", 0] },
    { file: join(root, "fragment.yml"), path: ["includes", 1] },
  ]);
});

test.each([
  ["eager", "x-a: \"{{ load('./a.yml') }}\"\nx-b: \"{{ load('./b.yml') }}\"\n"],
  ["env", 'x-a: "{{ env.LANDO_TEST_UNSET_A }}"\nx-b: "{{ env.LANDO_TEST_UNSET_B }}"\n'],
])("reports both %s expression destinations", async (_kind, authored) => {
  await writeFile(join(root, ".lando.yml"), `name: aggregate\n${authored}`);
  const error = await failure();
  if (error._tag !== "LandofileLoadError") throw error;
  expect(error.failures).toHaveLength(2);
  const snapshot = await Effect.runPromise(lintLandofileSnapshot({ cwd: root }, inputs()));
  expect(
    snapshot.result.violations.filter((issue) => issue.rule === "landofile.load").map((issue) => issue.path),
  ).toEqual([["x-a"], ["x-b"]]);
});

test("lint reports build argument secrets as load failures with build secret guidance", async () => {
  // Given
  const file = join(root, ".lando.yml");
  const path = ["services", "app", "build", "args", "TOKEN"];
  await writeFile(
    file,
    'name: aggregate\nservices:\n  app:\n    type: node\n    build:\n      context: .\n      args:\n        TOKEN: "${secret:TOKEN}"\n',
  );
  // When
  const snapshot = await Effect.runPromise(lintLandofileSnapshot({ cwd: root }, inputs()));
  // Then
  expect(snapshot.result.valid).toBe(false);
  expect(
    snapshot.result.violations.find((issue) => issue.reason === "unsupported-secret-reference")?.suggestion,
  ).not.toContain("{{ env.");
  expect(snapshot.result.violations.filter((issue) => issue.rule === "landofile.load")).toMatchObject([
    {
      path,
      reason: "unsupported-secret-reference",
      message: expect.stringContaining("image history"),
      suggestion: expect.stringContaining("services.app.build.secrets"),
      source: { file, layer: "canonical", path },
    },
  ]);
});

test("lint carries the failure tag as reason for a missing include", async () => {
  // Given
  await writeFile(join(root, ".lando.yml"), "name: aggregate\nincludes: [./missing.yml]\n");
  // When
  const snapshot = await Effect.runPromise(lintLandofileSnapshot({ cwd: root }, inputs()));
  // Then
  expect(snapshot.result.violations.filter((issue) => issue.rule === "landofile.load")).toMatchObject([
    { path: ["includes", 0], reason: "LandofileIncludeError" },
  ]);
});

test("compose fragments use their implicit service type for remediation before stamping defaults", async () => {
  await writeFile(
    join(root, ".lando.yml"),
    "name: aggregate\nincludes:\n  - source: ./compose.yml\n    kind: compose\n",
  );
  await writeFile(join(root, "compose.yml"), 'services:\n  app:\n    command: "echo ${secret:TOKEN}"\n');
  const snapshot = await Effect.runPromise(lintLandofileSnapshot({ cwd: root }, inputs()));
  const issue = snapshot.result.violations.find((issue) => issue.reason === "unsupported-secret-reference");
  expect(issue?.suggestion).not.toContain("when the service type");
  expect(issue).toMatchObject({
    rule: "landofile.load",
    path: ["services", "app", "command"],
    source: { file: join(root, "compose.yml") },
    suggestion: expect.stringContaining("sh -c"),
  });
});

test("blocks acquisition after an eager include-source failure", async () => {
  await writeFile(
    join(root, ".lando.yml"),
    "name: aggregate\nincludes:\n  - source: \"{{ load('./missing.yml') }}\"\n",
  );
  expect((await failure())._tag).toBe("LandofileParseError");
});

test("records a broken layer and an independent include", async () => {
  await writeFile(join(root, ".lando.yml"), "name: aggregate\nincludes: [./missing.yml]\n");
  await writeFile(join(root, ".lando.local.yml"), "services: [\n");
  const error = await failure();
  if (error._tag !== "LandofileLoadError") throw error;
  expect(error.failures.map((entry) => entry._tag)).toEqual(["LandofileParseError", "LandofileIncludeError"]);
});

test("does not reinterpret a failed lando expression as semver", async () => {
  await writeFile(join(root, ".lando.yml"), 'name: aggregate\nlando: "{{ env.LANDO_TEST_UNSET_A }}"\n');
  expect((await failure())._tag).toBe("ConfigExpressionError");
});

test("reports tooling include failures from each layer", async () => {
  await writeFile(
    join(root, ".lando.yml"),
    "name: aggregate\nincludes:\n  - kind: tooling\n    source: ./t1.yml\n",
  );
  await writeFile(
    join(root, ".lando.local.yml"),
    "includes:\n  - source: ./t2.yml\n    kind: tooling\n    namespace: docs\n",
  );
  const error = await failure();
  if (error._tag !== "LandofileLoadError") throw error;
  expect(error.failures).toMatchObject([
    { path: ["includes", 0], layer: "canonical" },
    { path: ["includes", 0], layer: "local" },
  ]);
});

test("retains fragment findings from loaded files alongside every include failure", async () => {
  await writeFile(join(root, ".lando.yml"), "name: aggregate\nincludes: [./missing-a.yml, ./good.yml]\n");
  await writeFile(join(root, ".lando.local.yml"), "includes: [./missing-b.yml]\n");
  await writeFile(join(root, "good.yml"), "services:\n  web:\n    imgae: typo\n");
  const snapshot = await Effect.runPromise(lintLandofileSnapshot({ cwd: root }, inputs()));
  expect(snapshot.result.valid).toBe(false);
  expect(snapshot.resolved).toBeUndefined();
  const failures = snapshot.result.violations.filter((issue) => issue.rule === "landofile.load");
  expect(failures.map((issue) => issue.source)).toEqual([
    { file: join(root, ".lando.yml"), layer: "canonical", path: ["includes", 0] },
    { file: join(root, ".lando.local.yml"), layer: "local", path: ["includes", 0] },
  ]);
  expect(snapshot.result.violations.filter((issue) => issue.rule === "landofile.validation")).toMatchObject([
    { path: ["services", "web", "imgae"], scopes: ["fragment"], source: { file: join(root, "good.yml") } },
  ]);
});

test("only surviving assignment failures join independent failures", async () => {
  await writeFile(
    join(root, ".lando.yml"),
    `name: aggregate
services:
  web:
    environment: [OLD]
  api:
    environment: [KEEP]
includes: [missing.yml]
variants:
  - config:
      services:
        web:
          environment: !override [A=one, NEW]
`,
  );
  await writeFile(join(root, ".lando.local.yml"), "services:\n  web:\n    environment: [B=two]\n");
  const error = await failure();
  if (error._tag !== "LandofileLoadError") throw error;
  expect(error.failures).toHaveLength(3);
  expect(error.failures).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        issues: [expect.objectContaining({ path: ["services", "api", "environment", 0], line: 6 })],
      }),
      expect.objectContaining({ _tag: "LandofileIncludeError", path: ["includes", 0] }),
      expect.objectContaining({
        issues: [
          expect.objectContaining({
            path: ["variants", 0, "config", "services", "web", "environment", 1],
            line: 12,
            column: 42,
            reason: "environment.bare-entry",
          }),
        ],
      }),
    ]),
  );
});

test.each([
  ["./tasks.yml", 1],
  ["./other.yml", 2],
] as const)(
  "a malformed assignment rejects both tooling contributions with second source %s",
  async (second, count) => {
    const content = "tooling:\n  good: echo ok\n  bad:\n    cmd: echo bad\n    env: [BARE]\n";
    await writeFile(join(root, "tasks.yml"), content);
    await writeFile(join(root, "other.yml"), content);
    const recorder = createLoadFailureRecorder();
    const result = await Effect.runPromise(
      resolveToolingIncludes({
        appRoot: root,
        sourceRoot: root,
        recorder,
        loadScope: { env: {}, recipe: undefined, pendingSites: [], recorder },
        document: authored({
          includes: [
            { kind: "tooling", source: "./tasks.yml", namespace: "tools" },
            { kind: "tooling", source: second, namespace: "other" },
          ],
        }),
      }),
    );
    expect(recorder.failures).toHaveLength(count);
    for (const error of recorder.failures)
      expect(error).toMatchObject({ issues: [{ path: ["tooling", "bad", "env", 0] }] });
    expect(result.tooling.value).toEqual({});
    expect(result.defaults.size).toBe(0);
  },
);

test.each([
  [
    "services:\n  web:",
    { environment: ["BAD"], labels: ["=bad"], build: { args: ["NO"] } },
    ["services", "web"],
    [
      ["environment", 0],
      ["labels", 0],
      ["build", "args", 0],
    ],
  ],
  [
    "services:",
    { web: { environment: ["BAD"] }, api: { environment: ["BAD"] } },
    ["services"],
    [
      ["web", "environment", 0],
      ["api", "environment", 0],
    ],
  ],
] as const)(
  "generated assignments below %s keep distinct diagnostics at their expression",
  async (field, payload, path, destinations) => {
    const file = join(root, ".lando.yml");
    await writeFile(file, `name: aggregate\n${field} "{{ load('./generated.json') }}"\n`);
    await writeFile(join(root, "generated.json"), JSON.stringify(payload));
    const error = await failure();
    if (error._tag !== "LandofileLoadError") throw error;
    expect(error.failures).toHaveLength(destinations.length);
    for (const destination of destinations)
      expect(error.failures).toContainEqual(
        expect.objectContaining({
          _tag: "LandofileValidationError",
          issues: [
            expect.objectContaining({
              path: [...path, ...destination],
              source: expect.objectContaining({ file, path }),
            }),
          ],
        }),
      );
  },
);

test.each([
  ["generated", false],
  ["generated", true],
  ["escaped", true],
] as const)("assignment text remains %s literal with mixed overlay: %s", async (form, mixed) => {
  const file = join(root, ".lando.yml");
  const environment = form === "generated" ? `"{{ load('./generated.json') }}"` : `["A={{{{ 'B=C' }}"]`;
  await writeFile(
    file,
    `name: aggregate\nservices:\n  web:\n    image: alpine\n    environment: ${environment}\n`,
  );
  if (form === "generated") await writeFile(join(root, "generated.json"), JSON.stringify(["{{ 'A=B' }}"]));
  if (mixed)
    await writeFile(join(root, ".lando.local.yml"), "services:\n  web:\n    environment: {OTHER: value}\n");
  const compiled = await Effect.runPromise(loadLandofileLayers(root, file, inputs()));
  const literal = form === "generated" ? { "{{ 'A": "B' }}" } : { A: "{{ 'B=C' }}" };
  expect(compiled.document.services).toMatchObject({
    web: { environment: { ...literal, ...(mixed ? { OTHER: "value" } : {}) } },
  });
});

test.each([
  ["    build:\n      context: .\n      args:", ["build", "args"], "{{ app.name }}", undefined],
  ["    environment:", ["environment"], "{{ app.name }}", "environment.bare-entry"],
  ["    environment:", ["environment"], "${secret:QA_PAYLOAD}", "environment.bare-entry"],
  ["    environment:", ["environment"], "LOADED_NAME", "environment.bare-entry"],
] as const)(
  "diagnoses invalid loaded list data at %s (%j: %j) without using it as repair text",
  async (field, path, value, reason) => {
    const file = join(root, ".lando.yml");
    await writeFile(
      file,
      `name: aggregate\nservices:\n  web:\n    image: alpine\n${field} "{{ load('./generated.json') }}"\n`,
    );
    await writeFile(join(root, "generated.json"), JSON.stringify([value]));
    const error = await failure();
    if (error._tag !== "LandofileValidationError") throw error;
    const { result } = await Effect.runPromise(lintLandofileSnapshot({ cwd: root }, inputs()));
    for (const issues of [error.issues, result.violations]) {
      expect(issues).toMatchObject([
        { path: ["services", "web", ...path, 0], source: { file, path: ["services", "web", ...path] } },
      ]);
      expect(issues[0]?.reason).toBe(reason);
      if (reason === undefined) expect(issues[0]?.suggestion).toBeUndefined();
      else {
        expect(issues[0]?.suggestion).toContain("KEY=value");
        expect(issues[0]?.suggestion).not.toContain(value);
      }
    }
  },
);

test("offers a structural repair for a malformed assignment after decoding an authored escape", async () => {
  await writeFile(
    join(root, ".lando.yml"),
    'name: aggregate\nservices:\n  web:\n    image: alpine\n    environment: ["{{{{ app.name }}"]\n',
  );
  const error = await failure();
  if (error._tag !== "LandofileValidationError") throw error;
  expect(error.issues).toMatchObject([
    {
      path: ["services", "web", "environment", 0],
      reason: "environment.bare-entry",
      suggestion: expect.stringContaining("KEY=value"),
    },
  ]);
});

test("discards the entire later tooling contribution on a collision", async () => {
  await writeFile(join(root, "a.yml"), "tooling:\n  shared: first\n");
  await writeFile(join(root, "b.yml"), "tooling:\n  unique: second\n  shared: conflicting\n");
  const recorder = createLoadFailureRecorder();
  const result = await Effect.runPromise(
    resolveToolingIncludes({
      appRoot: root,
      sourceRoot: root,
      recorder,
      loadScope: { env: {}, recipe: undefined, pendingSites: [], recorder },
      document: authored({
        includes: [
          { kind: "tooling", source: "./a.yml", namespace: "tools" },
          { kind: "tooling", source: "./b.yml", namespace: "tools" },
        ],
      }),
    }),
  );
  expect(recorder.failures).toHaveLength(1);
  expect(recorder.failures[0]).toMatchObject({ _tag: "LandofileIncludeError", kind: "forbidden-field" });
  expect(Object.keys(result.tooling.value)).toEqual(["tools:shared"]);
  expect([...result.defaults.keys()]).toEqual(["tools:shared"]);
});

test("the direct tooling resolver fails with a tagged error for a tooling-only field", async () => {
  const exit = await Effect.runPromiseExit(
    resolveToolingIncludes({
      appRoot: root,
      sourceRoot: root,
      loadScope: { env: {}, recipe: undefined, pendingSites: [] },
      document: authored({ includes: [{ source: "./fragment.yml", namespace: "tools" }] }),
    }),
  );
  if (exit._tag !== "Failure") throw new Error("expected the tooling-only field to fail");
  const error = exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error;
  expect(error).toMatchObject({
    _tag: "LandofileIncludeError",
    kind: "forbidden-field",
    path: ["includes", 0],
    message: expect.stringContaining('tooling-only field "namespace"'),
  });
});

test.each(["recipe.missing", "recipe", "recipe[env.KEY]"])(
  "suppresses %s after a broken layer but evaluates env sites",
  async (expression) => {
    await writeFile(
      join(root, ".lando.yml"),
      `name: aggregate\nx-recipe: "{{ ${expression} }}"\nx-env: "{{ env.LANDO_TEST_UNSET_A }}"\n`,
    );
    await writeFile(join(root, ".lando.local.yml"), "services: [\n");
    const error = await failure();
    if (error._tag !== "LandofileLoadError") throw error;
    expect(error.failures.map((entry) => entry._tag)).toEqual([
      "LandofileParseError",
      "ConfigExpressionError",
    ]);
  },
);

test.each([
  ["env", "env.LANDO_TEST_UNSET"],
  ["recipe", "recipe.missing"],
])("retains structured authored paths for %s materialization failures", async (_kind, expression) => {
  await writeFile(join(root, ".lando.yml"), "name: aggregate\n");
  const file = join(root, ".lando.local.yml");
  await writeFile(file, `x-values:\n  "one.dot": "{{ ${expression} }}"\n`);
  expect(await failure()).toMatchObject({
    _tag: "ConfigExpressionError",
    source: { file, layer: "local", path: ["x-values", "one.dot"] },
    path: ["x-values", "one.dot"],
  });
  const snapshot = await Effect.runPromise(lintLandofileSnapshot({ cwd: root }, inputs()));
  expect(snapshot.result.violations.filter((issue) => issue.rule === "landofile.load")).toMatchObject([
    { path: ["x-values", "one.dot"], source: { file, layer: "local", path: ["x-values", "one.dot"] } },
  ]);
});

test("attributes invalid lando ranges to their authored layer field", async () => {
  await writeFile(join(root, ".lando.yml"), "name: aggregate\n");
  const file = join(root, ".lando.local.yml");
  await writeFile(file, "lando: invalid-range\n");
  expect(await failure()).toMatchObject({
    _tag: "LandofileParseError",
    sourceFile: file,
    sourcePath: ["lando"],
    layer: "local",
  });
  const snapshot = await Effect.runPromise(lintLandofileSnapshot({ cwd: root }, inputs()));
  expect(snapshot.result.violations.filter((issue) => issue.rule === "landofile.load")).toMatchObject([
    { path: ["lando"], source: { file, layer: "local", path: ["lando"] } },
  ]);
});

test("records an oversized layer and still inspects other layers and includes", async () => {
  await writeFile(join(root, ".lando.yml"), `#${"x".repeat(1024 * 1024)}\n`);
  await writeFile(join(root, ".lando.local.yml"), "includes: [./missing.yml]\n");
  const error = await failure();
  if (error._tag !== "LandofileLoadError") throw error;
  expect(error.failures).toMatchObject([
    { _tag: "LandofileParseError", filePath: join(root, ".lando.yml") },
    { _tag: "LandofileIncludeError", file: join(root, ".lando.local.yml"), path: ["includes", 0] },
  ]);
  expect(error.failures).toHaveLength(2);
});

test("skips malformed include requests without losing later authored indices", async () => {
  await writeFile(
    join(root, ".lando.yml"),
    "name: aggregate\nincludes:\n  - source: 42\n  - ./missing.yml\n",
  );
  const error = await failure();
  if (error._tag !== "LandofileLoadError") throw error;
  expect(error.failures).toHaveLength(2);
  expect(error.failures[1]).toMatchObject({ _tag: "LandofileIncludeError", path: ["includes", 1] });
});

test("attributes max depth to the crossing entry and still loads a shallower sibling", async () => {
  await writeFile(join(root, ".lando.yml"), "name: aggregate\nincludes: [./a0.yml, ./good.yml]\n");
  for (let index = 0; index < 10; index++)
    await writeFile(join(root, `a${index}.yml`), `includes: [./a${index + 1}.yml]\n`);
  await writeFile(join(root, "good.yml"), "services:\n  web:\n    imgae: typo\n");
  const snapshot = await Effect.runPromise(lintLandofileSnapshot({ cwd: root }, inputs()));
  expect(snapshot.result.violations.filter((issue) => issue.rule === "landofile.load")).toMatchObject([
    { path: ["includes", 0], source: { file: join(root, "a7.yml") } },
  ]);
  expect(snapshot.result.violations.filter((issue) => issue.rule === "landofile.validation")).toMatchObject([
    { source: { file: join(root, "good.yml") } },
  ]);
});

test("records every over-depth tooling sibling at its own authored entry", async () => {
  await writeFile(
    join(root, ".lando.yml"),
    "name: aggregate\nincludes:\n  - source: ./a0.yml\n    kind: tooling\n    namespace: tasks\n",
  );
  for (let index = 0; index < 8; index++)
    await writeFile(
      join(root, `a${index}.yml`),
      `includes:\n  - source: ./a${index + 1}.yml\n    kind: tooling\n    namespace: next\n`,
    );
  await writeFile(
    join(root, "a8.yml"),
    "includes:\n  - source: ./first.yml\n    kind: tooling\n    namespace: first\n  - source: ./second.yml\n    kind: tooling\n    namespace: second\n",
  );
  const error = await failure();
  expect(error._tag).toBe("LandofileLoadError");
  if (error._tag !== "LandofileLoadError") throw error;
  expect(error.failures).toHaveLength(2);
  expect(error.failures).toMatchObject([
    {
      _tag: "LandofileIncludeError",
      kind: "max-depth",
      file: join(root, "a8.yml"),
      path: ["includes", 0],
    },
    {
      _tag: "LandofileIncludeError",
      kind: "max-depth",
      file: join(root, "a8.yml"),
      path: ["includes", 1],
    },
  ]);
});

test("retires successful env and lando sites instead of publishing them as pending", async () => {
  await writeFile(
    join(root, ".lando.yml"),
    "name: aggregate\nlando: \"{{ default(env.VERSION, '^4') }}\"\nx-value: \"{{ default(env.VALUE, 'ready') }}\"\n",
  );
  const compiled = await Effect.runPromise(loadLandofileLayers(root, join(root, ".lando.yml"), inputs()));
  expect(compiled.pendingSites).toEqual([]);
  expect(compiled.document.lando).toBe("^4");
  expect(compiled.document["x-value"]).toBe("ready");
});

test.each([false, true])(
  "retains environment diagnostics with aggregate load error: %s",
  async (aggregate) => {
    await writeFile(
      join(root, ".lando.yml"),
      `name: aggregate\n${aggregate ? "includes: [./a.yml, ./b.yml]\n" : ""}services:\n  web:\n    environment: [BARE]\n`,
    );
    const error = await failure();
    const validation = {
      _tag: "LandofileValidationError",
      issues: [
        expect.objectContaining({
          path: ["services", "web", "environment", 0],
          reason: "environment.bare-entry",
          suggestion: expect.stringContaining("BARE={{ env.BARE }}"),
        }),
      ],
    };
    expect(error).toMatchObject(
      aggregate
        ? {
            _tag: "LandofileLoadError",
            failures: [validation, { _tag: "LandofileIncludeError" }, { _tag: "LandofileIncludeError" }],
          }
        : validation,
    );
  },
);

test.each([
  ["__proto__", "${HOME}", "environment.reserved-name"],
  ["", "${HOME}", "environment.empty-name"],
  ["__proto__", "{{ load('./missing-payload.txt') }}", "environment.reserved-name"],
  ["", "{{ env.MISSING }}", "environment.empty-name"],
])("a bad name %j is diagnosed instead of evaluating %j", async (key, text, reason) => {
  const canonical = join(root, ".lando.yml");
  const entry = `${key}=${text}`;
  await writeFile(
    canonical,
    `name: aggregate\nservices:\n  web:\n    image: alpine\n    environment: ["${entry}"]\n`,
  );
  const inspect = () => Effect.runPromise(composeLandofileRootLayers(root, inputs()));
  expect((await inspect()).merged.value.services).toEqual({ web: { image: "alpine", environment: [entry] } });
  const expected = {
    _tag: "LandofileValidationError",
    issues: [{ path: ["services", "web", "environment", 0], reason }],
  };
  expect(await failure()).toMatchObject(expected);
  await writeFile(join(root, ".lando.local.yml"), "services:\n  web:\n    environment: {B: two}\n");
  await expect(inspect()).rejects.toMatchObject(expected);
  expect(await failure()).toMatchObject(expected);
  const selected = await Effect.runPromise(
    loadLandofileLayers(root, canonical, { ...inputs(), overrides: { excludedServices: ["web"] } }),
  );
  expect(selected.document.services).toEqual({});
});

test("records a corrupt shared lock once and still visits local siblings in every layer", async () => {
  await writeFile(join(root, ".lando.yml"), "name: aggregate\nincludes: [./a.yml]\n");
  await writeFile(join(root, ".lando.local.yml"), "includes: [./b.yml]\n");
  await writeFile(join(root, ".lando.lock.yml"), "::: corrupt :::\n");
  const error = await failure();
  if (error._tag !== "LandofileLoadError") throw error;
  expect(error.failures.map((entry) => entry._tag)).toEqual([
    "LandofileParseError",
    "LandofileIncludeError",
    "LandofileIncludeError",
  ]);
});

test("continues nested tooling siblings after an incompatible entry", async () => {
  await writeFile(
    join(root, ".lando.yml"),
    "name: aggregate\nincludes:\n  - source: ./tasks.yml\n    kind: tooling\n    namespace: tasks\n",
  );
  await writeFile(
    join(root, "tasks.yml"),
    "includes:\n  - source: ./a.yml\n    kind: tooling\n    namespace: invalid\n    dir: forbidden\n  - source: ./b.yml\n    kind: tooling\n    namespace: missing\n",
  );
  const error = await failure();
  if (error._tag !== "LandofileLoadError") throw error;
  expect(error.failures).toMatchObject([
    {
      _tag: "LandofileValidationError",
      file: join(root, "tasks.yml"),
      issues: [{ path: ["includes", 0, "dir"] }],
    },
    { _tag: "LandofileIncludeError", file: join(root, "tasks.yml"), path: ["includes", 1] },
  ]);
});

test("does not diagnose a collision against an incomplete tooling contribution", async () => {
  await writeFile(
    join(root, "a.yml"),
    "includes:\n  - source: ./absent.yml\n    kind: tooling\n    namespace: missing\ntooling:\n  shared: first\n",
  );
  await writeFile(join(root, "b.yml"), "tooling:\n  shared: second\n");
  const recorder = createLoadFailureRecorder();
  const result = await Effect.runPromise(
    resolveToolingIncludes({
      appRoot: root,
      sourceRoot: root,
      recorder,
      loadScope: { env: {}, recipe: undefined, recorder },
      document: authored({
        includes: [
          { kind: "tooling", source: "./a.yml", namespace: "tools" },
          { kind: "tooling", source: "./b.yml", namespace: "tools" },
        ],
      }),
    }),
  );
  expect(recorder.failures).toHaveLength(1);
  expect(recorder.failures[0]).toMatchObject({ _tag: "LandofileIncludeError", kind: "fetch-failed" });
  expect(result.tooling.value).toMatchObject({ "tools:shared": "second" });
});

test("does not deduplicate eager failures with the same referenced path at different destinations", async () => {
  await writeFile(
    join(root, ".lando.yml"),
    "name: aggregate\nx-a: \"{{ load('../outside.yml') }}\"\nx-b: \"{{ load('../outside.yml') }}\"\n",
  );
  const snapshot = await Effect.runPromise(lintLandofileSnapshot({ cwd: root }, inputs()));
  expect(
    snapshot.result.violations.filter((issue) => issue.rule === "landofile.load").map((issue) => issue.path),
  ).toEqual([["x-a"], ["x-b"]]);
});
