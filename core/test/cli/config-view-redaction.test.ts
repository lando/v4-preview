import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ConfigResult, config } from "@lando/engine/operations/config";
import { GlobalConfigSources } from "@lando/engine/services/config";
import { RedactionService } from "@lando/redaction/service";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { GlobalConfig } from "@lando/sdk/schema";
import { createRedactor } from "@lando/sdk/secrets";
import { Effect, Layer, Schema } from "effect";
import { metaConfigSpec } from "../../src/cli/command-specs/meta-basic.ts";
import { renderAppConfigResult } from "../../src/cli/commands/app-config.ts";
import { renderConfigResult } from "../../src/cli/commands/config.ts";
import { configRedactionTokens, withMaskedSelection } from "../../src/cli/commands/config-redaction.ts";
import { runWithRendererHandling } from "../../src/cli/renderer-boundary.ts";

const secret = "canary-config-opaque-value-626";
const dottedSecret = "canary-dotted-label-value-633";
const hyphenatedSecret = "canary-hyphenated-label-value-633";
const loaded = Schema.decodeUnknownSync(GlobalConfig)({
  serviceDefaults: {
    environment: { API_TOKEN: secret, TEAM: "platform" },
    labels: {
      owner: "platform",
      API_KEY: secret,
      "com.example.password": dottedSecret,
      "dev.example.db-password": hyphenatedSecret,
      "com.example.team": "platform-team",
    },
  },
  outboundProxy: { https: "http://user:proxy-pass-626@proxy.invalid:3128" },
  tracing: {
    otlp: { headers: { "x-team": "opaque-otlp-header-669", authorization: "opaque-otlp-auth-669" } },
  },
});
const runtime = Layer.succeed(GlobalConfigSources, {
  env: {},
  host: { ...loaded, setup: { completed: true } },
  sources: { user: false, env: false },
});

test("config collection distinguishes env maps from structural metadata and scalar set results", () => {
  const config = {
    defaultSecretStore: "env",
    tokenFile: "./token.txt",
    storage: { key: "storage-name" },
    tls: { cert: { key: "./certs/server.key" } },
    serviceDefaults: {
      environment: {
        stripeSecretKey: "sk_test_canary",
        PGPASSWORD: "pg-private",
        MYSQL_PWD: "mysql-private",
        TOKENIZERS_PARALLELISM: "false",
      },
      labels: { cacheKey: "label-private" },
    },
    plugin: {
      clientSecret: "client-private",
      rootPassword: "root-private",
      cacheKey: "cache-name",
      apiKey: "api-private",
    },
  };
  expect(configRedactionTokens({ config })).toEqual([
    "sk_test_canary",
    "label-private",
    "client-private",
    "root-private",
    "api-private",
  ]);
  expect(configRedactionTokens({ key: "defaultSecretStore", value: "env" })).toEqual([]);
  expect(
    configRedactionTokens({ key: "serviceDefaults.environment.stripeSecretKey", value: "set-private" }),
  ).toContain("set-private");
  expect(configRedactionTokens({ key: "plugin.clientSecret", value: "set-private" })).toContain(
    "set-private",
  );
});

test("marks arbitrary OTLP header names as secrets in scalar set and map get shapes", () => {
  expect(
    configRedactionTokens({
      key: "x-label",
      value: secret,
      affectedPaths: ["x-label", "tracing.otlp.headers.x-team"],
    }),
  ).toContain(secret);
  expect(
    configRedactionTokens({ key: "tracing.otlp.headers.x-team", value: "opaque-set-header-669" }),
  ).toContain("opaque-set-header-669");
  expect(
    configRedactionTokens({ key: "tracing.otlp.headers", value: { "x-team": "opaque-get-header-669" } }),
  ).toContain("opaque-get-header-669");
});

for (const rendererMode of ["lando", "plain", "verbose", "json"] as const) {
  for (const format of ["table", "yaml", "json"] as const) {
    for (const key of [
      undefined,
      "serviceDefaults",
      "serviceDefaults.environment",
      "serviceDefaults.environment.API_TOKEN",
      'serviceDefaults.environment["API_TOKEN"]',
      "serviceDefaults.labels.API_KEY",
      "outboundProxy.https",
      "tracing.otlp.headers",
      "tracing.otlp.headers.x-team",
      'tracing.otlp.headers["x-team"]',
    ] as const) {
      test(`${rendererMode}/${format} redacts config when selecting ${key ?? "view"}`, async () => {
        // Given
        const io = createBufferedRendererIO();
        const operation = config({ format, ...(key === undefined ? {} : { subcommand: "get", key }) });
        // When
        await runWithRendererHandling(operation, {
          runtime,
          rendererMode,
          resultFormat: format === "table" ? "text" : format,
          resultSchema: metaConfigSpec.resultSchema,
          redactionTokens: (result) => metaConfigSpec.redactionTokens?.(result) ?? [],
          render: renderConfigResult,
          io,
          formatError: ({ error }) => String(error),
          setExitCode: (code) => expect(code).toBe(0),
        });
        // Then
        const output = io.stdout();
        expect(output).toContain("[redacted]");
        expect(output).not.toContain(secret);
        expect(output).not.toContain(dottedSecret);
        expect(output).not.toContain(hyphenatedSecret);
        expect(output).not.toContain("proxy-pass-626");
        expect(output).not.toContain("opaque-otlp-header-669");
        expect(output).not.toContain("opaque-otlp-auth-669");
        expect(output).not.toContain("completed");
        if (format === "json" && key !== undefined) {
          expect(JSON.parse(output).result.key).toBe(key);
          expect(JSON.parse(output).result).not.toHaveProperty("config");
          expect(JSON.parse(output).result).not.toHaveProperty("raw");
        }
      });
    }
  }
}

for (const headers of ["scalar", "map", "array"] as const) {
  for (const subcommand of ["view", "get"] as const) {
    test(`raw ${subcommand} redacts ${headers} headers and nested secret-key values`, async () => {
      const root = await mkdtemp(join(tmpdir(), "lando-raw-redaction-"));
      const canary = "raw-header-secret-canary-134687";
      const secretKeyCanary = "raw-key-secret-canary-568972";
      const value =
        headers === "scalar"
          ? canary
          : headers === "map"
            ? `\n      x-team: ${canary}`
            : `\n      - ${canary}`;
      await writeFile(
        join(root, "config.yml"),
        `tracing:\n  otlp:\n    headers: ${value}\npluginConfig:\n  example:\n    API_TOKEN:\n      nested: ${secretKeyCanary}\n`,
      );
      const io = createBufferedRendererIO();
      try {
        await runWithRendererHandling(config({ subcommand, source: "raw", key: "tracing.otlp.headers" }), {
          runtime: Layer.succeed(GlobalConfigSources, {
            env: {},
            rootOverrides: { userConfRoot: root },
            sources: { user: true, env: false },
          }),
          rendererMode: "json",
          resultFormat: "json",
          resultSchema: metaConfigSpec.resultSchema,
          redactionTokens: configRedactionTokens,
          render: renderConfigResult,
          io,
          formatError: ({ error }) => String(error),
          setExitCode: (code) => expect(code).toBe(0),
        });
        expect(JSON.parse(io.stdout()).ok).toBe(true);
        expect(io.stdout()).toContain("[redacted]");
        expect(io.stdout()).not.toContain(canary);
        expect(io.stdout()).not.toContain(secretKeyCanary);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }
}

test.each(["view", "validate"] as const)(
  "%s error envelope does not echo invalid secret values",
  async (subcommand) => {
    const root = await mkdtemp(join(tmpdir(), "lando-failure-redaction-"));
    const canary = "failure-header-secret-canary-943628";
    await writeFile(join(root, "config.yml"), `tracing:\n  otlp:\n    headers: ${canary}\n`);
    const io = createBufferedRendererIO();
    try {
      await runWithRendererHandling(config({ subcommand }), {
        runtime: Layer.succeed(GlobalConfigSources, {
          env: {},
          rootOverrides: { userConfRoot: root },
          sources: { user: true, env: false },
        }),
        rendererMode: "json",
        resultFormat: "json",
        resultSchema: metaConfigSpec.resultSchema,
        redactionTokens: configRedactionTokens,
        render: renderConfigResult,
        io,
        formatError: ({ error }) => String(error),
        setExitCode: (code) => expect(code).toBe(1),
      });
      expect(JSON.parse(io.stdout())).toMatchObject({
        ok: false,
        error: { _tag: "ConfigError", issues: [{ path: ["tracing", "otlp", "headers"] }] },
      });
      expect(io.stdout() + io.stderr()).not.toContain(canary);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("a host without an output boundary gets config text and panels masked", () => {
  const canary = "canary-inline-714";
  const selected = (value: Schema.Json) => ({
    app: "demo",
    sources: [],
    source: "resolved" as const,
    subcommand: "get" as const,
    key: "tooling.seed.cmd",
    value,
  });
  for (const [value, shown] of [
    [`seed --env API_TOKEN=${canary}`, "seed --env API_TOKEN=[redacted]"],
    [`mysql://drupal:${canary}@database/app`, "mysql://[redacted]@database/app"],
    ["seed --env TEAM=platform", "seed --env TEAM=platform"],
  ] as const) {
    expect(renderAppConfigResult(selected(value))).toBe(shown);
    expect(renderAppConfigResult(selected({ cmd: value }))).toBe(JSON.stringify({ cmd: shown }));
  }

  const named = { app: "demo", sources: [], subcommand: "get" as const, key: "x-data.tokens[0].id" };
  expect(renderAppConfigResult({ ...named, source: "resolved", value: 80_000_001 })).toBe("[redacted]");
  expect(renderAppConfigResult({ ...named, key: "x-data.tokens", source: "resolved", value: 4096 })).toBe(
    "4096",
  );
  const layer = { layer: "canonical" as const, file: ".lando.yml", form: "yaml" as const };
  const raw = {
    ...named,
    redactionTokens: [],
    source: "raw" as const,
    value: [{ ...layer, document: 80_000_001 }],
  };
  expect(renderAppConfigResult(raw)).toBe(JSON.stringify([{ ...layer, document: "[redacted]" }]));

  const terminal = { mode: "lando", format: "text", columns: 80, isTTY: true, colorMode: "always" } as const;
  const panel = renderConfigResult(
    {
      subcommand: "view",
      format: "yaml",
      raw: { environment: { API_TOKEN: canary }, note: `uses ${canary}`, team: "platform" },
    },
    terminal,
  );
  expect(panel).toContain("uses [redacted]");
  expect(panel).toContain("platform");
  expect(panel).not.toContain(canary);
});

test("event-command tokens join name-based tokens instead of displacing them", () => {
  // A get from the operation carries only the host-event set; the selected value's
  // secret-named fields still collect by name.
  expect(
    configRedactionTokens({
      subcommand: "get",
      key: "plugin",
      value: { clientSecret: "selected-secret-canary", note: "visible-note" },
      eventCommandRedactionTokens: ["host-event-canary"],
    }),
  ).toEqual(["host-event-canary", "selected-secret-canary"]);
  expect(
    configRedactionTokens({
      subcommand: "get",
      key: "plugin.clientSecret",
      value: "selected-secret-canary",
      eventCommandRedactionTokens: [],
    }),
  ).toEqual(["selected-secret-canary"]);
  // A masked selection's attached set is complete: definitions it kept stay readable,
  // and the event-command set still joins beside it.
  expect(
    configRedactionTokens({
      subcommand: "get",
      key: "plugin",
      value: { apiToken: { description: "visible definition text" } },
      redactionTokens: [],
      eventCommandRedactionTokens: ["host-event-canary"],
    }),
  ).toEqual(["host-event-canary"]);
});

test("a count of tokens stays readable in a config view and collects no value", () => {
  const environment = { MAX_TOKENS: "128000", ACCESS_TOKEN: "128001" };
  expect(configRedactionTokens({ config: { services: { web: { environment } } } })).toEqual(["128001"]);
  expect(configRedactionTokens({ key: "services.web.environment.MAX_TOKENS", value: "128000" })).toEqual([]);
  expect(configRedactionTokens({ key: "services.web.environment.ACCESS_TOKEN", value: "128001" })).toEqual([
    "128001",
  ]);
  expect(configRedactionTokens({ key: "plugin.tokens", value: { main: "128002" } })).toEqual(["128002"]);
});

test("a registered number under a count of tokens is masked in every config view", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-count-redaction-"));
  try {
    await writeFile(
      join(root, "config.yml"),
      "pluginConfig:\n  model:\n    maxTokens: 128000\n    max_tokens: 7\n",
    );
    for (const key of [undefined, "pluginConfig.model", "pluginConfig.model.maxTokens"]) {
      for (const resultFormat of ["json", "text"] as const) {
        const io = createBufferedRendererIO();
        const selected = {
          source: "raw" as const,
          ...(key === undefined ? {} : { subcommand: "get" as const, key }),
        };
        const command = Effect.gen(function* () {
          yield* (yield* RedactionService).registerValues(["128000"]);
          return yield* config(selected);
        });
        const spec = withMaskedSelection<
          ConfigResult,
          Effect.Error<typeof command>,
          Effect.Services<typeof command>
        >({
          id: metaConfigSpec.id,
          namespace: metaConfigSpec.namespace,
          summary: metaConfigSpec.summary,
          bootstrap: metaConfigSpec.bootstrap,
          resultSchema: metaConfigSpec.resultSchema,
          run: () => command,
        });
        await runWithRendererHandling(spec.run({ args: {}, flags: {} }), {
          // The boundary replaces this service with its own.
          runtime: Layer.merge(
            Layer.succeed(GlobalConfigSources, {
              env: {},
              rootOverrides: { userConfRoot: root },
              sources: { user: true, env: false },
            }),
            RedactionService.layer,
          ),
          rendererMode: "plain",
          resultFormat,
          resultSchema: metaConfigSpec.resultSchema,
          redactionTokens: configRedactionTokens,
          render: renderConfigResult,
          io,
          formatError: ({ error }) => String(error),
          setExitCode: (code) => expect(code).toBe(0),
        });
        expect(io.stdout()).toContain("[redacted]");
        expect(io.stdout()).not.toContain("128000");
        if (key !== "pluginConfig.model.maxTokens") expect(io.stdout()).toContain("7");
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a host's redactor decides whether a selected count of tokens is readable", () => {
  const result = {
    app: "demo",
    sources: [],
    subcommand: "get" as const,
    key: "x-data.tokens",
    source: "resolved" as const,
  };
  const { redactString } = createRedactor("secrets", { values: ["128000"] });
  const ctx = {
    mode: "plain",
    format: "text",
    columns: 80,
    isTTY: false,
    colorMode: "never",
    redact: redactString,
  } as const;
  expect(renderAppConfigResult({ ...result, value: 128_000 }, "table", ctx)).toBe("[redacted]");
  expect(renderAppConfigResult({ ...result, value: 4096 }, "table", ctx)).toBe("4096");
});
