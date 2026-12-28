import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { lintLandofile } from "../../src/lint.ts";
import { composeProjectLandofileDocument } from "../../src/root-compile.ts";
import { composeLandofileRootLayers, loadLandofileLayers } from "../../src/service.ts";
import { landofileSourceDigest } from "../../src/source-file.ts";
import { makeTestLandofilePorts, makeTestLandofileStateStore } from "../support.ts";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-assignments-"));
});
afterEach(() => rm(root, { recursive: true, force: true }));
const inputs = () => ({
  ports: makeTestLandofilePorts(root),
  stateStore: makeTestLandofileStateStore(),
  templates: { modules: [], context: { env: {}, scope: "test", bootstrapLevel: "minimal" as const } },
});
const write = (file: string, yaml: string) => Bun.write(join(root, file), yaml);
const load = () => Effect.runPromise(loadLandofileLayers(root, join(root, ".lando.yml"), inputs()));
const inspect = () => Effect.runPromise(composeLandofileRootLayers(root, inputs()));

test("project composition refuses a rejected key in a local include", async () => {
  const content = "services:\n  web:\n    image: alpine\n    container_name: web\n";
  const path = join(root, ".lando.yml");
  await expect(
    Effect.runPromise(
      composeProjectLandofileDocument(
        root,
        [
          {
            layer: { filePath: path, layer: "canonical", order: 3, basename: ".lando" },
            content: "name: forms\nincludes: [./base.yml]\n",
          },
        ],
        () => ({
          filePath: join(root, "base.yml"),
          content,
          digest: landofileSourceDigest(new TextEncoder().encode(content)),
        }),
      ),
    ),
  ).rejects.toMatchObject({ _tag: "ComposeKeyRejectedError" });
});

test.each([
  "",
  "variants: []\n",
  "variants:\n  - when: false\n    config: {}\n",
  "variants:\n  - config: {}\n",
])("assignment representation and excluded service validation are invariant with %j", async (variants) => {
  const canonical = join(root, ".lando.yml");
  await write(
    ".lando.yml",
    `name: forms\nservices:\n  web:\n    image: alpine\n    environment: [A=1]\n  ignored:\n    environment: [MALFORMED]\n${variants}`,
  );
  const { merged } = await inspect();
  expect(merged.value.services).toEqual({
    web: { image: "alpine", environment: ["A=1"] },
    ignored: { environment: ["MALFORMED"] },
  });
  await write(
    ".lando.yml",
    `name: forms\nservices:\n  web:\n    image: alpine\n    environment: [A=1]\n  ignored:\n    environment: [A=one, "{{ env.MISSING }}"]\n${variants}`,
  );
  const selected = () =>
    Effect.runPromise(
      loadLandofileLayers(root, canonical, { ...inputs(), overrides: { excludedServices: ["ignored"] } }),
    );
  expect(Object.keys((await selected()).document.services ?? {})).toEqual(["web"]);
  await write(".lando.local.yml", "services:\n  ignored:\n    environment: {B: two}\n");
  const compiled = await selected();
  expect(Object.keys(compiled.document.services ?? {})).toEqual(["web"]);
  expect(compiled.document.services).toMatchObject({
    web: { environment: { A: "1" } },
  });
});

test.each([
  { lower: "[B=1, BARE]", higher: '{B: "2"}', layer: "canonical", line: 5, index: 1, column: 24 },
  { lower: "[A=1, B=1, BARE]", higher: '{B: "2"}', layer: "canonical", line: 5, index: 2, column: 29 },
  { lower: "[A=1, BARE]", higher: '{B: "2"}', layer: "canonical", line: 5, index: 1, column: 24 },
  { lower: '{B: "2"}', higher: "[A=1, BARE]", layer: "local", line: 3, index: 1, column: 24 },
])(
  "a nonempty merge cannot hide a malformed $layer entry ($lower + $higher)",
  async ({ lower, higher, layer, line, index, column }) => {
    await write(
      ".lando.yml",
      `name: forms\nservices:\n  web:\n    image: alpine\n    environment: ${lower}\n`,
    );
    await write(".lando.local.yml", `services:\n  web:\n    environment: ${higher}\n`);
    const path = ["services", "web", "environment", index];
    const issue = {
      path,
      reason: "environment.bare-entry",
      line,
      column,
      source: { file: join(root, layer === "local" ? ".lando.local.yml" : ".lando.yml"), layer, path },
    };
    const error = { _tag: "LandofileValidationError", issues: [issue] };
    await expect(load()).rejects.toMatchObject(error);
    await expect(inspect()).rejects.toMatchObject(error);
    const lint = await Effect.runPromise(lintLandofile({ cwd: root }, inputs()));
    expect(lint.violations).toMatchObject([{ ...issue, scopes: ["fragment", "effective"] }]);
  },
);

test.each(["root", "include", "conditional"])(
  "an empty map inherits an intact malformed %s list",
  async (source) => {
    const file = source === "include" ? "base.yml" : ".lando.yml";
    const service = "services:\n  web:\n    environment: [A=1, BARE]\n";
    const condition =
      source === "conditional" ? "includes:\n  - source: ./missing.yml\n    when: false\n" : "";
    await write(
      ".lando.yml",
      `name: forms\n${source === "include" ? "includes: [base.yml]\n" : service}${condition}`,
    );
    if (source === "include") await write(file, service);
    await write(".lando.local.yml", "services:\n  web:\n    environment: {}\n");
    const { merged } = await inspect();
    expect(merged.value.services).toEqual({ web: { environment: ["A=1", "BARE"] } });
    const path = ["services", "web", "environment", 1];
    await expect(load()).rejects.toMatchObject({
      issues: [
        { path, source: { file: join(root, file), path }, column: 24, line: source === "include" ? 3 : 4 },
      ],
    });
  },
);

test.each([`{A: "{{ load('./missing.txt') }}"}`, `["{{ load('./missing.txt') }}"]`])(
  "clearing an assignment list never evaluates the payload of %s",
  async (entry) => {
    await write(
      ".lando.yml",
      `name: forms\nservices:\n  web:\n    image: alpine\n    environment: [A=1, ${entry}]\n`,
    );
    await write(".lando.local.yml", "services:\n  web:\n    environment: []\n");
    const expected = { web: { image: "alpine", environment: {} } };
    expect((await load()).document.services).toEqual(expected);
    expect((await inspect()).merged.value.services).toEqual({ web: { image: "alpine", environment: [] } });
    const lint = await Effect.runPromise(lintLandofile({ cwd: root }, inputs()));
    expect(lint.violations).toMatchObject([
      { path: ["services", "web", "environment", 1], scopes: ["fragment"] },
    ]);
  },
);

test.each([
  { prefix: "", index: 0 },
  { prefix: "A=1, ", index: 1 },
])("reports an invalid object assignment at index $index, not its nested load", async ({ prefix, index }) => {
  const canonical = join(root, ".lando.yml");
  await write(
    ".lando.yml",
    `name: forms\nservices:\n  web:\n    image: alpine\n    environment: [${prefix}{B: "{{ load('./missing.txt') }}"}]\n`,
  );
  const path = ["services", "web", "environment", index];
  await expect(load()).rejects.toMatchObject({
    _tag: "LandofileValidationError",
    issues: [{ path, source: { file: canonical, layer: "canonical", path } }],
  });
});

test.each([
  ["web:\n    environment: []", { web: { environment: {} } }],
  ["web:\n    environment: !reset", { web: {} }],
  ["web:\n    environment: !override {B: two}", { web: { environment: { B: "two" } } }],
  ["web: !override {image: alpine}", { web: { image: "alpine" } }],
  ["web: !reset", {}],
] as const)("a later %s clears even a mixed invalid variant", async (replacement, expected) => {
  await write(
    ".lando.yml",
    `name: forms
services:
  web:
    environment: [A=1]
variants:
  - config:
      services:
        web:
          environment: [B=2, BAD]
`,
  );
  await write(".lando.local.yml", `services:\n  ${replacement}\n`);
  expect((await load()).document.services).toEqual(expected);
  expect((await inspect()).merged.value.services).toEqual(
    replacement.endsWith("[]") ? { web: { environment: [] } } : expected,
  );
  const lint = await Effect.runPromise(lintLandofile({ cwd: root }, inputs()));
  expect(lint.violations).toMatchObject([
    {
      path: ["variants", 0, "config", "services", "web", "environment", 1],
      scopes: ["fragment"],
      line: 9,
      column: 30,
    },
  ]);
});

test.each(["{B: two}", "!override {B: two}"])(
  "a malformed tooling env expression survives an ordinary merge, not %s replacement",
  async (env) => {
    await write(
      ".lando.yml",
      'name: forms\ntooling:\n  task:\n    cmd: echo ok\n    env: [A=1, "{{ env.MISSING }}"]\n',
    );
    await write(".lando.local.yml", `tooling:\n  task:\n    env: ${env}\n`);
    const replacement = env.startsWith("!");
    const issue = {
      path: ["tooling", "task", "env", 1],
      line: 5,
      column: 16,
    };
    if (replacement) {
      expect((await load()).document.tooling?.task?.env).toEqual({ B: "two" });
      await inspect();
    } else {
      const error = {
        _tag: "LandofileValidationError",
        issues: [{ ...issue, rule: "unsupported-expression" }],
      };
      await expect(load()).rejects.toMatchObject(error);
      await expect(inspect()).rejects.toMatchObject(error);
    }
    const lint = await Effect.runPromise(lintLandofile({ cwd: root }, inputs()));
    expect(lint.violations).toMatchObject([
      { ...issue, scopes: replacement ? ["fragment"] : ["fragment", "effective"] },
    ]);
  },
);

test.each([
  ["42", "=empty", false],
  ["__proto__", "__proto__=bad", false],
  ["42", '"{{ env.MISSING }}"', false],
  ['"__proto__=${HOME}"', '"=${HOME}"', true],
  ['""', "=empty", false],
  ['"=x"', "=empty", false],
  ['"={{ env.MISSING }}"', "=empty", false],
])(
  "lint reports each defect in labels (%s) and arguments (%s) once at its authored index",
  async (label, arg, hasValueRefusals) => {
    await write(
      ".lando.yml",
      `name: forms\nservices:\n  web:\n    image: alpine\n    labels: [tier=web, ${label}]\n    build:\n      args: [A=1, ${arg}]\n`,
    );
    await write(
      ".lando.local.yml",
      "services:\n  web:\n    labels: [other]\n    build:\n      args: [B=2]\n",
    );
    const lint = await Effect.runPromise(lintLandofile({ cwd: root }, inputs()));
    expect(lint.violations).toHaveLength(hasValueRefusals ? 4 : 2);
    for (const [field, line, column] of [
      [["labels"], 5, 24],
      [["build", "args"], 7, 19],
    ] as const) {
      const path = ["services", "web", ...field, 1];
      const location = {
        path,
        line,
        column,
        source: { path, file: join(root, ".lando.yml"), layer: "canonical" },
        scopes: ["fragment", "effective"],
      };
      expect(lint.violations).toContainEqual(expect.objectContaining(location));
      if (hasValueRefusals) {
        expect(lint.violations).toContainEqual(
          expect.objectContaining({ ...location, rule: "landofile.validation" }),
        );
        expect(lint.violations).toContainEqual(
          expect.objectContaining({ ...location, rule: "landofile.load", reason: "unsupported-expression" }),
        );
      }
    }
  },
);

test.each([
  ["environment", "{{ env.KEY }}=value"],
  ["labels", "{{ env.LABEL }}"],
])("a real key expression under %s is rejected eagerly even with an override", async (field, entry) => {
  await write(
    ".lando.yml",
    `name: forms\nservices:\n  web:\n    image: alpine\n    ${field}: ["${entry}"]\n`,
  );
  await write(".lando.local.yml", `services:\n  web:\n    ${field}: !override [B=2]\n`);
  await expect(load()).rejects.toMatchObject({
    _tag: "LandofileValidationError",
    issues: [{ path: ["services", "web", field, 0], rule: "unsupported-expression" }],
  });
});
