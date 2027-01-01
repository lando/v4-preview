import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Result } from "effect";
import { describeConfigKey } from "../../src/config-write/key-schema.ts";
import { type ConfigOptions, config } from "../../src/operations/config.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
import { GlobalConfigSources } from "../../src/services/config.ts";
import * as Events from "../../src/services/event-service.ts";

let root = "";
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-config-repair-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
const run = (
  options: ConfigOptions,
  env: Record<string, string> = {},
  host: Record<string, unknown> = {},
) => {
  const warnings = makeCommandWarnings();
  return Effect.runPromise(
    Effect.gen(function* () {
      const result = yield* config(options).pipe(Effect.result);
      return { result, warnings: yield* warnings.list };
    }).pipe(
      Effect.provideService(GlobalConfigSources, {
        env,
        host,
        rootOverrides: { userConfRoot: root },
        sources: { user: true, env: true },
      }),
      Effect.provideService(CommandWarnings, warnings),
      // The real event service is the invocation's only admission point.
      Effect.provide(Events.layerRuntime),
    ),
  );
};

test.each(["view", "get"] as const)("raw %s ignores schema errors and higher layers", async (subcommand) => {
  await writeFile(join(root, "config.yml"), "router:\n  httpPort: nonsense\n");
  await mkdir(join(root, "config.d"));
  await writeFile(join(root, "config.d", "invalid.yml"), "router: [\n");
  const { result } = await run(
    { subcommand, source: "raw", key: "router.httpPort" },
    { LANDO_ROUTER_HTTP_PORT: "8080" },
  );
  expect(Result.isSuccess(result)).toBe(true);
  if (Result.isFailure(result)) return;
  expect(result.success).toEqual({ subcommand, key: "router.httpPort", value: "nonsense", format: "table" });
});

test("rejects an invalid file candidate even when an env override masks it", async () => {
  await writeFile(join(root, "config.yml"), "defaultRenderer: plain\n");
  const { result } = await run(
    { subcommand: "set", key: "router.httpPort", value: "nonsense", type: "string" },
    { LANDO_ROUTER_HTTP_PORT: "8080" },
  );
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isSuccess(result)) return;
  expect(result.failure).toMatchObject({
    _tag: "LandofileWriteValidationError",
    issues: [
      { path: ["router", "httpPort"], source: { layer: "config-file", file: join(root, "config.yml") } },
    ],
  });
  expect(await readFile(join(root, "config.yml"), "utf8")).toBe("defaultRenderer: plain\n");
});

test.each(["  httpPort: *port", "  <<:\n    - httpPort: *port\n    - httpPort: 80"])(
  "reports the effective port supplied by %s and directs repair to its anchor",
  async (member) => {
    const file = join(root, "config.yml");
    const document = `router:\n  httpFallbacks:\n    - &port nonsense\n${member}\n`;
    await writeFile(file, document);
    const { result } = await run({ subcommand: "validate" });
    expect(result).toMatchObject({
      failure: {
        issues: expect.arrayContaining([
          expect.objectContaining({
            path: ["router", "httpPort"],
            source: { layer: "config-file", file, path: ["router", "httpPort"] },
            suggestion: expect.stringContaining("router.httpFallbacks[0] at line 3"),
          }),
        ]),
      },
    });
    await writeFile(file, document.replace("nonsense", "8080"));
    expect(Result.isSuccess((await run({ subcommand: "validate" })).result)).toBe(true);
  },
);

test.each(
  [
    {
      fixture: "hostEvents",
      body: "hostEvents:\n  pre-start:\n    - echo container\n",
      path: ["hostEvents", "pre-start", 0],
      repair: "lando config edit",
    },
    ...[
      { fixture: "alias", member: "  httpPort: *port\n" },
      { fixture: "merge", member: "  <<:\n    - httpPort: *port\n    - httpPort: 80\n" },
    ].map(({ fixture, member }) => ({
      fixture,
      body: `router:\n  httpFallbacks:\n    - &port nonsense\n${member}`,
      path: ["router", "httpPort"],
      repair: "router.httpFallbacks[0]",
    })),
  ].flatMap((fixture) => ["preview", "write", "no-op"].map((mode) => ({ ...fixture, mode }))),
)("a file-backed $mode preserves $fixture repair advice", async ({ body, path, repair, mode }) => {
  const file = join(root, "config.yml");
  const value = "plain";
  const before = `defaultRenderer: ${mode === "no-op" ? value : "json"}\n${body}`;
  const dryRun = mode === "preview";
  const options = { subcommand: "set", key: "defaultRenderer", value, dryRun } as const;
  await writeFile(file, before);
  const positional = await run(options);
  await writeFile(file, before);
  const { result, warnings } = await run({ ...options, redactValue: true });
  expect(result).toMatchObject({
    _tag: "Success",
    success: { changed: mode !== "no-op", dryRun },
  });
  if (Result.isSuccess(result)) expect(result.success).not.toHaveProperty("value");
  expect(positional.warnings).toMatchObject([
    {
      code: "LANDO_CONFIG_PREEXISTING_ISSUES",
      issues: expect.arrayContaining([
        expect.objectContaining({ path, suggestion: expect.stringContaining(repair) }),
      ]),
    },
  ]);
  expect(warnings).toEqual(positional.warnings);
  expect(await readFile(file, "utf8")).toBe(mode === "write" ? `defaultRenderer: ${value}\n${body}` : before);
});

test.each(["env", "config-drop-in", "host"] as const)(
  "validate reports sourced %s issues",
  async (source) => {
    await writeFile(join(root, "config.yml"), "defaultRenderer: plain\n");
    if (source === "config-drop-in") {
      await mkdir(join(root, "config.d"));
      await writeFile(join(root, "config.d", "bad.yml"), "router:\n  httpsPort: 99999\n");
    }
    const { result } = await run(
      { subcommand: "validate" },
      source === "env" ? { LANDO_ROUTER_HTTPS_PORT: "99999" } : {},
      source === "host" ? { router: { httpsPort: 99999 } } : {},
    );
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isSuccess(result)) return;
    expect(result.failure).toMatchObject({
      _tag: "ConfigError",
      issues: [{ path: ["router", "httpsPort"], source: { layer: source }, suggestion: expect.any(String) }],
    });
  },
);

test.each(["unset", "edit", "telemetry"] as const)(
  "%s writes valid candidates despite invalid external layers",
  async (subcommand) => {
    await writeFile(join(root, "config.yml"), "router:\n  httpPort: 8080\n");
    const { result, warnings } = await run(
      {
        subcommand,
        key: subcommand === "telemetry" ? "off" : "router.httpPort",
        editorRunner: async () => ({ kind: "edited", content: "defaultRenderer: plain\n" }),
      },
      { LANDO_ROUTER_HTTPS_PORT: "99999" },
    );
    expect(Result.isSuccess(result)).toBe(true);
    expect(warnings).toMatchObject([
      {
        code: "LANDO_CONFIG_OTHER_SOURCE_INVALID",
        message: expect.stringContaining("LANDO_ROUTER_HTTPS_PORT"),
        remediation: expect.stringContaining("Unset LANDO_ROUTER_HTTPS_PORT"),
        issues: [
          { path: ["router", "httpsPort"], source: { layer: "env", variable: "LANDO_ROUTER_HTTPS_PORT" } },
        ],
      },
    ]);
  },
);

test.each([
  {
    env: { LANDO_CONFIG__ROUTER__HTTPS_PORT: "8443", LANDO_CONFIG__ROUTER____HTTPS_PORT: "9443" },
    variable: "LANDO_CONFIG__ROUTER____HTTPS_PORT",
  },
  {
    env: { LANDO_USER_DATA_ROOT: "/one", LANDO_CONFIG__USER_DATA_ROOT: "/two" },
    variable: "LANDO_USER_DATA_ROOT",
  },
])("a conflict at $variable permits repair and reports the env failure", async ({ env, variable }) => {
  await writeFile(join(root, "config.yml"), "router:\n  httpPort: 8080\n");
  const { result, warnings } = await run(
    { subcommand: "set", key: "router.httpPort", value: "8081", type: "number" },
    env,
  );
  expect(Result.isSuccess(result)).toBe(true);
  expect(await readFile(join(root, "config.yml"), "utf8")).toContain("httpPort: 8081");
  expect(warnings).toMatchObject([
    {
      code: "LANDO_CONFIG_OTHER_SOURCE_INVALID",
      issues: [{ reason: "env-conflict", suggestion: expect.stringContaining(variable) }],
    },
  ]);
});

test.each(["view", "validate"] as const)(
  "%s failures never include a malformed header secret",
  async (subcommand) => {
    const secret = "config-failure-secret-canary-759324";
    await writeFile(join(root, "config.yml"), `tracing:\n  otlp:\n    headers: ${secret}\n`);
    const { result } = await run({ subcommand });
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isSuccess(result)) return;
    expect(JSON.stringify(result.failure)).not.toContain(secret);
    expect(result.failure).toMatchObject({
      _tag: "ConfigError",
      issues: [{ path: ["tracing", "otlp", "headers"], source: { layer: "config-file" } }],
    });
  },
);

test("telemetry off preserves unrelated invalid config and warns", async () => {
  // Given
  const before = "router:\n  httpPort: nonsense\n";
  await writeFile(join(root, "config.yml"), before);
  // When
  const { result, warnings } = await run({ subcommand: "telemetry", key: "off" });
  // Then
  expect(Result.isSuccess(result)).toBe(true);
  expect(warnings).toMatchObject([
    { code: "LANDO_CONFIG_PREEXISTING_ISSUES", issues: [{ path: ["router", "httpPort"] }] },
  ]);
  expect(await readFile(join(root, "config.yml"), "utf8")).toContain(before);
});

test.each([
  { subcommand: "unset", key: "router.httpPort" },
  { subcommand: "set", key: "router.httpPort", value: "8080" },
] as const)("$subcommand repairs one of three problems and preserves comments", async (options) => {
  // Given
  await writeFile(
    join(root, "config.yml"),
    "# my comment\nrouter:\n  httpPort: 99999\ndefaultProvidre: docker\ntracing:\n  otlp:\n    headers: scalar\n",
  );
  // When
  const { result, warnings } = await run(options);
  // Then
  expect(Result.isSuccess(result)).toBe(true);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]?.code).toBe("LANDO_CONFIG_PREEXISTING_ISSUES");
  expect(warnings[0]?.issues).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        path: ["defaultProvidre"],
        suggestion: expect.stringContaining("lando config unset"),
      }),
      expect.objectContaining({ path: ["tracing", "otlp", "headers"] }),
    ]),
  );
  expect(warnings[0]?.issues).toHaveLength(2);
  expect(await readFile(join(root, "config.yml"), "utf8")).toStartWith("# my comment\n");
});

test.each(["router.httpPort", "router.httpsPort"])(
  "rejects an invalid set at %s without modifying the file",
  async (key) => {
    // Given
    const before = "# my comment\nrouter:\n  httpPort: 99999\ndefaultProvidre: docker\n";
    await writeFile(join(root, "config.yml"), before);
    // When
    const { result, warnings } = await run({ subcommand: "set", key, value: "70000", type: "number" });
    // Then
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result))
      expect(result.failure).toMatchObject({
        _tag: "LandofileWriteValidationError",
        issues: [{ path: key.split(".") }],
      });
    expect(warnings).toEqual([]);
    expect(await readFile(join(root, "config.yml"), "utf8")).toBe(before);
  },
);

test.each(["view", "validate"] as const)(
  "%s host-event schema failures omit received secret-bearing objects",
  async (subcommand) => {
    const secret = "host-event-config-secret-canary-674321";
    await writeFile(
      join(root, "config.yml"),
      `hostEvents:\n  pre-start:\n    - cmd:\n        API_TOKEN: ${secret}\n`,
    );
    const { result } = await run({ subcommand });
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isSuccess(result)) return;
    expect(result.failure).toMatchObject({ _tag: "ConfigError" });
    expect(JSON.stringify(result.failure)).not.toContain(secret);
  },
);

test("raw view preserves a YAML ConfigError instead of attempting schema decode", async () => {
  await writeFile(join(root, "config.yml"), "router: [\n");
  const { result } = await run({ source: "raw" });
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isSuccess(result)) return;
  expect(result.failure).toMatchObject({
    _tag: "ConfigError",
    path: join(root, "config.yml"),
    line: 1,
    column: 9,
    remediation: expect.stringContaining("Close the list"),
  });
  expect("issues" in result.failure ? result.failure.issues : undefined).toBeUndefined();
});

test.each([
  { subcommand: "view", source: "resolved" },
  { subcommand: "view", source: "raw" },
  { subcommand: "validate" },
  { subcommand: "edit" },
] as const)("$subcommand $source omits malformed YAML secrets", async (options) => {
  // Given a parser failure containing an opaque secret.
  const secret = "opaque-canary-malformed-yaml";
  await writeFile(join(root, "config.yml"), `tracing:\n  otlp:\n    headers: [${secret}\n`);
  // When reading, validating, or editing the malformed document.
  const { result } = await run({
    ...options,
    editorRunner: async () => ({ kind: "edited", content: `tracing:\n  otlp:\n    headers: [${secret}\n` }),
  });
  // Then the failure carries syntax location, never the rejected bytes.
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isSuccess(result)) return;
  expect(JSON.stringify(result.failure)).not.toContain(secret);
  expect(result.failure.message).toContain(
    options.subcommand === "edit" ? "not valid YAML" : "Invalid YAML in config file",
  );
  expect(result.failure.message).toContain("line 3, column 14");
  expect(result.failure).toMatchObject(
    options.subcommand === "edit"
      ? { _tag: "LandofileWriteValidationError" }
      : { _tag: "ConfigError", line: 3, column: 14 },
  );
});

test("an edited document with a repeated key reports both declarations without saving", async () => {
  const file = join(root, "config.yml");
  const original = "defaultRenderer: plain\n";
  await writeFile(file, original);
  const { result } = await run({
    subcommand: "edit",
    editorRunner: async () => ({ kind: "edited", content: `${original}defaultRenderer: verbose\n` }),
  });
  expect(Result.isFailure(result)).toBe(true);
  if (Result.isSuccess(result)) return;
  expect(result.failure).toMatchObject({
    _tag: "ConfigError",
    path: file,
    line: 2,
    column: 1,
    cause: { _tag: "DuplicateYamlKeyError", first: { line: 1, column: 1 }, repeated: { line: 2, column: 1 } },
  });
  expect(await readFile(file, "utf8")).toBe(original);
});

test("inferred set reports an invalid external layer once", async () => {
  // Given a valid file, an invalid env override, and a value whose text form fails first.
  await writeFile(join(root, "config.yml"), "router:\n  httpPort: 8080\n");
  // When the value type is inferred.
  const { result, warnings } = await run(
    { subcommand: "set", key: "router.httpPort", value: "8090" },
    { LANDO_ROUTER_HTTPS_PORT: "99999" },
  );
  // Then the write succeeds and the external problem is reported exactly once.
  expect(Result.isSuccess(result)).toBe(true);
  expect(warnings.filter((warning) => warning.code === "LANDO_CONFIG_OTHER_SOURCE_INVALID")).toHaveLength(1);
  expect(await readFile(join(root, "config.yml"), "utf8")).toBe("router:\n  httpPort: 8090\n");
});

test.each([
  ["defaultProviderId: docker\n", "defaultProviderId", ["defaultProviderId"], "defaultProvider"],
  ["network:\n  ca:\n    certs: [/corp.pem]\n", "network.ca.certs", ["network"], "tls.ca"],
] as const)("%j is an unknown key whose messages name the current one", async (text, key, path, current) => {
  const file = join(root, "config.yml");
  const names = expect.stringContaining(` is now ${current}.`);
  await writeFile(file, `${text}logLevel: debug\n`);
  // Commands ignore it with a warning.
  const read = await run({ subcommand: "get", key: "logLevel" });
  expect(Result.isSuccess(read.result) && read.result.success).toMatchObject({ value: "debug" });
  expect(read.warnings).toMatchObject([{ code: "LANDO_CONFIG_UNKNOWN_KEY", remediation: names }]);
  const validated = await run({ subcommand: "validate" });
  expect(Result.isFailure(validated.result) && validated.result.failure).toMatchObject({
    issues: [{ path, suggestion: names }],
  });
  for (const options of [
    { subcommand: "set", key, value: "x" } as const,
    { subcommand: "get", key } as const,
  ]) {
    const { result } = await run(options);
    expect(Result.isFailure(result) && result.failure).toMatchObject({ remediation: names });
  }
  const described = await Effect.runPromise(describeConfigKey("installation", key).pipe(Effect.flip));
  expect(described).toMatchObject({ suggestion: names });
  const unset = await run({ subcommand: "unset", key });
  expect(Result.isSuccess(unset.result) && unset.result.success).toMatchObject({ changed: true });
});

test("a misspelled key is never offered as a key to set", async () => {
  await writeFile(join(root, "config.yml"), "defaultProvidr: docker\n");
  const { result } = await run({ subcommand: "validate" });
  expect(Result.isFailure(result) && result.failure).toMatchObject({
    issues: [{ suggestion: expect.not.stringContaining("lando config set") }],
  });
  const set = await run({ subcommand: "set", key: "defaultProvidr", value: "docker" });
  expect(Result.isFailure(set.result) && set.result.failure).toMatchObject({
    path: "defaultProvidr",
    remediation: expect.stringContaining('Did you mean "defaultProvider"?'),
  });
});
