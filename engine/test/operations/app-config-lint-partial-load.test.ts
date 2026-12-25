import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ConfigError, PluginManifestError } from "@lando/sdk/errors";
import { type ConfigLintResult, type ConfigLintViolation, PluginManifest } from "@lando/sdk/schema";
import { PluginRegistry } from "@lando/sdk/services";
import { Effect, Layer, Schema } from "effect";
import { appConfigLint } from "../../src/operations/app-config-lint.ts";
import * as Plugins from "../../src/plugins/registry.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";

const unavailableService = `services:
  other:
    type: compose
    image: alpine
    environment:
      FOO: "{{ env.UNSET }}"
`;
const badType = "  web:\n    type: no-such-type\n";
type Finding = readonly [ConfigLintViolation["rule"], ConfigLintViolation["path"]];
const missingEnv: Finding = ["landofile.load", ["services", "other", "environment", "FOO"]];
const unsupportedType: Finding = ["landofile.service", ["services", "web", "type"]];
const findings = (result: ConfigLintResult): readonly Finding[] =>
  result.violations
    .filter(({ rule }) => rule !== "landofile.host-access")
    .map(({ rule, path }) => [rule, path]);

const lint = async (
  yaml: string,
  env: Readonly<Record<string, string>> = {},
  files: Readonly<Record<string, string>> = {},
  registryLayer: Layer.Layer<PluginRegistry, ConfigError> = Plugins.layer,
) => {
  const cwd = await mkdtemp(join(tmpdir(), "lando-lint-partial-"));
  try {
    await writeFile(join(cwd, ".lando.yml"), yaml);
    for (const [file, content] of Object.entries(files)) await writeFile(join(cwd, file), content);
    return await Effect.runPromise(
      appConfigLint({
        cwd,
        templates: { modules: [], context: { env, scope: "test", bootstrapLevel: "minimal" } },
      }).pipe(Effect.provide(registryLayer), Effect.provide(makeTestStateStore().layer)),
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
};

test.each([
  {
    title: "reports one load violation for each unsupported self-port expression",
    yaml: `services:
  cache:
    type: redis
    port: "{{ service.port }}"
    command: [redis-server, --port, "{{ service.name }}"]
`,
    expected: [
      ["landofile.load", ["services", "cache", "port"]],
      ["landofile.load", ["services", "cache", "command", 2]],
    ],
  },
  {
    title: "reports an unsupported type alongside an isolated load failure",
    yaml: unavailableService + badType,
    expected: [missingEnv, unsupportedType],
  },
  {
    title: "reports an unsupported type alongside an invalid environment list entry",
    yaml: `services:
  other:
    type: compose
    image: alpine
    environment:
      - NOT_A_PAIR
${badType}`,
    expected: [["landofile.validation", ["services", "other", "environment", 0]], unsupportedType],
  },
  {
    title: "does not evaluate credentials of a service blocked during loading",
    yaml:
      unavailableService +
      badType +
      `  reader:
    type: compose
    image: alpine
    environment:
      DB_USER: "{{ services.other.creds.user }}"
`,
    expected: [missingEnv, unsupportedType],
  },
  {
    title: "counts an unavailable proxy target as declared",
    yaml: `${unavailableService}proxy:\n  other: [other.demo.lndo.site]\n`,
    expected: [missingEnv],
  },
  {
    title: "does not diagnose the readiness parent of an unavailable command",
    yaml: `services:
  web:
    type: compose
    image: alpine
    readiness:
      target: host
      kind: command
      command: "{{ env.PROBE }}"
`,
    expected: [["landofile.load", ["services", "web", "readiness", "command"]]],
  },
  {
    title: "does not assume ownership of a network with unavailable external status",
    yaml: `networks:
  shared:
    name: shared
    external: "{{ env.EXT }}"
`,
    expected: [["landofile.load", ["networks", "shared", "external"]]],
  },
  {
    title: "does not infer a collision from a deferred network name on the first declaration",
    yaml: `${unavailableService}  web:
    type: compose
    image: alpine
    networks:
      first: {}
      second: {}
networks:
  first:
    name: "{{ services.other.creds.user }}"
    external: true
  second:
    name: "{{{{ services.other.creds.user }}"
    external: true
`,
    expected: [missingEnv],
  },
  {
    title: "does not scan Bun Shell syntax in an unresolved probe command",
    yaml: `${unavailableService}  web:
    type: compose
    image: alpine
    readiness:
      target: host
      command: "test -f $\u0024{READY} {{ services.other.creds.user }}"
`,
    expected: [missingEnv],
  },
  {
    title: "keeps fragment checks and reports a winning literal past a missing include",
    yaml: `includes: [./missing.yml]\nservices:\n${badType}    wrongkey: true\n`,
    expected: [
      ["landofile.validation", ["services", "web", "wrongkey"]],
      ["landofile.load", ["includes", 0]],
      unsupportedType,
    ],
  },
])("$title", async ({ yaml, expected }) => {
  const result = await lint(`name: demo\n${yaml}`);
  expect(result.valid).toBe(false);
  expect(findings(result)).toEqual(expected);
});

test("resumes the clean load path once the environment value is supplied", async () => {
  const yaml = `name: demo\n${unavailableService}${badType}`;
  const result = await lint(yaml, { UNSET: "fixed" });
  expect(result.valid).toBe(false);
  expect(findings(result)).toEqual([unsupportedType]);
  expect(result.skipped).toMatchObject([{ stage: "planning", reason: "earlier-errors" }]);
});

test("reports a known typo beside an unrelated blocked field on an existing service", async () => {
  const result = await lint(`name: demo
primary: wbe
services:
  web:
    image: nginx:1.27
  other:
    type: compose
    image: alpine
    environment:
      FOO: "{{ env.UNSET }}"
`);
  expect(result.violations.map(({ reason, path }) => [reason, path])).toContainEqual([
    "unknown-primary-service",
    ["primary"],
  ]);
});

test("does not report an unknown primary when a service declaration could not load", async () => {
  const result = await lint(`name: demo
primary: other
services:
  web:
    image: nginx:1.27
  other: "{{ env.UNSET }}"
`);
  expect(result.violations.map(({ reason, path }) => [reason, path])).toEqual([
    ["ConfigExpressionError", ["services", "other"]],
  ]);
});

test("reports one unavailable entry with its authored cause and omits final planning", async () => {
  const result = await lint(`name: demo\n${unavailableService}${badType}`);
  expect(result.skipped).toMatchObject([
    {
      stage: "resolve",
      reason: "unavailable",
      path: ["services", "other"],
      source: { file: result.file, layer: "canonical", path: missingEnv[1] },
    },
    { stage: "planning", reason: "diagnostic-document" },
  ]);
});

test("reports the missing include as the cause of the effective and resolve omission", async () => {
  const result = await lint(`name: demo\n${unavailableService}includes: [./missing.yml]\n`);
  expect(result.skipped).toMatchObject([
    {
      stage: "effective",
      reason: "load-failure",
      source: { file: result.file, layer: "canonical", path: ["includes", 0] },
    },
  ]);
});

test("checks the derived internal name even when a service field is blocked", async () => {
  const key = Array.from({ length: 4 }, () => "a".repeat(62)).join(".");
  const result = await lint(`name: demo\n${unavailableService.replace("  other:", `  ${key}:`)}`);
  expect(findings(result)).toEqual([
    ["landofile.load", ["services", key, "environment", "FOO"]],
    ["landofile.dns-name", ["services", key]],
  ]);
});

test("does not resolve effective checks without an established app name", async () => {
  const result = await lint(`name: "{{ env.APP_NAME }}"\nservices:\n${badType}`);
  expect(result.valid).toBe(false);
  expect(findings(result)).toEqual([["landofile.load", ["name"]]]);
});

const brokenSeeds = `name: demo
services:
  raw:
    type: lando
    image: busybox:1.37
    command: [sleep, "{{ service.port }}"]
  php:
    type: php:8.4
    via: cli
    command: [php, -S, "0.0.0.0:{{ service.port }}"]
  reader:
    type: lando
    image: busybox:1.37
    environment:
      FIRST: "{{ services.raw.port }}"
      SECOND: "{{ services.php.port }}"
`;
const rawCommand = ["services", "raw", "command", 1];
const seedFindings: readonly Finding[] = [
  ["landofile.expression", rawCommand],
  ["landofile.expression", ["services", "php", "command", 2]],
];

test("reports independent expression failures, skips dependents once, and still checks a route sibling", async () => {
  const result = await lint(`${brokenSeeds}proxy:
  reader:
    - hostname: "{{ services.reader.port }}.lndo.site"
      pathPrefix: no-slash
`);

  expect(findings(result)).toEqual([
    ...seedFindings,
    ["landofile.route", ["proxy", "reader", 0, "pathPrefix"]],
  ]);
  expect(result.skipped).toMatchObject([
    { stage: "resolve", reason: "unavailable", path: ["services", "reader"], source: { path: rawCommand } },
    { stage: "resolve", reason: "unavailable", path: ["proxy", "reader"], source: { path: rawCommand } },
    { stage: "planning", reason: "earlier-errors" },
  ]);
});

test.each(["services.missing.port", "services[app.name].port"])(
  "preserves seed findings when %s aborts whole-document resolution",
  async (reference) => {
    const result = await lint(`${brokenSeeds}tooling:
  blocked:
    service: ":host"
    cmd: "echo {{ services.reader.port }} {{ flags.name }}"
  broken:
    cmd: "echo {{ ${reference} }}"
`);

    const path = ["tooling", "broken", "cmd"];
    expect(findings(result)).toEqual([...seedFindings, ["landofile.expression", path]]);
    expect(result.skipped).toMatchObject([
      { stage: "resolve", reason: "unavailable", path: ["services", "reader"] },
      { stage: "resolve", reason: "unavailable", path: ["tooling", "blocked"] },
      { stage: "resolve", reason: "earlier-errors", path },
      { stage: "planning", reason: "earlier-errors" },
    ]);
  },
);

const missingInclude = "includes: [./missing.yml]\n";
const unknownService = `services:\n${badType}`;
const knownService = "services:\n  web:\n    type: nginx\n";

test.each([
  {
    title: "higher missing include may override lower root literal",
    yaml: unknownService,
    files: { ".lando.local.yml": missingInclude },
    repair: { "missing.yml": knownService },
    expected: false,
  },
  {
    title: "higher root body wins over its own missing include",
    yaml: knownService,
    files: { ".lando.local.yml": missingInclude + unknownService },
    repair: { "missing.yml": knownService },
    expected: true,
  },
  {
    title: "higher unread root may replace the service",
    yaml: unknownService,
    files: { ".lando.local.yml": "services: [\n" },
    repair: { ".lando.local.yml": knownService },
    expected: false,
  },
  {
    title: "lower unread root cannot replace the canonical type",
    yaml: unknownService,
    files: { ".lando.base.yml": "services: [\n" },
    repair: { ".lando.base.yml": knownService },
    expected: true,
  },
  {
    title: "higher plain root with an unrelated field keeps the literal",
    yaml: missingInclude + unknownService,
    files: { ".lando.local.yml": "services:\n  web:\n    home: false\n" },
    repair: { "missing.yml": knownService },
    expected: true,
  },
  {
    title: "higher reset removes the literal",
    yaml: missingInclude + unknownService,
    files: { ".lando.local.yml": "services:\n  web: !reset null\n" },
    repair: { "missing.yml": knownService },
    expected: false,
  },
  {
    title: "higher override replaces the literal",
    yaml: missingInclude + unknownService,
    files: { ".lando.local.yml": "services:\n  web: !override\n    type: nginx\n" },
    repair: { "missing.yml": knownService },
    expected: false,
  },
])("$title (before and after repair)", async ({ yaml, files, repair, expected }) => {
  const partial = await lint(`name: demo\n${yaml}`, {}, files);
  const repaired = await lint(`name: demo\n${yaml}`, {}, { ...files, ...repair });
  expect(partial.valid).toBe(false);
  expect(partial.violations).toHaveLength(expected ? 2 : 1);
  expect(partial.violations[0]?.rule).toBe("landofile.load");
  expect(findings(partial).filter(([rule]) => rule === "landofile.service")).toEqual(
    expected ? [unsupportedType] : [],
  );
  expect(partial.skipped).toMatchObject([{ stage: "effective", reason: "load-failure" }]);
  expect(repaired.valid).toBe(!expected);
  expect(findings(repaired)).toEqual(expected ? [unsupportedType] : []);
});

const withoutServiceEvaluation = (list: Effect.Effect<readonly PluginManifest[], PluginManifestError>) => {
  const unexpected = () => Effect.die("Partial lint must not load service or plugin implementations");
  return Layer.succeed(
    PluginRegistry,
    PluginRegistry.of({
      list,
      load: unexpected,
      loadServiceType: unexpected,
      loadServiceFeature: unexpected,
      loadAppFeature: unexpected,
    }),
  );
};

test("partial lint checks only surviving unversioned literal types against declarations", async () => {
  const registry = withoutServiceEvaluation(
    Effect.succeed([
      Schema.decodeUnknownSync(PluginManifest)({
        name: "@lando/lint-test",
        api: 4,
        version: "1.0.0",
        contributes: { serviceTypes: ["vendor:db", "nginx"] },
      }),
    ]),
  );
  const result = await lint(
    `name: demo\n${missingInclude}services:
  custom:
    type: vendor:db
  matrix:
    type: vendor:db:1
  versioned:
    type: unregistered:1
  inferred:
    home: false
  dynamic:
    type: "{{ env.TYPE }}"
  registered:
    type: nginx
  web:
    type: nginxx
`,
    { TYPE: "no-such-type" },
    {},
    registry,
  );
  expect(findings(result)).toEqual([["landofile.load", ["includes", 0]], unsupportedType]);
});

test("cannot prove an unsupported type if contribution enumeration fails", async () => {
  const registry = withoutServiceEvaluation(
    Effect.fail(
      new PluginManifestError({
        message: "Incomplete registry",
        issues: [],
        remediation: "Repair plugin registration.",
      }),
    ),
  );
  const result = await lint(`name: demo\n${missingInclude}${unknownService}`, {}, {}, registry);
  expect(findings(result)).toEqual([["landofile.load", ["includes", 0]]]);
  expect(result.skipped).toMatchObject([{ stage: "effective", reason: "load-failure" }]);
});

/** Ordinary lint's skips, with the app directory written as `<app>`. */
const ordinarySkips = async (yaml: string) => {
  const cwd = await mkdtemp(join(tmpdir(), "lando-lint-skips-"));
  try {
    await writeFile(join(cwd, ".lando.yml"), yaml);
    const result = await Effect.runPromise(
      appConfigLint({
        cwd,
        templates: { modules: [], context: { env: {}, scope: "test", bootstrapLevel: "minimal" } },
      }).pipe(Effect.provide(Plugins.layer), Effect.provide(makeTestStateStore().layer)),
    );
    return JSON.parse(JSON.stringify(result.skipped ?? []).replaceAll(cwd, "<app>"));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
};
const forbiddenLoad = (name: string) =>
  `  ${name}:\n    type: lando\n    image: busybox:1.37\n    environment:\n      NOTE: "{{ load('/etc/hostname') }}"\n`;

test("a failed load reports that resolve and final planning did not run", async () => {
  expect(await ordinarySkips("name: demo\nbogusKey: nope\n")).toEqual([
    {
      stage: "resolve",
      reason: "earlier-errors",
      source: { file: "<app>/.lando.yml", layer: "canonical", path: ["bogusKey"] },
      message: "Resolve checks and final planning did not run because no effective Landofile was available.",
    },
    {
      stage: "planning",
      reason: "earlier-errors",
      message: "Final planning did not run because earlier checks reported errors.",
    },
  ]);
});

test("each entry a forbidden load blocks is its own omission, on a diagnostic Landofile", async () => {
  const entry = (name: string) => ({
    stage: "resolve",
    reason: "unavailable",
    path: ["services", name],
    source: { file: "<app>/.lando.yml", layer: "canonical", path: ["services", name, "environment", "NOTE"] },
    message: "Effective or resolve checks that depend on this entry could not run.",
  });

  expect(await ordinarySkips(`name: demo\nservices:\n${forbiddenLoad("a")}${forbiddenLoad("b")}`)).toEqual([
    entry("a"),
    entry("b"),
    {
      stage: "planning",
      reason: "diagnostic-document",
      message: "Final planning did not run on a diagnostic Landofile.",
    },
  ]);
});
