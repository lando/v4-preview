import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type McpDispatchDeps, dispatchTool } from "@lando/mcp/dispatch";
import { RedactionService, createStandaloneRedactor, makeRedactionService } from "@lando/redaction/service";
import { stripAnsi } from "@lando/renderer/console-layout";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { layerPlainService } from "@lando/renderer/runtime";
import { emitLandofileYaml } from "@lando/sdk/landofile";
import { LandofileShape } from "@lando/sdk/schema";
import { Effect, Layer, Schema } from "effect";
import { builtInEntryForSpec } from "../../src/cli/built-in-command-registry.ts";
import { appConfigMcpSpecs, appConfigSpec } from "../../src/cli/command-specs/app-config.ts";
import { metaGlobalConfigSpec } from "../../src/cli/command-specs/meta-global.ts";
import { presentEventCommandResult } from "../../src/cli/event-command-presentation.ts";
import { renderBuiltInHumanResult } from "../../src/cli/human-result-render.ts";
import {
  type RenderContext,
  renderUiResult,
  runWithRendererHandling,
} from "../../src/cli/renderer-boundary.ts";
import { CliInvocation } from "../../src/runtime/invocation-context.ts";
import { runSource, sourceCliTestTimeout } from "./subprocess-support.ts";

const pem = "-----BEGIN PRIVATE KEY-----\nMIIabc123\nxyz789==\n-----END PRIVATE KEY-----";

const stored = String.raw`ab\"cd\\ef`;
const cmd = "export API_TOKEN=abc123\nnpm run seed\necho done\n";
/** Text the block style cannot always hold, so a careless emitter would change the value. */
const layouts = {
  TRAILING_SPACES: "first  \nsecond \n",
  BLANK_LINE: "first\n  \nsecond\n",
  NO_FINAL_NEWLINE: "first\nsecond",
  LEADING_SPACE: " first\nsecond\n",
  CRLF: "first\r\nsecond\r\n",
  TAB_INDENT: "first\n\tsecond\n",
};
const environment = {
  API_TOKEN: "literal-env-value",
  CMS_PASSWORD: "drupal",
  ABOUT: "drupal and drupal-seo",
  NOTE: "a: 1\nsee --password=foo-value here\nservice: web\n",
  CHAIN: `start\n${pem}\nend\n`,
  PRINTED: 'start\nab"cd\\ef\nend\n',
  REFERENCE: "$" + "{secret:REF}",
  DB_PASSWORD: "$" + "{secret:DBPASS}",
  DATABASE_URL: "postgres://app:$" + "{secret:DBPASS}@db/app",
  ...layouts,
};
const unclosed = { OPEN: "PASSWORD='never closed\nnext line" };
const landofileWith = (variables: Readonly<Record<string, string>>) => ({
  name: "document",
  services: { web: { type: "node:22", environment: variables }, canarykey: { type: "node:22" } },
  tooling: { seed: { service: "web", cmd } },
});

test(
  "the resolved YAML document masks exactly what the JSON envelope masks",
  async () => {
    // Given: values the serialized YAML spells differently from the model.
    const root = await mkdtemp(join(tmpdir(), "lando-config-document-"));
    try {
      await mkdir(join(root, "home"));
      await writeFile(
        join(root, ".lando.yml"),
        emitLandofileYaml(landofileWith({ ...environment, ...unclosed })),
      );
      const env = {
        ...process.env,
        LANDO_USER_CONF_ROOT: join(root, "home/conf"),
        LANDO_USER_DATA_ROOT: join(root, "home/data"),
        LANDO_USER_CACHE_ROOT: join(root, "home/cache"),
        LANDO_SECRET_PEM: pem,
        LANDO_SECRET_STORED: stored,
        LANDO_SECRET_SERVICE: "canarykey",
      };
      // When
      const run = (format: string) => runSource({ root, env }, ["app:config", `--format=${format}`]);
      const json = await run("json");
      const yaml = await run("yaml");
      // Then
      expect({ exitCode: json.exitCode, stderr: json.stderr }).toEqual({ exitCode: 0, stderr: "" });
      expect({ exitCode: yaml.exitCode, stderr: yaml.stderr }).toEqual({ exitCode: 0, stderr: "" });
      const document = Bun.YAML.parse(yaml.stdout);
      expect(document).toEqual(JSON.parse(json.stdout).result.landofile);
      expect(yaml.stdout).toContain(
        "    cmd: |\n      export API_TOKEN=[redacted]\n      npm run seed\n      echo done\n",
      );
      expect(document).toMatchObject({
        name: "document",
        services: {
          web: {
            environment: {
              API_TOKEN: "[redacted]",
              CMS_PASSWORD: "[redacted]",
              ABOUT: "[redacted] and drupal-seo",
              NOTE: "a: 1\nsee --password=[redacted] here\nservice: web\n",
              CHAIN: "start\n[redacted]\nend\n",
              PRINTED: "start\n[redacted]\nend\n",
              OPEN: "PASSWORD=[redacted]",
              REFERENCE: { _tag: "SecretRef", reference: "REF" },
              DB_PASSWORD: { _tag: "SecretRef", reference: "DBPASS" },
              DATABASE_URL: {
                _tag: "BoundText",
                parts: ["postgres://app:", { reference: "DBPASS", encoding: "raw" }, "@db/app"],
              },
              ...layouts,
            },
          },
          "[redacted]": { type: "node:22" },
        },
        tooling: { seed: { cmd: "export API_TOKEN=[redacted]\nnpm run seed\necho done\n" } },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  sourceCliTestTimeout(2),
);

describe("the terminal panel", () => {
  const ctx: RenderContext = {
    mode: "lando",
    format: "text",
    columns: 160,
    isTTY: true,
    colorMode: "always",
  };
  const views = {
    "app:config": {
      spec: appConfigSpec,
      result: (landofile: LandofileShape) => ({ app: "document", source: "resolved", landofile }),
    },
    "meta:global:config": {
      spec: metaGlobalConfigSpec,
      result: (landofile: LandofileShape) => ({
        app: "global",
        materialized: true,
        distLandofile: "/global/.lando.dist.yml",
        userLandofile: "/global/.lando.yml",
        landofile,
      }),
    },
  };

  test.each(["app:config", "meta:global:config"] as const)(
    "%s keeps the lines after a masked token and shows no secret",
    async (command) => {
      const { spec, result } = views[command];
      // Given: two values that each leave a quote open, so a scan of the whole text would pair them.
      const landofile = Schema.decodeUnknownSync(LandofileShape)(
        landofileWith({
          ...unclosed,
          FIRST: 'PASSWORD="first-value\n',
          SECOND: 'PASSWORD="second-value\nlast-value\n',
          ...environment,
        }),
      );
      const service = makeRedactionService();
      await Effect.runPromise(service.registerValues(["drupal"], { match: "whole-token" }));
      // When
      const write = await Effect.runPromise(
        renderBuiltInHumanResult<unknown>({
          value: result(landofile),
          resultSchema: spec.resultSchema,
          render: (value, context) => spec.render?.(value as never, { args: {}, flags: {} }, context),
          renderContext: ctx,
          hostEnv: {},
          redactionTokens: [pem, stored, "canarykey"],
        }).pipe(Effect.provideService(RedactionService, service)),
      );
      if (write?.channel !== "document") throw new Error("Expected the panel document.");
      const text = stripAnsi(renderUiResult(write.doc, ctx));
      // Then
      const lines = text.split("\n").map((line) => line.replace(/^│\s*/u, "").trimEnd());
      const start = lines.indexOf("cmd: |");
      expect(start).toBeGreaterThan(0);
      expect(lines.slice(start, start + 4)).toEqual([
        "cmd: |",
        "export API_TOKEN=[redacted]",
        "npm run seed",
        "echo done",
      ]);
      const secrets = [
        "literal-env-value",
        "abc123",
        "foo-value",
        "xyz789",
        "PRIVATE KEY",
        "canarykey",
        "never closed",
        "next line",
        "first-value",
        "second-value",
        "last-value",
        "cd\\ef",
        "drupal ",
      ];
      expect(secrets.filter((secret) => text.includes(secret))).toEqual([]);
    },
  );
});

test("direct output, an event step and MCP publish the same resolved config", async () => {
  // Given
  const value = {
    app: "document",
    source: "resolved" as const,
    landofile: Schema.decodeUnknownSync(LandofileShape)({
      name: "document",
      services: { web: { type: "node:22", environment: { NOTE: "known-value\nsee --password=foo\nafter" } } },
      tooling: { seed: { service: "web", cmd: "export API_TOKEN=abc123\nnpm run seed\n" } },
    }),
    redactionTokens: ["known-value"],
  };
  const expected = {
    name: "document",
    services: {
      web: {
        type: "node:22",
        environment: { NOTE: "[redacted]\nsee --password=[redacted]\nafter" },
      },
    },
    tooling: { seed: { service: "web", cmd: "export API_TOKEN=[redacted]\nnpm run seed\n" } },
  };
  const input = { args: {}, flags: { format: "yaml" }, argv: [], parsedArgv: [] };

  // When
  const direct = async (resultFormat: "json" | "yaml") => {
    const io = createBufferedRendererIO();
    await runWithRendererHandling(Effect.succeed(value), {
      runtime: Layer.empty,
      rendererMode: "plain",
      resultFormat,
      command: "app:config",
      resultSchema: appConfigSpec.resultSchema,
      io,
      ...(resultFormat === "yaml" ? { documentOutput: true } : {}),
      render: (result, ctx) => appConfigSpec.render?.(result, input, ctx),
      redactionTokens: (result) => appConfigSpec.redactionTokens?.(result) ?? [],
      formatError: ({ error }) => String(error),
      setExitCode: () => undefined,
    });
    return io.stdout();
  };
  const eventIo = createBufferedRendererIO();
  await Effect.runPromise(
    presentEventCommandResult({
      target: { kind: "built-in", builtIn: builtInEntryForSpec(appConfigSpec), spec: appConfigSpec },
      input,
      value,
      exitCode: 0,
      redactionTokens: value.redactionTokens,
    }).pipe(
      Effect.provide(
        Layer.merge(layerPlainService(eventIo), Layer.succeed(RedactionService, makeRedactionService())),
      ),
      Effect.provideService(CliInvocation, {
        cwd: "/tmp",
        env: {},
        io: eventIo,
        setExitCode: () => undefined,
      }),
    ),
  );
  const mcpSpec = appConfigMcpSpecs.find(({ id }) => id === "app:config:view");
  if (mcpSpec === undefined) throw new Error("Missing the app:config:view MCP command.");
  const deps: McpDispatchDeps = {
    registry: new Map([[mcpSpec.id, { kind: "command", spec: mcpSpec }]]),
    effective: new Set([mcpSpec.id]),
    allowlistSource: "defaults",
    redactor: createStandaloneRedactor("secrets"),
    resultRedactor: (redactionTokens) =>
      Effect.succeed(createStandaloneRedactor("secrets", { redactionTokens })),
    execute: () => Effect.succeed({ _tag: "success", value }),
    publish: () => Effect.void,
  };
  const { envelope } = await Effect.runPromise(dispatchTool({ toolId: mcpSpec.id }, deps));

  // Then
  expect(Bun.YAML.parse(await direct("yaml"))).toEqual(expected);
  expect(JSON.parse(await direct("json")).result.landofile).toEqual(expected);
  expect(Bun.YAML.parse(eventIo.stdout())).toEqual(expected);
  expect(envelope).toMatchObject({ result: { landofile: expected } });
});
