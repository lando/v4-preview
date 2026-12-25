import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ConfigLintResult, GlobalConfig } from "@lando/sdk/schema";
import { ConfigService } from "@lando/sdk/services";
import { Effect, Layer, Schema } from "effect";
import { appConfigLint } from "../../src/operations/app-config-lint.ts";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";

/** Global config holding only `commandAliases`, the layer every app's policy merges over. */
const globalConfig = (commandAliases: GlobalConfig["commandAliases"]) => {
  const load = Effect.succeed(Schema.decodeUnknownSync(GlobalConfig)({ commandAliases }));
  return Layer.succeed(
    ConfigService,
    ConfigService.of({
      load,
      get: <K extends keyof GlobalConfig>(key: K) =>
        Effect.map(load, (config): GlobalConfig[K] => config[key]),
    }),
  );
};

const lint = async (
  scripts: Readonly<Record<string, string>>,
  landofile = "name: scripts\n",
  global?: GlobalConfig["commandAliases"],
) => {
  const root = await mkdtemp(join(tmpdir(), "lando-lint-scripts-"));
  try {
    await writeFile(join(root, ".lando.yml"), landofile);
    for (const [name, content] of Object.entries(scripts)) {
      const file = join(root, ".lando", "scripts", name);
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, content);
    }
    const layers =
      global === undefined
        ? PluginRegistryLayer.layer
        : Layer.merge(PluginRegistryLayer.layer, globalConfig(global));
    const result = await Effect.runPromise(appConfigLint({ cwd: root }).pipe(Effect.provide(layers)));
    return { root, result };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

const defects = (result: ConfigLintResult) =>
  result.violations.filter(({ rule }) => rule !== "landofile.host-access");

test.each([
  { label: "missing block", content: "echo hi\n", path: [], message: /missing/ },
  { label: "malformed block", content: "# ---\n# desc: x\necho hi", path: [], message: /malformed/ },
  { label: "empty file", content: "", path: [], message: /empty/ },
  {
    label: "unknown key",
    content: "# ---\n# typo: x\n# ---\necho hi",
    path: ["typo"],
    message: /excess property/,
  },
  {
    label: "unsupported key",
    content: "# ---\n# sources:\n#   - src\n# ---\necho hi",
    path: ["sources"],
    message: /not supported/,
  },
  {
    label: "wrapper",
    content: "# ---\n# wrapper: true\n# ---\necho hi",
    path: ["wrapper"],
    message: /excess property/,
  },
  {
    label: "non-host service",
    content: "# ---\n# service: web\n# ---\necho hi",
    path: ["service"],
    message: /not supported/,
  },
  {
    label: "input conflict",
    content: "# ---\n# arguments: false\n# args:\n#   name:\n# ---\necho hi",
    path: ["arguments"],
    message: /contradict/,
  },
  {
    label: "unusable canonical name",
    content: "# ---\n# desc: x\n# ---\necho hi",
    path: [],
    message: /no usable canonical name/,
    name: "!!!.bun.sh",
  },
])("reports $label as a script metadata finding", async ({ content, path, message, name }) => {
  const filename = name ?? "bad.bun.sh";
  const { root, result } = await lint({ [filename]: content });
  expect(result.valid).toBe(false);
  expect(defects(result)).toEqual([
    expect.objectContaining({
      rule: "script.front-matter",
      severity: "error",
      path,
      message: expect.stringMatching(message),
      source: { layer: "script", file: join(root, ".lando/scripts", filename), path },
      suggestion: expect.any(String),
    }),
  ]);
});

test("carries the stable reason for a semantic env refusal", async () => {
  const { root, result } = await lint({
    "bad.bun.sh": '# ---\n# env:\n#   SITE: "{{ env.HOME }}"\n# ---\necho hi',
  });
  expect(defects(result)).toEqual([
    expect.objectContaining({
      rule: "script.front-matter",
      reason: "other-scope",
      path: ["env", "SITE"],
      source: { layer: "script", file: join(root, ".lando/scripts", "bad.bun.sh"), path: ["env", "SITE"] },
    }),
  ]);
});

test("reports YAML errors in physical script coordinates", async () => {
  const { result } = await lint({
    "bad.bun.sh": "#!/usr/bin/env bun\n\n# ---\n# desc: valid\n# flags: {invalid: true\n# ---\necho hi",
  });
  expect(defects(result)).toEqual([
    expect.objectContaining({ rule: "script.front-matter", line: 5, column: 10 }),
  ]);
});

test("locates nested schema keys in script front matter", async () => {
  const { result } = await lint({
    "bad.bun.sh": "# ---\n# flags:\n#   verbose:\n#     type: boolean\n# ---\necho hi",
  });
  expect(defects(result)).toEqual([
    expect.objectContaining({ path: ["flags", "verbose", "type"], line: 4, column: 7 }),
  ]);
});

test("collects independent metadata defects within a script", async () => {
  const { result } = await lint({
    "bad.bun.sh": "# ---\n# sources:\n#   - src\n# wrapper: true\n# typo: x\n# ---\necho hi",
  });
  expect(defects(result).map(({ path }) => path)).toEqual([["sources"], ["wrapper"], ["typo"]]);
});

test("reports duplicate canonical ids without stopping other script inspection", async () => {
  const content = "# ---\n# desc: valid\n# ---\necho hi";
  const { root, result } = await lint({
    "Build.bun.sh": content,
    "build.bun.sh": content,
    "missing.bun.sh": "echo hi",
  });
  expect(defects(result).map(({ rule }) => rule)).toEqual(["script.front-matter", "script.front-matter"]);
  expect(
    result.violations
      .filter(({ rule }) => rule === "landofile.host-access")
      .map(({ source }) => (source?.layer === "script" ? source.file : undefined))
      .sort(),
  ).toEqual(
    ["Build.bun.sh", "build.bun.sh", "missing.bun.sh"].map((file) => join(root, ".lando", "scripts", file)),
  );
  expect(result.violations.some(({ message }) => message.includes("same canonical id app:build"))).toBe(true);
  expect(result.violations).toContainEqual(
    expect.objectContaining({
      message: expect.stringContaining("missing the front-matter block"),
      source: { layer: "script", file: join(root, ".lando/scripts/missing.bun.sh"), path: [] },
    }),
  );
});

test("reports the runtime Bun Shell body rejection with physical coordinates", async () => {
  const { root, result } = await lint({ "ops/bad.bun.sh": "# ---\n# desc: x\n# ---\necho ${NAME}" });
  expect(result.valid).toBe(false);
  expect(defects(result)).toEqual([
    expect.objectContaining({
      rule: "script.host-shell",
      path: [],
      line: 4,
      column: 6,
      source: { layer: "script", file: join(root, ".lando/scripts/ops/bad.bun.sh"), path: [] },
    }),
  ]);
});

test.each([
  { label: "disabled", metadata: "# disabled: true", landofile: "name: scripts\n" },
  {
    label: "shadowed",
    metadata: "# desc: x",
    landofile: "name: scripts\ntooling:\n  bad:\n    service: ':host'\n    cmd: echo valid\n",
  },
])("skips $label script bodies", async ({ metadata, landofile }) => {
  const { result } = await lint({ "bad.bun.sh": `# ---\n${metadata}\n# ---\necho \${NAME}` }, landofile);
  expect(result.valid).toBe(true);
  expect(defects(result)).toEqual([]);
  expect(result.violations.filter(({ reason }) => reason === "script")).toMatchObject([
    { rule: "landofile.host-access", severity: "info" },
  ]);
});

test("retains script metadata and body findings when the Landofile cannot load", async () => {
  const { result } = await lint(
    { "bad.bun.sh": "echo hi", "body.bun.sh": "# ---\n# desc: x\n# ---\necho ${HOME}" },
    "name: {invalid: true\n",
  );
  expect(result.valid).toBe(false);
  expect(
    defects(result)
      .filter(({ source }) => source?.layer === "script")
      .map(({ rule }) => rule),
  ).toEqual(["script.front-matter", "script.host-shell"]);
  expect(result.violations.some(({ rule }) => rule === "landofile.load")).toBe(true);
});

test("skips a shadowed script body when a local load failure leaves a diagnostic Landofile", async () => {
  const { result } = await lint(
    { "bad.bun.sh": "# ---\n# desc: x\n# ---\necho ${NAME}" },
    [
      "name: scripts",
      "services:",
      "  other:",
      "    type: node:22",
      "    environment:",
      '      FOO: "{{ env.LANDO_SCRIPT_LINT_UNSET_7F3A }}"',
      "tooling:",
      "  bad:",
      "    service: ':host'",
      "    cmd: echo valid",
      "",
    ].join("\n"),
  );
  expect(defects(result).map(({ rule, path }) => [rule, path])).toEqual([
    ["landofile.load", ["services", "other", "environment", "FOO"]],
  ]);
});

const script = "# ---\n# summary: Fixture\n# ---\necho hi\n";

test("reports host script presence once, without script contents or a change to lint validity", async () => {
  const clean = await lint({});
  const { root, result } = await lint({
    "ops/demo.bun.sh": "# ---\n# summary: Fixture\n# ---\n# metadata-only-canary\n",
  });
  expect(clean.result.violations).toEqual([]);
  expect(result.valid).toBe(clean.result.valid);
  expect(result.skipped).toEqual(clean.result.skipped);
  expect(result.violations).toEqual([
    {
      rule: "landofile.host-access",
      reason: "script",
      severity: "info",
      path: [],
      source: { layer: "script", file: join(root, ".lando", "scripts", "ops", "demo.bun.sh"), path: [] },
      message: "Lando asks before it does this on your computer:",
      detail: ["Run this script when you use `lando ops:demo`", "  A change to it asks again."],
    },
  ]);
});

test.each([
  { file: "info.bun.sh", reason: "built-in-command-id", fixes: false },
  { file: "doctor.bun.sh", reason: "built-in-alias", fixes: true },
  { file: "help.bun.sh", reason: "reserved-token", fixes: false },
])("reports script $file, which an index rebuild refuses, as $reason", async (row) => {
  // When
  const { root, result } = await lint({ [row.file]: script }, "name: scripts\n");
  // Then
  expect(result.valid).toBe(false);
  expect(defects(result)).toEqual([
    expect.objectContaining({
      rule: "script.front-matter",
      reason: row.reason,
      severity: "error",
      source: { layer: "script", file: join(root, ".lando", "scripts", row.file), path: [] },
    }),
  ]);
  expect(result.violations[0]?.suggestion?.includes("commandAliases.custom")).toBe(row.fixes);
});

test.each([
  "commandAliases:\n  disabled: [doctor]\n",
  "commandAliases:\n  enabled: false\n",
  "commandAliases:\n  custom:\n    doctor: app:doctor\n",
])(
  "accepts a script a built-in alias would take once the app's policy frees the name: %s",
  async (policy) => {
    // When
    const { result } = await lint({ "doctor.bun.sh": script }, `name: scripts\n${policy}`);
    // Then
    expect(result.valid).toBe(true);
    expect(defects(result)).toEqual([]);
    expect(result.violations).toMatchObject([{ rule: "landofile.host-access", severity: "info" }]);
  },
);

test.each([{ disabled: ["doctor"] }, { enabled: false }])(
  "accepts a script a built-in alias would take once the global policy %j frees the name",
  async (global) => {
    // When
    const { result } = await lint({ "doctor.bun.sh": script }, "name: scripts\n", global);
    // Then
    expect(result.valid).toBe(true);
    expect(defects(result)).toEqual([]);
    expect(result.violations).toMatchObject([{ rule: "landofile.host-access", severity: "info" }]);
  },
);

test("reports the script again when the app's own disabled list replaces the global one", async () => {
  // When
  const { result } = await lint(
    { "doctor.bun.sh": script },
    "name: scripts\ncommandAliases:\n  disabled: []\n",
    {
      disabled: ["doctor"],
    },
  );
  // Then
  expect(defects(result)).toEqual([
    expect.objectContaining({ rule: "script.front-matter", reason: "built-in-alias" }),
  ]);
});

test("reports the registration conflict of a malformed script, which an index rebuild still registers", async () => {
  // Given a doctor script without front matter: refresh indexes it as an unavailable app:doctor
  const { root, result } = await lint({ "doctor.bun.sh": "echo hi\n" }, "name: scripts\n");
  // Then lint reports the conflict that refusal hits, beside the front-matter finding
  expect(result.violations).toContainEqual(
    expect.objectContaining({
      rule: "script.front-matter",
      reason: "built-in-alias",
      source: { layer: "script", file: join(root, ".lando", "scripts", "doctor.bun.sh"), path: [] },
    }),
  );
});
