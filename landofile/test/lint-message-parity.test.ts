import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodeCommandResult } from "@lando/sdk/command-result";
import { ConfigLintResult, type ConfigLintViolation, LandofileShape } from "@lando/sdk/schema";
import { createRedactor } from "@lando/sdk/secrets";
import { Effect, Result, Schema } from "effect";
import { lintLandofile, mergeLintFindings } from "../src/lint.ts";
import { violationsFromSchema } from "../src/lint-violations.ts";
import { validationErrorFromCause } from "../src/validation.ts";

const TOOLING_TASK_EXPECTATION = "Expected false, a non-empty command string, or a tooling task object";

test.each([
  ["    - FOO", 0, "environment.bare-entry", "FOO={{ env.FOO }}"],
  ["    - FOO-BAR", 0, "environment.bare-entry", "FOO-BAR="],
  ["    - constructor", 0, "environment.bare-entry", "constructor="],
  ["    - __proto__=x", 0, "environment.reserved-name", "KEY=value"],
  ["    - =value", 0, "environment.empty-name", "KEY=value"],
  ['    "": value', "", "environment.empty-name", "KEY: value"],
  ["    FOO: null", "FOO", "environment.null-value", 'FOO: ""'],
  ['    "EXAMPLE=": value', "EXAMPLE=", "environment.equals-in-name", "Rename the key without ="],
] as const)("merges located environment diagnostics for #2194: %s", async (value, key, reason, fix) => {
  for (const [prefix, path] of [
    ["tooling:\n  task:\n    cmd: echo ok\n    env:", ["tooling", "task", "env"]],
    ["services:\n  web:\n    environment:", ["services", "web", "environment"]],
  ] as const) {
    const { result } = await lintLayers({ ".lando.yml": `name: lint-parity\n${prefix}\n  ${value}\n` });
    expect(result.violations).toEqual([
      expect.objectContaining({
        path: [...path, key],
        rule: "landofile.validation",
        reason,
        suggestion: expect.stringContaining(fix),
        scopes: ["fragment", "effective"],
      }),
    ]);
  }
});

test.each([
  ["environment", "__proto__", "environment.reserved-name"],
  ["environment", "", "environment.empty-name"],
  ["labels", "", "labels.empty-name"],
])(
  "lint keeps the bad %s name %j when its expression-valued assignment is replaced",
  async (field, key, reason) => {
    const { result } = await lintLayers({
      ".lando.yml": `name: lint-parity\nservices:\n  web:\n    image: alpine\n    ${field}: ["${key}={{ env.MISSING }}"]\n`,
      ".lando.local.yml": `services:\n  web:\n    ${field}: !override [B=2]\n`,
    });
    expect(result.violations).toMatchObject([
      {
        path: ["services", "web", field, 0],
        reason,
        line: 5,
        column: field === "labels" ? 14 : 19,
        scopes: ["fragment"],
      },
    ]);
  },
);

test.each([
  ["BARE", "environment.bare-entry"],
  ['"A=${HOME}"', "unsupported-expression"],
] as const)("reports just the offending entry under !override for %s", async (entry, reason) => {
  const { result } = await lintLayers({
    ".lando.yml": `name: lint-parity\nservices:\n  web:\n    image: alpine\n    environment: !override [${entry}]\n`,
  });
  expect(result.violations).toMatchObject([
    {
      path: ["services", "web", "environment", 0],
      reason,
      line: 5,
      column: 29,
      scopes: ["fragment", "effective"],
    },
  ]);
});

test("merges a null environment defect through an authored override", async () => {
  const { result } = await lintLayers({
    ".lando.yml": "name: lint-parity\nservices:\n  web:\n    environment: !override\n      FOO: null\n",
  });
  expect(result.violations).toEqual([
    expect.objectContaining({
      reason: "environment.null-value",
      path: ["services", "web", "environment", "FOO"],
      suggestion: expect.stringContaining('FOO: ""'),
      scopes: ["fragment", "effective"],
    }),
  ]);
});

test.each([
  ["    environment:", ["environment"], "{{ default(env.X, 'A=1') }}"],
  ["    build:\n      args:", ["build", "args"], "{{ default(env.X, 'A=1') }}"],
  ["    environment:", ["environment"], "{{ 'A=B' }}"],
] as const)(
  "only a literal separator makes an assignment name at %s in %j",
  async (field, path, expression) => {
    const base = "name: lint-parity\nservices:\n  web:\n    image: alpine\n";
    const replacement = `services:\n  web:\n${field} !override [B=2]\n`;
    for (const [suffix, overlay, scopes] of [
      ["", {}, ["fragment", "effective"]],
      ["", { ".lando.local.yml": replacement }, ["fragment"]],
      ["=value", { ".lando.local.yml": replacement }, expect.arrayContaining(["effective"])],
    ] as const) {
      const { result } = await lintLayers({
        ...overlay,
        ".lando.yml": `${base}${field} ["${expression}${suffix}"]\n`,
      });
      expect(result.violations).toMatchObject([
        { path: ["services", "web", ...path, 0], reason: "unsupported-expression", scopes },
      ]);
    }
  },
);

test("reports dockerfileInline as one key.renamed finding", async () => {
  const { result } = await lintLayers({
    ".lando.yml":
      "name: lint-parity\nservices:\n  web:\n    type: compose\n    image: alpine\n    build:\n      dockerfileInline: FROM alpine\n",
  });
  expect(result.violations).toEqual([
    expect.objectContaining({
      rule: "landofile.validation",
      path: ["services", "web", "build", "dockerfileInline"],
      reason: "key.renamed",
      suggestion: "Rename dockerfileInline to dockerfile_inline.",
      scopes: ["fragment", "effective"],
    }),
  ]);
});

const inVariant = (yaml: string) =>
  `variants:\n  - when: false\n    config:\n      ${yaml.replaceAll("\n", "\n      ")}`;

test.each([
  ["router:\n  bindAddress: 0.0.0.0", ["router", "bindAddress"], "router.bindAddress <value>"],
  ["router:\n  defaultDomain: my.test", ["router", "defaultDomain"], "router.defaultDomain <value>"],
  ["router:\n  portHelper: false", ["router", "portHelper"], "router.portHelper false"],
  ["defaultProvider: docker", ["defaultProvider"], "defaultProvider <value>"],
  ["telemetry:\n  enabled: false", ["telemetry"], "telemetry.<setting> <value>"],
  ["telemetry: false", ["telemetry"], "telemetry.<setting> <value>"],
  ["defaultProvider: false", ["defaultProvider"], "defaultProvider <value>"],
  [
    "outboundProxy:\n  http: http://me:do-not-print@proxy.test",
    ["outboundProxy"],
    "outboundProxy.<setting> <value>",
  ],
] as const)("%j is a setting for this machine, also inside a variant", async (authored, path, command) => {
  for (const [source, prefix] of [
    [authored, []],
    [inVariant(authored), ["variants", 0, "config"]],
  ] as const) {
    const { result } = await lintLayers({ ".lando.yml": `name: lint-parity\n${source}\n` });
    expect(result.violations).toEqual([
      expect.objectContaining({
        severity: "error",
        path: [...prefix, ...path],
        suggestion: expect.stringContaining(`lando config set ${command}`),
      }),
    ]);
    expect(JSON.stringify(result.violations)).not.toContain("do-not-print");
  }
});

test.each([
  ["tls: true", ["tls"], "tls.cert"],
  ["tls:\n  cert: ./web.pem", ["tls", "cert"], "file and key"],
  ["tls:\n  ca: ./corp.pem", ["tls", "ca"], "certs"],
  ["tls:\n  ca:\n    - ./corp.pem", ["tls", "ca"], "certs"],
  ["tls:\n  ca:\n    certs: ./corp.pem", ["tls", "ca", "certs"], "list"],
] as const)("service %j says which form to write, also inside a variant", async (authored, path, form) => {
  const service = `services:\n  web:\n    image: alpine\n    ${authored.replaceAll("\n", "\n    ")}`;
  for (const [source, prefix] of [
    [service, []],
    [inVariant(service), ["variants", 0, "config"]],
  ] as const) {
    const { result } = await lintLayers({ ".lando.yml": `name: lint-parity\n${source}\n` });
    expect(result.violations).toEqual([
      expect.objectContaining({
        path: [...prefix, "services", "web", ...path],
        suggestion: expect.stringContaining(form),
      }),
    ]);
  }
});

test("the old proxy expression scope names router.defaultDomain where it is written", async () => {
  const { result } = await lintLayers({
    ".lando.yml":
      'name: lint-parity\nservices:\n  web:\n    environment:\n      DOMAIN: "{{ proxy.defaultDomain }}"\n',
  });
  expect(result.violations).toEqual([
    expect.objectContaining({
      path: ["services", "web", "environment", "DOMAIN"],
      suggestion: "Use {{ router.defaultDomain }} instead of the proxy scope.",
    }),
  ]);
});

test("agentEnv.allow in a Landofile names the config.yml key that forwards more", async () => {
  const { result } = await lintLayers({
    ".lando.yml": "name: lint-parity\nagentEnv:\n  allow:\n    - TEAM_AGENT\n",
  });
  expect(result.violations).toEqual([
    expect.objectContaining({
      path: ["agentEnv", "allow"],
      suggestion: expect.stringContaining("set agentEnv.allow in config.yml"),
    }),
  ]);
});

test("reports an unknown build key as build.unsupported-key once", async () => {
  const { result } = await lintLayers({
    ".lando.yml":
      "name: lint-parity\nservices:\n  web:\n    type: compose\n    image: alpine\n    build:\n      typoBuildKey: FROM alpine\n",
  });
  expect(result.violations).toEqual([
    expect.objectContaining({
      rule: "landofile.validation",
      path: ["services", "web", "build", "typoBuildKey"],
      reason: "build.unsupported-key",
      scopes: ["fragment", "effective"],
    }),
  ]);
});

const producer = [
  "    sourceKind: bundled",
  '    packageName: "@lando/recipe-demo"',
  "    recipeId: demo",
  "    manifestVersion: 1.0.0",
  `    contentDigest: "sha256:${"a".repeat(64)}"`,
].join("\n");
const provenance = (id: string) =>
  `recipe:\n  id: ${id}\n  version: 1.0.0\n  producer: !override\n${producer}\n  options: {}\n`;

const lintLayers = async (layers: Readonly<Record<string, string>>) => {
  const cwd = await mkdtemp(join(tmpdir(), "lando-lint-layers-"));
  try {
    for (const [file, yaml] of Object.entries(layers)) await writeFile(join(cwd, file), yaml);
    return { cwd, result: await Effect.runPromise(lintLandofile({ cwd })) };
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
};

test("serializes a deduplicated lint finding with its repair", async () => {
  const { result } = await lintLayers({
    ".lando.yml": "name: lint-parity\nservices:\n  web:\n    environment: [FOO]\n",
  });
  const json = await Effect.runPromise(
    encodeCommandResult({
      command: "app:config:lint",
      resultSchema: ConfigLintResult,
      outcome: { _tag: "success", value: result },
      redactor: createRedactor("secrets", { values: [] }),
    }),
  );
  expect(JSON.parse(json)).toMatchObject({
    ok: true,
    result: {
      valid: false,
      violations: [
        expect.objectContaining({
          rule: "landofile.validation",
          reason: "environment.bare-entry",
          path: ["services", "web", "environment", 0],
          scopes: ["fragment", "effective"],
          suggestion: expect.stringContaining("FOO={{ env.FOO }}"),
        }),
      ],
    },
  });
});

test("keeps an independent sibling failure next to an invalid environment entry", async () => {
  const { result } = await lintLayers({
    ".lando.yml":
      'name: lint-parity\ntooling:\n  task:\n    cmd: echo ok\n    env:\n      - BROKEN\n      - "GOOD={{ env.LANDO_TEST_UNSET_VALUE }}"\n',
  });
  expect(result.violations).toEqual([
    expect.objectContaining({ rule: "landofile.validation", path: ["tooling", "task", "env", 0] }),
    expect.objectContaining({
      rule: "landofile.load",
      reason: "ConfigExpressionError",
      path: ["tooling", "task", "env", "GOOD"],
    }),
  ]);
});

test("malformed entries do not suppress independent failures in surviving assignments", async () => {
  const { result } = await lintLayers({
    ".lando.yml":
      'name: forms\nservices:\n  web:\n    environment: [BARE, "A={{ env.LANDO_TEST_UNSET_VALUE }}", BAD]\n',
    ".lando.local.yml": "services:\n  web:\n    environment: {B: two}\n",
  });
  const path = ["services", "web", "environment"];
  expect(result.violations).toMatchObject([
    { path: [...path, 0], scopes: ["fragment", "effective"] },
    { path: [...path, 2], scopes: ["fragment", "effective"] },
    { path: [...path, "A"], source: { path: [...path, 1] }, reason: "ConfigExpressionError" },
  ]);
});

test("overwriting a valid assignment retains malformed findings from both lists", async () => {
  const path = ["services", "web", "environment"];
  const { cwd, result } = await lintLayers({
    ".lando.yml":
      'name: forms\nservices:\n  web:\n    image: alpine\n    environment: ["A={{ env.LANDO_TEST_UNSET_VALUE }}", LOWER]\n',
    ".lando.local.yml": "services:\n  web:\n    environment: [A=two, UPPER]\n",
  });
  expect(result.violations).toHaveLength(2);
  for (const [file, layer, line] of [
    [".lando.yml", "canonical", 5],
    [".lando.local.yml", "local", 3],
  ] as const) {
    expect(result.violations).toContainEqual(
      expect.objectContaining({
        source: { file: join(cwd, file), layer, path: [...path, 1] },
        line,
        reason: "environment.bare-entry",
        scopes: ["fragment", "effective"],
      }),
    );
  }
});

test("reports a nested deprecation notice defect once in both scopes", async () => {
  const { result } = await lintLayers({
    ".lando.yml": [
      "name: lint-parity",
      "tooling:",
      "  old:",
      "    cmd: echo old",
      "    deprecated:",
      '      since: "4.2.0"',
      '      removeIn: "4.2.0"',
      "      note: Use new instead.",
      "",
    ].join("\n"),
  });
  expect(result.violations).toEqual([
    expect.objectContaining({
      path: ["tooling", "old", "deprecated"],
      message: "removeIn must be a later release than since.",
      scopes: ["fragment", "effective"],
    }),
  ]);
});

test("accepts a tooling notice versioned in the app's own release line", async () => {
  const { result } = await lintLayers({
    ".lando.yml":
      "name: lint-parity\ntooling:\n  old:\n    cmd: echo old\n    deprecated:\n      since: 1.2.0\n      note: Use new instead.\n",
  });
  expect(result).toMatchObject({ valid: true, violations: [] });
});

test("checks recipe provenance in a local layer after applying !override", async () => {
  const base = `name: lint-parity\nrecipe:\n  id: demo\n  version: 1.0.0\n  producer:\n${producer}\n  options: {}\n`;
  const valid = await lintLayers({ ".lando.yml": base, ".lando.local.yml": provenance("!override demo") });
  expect(valid.result).toMatchObject({ valid: true, violations: [] });

  const invalid = await lintLayers({ ".lando.yml": base, ".lando.local.yml": provenance("!override other") });
  expect(invalid.result.violations).toEqual([
    expect.objectContaining({
      path: ["recipe", "producer", "recipeId"],
      message: 'Recipe provenance id "other" disagrees with producer.recipeId "demo".',
      scopes: ["fragment", "effective"],
      source: expect.objectContaining({ file: join(invalid.cwd, ".lando.local.yml"), layer: "local" }),
    }),
  ]);
});

test("lints recorded recipe option answers as plain data in both scopes (#3200)", async () => {
  // Given
  const options = [
    "  options:",
    '    braces: "{{ docs }}"',
    '    home: "${HOME}/site"',
    '    port: "$PORT"',
    '    list: ["{{ docs }}", 1]',
  ].join("\n");
  // When
  const { result } = await lintLayers({
    ".lando.yml": `name: lint-parity\nrecipe:\n  id: demo\n  version: 1.0.0\n  producer:\n${producer}\n${options}\n`,
  });
  // Then
  expect(result).toMatchObject({ valid: true, violations: [] });
});

test("checks recipe provenance identity beside expression-shaped recorded text in both scopes", async () => {
  // Given
  const mismatched = producer
    .replace('packageName: "@lando/recipe-demo"', 'packageName: "{{ docs }}"')
    .replace("recipeId: demo", "recipeId: other");
  // When
  const { result } = await lintLayers({
    ".lando.yml": `name: lint-parity\nrecipe:\n  id: demo\n  version: 1.0.0\n  producer:\n${mismatched}\n  options:\n    site: "{{ docs }}"\n`,
  });
  // Then
  expect(result.violations).toEqual([
    expect.objectContaining({
      path: ["recipe", "producer", "recipeId"],
      message: 'Recipe provenance id "demo" disagrees with producer.recipeId "other".',
      scopes: ["fragment", "effective"],
    }),
  ]);
});

test("offers no expression repair for a malformed value under the inert recipe block", async () => {
  // Given
  const mismatched = producer.replace("manifestVersion: 1.0.0", 'manifestVersion: "{{ app.name }}"');
  // When
  const { result } = await lintLayers({
    ".lando.yml": `name: lint-parity\nrecipe:\n  id: demo\n  version: $VERSION\n  producer:\n${mismatched}\n  options: {}\n`,
  });
  // Then
  expect(result.violations).toEqual([
    expect.objectContaining({ path: ["recipe", "version"], scopes: ["fragment", "effective"] }),
    expect.objectContaining({
      path: ["recipe", "producer", "manifestVersion"],
      scopes: ["fragment", "effective"],
    }),
  ]);
  expect(result.violations.map((violation) => violation.suggestion)).toEqual([undefined, undefined]);
});

test("reads bare $NAME as text and reports a typed field once with the host-value repair (#3201)", async () => {
  // Given
  const services = "services:\n  web:\n    type: nginx\n    init: $INIT\n    command: echo $HOME";
  // When
  const { result } = await lintLayers({ ".lando.yml": `name: lint-parity\n${services}\n` });
  // Then
  expect(result.violations).toEqual([
    expect.objectContaining({
      rule: "landofile.validation",
      path: ["services", "web", "init"],
      suggestion:
        'Lando reads $INIT as literal text. Write "{{ boolean(env.INIT) }}" to read the host value.',
      scopes: ["fragment", "effective"],
    }),
  ]);
});

test.each([
  [
    "services:\n  api:\n    environment: 5",
    ["services", "api", "environment"],
    "Expected a map or a list of KEY=VALUE strings",
  ],
  [
    "services:\n  api:\n    appMount: 7",
    ["services", "api", "appMount"],
    "Expected false, a destination string, or an app-mount object",
  ],
  [
    "services:\n  api:\n    healthcheck: 5",
    ["services", "api", "healthcheck"],
    "Expected false, a command string, an argv array, or a healthcheck object",
  ],
  [
    'services:\n  api:\n    healthcheck: ""',
    ["services", "api", "healthcheck"],
    "Healthcheck command must not be empty; use healthcheck: false to disable the probe.",
  ],
  ["services:\n  api:\n    allowOverride: maybe", ["services", "api", "allowOverride"], "Expected boolean"],
  ["services:\n  web: nginx", ["services", "web"], "Expected object"],
  ["lando: 4", ["lando"], 'Expected a quoted version range such as "^4"'],
  [
    "services:\n  api:\n    mounts:\n      - type: invalid\n        source: data\n        target: /data",
    ["services", "api", "mounts", 0, "type"],
    'Expected "bind" | "tmpfs" | "volume"',
  ],
  ["tooling:\n  bar:\n    cmd: 5", ["tooling", "bar", "cmd"], "Expected string | array"],
  ["tooling:\n  bar:\n    arguments: true", ["tooling", "bar", "arguments"], "Expected false"],
  ["tooling:\n  foo: true", ["tooling", "foo"], TOOLING_TASK_EXPECTATION],
  ["tooling:\n  foo: 5", ["tooling", "foo"], TOOLING_TASK_EXPECTATION],
  [
    "tooling:\n  foo: disabled",
    ["tooling", "foo"],
    "`disabled` is not a command; use false to disable a task",
  ],
  ["tooling:\n  foo: !override 5", ["tooling", "foo"], TOOLING_TASK_EXPECTATION],
] as const)("merges an unchanged defect from %s into one readable finding", async (yaml, path, message) => {
  // Given
  const cwd = await mkdtemp(join(tmpdir(), "lando-lint-message-"));
  try {
    await writeFile(join(cwd, ".lando.yml"), `name: lint-parity\n${yaml}\n`);
    // When
    const result = await Effect.runPromise(lintLandofile({ cwd }));
    // Then
    expect(result.valid).toBe(false);
    expect(result.violations).toEqual([
      expect.objectContaining({
        rule: "landofile.validation",
        path,
        message,
        scopes: ["fragment", "effective"],
        source: { file: join(cwd, ".lando.yml"), layer: "canonical", path },
      }),
    ]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test.each([
  [
    "services:\n  api:\n    type: nginx\n    mounts:\n      - type: tmpfs\n        target: /data\n        size: 5",
    ["services", "api", "mounts", 0, "size"],
    'Remove the unknown key "size"; it is not part of the canonical Landofile schema.',
  ],
  [
    "services:\n  web:\n    type: nginx\n    artifact: nginx:latest",
    ["services", "web", "artifact"],
    'Use image: for an existing image, build.context/build.dockerfile or build.dockerfile_inline to build from a Dockerfile, or build.artifact to add build steps. "artifact" is not a service-level key.',
  ],
] as const)("merges suggestions for an unchanged defect from %s", async (yaml, path, suggestion) => {
  // Given
  const cwd = await mkdtemp(join(tmpdir(), "lando-lint-suggestion-"));
  try {
    await writeFile(join(cwd, ".lando.yml"), `name: lint-parity\n${yaml}\n`);
    // When
    const result = await Effect.runPromise(lintLandofile({ cwd }));
    // Then
    expect(result.violations).toEqual([
      expect.objectContaining({ path, suggestion, scopes: ["fragment", "effective"] }),
    ]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("merges a missing required key reported by both issue-conversion paths", () => {
  // Given
  const parsed = { name: "lint-parity", services: { api: { mounts: [{ type: "tmpfs" }] } } };
  const decoded = Schema.decodeUnknownResult(LandofileShape)(parsed, {
    onExcessProperty: "error",
    errors: "all",
  });
  if (Result.isSuccess(decoded)) throw new Error("Expected the missing mount target to fail validation");
  // When
  const fragment = violationsFromSchema(decoded.failure.issue, parsed);
  const effective = validationErrorFromCause(".lando.yml", parsed, decoded.failure).issues;
  const findings = mergeLintFindings([
    ...fragment.map((issue) => ({ ...issue, scopes: ["fragment"] as const })),
    ...effective.map(
      (issue): ConfigLintViolation => ({
        ...issue,
        rule: "landofile.validation",
        severity: "error",
        scopes: ["effective"],
      }),
    ),
  ]);
  // Then
  expect(findings).toEqual([
    expect.objectContaining({
      path: ["services", "api", "mounts", 0, "target"],
      suggestion: 'Add the required "target" field.',
      scopes: ["fragment", "effective"],
    }),
  ]);
});

test("suggests the required key at effective scope when a partial fragment omits it", async () => {
  // Given
  const cwd = await mkdtemp(join(tmpdir(), "lando-lint-missing-"));
  try {
    await writeFile(
      join(cwd, ".lando.yml"),
      "name: lint-parity\nservices:\n  api:\n    mounts:\n      - type: tmpfs\n",
    );
    // When
    const result = await Effect.runPromise(lintLandofile({ cwd }));
    // Then
    expect(result.violations).toEqual([
      expect.objectContaining({
        path: ["services", "api", "mounts", 0, "target"],
        suggestion: 'Add the required "target" field.',
        scopes: ["effective"],
      }),
    ]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test.each([
  [
    "a step that mixes cmd and task",
    "events:\n  post-start:\n    - cmd: echo hi\n      task: other",
    ["events", "post-start", 0],
    "Expected a command string or a step with exactly one of cmd, task, lando, defer, or for",
  ],
  [
    "a task step with a bad value",
    "events:\n  post-start:\n    - task: other\n      vars: 5",
    ["events", "post-start", 0, "vars"],
    "Expected object",
  ],
  [
    "an unknown pull policy",
    "services:\n  api:\n    type: nginx\n    pull_policy: sometimes",
    ["services", "api", "pull_policy"],
    "Expected always, never, build, if_not_present, missing, refresh, daily, weekly, or every_<interval> such as every_12h",
  ],
] as const)("reports %s as one plain finding", async (_name, yaml, path, message) => {
  // Given
  const cwd = await mkdtemp(join(tmpdir(), "lando-lint-message-"));
  try {
    await writeFile(join(cwd, ".lando.yml"), `name: lint-parity\n${yaml}\n`);
    // When
    const result = await Effect.runPromise(lintLandofile({ cwd }));
    // Then
    expect(result.violations).toEqual([
      expect.objectContaining({ path, message, scopes: ["fragment", "effective"] }),
    ]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
