import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeConfigTranslators } from "@lando/lando3";
import { LANDOFILE_LEADING_COMMENT_BLOCKS } from "@lando/sdk/landofile";
import type { ConfigTranslatorShape } from "@lando/sdk/services";
import { serviceTypeFacts } from "@lando/service-lando";
import { Effect } from "effect";
import { loadLando3TranslatorPorts } from "../core/src/recipes/lando3-ports.ts";
import { scanLando3Apps } from "./report-lando3-apps-data.ts";
import { lintConverted } from "./report-lando3-apps-lint.ts";

const fixtures: string[] = [];
const fixture = async () => {
  const root = await mkdtemp(join(tmpdir(), "report-lando3-test-"));
  fixtures.push(root);
  return root;
};
afterEach(async () => {
  for (const root of fixtures.splice(0)) await rm(root, { recursive: true, force: true });
});

const legacy = "name: example-app\nservices: {web: {api: 3, type: nginx}}\n";
const run = (...args: readonly string[]) =>
  Bun.spawnSync([process.execPath, "run", join(import.meta.dir, "report-lando3-apps.ts"), ...args]);

test("scans explicit pruned roots and counts overlapping roots only once", async () => {
  const root = await fixture();
  const outside = await fixture();
  await writeFile(join(outside, ".lando.yml"), legacy);
  await writeFile(join(root, ".lando.yml"), legacy);
  for (const name of ["nested", "vendor", "core4", ".tmp", "v4"]) await mkdir(join(root, name));
  await writeFile(join(root, "nested", ".lando.yml"), legacy);
  await writeFile(join(root, "nested", ".lando.local.yml"), "recipe: lamp\nconfig: {}\n");
  await writeFile(join(root, "v4", ".lando.yml"), "name: example-v4\nservices: {web: {type: nginx}}\n");
  for (const name of ["vendor", "core4", ".tmp"]) {
    await writeFile(join(root, name, ".lando.yml"), legacy.replace("web:", `${name}-web:`));
  }
  if (process.platform !== "win32") await symlink(outside, join(root, "symlink-app"), "dir");
  const result = run(
    root,
    join(root, "nested"),
    join(root, "vendor"),
    join(root, "core4"),
    "--exclude-dir",
    "core4",
    "--format=json",
  );
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout.toString())).toMatchObject({
    appsFound: 4,
    copiesFolded: 0,
    fileCombinations: { ".lando.yml": 3, ".lando.yml+.lando.local.yml": 1 },
    recipeFiles: { "<none>": 3, ".lando.local.yml": 1 },
    skipped: { "no-legacy-match": 1 },
  });
});

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "counts an unreadable explicit root only once when also reached from its parent",
  async () => {
    const root = await fixture();
    const child = join(root, "locked");
    await mkdir(child);
    await chmod(child, 0o111);
    try {
      const result = run(root, child, "--format=json");
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout.toString()).skipped).toEqual({ "unreadable-directory": 1 });
    } finally {
      await chmod(child, 0o700);
    }
  },
);

test("counts distinct unparseable sets before translation, even with a detectable layer", async () => {
  const root = await fixture();
  for (const [name, layers] of [
    ["a", { ".lando.yml": "config: [\n" }],
    ["b", { ".lando.yml": "config: [\n" }],
    ["c", { ".lando.yml": legacy, ".lando.local.yml": "config: [\n" }],
    ["d", { ".lando.yml": legacy }],
    [
      "e",
      {
        ".lando.yml":
          'name: native-app\nservices:\n  web:\n    type: nginx\n    environment:\n      "": value\n',
      },
    ],
  ] as const) {
    await mkdir(join(root, name));
    for (const [file, content] of Object.entries(layers)) await writeFile(join(root, name, file), content);
  }
  const result = run(root, "--lint", "--format=json");
  expect(result.exitCode).toBe(0);
  const report = JSON.parse(result.stdout.toString());
  expect(report).toMatchObject({
    appsFound: 1,
    copiesFolded: 0,
    unparseable: 2,
    reasons: { unparseable: { "unparseable-layer": 2 } },
    outcomes: { converted: 1, blocked: 0, refused: 0, crashed: 0 },
    lint: { outcomes: { valid: 1, invalid: 0, incomplete: 0, failed: 0 } },
  });
  expect(report.skipped).toEqual({ "no-legacy-match": 1 });
});

test("counts a partial Landofile set once without translating or linting it", async () => {
  const root = await fixture();
  const outside = await fixture();
  for (const name of ["partial", "complete"]) await mkdir(join(root, name));
  await writeFile(join(root, "complete", ".lando.yml"), legacy);
  await writeFile(join(root, "partial", ".lando.yml"), legacy.replace("nginx", "mysql:5.7"));
  for (const layer of ["local", "user"])
    await writeFile(join(root, "partial", `.lando.${layer}.yml`), Buffer.alloc(1_048_577, 32));
  if (process.platform !== "win32") {
    await writeFile(join(outside, ".lando.yml"), legacy);
    await symlink(join(outside, ".lando.yml"), join(root, "partial", ".lando.dist.yml"));
  }
  const result = run(root, "--lint", "--format=json");
  expect(result.exitCode).toBe(0);
  const report = JSON.parse(result.stdout.toString());
  expect(report).toMatchObject({
    appsFound: 1,
    unreadable: 1,
    fileCombinations: { ".lando.yml": 1 },
    outcomes: { converted: 1, blocked: 0, refused: 0, crashed: 0 },
    diagnostics: { missingVersions: {} },
    lint: { outcomes: { valid: 1, invalid: 0, incomplete: 0, failed: 0 } },
  });
  expect(report.reasons.unreadable).toEqual({
    "oversized-layer": 1,
    ...(process.platform === "win32" ? {} : { "unsafe-layer": 1 }),
  });
});

test("leaves out apps a translator only finds possible", async () => {
  const root = await fixture();
  await writeFile(join(root, ".lando.yml"), "name: example\nservices: {web: {type: nginx}}\n");
  const translator: ConfigTranslatorShape = {
    id: "lando3",
    summary: "",
    inputKinds: [],
    detect: ({ documents }) =>
      Effect.succeed([
        {
          translator: "lando3",
          sourceIds: documents.map(({ sourceId }) => sourceId),
          confidence: "possible",
          summary: "",
        },
      ]),
    translate: () => Effect.die("not a Lando 3 app"),
  };
  const { report } = await scanLando3Apps(translator, {
    roots: [root],
    exclude: new Set(),
    lint: false,
    showPaths: false,
  });
  expect(report.appsFound).toBe(0);
  expect(report.skipped).toEqual({ "no-legacy-match": 1 });
});

test.each([
  ["lando: ^4", "name: example\nlando: ^4\nrouter:\n  httpPort: 8080\n"],
  ["lando: ^4 and a plain recipe name", "name: example\nlando: ^4\nrecipe: lamp\n"],
  ["a Lando 4 recipe block", "name: example\nrecipe: {id: lamp}\nrouter: {httpPort: 8080}\n"],
  [
    "the header Lando 4 writes",
    `${LANDOFILE_LEADING_COMMENT_BLOCKS["editor-schema"][0]}\nname: example\nrouter: {httpPort: 8080}\n`,
  ],
])("leaves out an app whose Landofile has %s", async (_mark, content) => {
  const root = await fixture();
  await writeFile(join(root, ".lando.yml"), content);
  const report = JSON.parse(run(root, "--format=json").stdout.toString());
  expect(report.appsFound).toBe(0);
  expect(report.skipped).toEqual({ "already-lando4": 1 });
});

const lando4 = "name: example\nlando: ^4\nrouter:\n  httpPort: 8080\n";
test.each<[string, Record<string, string>, boolean]>([
  [
    "a Lando 3 file under a Lando 4 one",
    { ".lando.yml": "name: example\nrecipe: lamp\n", ".lando.local.yml": "lando: ^4\n" },
    true,
  ],
  [
    "settings split over two Lando 4 files",
    {
      ".lando.base.yml": "services:\n  web:\n    tls:\n      cert:\n        file: /a\n",
      ".lando.yml": `${lando4}services:\n  web:\n    type: nginx\n    tls:\n      cert:\n        key: /b\n`,
    },
    false,
  ],
  [
    "a leftover .lando.recipe.yml beside a Lando 4 file",
    { ".lando.yml": lando4, ".lando.recipe.yml": "recipe: lamp\nconfig: {}\n" },
    false,
  ],
  [
    "lando: ^4 only in .lando.recipe.yml",
    {
      ".lando.yml": "name: example\nproxy:\n  web:\n    - example.test\n",
      ".lando.recipe.yml": "lando: ^4\n",
    },
    true,
  ],
  [
    "a TypeScript main file",
    { ".lando.ts": "throw new Error();\n", ".lando.local.yml": "router:\n  httpPort: 8080\n" },
    false,
  ],
])("judges an app by all its files: %s", async (_case, files, isLando3) => {
  const root = await fixture();
  for (const [name, content] of Object.entries(files)) await writeFile(join(root, name), content);
  const report = JSON.parse(run(root, "--format=json").stdout.toString());
  expect(report.appsFound).toBe(isLando3 ? 1 : 0);
  expect(report.skipped).toEqual(isLando3 ? {} : { "already-lando4": 1 });
});

test("converts the Lando 3 file of an app whose main file is already Lando 4", async () => {
  const root = await fixture();
  await writeFile(
    join(root, ".lando.yml"),
    "name: example\nlando: ^4\nservices:\n  web:\n    type: php:8.3\n",
  );
  await writeFile(
    join(root, ".lando.local.yml"),
    "services: {web: {overrides: {environment: {LOCAL: 'yes'}}}}\n",
  );
  const translator = await makeConfigTranslators(
    await loadLando3TranslatorPorts(serviceTypeFacts, undefined, {}),
  ).get("lando3")?.();
  if (translator === undefined) throw new Error("missing lando3 translator");
  const seen: unknown[] = [];
  const { report } = await scanLando3Apps(
    {
      ...translator,
      translate: (input) => {
        if (input._tag === "landofile-document-set")
          seen.push(...input.currentLowerV4Fragments.map(({ layerId }) => layerId));
        return translator.translate(input);
      },
    },
    { roots: [root], exclude: new Set(), lint: true, showPaths: false },
  );
  expect(seen).toEqual(["canonical"]);
  expect(report).toMatchObject({ outcomes: { converted: 1 }, lint: { outcomes: { valid: 1 } } });
});

test("counts a Lando 3 app that sets lando: ^4", async () => {
  const root = await fixture();
  await writeFile(join(root, ".lando.yml"), `lando: ^4\n${legacy}`);
  const report = JSON.parse(run(root, "--format=json").stdout.toString());
  expect(report.appsFound).toBe(1);
});

test("reports a crash before detection without counting an app", async () => {
  const root = await fixture();
  await writeFile(join(root, ".lando.yml"), legacy);
  const { report, exitCode } = await scanLando3Apps(
    {
      id: "lando3",
      summary: "",
      inputKinds: [],
      detect: () => Effect.die(new TypeError("fixture-private-crash-message")),
      translate: () => Effect.die("unreached"),
    },
    { roots: [root], exclude: new Set(), lint: false, showPaths: false },
  );
  expect(exitCode).toBe(1);
  expect(report.appsFound).toBe(0);
  expect(report.reasons.undetected).toEqual({ "detect: TypeError": 1 });
  expect(JSON.stringify(report)).not.toContain("fixture-private-crash-message");
});

test("translates string recipes without a co-located config but skips native recipe mappings", async () => {
  const root = await fixture();
  const app = join(root, "recipe-only");
  const split = join(root, "split-recipe");
  const unsupported = join(root, "unsupported-recipe");
  const native = join(root, "native-recipe");
  for (const directory of [app, split, unsupported, native]) await mkdir(directory);
  await writeFile(join(app, ".lando.yml"), "name: example\nrecipe: lamp\n");
  await writeFile(join(split, ".lando.yml"), "name: example\nrecipe: lamp\n");
  await writeFile(join(split, ".lando.local.yml"), "config: {}\n");
  await writeFile(join(unsupported, ".lando.yml"), "name: example\nrecipe: pantheon\n");
  await writeFile(join(native, ".lando.yml"), "name: example\nrecipe: {id: lamp}\n");

  const result = run(root, "--format=json", "--show-paths");
  expect(result.exitCode).toBe(0);
  const report = JSON.parse(result.stdout.toString());
  expect(report.apps).toEqual([
    expect.objectContaining({ path: app, outcome: "converted" }),
    expect.objectContaining({ path: split, outcome: "converted" }),
    expect.objectContaining({ path: unsupported, outcome: "refused" }),
  ]);
  expect(report.skipped).toEqual({ "already-lando4": 1 });
});

test.skipIf(process.platform === "win32")(
  "reports unresolvable links and non-file layers as unreadable, not outside the app root",
  async () => {
    const root = await fixture();
    for (const name of ["dangling", "loop", "directory"]) await mkdir(join(root, name));
    await symlink("missing.yml", join(root, "dangling", ".lando.yml"));
    await symlink(".lando.yml", join(root, "loop", ".lando.yml"));
    await mkdir(join(root, "directory", ".lando.yml"));
    const canDeny = process.getuid?.() !== 0;
    const denied = join(root, "denied", "target");
    if (canDeny) {
      await mkdir(denied, { recursive: true });
      await writeFile(join(denied, "file.yml"), legacy);
      await symlink("target/file.yml", join(root, "denied", ".lando.yml"));
      await chmod(denied, 0o000);
    }
    try {
      const result = run(root, "--format=json");
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout.toString()).reasons.unreadable).toEqual({
        "unreadable-layer": canDeny ? 4 : 3,
      });
    } finally {
      if (canDeny) await chmod(denied, 0o700);
    }
  },
);

test("default text and JSON omit private identifiers and values, including in converter notes", async () => {
  const root = await fixture();
  const directory = join(root, "fixture-private-dir");
  await mkdir(directory);
  await writeFile(
    join(directory, ".lando.yml"),
    `name: fixture-private-app
services:
  fixture-private-service:
    api: 3
    type: fixture-private-type:1.2
    environment:
      FIXTURE_PRIVATE_ENV: fixture-private-value
tooling:
  fixture-private-task:
    cmd: [{fixture-private-target: 'echo fixture-private-command'}]
`,
  );
  await writeFile(
    join(root, ".lando.yml"),
    "name: fixture-private-other\nrecipe: lamp\nconfig: {database: 'fixture-private-type:1.2'}\n",
  );
  for (const args of [[], ["--format=json"]]) {
    const result = run(root, ...args);
    const text = `${result.stdout}${result.stderr}`;
    expect(result.exitCode).toBe(0);
    expect(text).not.toContain(root);
    expect(text).not.toMatch(/fixture-private|FIXTURE_PRIVATE/u);
  }
  const result = run(root, "--format=json", "--show-paths");
  expect(JSON.parse(result.stdout.toString()).apps).toEqual([
    expect.objectContaining({ path: root, outcome: "refused" }),
    expect.objectContaining({ path: directory, outcome: "blocked" }),
  ]);
});

test("masks arbitrary keys and names that look like schema fields in every CLI output mode", async () => {
  const marker = "quartzprivate927";
  const directory = join(await fixture(), `${marker}dir`);
  await mkdir(directory);
  await writeFile(
    join(directory, ".lando.yml"),
    `name: ${marker}app
recipe: lamp
config:
  ${marker}option: ${marker}value
services:
  ${marker}web:
    api: 3
    type: nginx
    ${marker}servicekey: ${marker}value
    environment: {${marker}env: ${marker}value}
    overrides:
      extra_hosts: {${marker}host: "127.0.0.1", build: "127.0.0.1"}
      labels: {${marker}label: ${marker}value}
      build:
        context: .
        dockerfile_inline: FROM alpine:3.21
        args: {${marker}arg: ${marker}value}
  build:
    api: 3
    type: nginx
    ${marker}collision: true
tooling:
  ${marker}tool:
    service: ${marker}web
    cmd: echo ${marker}command
events:
  pre-start:
    - {${marker}web: echo safe, ${marker}step: echo ignored, build: echo ignored}
  ${marker}event:
    - echo ignored
proxy:
  ${marker}web:
    - ${marker}.example.test
volumes:
  ${marker}volume: {}
plugins: {${marker}plugin: "1.0"}
compose:
  - ${marker}include.yml
${marker}top: true
`,
  );
  for (const format of ["text", "json"]) {
    for (const lint of [false, true]) {
      const result = run(directory, `--format=${format}`, ...(lint ? ["--lint"] : []));
      expect(result.exitCode).toBe(0);
      const output = result.stdout.toString();
      expect(`${output}${result.stderr}`).not.toContain(marker);
      expect(output).not.toMatch(/events\.<key>\.<index>\.build|services\.build\./u);
      if (format === "json") {
        const report = JSON.parse(output);
        expect(report.outcomes.converted).toBe(1);
        expect(report.diagnostics.byGroup).toMatchObject({ "dropped: events.<key>.<index>.<key>": 1 });
        if (lint) expect(report.lint.outcomes).toMatchObject({ incomplete: 1 });
      }
    }
  }
  const local = JSON.parse(run(directory, "--format=json", "--show-paths").stdout.toString());
  expect(local.apps).toEqual([expect.objectContaining({ path: directory })]);
  expect(JSON.stringify(local.messages)).toContain(`${marker}servicekey`);
});

test("planning lint reads neither project code nor accompanying files and never writes to the app", async () => {
  const root = await fixture();
  const files = {
    ".lando.yml": legacy,
    ".lando.local.yml": "compose: [compose.yml]\n",
    "compose.yml": "services: {extra: {image: alpine}}\n",
    ".lando.user.ts": "throw new Error('Project code must not be run');\n",
  };
  for (const [name, content] of Object.entries(files)) await writeFile(join(root, name), content);
  const result = run(root, "--lint", "--format=json");
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout.toString())).toMatchObject({
    outcomes: { converted: 1 },
    lint: { outcomes: { valid: 0, invalid: 0, incomplete: 1, failed: 0 }, invalidFindings: {} },
  });
  expect((await readdir(root)).sort()).toEqual(Object.keys(files).sort());
  for (const [name, content] of Object.entries(files))
    expect(await Bun.file(join(root, name)).text()).toBe(content);
});

test("planning lint keeps a bad route invalid, reports missing files as incomplete, and needs none for type: node", async () => {
  const root = await fixture();
  for (const [name, config] of [
    ["node", "services: {web: {api: 3, type: node}}\n"],
    ["files", "services: {web: {api: 3, type: nginx}}\ncompose: [compose.yml]\n"],
    ["route", "services: {web: {api: 3, type: nginx}}\nproxy: {web: ['a.*.example.test']}\n"],
  ] as const) {
    await mkdir(join(root, name));
    await writeFile(join(root, name, ".lando.yml"), `name: example\n${config}`);
  }
  const result = run(root, "--lint", "--format=json");
  expect(result.exitCode).toBe(0);
  const { lint } = JSON.parse(result.stdout.toString());
  expect(lint.outcomes).toEqual({ valid: 1, invalid: 1, incomplete: 1, failed: 0 });
  expect(lint.invalidFindings).toEqual({
    "error: landofile.route (services.<key>.routes.<index>.hostname)": 1,
  });
});

test.each([
  [
    "service config",
    { services: { web: { type: "php:8.3", configFiles: { php: "php.ini" } } } },
    ["candidate-file: services.<key>.configFiles.php"],
  ],
  [
    "scalar default env file",
    { serviceDefaults: { env_file: "shared.env" } },
    ["candidate-file: serviceDefaults.env_file.<index>"],
  ],
  [
    "service env file list",
    { services: { web: { type: "nginx", env_file: ["one.env", "two.env"] } } },
    ["candidate-file: services.<key>.env_file.<index>", "candidate-file: services.<key>.env_file.<index>"],
  ],
] as const)("planning lint marks a missing candidate %s incomplete", async (_case, fragment, skipped) => {
  const result = await lintConverted([
    {
      targetLayer: "canonical",
      fragment: { name: "example", services: { web: { type: "nginx" } }, ...fragment },
    },
  ]);
  expect(result.status).toBe("incomplete");
  expect(result.skipped.filter((group) => group.startsWith("candidate-file: "))).toEqual([...skipped]);
});

test.each([
  ["config slot unused by the service", { type: "nginx", configFiles: { php: "php.ini" } }],
  ["config file outside the candidate", { type: "php:8.3", configFiles: { php: "../php.ini" } }],
  ["config file with a prohibited tilde", { type: "php:8.3", configFiles: { php: "~/php.ini" } }],
  ["directory instead of an env file", { type: "nginx", env_file: ["."] }],
  ["env file expression that resolves to a directory", { type: "nginx", env_file: ['{{ "." }}'] }],
] as const)("planning lint keeps a %s invalid", async (_case, service) => {
  const result = await lintConverted([
    { targetLayer: "canonical", fragment: { name: "example", services: { web: service } } },
  ]);
  expect(result.status).toBe("invalid");
});

test("folds only complete byte-identical layer sets apart from the top-level name value", async () => {
  const root = await fixture();
  const app = (name: string) => `name: ${name} # kept
services:
  web:
    api: 3
    type: mysql:5.7
    environment: {name: keep}
`;
  for (const [dir, content, extra] of [
    ["first", app("first"), ""],
    ["copy", app("'copy'"), ""],
    ["nested-name", app("nested-name").replace("name: keep", "name: different"), ""],
    ["comment", app("comment").replace("# kept", "# different"), ""],
    ["with-override", app("with-override"), ".lando.local.yml"],
  ] as const) {
    await mkdir(join(root, dir));
    await writeFile(join(root, dir, ".lando.yml"), content);
    if (extra) await writeFile(join(root, dir, extra), "name: overlay\n");
  }
  const result = run(root, "--format=json");
  expect(result.exitCode).toBe(0);
  const report = JSON.parse(result.stdout.toString());
  expect(report).toMatchObject({
    appsFound: 4,
    copiesFolded: 1,
    fileCombinations: { ".lando.yml": 3, ".lando.yml+.lando.local.yml": 1 },
    outcomes: { converted: 4, blocked: 0, refused: 0, crashed: 0 },
    diagnostics: {
      byGroup: { "needs-review: services.<key>.type (mysql:5.7)": 4 },
    },
  });
  expect(report.diagnostics.missingVersions).toEqual({});
});

test("groups an invalid non-version recipe option and keeps refusal details opt-in", async () => {
  const root = await fixture();
  const privateValue = "private webroot";
  await writeFile(
    join(root, ".lando.yml"),
    `name: example\nrecipe: lamp\nconfig:\n  webroot: "${privateValue}"\n`,
  );
  const result = run(root, "--format=json");
  const output = result.stdout.toString();
  const report = JSON.parse(output);
  const group = "Lando3UnsupportedRecipeError/invalid-option: config.webroot";
  expect(result.exitCode).toBe(0);
  expect(report.outcomes).toEqual({ converted: 0, blocked: 0, refused: 1, crashed: 0 });
  expect(report.reasons.refused).toEqual({ [group]: 1 });
  expect(report.diagnostics.missingVersions).toEqual({});
  expect(report).not.toHaveProperty("messages");
  expect(output).not.toContain(privateValue);
  const local = run(root, "--format=json", "--show-paths");
  expect(JSON.parse(local.stdout.toString()).messages).toMatchObject({
    [group]: [expect.any(String)],
  });
});

test("returns a crash exit code and still converts another app if one translator call defects", async () => {
  const root = await fixture();
  const healthy = join(root, "healthy");
  await mkdir(healthy);
  await writeFile(join(root, ".lando.yml"), legacy.replace("web:", "crash-fixture:"));
  await writeFile(join(healthy, ".lando.yml"), legacy);
  const loader = makeConfigTranslators(await loadLando3TranslatorPorts(serviceTypeFacts, undefined, {})).get(
    "lando3",
  );
  if (loader === undefined) throw new Error("Missing production translator");
  const translator = await loader();
  const { report, exitCode } = await scanLando3Apps(
    {
      ...translator,
      translate: (input) =>
        input._tag === "landofile-document-set" &&
        input.documents.some(({ bytes }) => new TextDecoder().decode(bytes).includes("crash-fixture"))
          ? Effect.die(new TypeError("fixture-private-crash-message"))
          : translator.translate(input),
    },
    { roots: [root], exclude: new Set(), lint: false, showPaths: false },
  );
  expect(exitCode).toBe(1);
  expect(report.outcomes).toEqual({ converted: 1, blocked: 0, refused: 0, crashed: 1 });
  expect(report.reasons.crashed).toEqual({ "translate: TypeError": 1 });
  expect(JSON.stringify(report)).not.toContain("fixture-private-crash-message");
});

test.each(["--format=xml", "--unexpected", "--exclude-dir=has/separators"])(
  "uses exit code 2 for invalid options: %s",
  async (arg) => {
    expect(run(await fixture(), arg).exitCode).toBe(2);
  },
);

test("uses exit code 2 without an existing scan directory", async () => {
  expect(run().exitCode).toBe(2);
  expect(run(join(await fixture(), "missing-report-fixture")).exitCode).toBe(2);
});
