import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError } from "@lando/sdk/errors";
import { Effect, Schema } from "effect";
import { type ConfigOptions, ConfigResultSchema, config } from "../../src/operations/config.ts";
import * as LandoConfigService from "../../src/services/config.ts";

let root = "";
const previous = new Map<string, string>();
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-config-view-"));
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("LANDO_") && value !== undefined) {
      previous.set(key, value);
      delete process.env[key];
    }
  }
  process.env.LANDO_USER_CONF_ROOT = root;
  process.env.LANDO_USER_DATA_ROOT = join(root, "data");
  process.env.LANDO_USER_CACHE_ROOT = join(root, "cache");
});
afterEach(async () => {
  for (const key of Object.keys(process.env)) if (key.startsWith("LANDO_")) delete process.env[key];
  for (const [key, value] of previous) process.env[key] = value;
  previous.clear();
  await rm(root, { recursive: true, force: true });
});
const run = (options: ConfigOptions) =>
  Effect.runPromise(config(options).pipe(Effect.provide(LandoConfigService.layer)));

test.each(["view", "get"] as const)("%s retains structured config failures", async (subcommand) => {
  await writeFile(join(root, "config.yml"), "router:\n  httpPort: 99999\n");
  const result = await Effect.runPromise(
    Effect.result(
      config({ subcommand, key: "router.httpPort" }).pipe(Effect.provide(LandoConfigService.layer)),
    ),
  );
  expect(result._tag).toBe("Failure");
  if (result._tag !== "Failure") return;
  expect(result.failure).toBeInstanceOf(ConfigError);
  expect(result.failure).toMatchObject({
    path: join(root, "config.yml"),
    issues: [{ path: ["router", "httpPort"], message: expect.any(String) }],
    remediation: expect.stringContaining("lando config validate"),
  });
});

test("unset preserves YAML parser detail instead of wrapping ConfigError twice", async () => {
  await writeFile(join(root, "config.yml"), "router:\n  httpPort: [\n");
  const result = await Effect.runPromise(
    Effect.result(
      config({ subcommand: "unset", key: "router.httpPort" }).pipe(Effect.provide(LandoConfigService.layer)),
    ),
  );
  expect(result._tag).toBe("Failure");
  if (result._tag !== "Failure") return;
  expect(result.failure).toBeInstanceOf(ConfigError);
  if (!(result.failure instanceof ConfigError)) return;
  expect(result.failure.cause).not.toBeInstanceOf(ConfigError);
  expect(result.failure.message).toContain("Unclosed inline list at line 2, column 13");
  expect(result.failure.remediation).toContain("Close the list");
});

for (const [key, value] of [
  ["serviceDefaults.environment", { TEAM: "platform", MODE: "development" }],
  ["serviceDefaults.labels", { team: "platform", cost: "sandbox" }],
] as const) {
  test(`get returns ${key} when set persisted a map`, async () => {
    await run({ subcommand: "set", key, value: JSON.stringify(value), type: "json" });
    const result = await run({ subcommand: "get", key });
    expect(result.subcommand === "get" ? result.value : undefined).toEqual(value);
    const encoded = Schema.encodeSync(ConfigResultSchema)(result);
    expect("value" in encoded ? encoded.value : undefined).toEqual(value);
  });
  test(`view preserves encoded ${key} when set persisted a map`, async () => {
    const written = await run({ subcommand: "set", key, value: JSON.stringify(value), type: "json" });
    const result = await run({});
    const field = key === "serviceDefaults.environment" ? "environment" : "labels";
    expect("config" in result ? result.config?.serviceDefaults?.[field] : undefined).toEqual(value);
    expect(Schema.encodeSync(ConfigResultSchema)(result)).toMatchObject({
      config: { serviceDefaults: { [field]: value } },
    });
    const encoded = Schema.encodeSync(ConfigResultSchema)(written);
    expect(encoded).not.toHaveProperty("value");
  });
}

test("view excludes persisted internal bookkeeping when loading effective config", async () => {
  // Given: unknown bookkeeping must not become a public setting.
  await writeFile(
    join(root, "config.yml"),
    "setup:\n  completed: true\ntelemetry:\n  enabled: false\nserviceDefaults:\n  environment:\n    TEAM: platform\n",
  );
  // When
  const result = await run({});
  // Then
  const config = "config" in result ? result.config : undefined;
  expect(config).not.toHaveProperty("setup");
  expect(config).toMatchObject({
    telemetry: { enabled: false },
    serviceDefaults: { environment: { TEAM: "platform" } },
  });
});

test("view includes hostEvents written in config.yml", async () => {
  await writeFile(
    join(root, "config.yml"),
    'hostEvents:\n  pre-start:\n    - cmd: echo host\n      service: ":host"\n',
  );
  const result = await run({});
  expect("config" in result ? result.config?.hostEvents : undefined).toEqual({
    "pre-start": [{ cmd: "echo host", service: ":host" }],
  });
});

test("get projects telemetry without the full config tree", async () => {
  // Given
  await run({ subcommand: "set", key: "telemetry.enabled", value: "false", type: "boolean" });
  // When
  const result = await run({ subcommand: "get", key: "telemetry.enabled" });
  // Then
  expect(result.subcommand === "get" ? result.value : undefined).toBe(false);
  expect(Schema.encodeSync(ConfigResultSchema)(result)).toEqual({
    subcommand: "get",
    key: "telemetry.enabled",
    value: false,
    format: "table",
  });
});

test.each(["raw", "resolved"] as const)(
  "%s selectors omit the full tree even for a missing key",
  async (source) => {
    await writeFile(join(root, "config.yml"), "telemetry:\n  enabled: false\n");
    for (const selector of [
      { subcommand: "get", key: "nope.nope" },
      { subcommand: "view", path: "nope.nope" },
    ] as const) {
      const result = await run({ ...selector, source, format: "json" });
      expect(result).toEqual({ subcommand: selector.subcommand, key: "nope.nope", format: "json" });
      expect(Schema.encodeSync(ConfigResultSchema)(result)).toEqual(result);
    }
  },
);

test("the result schema rejects projections carrying full trees and incomplete views", () => {
  for (const result of [
    { subcommand: "get", key: "telemetry", raw: {}, format: "json" },
    { subcommand: "view", key: "telemetry", config: {}, format: "json" },
    { format: "json" },
  ])
    expect(Schema.is(ConfigResultSchema)(result)).toBe(false);
});

test("raw get selects a config.yml list entry by a field and refuses a field two entries share", async () => {
  await writeFile(
    join(root, "config.yml"),
    "jobs:\n  - name: a\n    every: 1h\n  - name: b\n    every: 2h\n  - name: b\n    every: 3h\n",
  );
  expect(await run({ subcommand: "get", source: "raw", key: "jobs[name=a].every" })).toMatchObject({
    key: "jobs[name=a].every",
    value: "1h",
  });
  expect(await run({ subcommand: "get", source: "raw", key: "jobs[name=c]" })).toEqual({
    subcommand: "get",
    key: "jobs[name=c]",
    format: "table",
  });
  const ambiguous = await Effect.runPromise(
    Effect.result(
      config({ subcommand: "get", source: "raw", key: "jobs[name=b]" }).pipe(
        Effect.provide(LandoConfigService.layer),
      ),
    ),
  );
  expect(ambiguous._tag === "Failure" && ambiguous.failure).toMatchObject({
    _tag: "LandofileWriteValidationError",
    issues: [{ path: ["jobs"], reason: "ambiguous-selector" }],
  });
});
