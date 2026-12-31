import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { lintLandofile } from "../src/lint.ts";
import { makeTestLandofilePorts, makeTestLandofileStateStore } from "./support.ts";

let cwd: string;
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "lando-lint-assignments-"));
});
afterEach(() => rm(cwd, { recursive: true, force: true }));
const write = (file: string, content: string) => Bun.write(join(cwd, file), content);
const lint = () =>
  Effect.runPromise(
    lintLandofile(
      { cwd },
      {
        ports: makeTestLandofilePorts(cwd),
        stateStore: makeTestLandofileStateStore(),
        templates: { modules: [], context: { env: {}, scope: "test", bootstrapLevel: "minimal" } },
      },
    ),
  );

test.each([
  ['"__proto__=${HOME}"', "environment.reserved-name"],
  ['"=${HOME}"', "environment.empty-name"],
  ['"={{ text(1) }}"', "environment.empty-name"],
] as const)("reports the bad name and expression separately for %s", async (entry, reason) => {
  for (const [prefix, path] of [
    ["tooling:\n  task:\n    cmd: echo ok\n    env:", ["tooling", "task", "env", 0]],
    ["services:\n  web:\n    environment:", ["services", "web", "environment", 0]],
  ] as const) {
    await write(".lando.yml", `name: lint-parity\n${prefix}\n      - ${entry}\n`);
    await rm(join(cwd, ".lando.local.yml"), { force: true });
    for (const replacement of [undefined, "[]", "!override [B=2]", "!reset"]) {
      if (replacement !== undefined) await write(".lando.local.yml", `${prefix} ${replacement}\n`);
      const result = await lint();
      const location = {
        path,
        source: { file: join(cwd, ".lando.yml"), layer: "canonical", path },
        line: prefix.split("\n").length + 2,
        column: 7,
        scopes: replacement === undefined ? ["fragment", "effective"] : ["fragment"],
      };
      expect(result.violations).toHaveLength(2);
      expect(result.violations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            ...location,
            rule: "landofile.validation",
            reason,
            suggestion: expect.stringContaining("KEY=value"),
          }),
          expect.objectContaining({ ...location, rule: "landofile.load", reason: "unsupported-expression" }),
        ]),
      );
    }
  }
});

test.each(["={{ load('missing') }}", "={{ text(load('missing')) }}", "=$${HOME}"])(
  "lint reports only the bad name for the unevaluated entry %s",
  async (entry) => {
    await write(".lando.yml", `name: lint-parity\nservices:\n  web:\n    environment: ["${entry}"]\n`);
    expect((await lint()).violations).toMatchObject([
      {
        path: ["services", "web", "environment", 0],
        reason: "environment.empty-name",
        scopes: ["fragment", "effective"],
      },
    ]);
  },
);

test.each([false, true])("lint scopes both assignment defects when variant selection is %s", async (when) => {
  await write(
    ".lando.yml",
    `name: forms\nservices:\n  web:\n    image: alpine\nvariants:\n  - when: ${when}\n    config:\n      services:\n        web:\n          environment: ["=\${HOME}"]\n`,
  );
  const result = await lint();
  const path = ["variants", 0, "config", "services", "web", "environment", 0];
  const location = {
    path,
    source: { path, file: join(cwd, ".lando.yml"), layer: "canonical" },
    line: 10,
    column: 25,
    scopes: when ? ["fragment", "effective"] : ["fragment"],
  };
  expect(result.violations).toHaveLength(2);
  expect(result.violations).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        ...location,
        rule: "landofile.validation",
        reason: "environment.empty-name",
      }),
      expect.objectContaining({ ...location, rule: "landofile.load", reason: "unsupported-expression" }),
    ]),
  );
});

test("reports both causes once per authored entry in a tooling fragment included under two namespaces", async () => {
  await write(
    ".lando.yml",
    `name: lint-tooling
includes:
  - source: ./frag.yml
    kind: tooling
    namespace: first
  - source: ./frag.yml
    kind: tooling
    namespace: second
`,
  );
  await write(
    "frag.yml",
    'tooling:\n  hello:\n    cmd: echo hi\n    env:\n      - "=${HOME}"\n      - "__proto__=${USER}"\n',
  );
  const result = await lint();
  expect(result.violations).toHaveLength(4);
  for (const [index, reason] of ["environment.empty-name", "environment.reserved-name"].entries()) {
    const path = ["tooling", "hello", "env", index];
    const location = {
      path,
      source: { file: join(cwd, "frag.yml"), layer: "canonical", path },
      line: 5 + index,
      column: 7,
      scopes: ["fragment", "effective"],
    };
    expect(result.violations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ...location, rule: "landofile.validation", reason }),
        expect.objectContaining({ ...location, rule: "landofile.load", reason: "unsupported-expression" }),
      ]),
    );
  }
});

test.each([
  ["environment", "", "Environment names cannot be empty.", "{{ env.MISSING }}"],
  ["environment", "A=B", 'Environment names cannot contain "="', "{{ env.MISSING }}"],
  ["labels", "", "Label names cannot be empty.", "{{ load('missing') }}"],
  ["labels", "__proto__", "is reserved", "{{ env.MISSING }}"],
  ["build.args", "", "Build argument names cannot be empty.", "{{ load('missing') }}"],
  ["build.args", "__proto__", "is reserved", "{{ env.MISSING }}"],
  ["build.args", "A=B", 'Build argument names cannot contain "="', "{{ env.MISSING }}"],
] as const)(
  "locates invalid %s map key %j without evaluating its value",
  async (field, key, message, value) => {
    const fieldPath = field.split(".");
    const yaml = fieldPath.join(":\n      ");
    const fieldKey = JSON.stringify(key);
    await write(
      ".lando.yml",
      `name: lint-assignments\nservices:\n  web:\n    image: alpine\n    ${yaml}: {${fieldKey}: "${value}"}\n`,
    );
    const path = ["services", "web", ...fieldPath, key];
    const finding = {
      path,
      source: { path, file: join(cwd, ".lando.yml"), layer: "canonical" },
      line: 4 + fieldPath.length,
      column: 5 + (fieldPath.length - 1) * 2 + (fieldPath.at(-1)?.length ?? 0) + 3,
      message: expect.stringContaining(message),
    };
    expect((await lint()).violations).toMatchObject([{ ...finding, scopes: ["fragment", "effective"] }]);

    // A normal overlay retains the bad name, while a replacement removes it from the load.
    for (const [replacement, scopes] of [
      ["[VALID=]", ["fragment", "effective"]],
      ["!override [VALID=]", ["fragment"]],
    ] as const) {
      await write(".lando.local.yml", `services:\n  web:\n    ${yaml}: ${replacement}\n`);
      expect((await lint()).violations).toMatchObject([{ ...finding, scopes }]);
    }
  },
);

test("lint reports a refused assignment map value only in its fragment", async () => {
  await write(
    ".lando.yml",
    'name: lint-assignments\nservices:\n  web:\n    build:\n      args: {"A=B": "${HOME}"}\n',
  );
  const path = ["services", "web", "build", "args", "A=B"];
  expect((await lint()).violations).toMatchObject([
    { path, rule: "landofile.validation", scopes: ["fragment", "effective"] },
    { path, rule: "landofile.load", reason: "unsupported-expression", scopes: ["fragment"] },
  ]);
});

test("lint evaluates label map values when the key contains an equals sign", async () => {
  await write(
    ".lando.yml",
    'name: lint-assignments\nservices:\n  web:\n    labels: {"A=B": "{{ env.MISSING }}"}\n',
  );
  expect((await lint()).violations).toMatchObject([
    {
      path: ["services", "web", "labels", "A=B"],
      reason: "ConfigExpressionError",
      suggestion: expect.stringContaining("Set MISSING"),
    },
  ]);
});
