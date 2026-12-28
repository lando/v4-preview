import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emitLandofileYaml } from "@lando/sdk/landofile";
import { selectRecipeVariants } from "@lando/sdk/recipes";
import { ServiceName } from "@lando/sdk/schema";
import { Effect, Result } from "effect";
import { lintLandofileSnapshot } from "../src/lint.ts";
import { provenanceOf } from "../src/provenance.ts";
import { loadLandofileLayers } from "../src/service.ts";
import { authoredRecipe } from "./include-pipeline.ts";
import { makeTestLandofilePorts, makeTestLandofileStateStore } from "./support.ts";
import { approvedTypeScriptFixture } from "./typescript-approval-fixture.ts";

let root = "";
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-variants-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
const write = (content: string, file = ".lando.yml") => writeFile(join(root, file), content);
const inputs = (env: Readonly<Record<string, string>> = {}) => ({
  ports: makeTestLandofilePorts(root),
  stateStore: makeTestLandofileStateStore(),
  templates: { modules: [], context: { env, scope: "landofile", bootstrapLevel: "app" as const } },
});
const load = (env?: Readonly<Record<string, string>>) =>
  Effect.runPromise(loadLandofileLayers(root, join(root, ".lando.yml"), inputs(env)));

test("folds each selected config after its file and before the next layer", async () => {
  await write(`name: demo
services:
  web:
    image: base
    environment:
      REMOVE: old
      WINNER: base
      LOCAL: base
    depends_on: [db]
    routes: [base.test]
variants:
  - config:
      services:
        web:
          image: first
          environment:
            REMOVE: !reset
            WINNER: first
          routes: !override
            - hostname: first.test
          depends_on: [cache]
  - when: true
    config:
      services:
        web:
          environment:
            WINNER: second
            LOCAL: second
          routes:
            - hostname: second.test
          depends_on: [db, queue]
`);
  await write("services:\n  web:\n    environment:\n      LOCAL: local\n", ".lando.local.yml");
  expect((await load()).document).toEqual({
    name: "demo",
    services: {
      [ServiceName.make("web")]: {
        image: "first",
        environment: { WINNER: "second", LOCAL: "local" },
        routes: [{ hostname: "first.test" }, { hostname: "second.test" }],
        depends_on: [{ service: "db" }, { service: "cache" }, { service: "queue" }],
      },
    },
  });
});

for (const lower of ["own", "include"]) {
  test.each([
    { base: { A: "1" }, overlay: { B: "2" } },
    { base: { A: "1" }, overlay: ["B=2"] },
    { base: ["A=1"], overlay: { B: "2" } },
    { base: ["A=1"], overlay: ["B=2"] },
  ])(
    `variant merges environment and labels by name over ${lower}: $base then $overlay`,
    async ({ base, overlay }) => {
      const settings = { services: { web: { image: "alpine", environment: base, labels: base } } };
      if (lower === "include") await write(emitLandofileYaml(settings), "base.yml");
      const fragment = {
        name: "demo",
        ...(lower === "own" ? settings : { includes: ["base.yml"] }),
        variants: [{ config: { services: { web: { environment: overlay, labels: overlay } } } }],
      };
      await write(emitLandofileYaml(fragment));
      const document = (await load()).document;
      expect(document.services?.[ServiceName.make("web")]).toMatchObject({
        environment: { A: "1", B: "2" },
        labels: { A: "1", B: "2" },
      });
      if (lower === "own") expect(Result.getOrThrow(selectRecipeVariants(fragment, {}))).toEqual(document);
    },
  );
}

test.each(["include", "variant"])(
  "an empty list clears service assignments across a %s boundary",
  async (kind) => {
    const base = { services: { web: { environment: ["A=1"], labels: ["A=1"], build: { args: ["A=1"] } } } };
    const clear = { services: { web: { environment: [], labels: [], build: { args: [] } } } };
    if (kind === "include") await write(emitLandofileYaml(base), "base.yml");
    await write(
      emitLandofileYaml({
        name: "demo",
        ...(kind === "include"
          ? { includes: ["base.yml"], ...clear }
          : { ...base, variants: [{ config: clear }] }),
      }),
    );
    expect((await load()).document.services?.[ServiceName.make("web")]).toMatchObject({
      environment: {},
      labels: {},
      build: { args: {} },
    });
  },
);

test("an override list still replaces and an inactive malformed list is not normalized", async () => {
  await write(`name: demo
services:
  web:
    image: alpine
    environment: [A=1]
variants:
  - config:
      services:
        web:
          environment: !override [B=2]
  - when: false
    config:
      services:
        web:
          environment: [BAD]
`);
  expect((await load()).document.services?.[ServiceName.make("web")]?.environment).toEqual({ B: "2" });
});

test("an invalid assignment points to the selected variant in the original file", async () => {
  await write(`name: demo
variants:
  - config:
      services:
        web:
          image: alpine
          environment:
            - BAD
`);
  const path = ["variants", 0, "config", "services", "web", "environment", 0];
  const issue = {
    path,
    reason: "environment.bare-entry",
    line: 8,
    column: 13,
    source: { file: join(root, ".lando.yml"), path },
  };
  await expect(load()).rejects.toMatchObject({ _tag: "LandofileValidationError", issues: [issue] });
  const { result } = await Effect.runPromise(lintLandofileSnapshot({ cwd: root }, inputs()));
  expect(result.violations).toMatchObject([{ ...issue, scopes: ["fragment", "effective"] }]);
});

test("retains the winning pending site's authored identity and rebases only its destination", async () => {
  await write(
    emitLandofileYaml({
      name: "demo",
      variants: ["first", "last"].map((label) => ({
        config: {
          services: {
            web: {
              command: `${label} {{ service.port }}`,
              environment: ["MODE={{ env.MODE }}", "PASSWORD=${secret:PASS}"],
            },
          },
        },
      })),
    }),
  );
  const result = await load({ MODE: "prod" });
  expect(result.document.services).toMatchObject({
    web: {
      command: "last {{ service.port }}",
      environment: { MODE: "prod", PASSWORD: { _tag: "SecretRef", reference: "PASS" } },
    },
  });
  expect(result.pendingSites).toMatchObject([
    {
      path: ["services", "web", "command"],
      source: {
        file: join(root, ".lando.yml"),
        path: ["variants", 1, "config", "services", "web", "command"],
      },
    },
  ]);
});

test("a fragment uses merged recipe options and records the condition even when disabled", async () => {
  await write(
    emitLandofileYaml({
      name: "demo",
      recipe: authoredRecipe({ testing: false }),
      includes: ["part.yml"],
      "x-file": "root",
    }),
  );
  await write("recipe:\n  options:\n    testing: true\n", ".lando.local.yml");
  await write(
    `variants:
  - when: "{{ recipe.testing }}"
    config:
      x-enabled: true
      x-file: fragment
  - when: "{{ boolean(env.FLAG) }}"
    config:
      x-mode: enabled
  - when: false
    config:
      x-unread: "{{ load('missing.txt') }}"
      x-unused: "{{ import('missing.pem') }}"
`,
    "part.yml",
  );
  for (const FLAG of ["0", "1"]) {
    const result = await load({ FLAG });
    expect(result.document).toMatchObject({ "x-enabled": true, "x-file": "root" });
    expect(result.document["x-mode"]).toBe(FLAG === "1" ? "enabled" : undefined);
    expect(provenanceOf(result)?.environmentDependencies).toEqual({ _tag: "Names", names: ["FLAG"] });
    expect(result.pendingSites).toEqual([]);
  }
});

test("lint checks disabled config at the original file coordinates without loading files", async () => {
  await write(`name: demo
variants:
  - when: false
    config:
      services:
        web:
          image: "{{ service.port }}"
          environment:
            API_TOKEN: private-credential
          imaginary: true
      x-data: "{{ load('missing') }}"
      x-invalid: "{{ import('missing.pem') }}"
`);
  const { result } = await Effect.runPromise(lintLandofileSnapshot({ cwd: root }, inputs()));
  const path = ["variants", 0, "config", "services", "web"];
  expect(result.violations.map(({ source, line, column }) => [source?.path, line, column])).toEqual(
    expect.arrayContaining([
      [[...path, "image"], 7, 11],
      [[...path, "imaginary"], 10, 11],
      [[...path, "environment", "API_TOKEN"], 9, 13],
      [["variants", 0, "config", "x-invalid"], 12, 7],
    ]),
  );
  expect(result.violations.some(({ path }) => path.at(-1) === "x-data")).toBe(false);
});

test("only selected payload files and environment reads become dependencies", async () => {
  await write("selected", "value.txt");
  await write(`name: demo
variants:
  - when: "{{ boolean(env.FLAG) }}"
    config:
      x-data: "{{ load('value.txt') }}"
      x-mode: "{{ env.MODE }}"
`);
  for (const FLAG of ["0", "1"]) {
    const result = await load({ FLAG, MODE: "prod" });
    const provenance = provenanceOf(result);
    expect(result.document["x-data"]).toBe(FLAG === "1" ? "selected" : undefined);
    expect(provenance?.referencedFiles.map(({ absolutePath }) => absolutePath)).toEqual(
      FLAG === "1" ? [join(root, "value.txt")] : [],
    );
    expect(provenance?.environmentDependencies).toEqual({
      _tag: "Names",
      names: FLAG === "1" ? ["FLAG", "MODE"] : ["FLAG"],
    });
  }
});

test.each(["name", "lando", "recipe", "includes", "variants"])(
  "rejects %s in a disabled variant",
  async (field) => {
    await write(`name: demo\nvariants:\n  - when: false\n    config:\n      ${field}: bad\n`);
    await expect(load()).rejects.toMatchObject({
      issues: [
        expect.objectContaining({ path: ["variants", 0, "config", field], suggestion: expect.any(String) }),
      ],
    });
  },
);

test.each(["{{ app.name }}", "prefix {{ true }}", "{{ env.STRING }}", "{{ load('missing') }}"])(
  "rejects an invalid condition at its authored site: %s",
  async (when) => {
    await write(`name: demo\nvariants:\n  - when: "${when}"\n    config: {}\n`);
    const { result } = await Effect.runPromise(
      lintLandofileSnapshot({ cwd: root }, inputs({ STRING: "true" })),
    );
    expect(result.violations).toContainEqual(
      expect.objectContaining({ rule: "landofile.load", path: ["variants", 0, "when"] }),
    );
  },
);

test("an approved TypeScript layer supplies plain variants", async () => {
  await write("name: demo\n");
  await write(`export default {variants:[{when:true,config:{"x-ts": "active"}}]};`, ".lando.local.ts");
  const result = await Effect.runPromise(
    loadLandofileLayers(root, join(root, ".lando.yml"), inputs()).pipe(
      Effect.provide(approvedTypeScriptFixture(root)),
    ),
  );
  expect(result.document["x-ts"]).toBe("active");
});

test("whole-file rendering precedes selection and escaped openers decode once", async () => {
  await write(`template: lando
name: demo
variants:
  - when: {{ boolean(env.ENABLE) }}
    config:
      x-text: "{{{{ env.UNREAD }}"
`);
  expect((await load({ ENABLE: "1" })).document["x-text"]).toBe("{{ env.UNREAD }}");
});
