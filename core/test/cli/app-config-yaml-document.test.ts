import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type McpDispatchDeps, dispatchTool } from "@lando/mcp/dispatch";
import { RedactionService, createStandaloneRedactor, makeRedactionService } from "@lando/redaction/service";
import { stripAnsi } from "@lando/renderer/console-layout";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { layerPlainService } from "@lando/renderer/runtime";
import { redactValueWithPolicy, structuralRedaction } from "@lando/sdk/command-result";
import { emitLandofileYaml } from "@lando/sdk/landofile";
import { LandofileShape } from "@lando/sdk/schema";
import { Arbitrary, Effect, Layer, Schema } from "effect";
import { checkProperty } from "../../../test/property.ts";
import { builtInEntryForSpec } from "../../src/cli/built-in-command-registry.ts";
import {
  appConfigExplainSpec,
  appConfigMcpSpecs,
  appConfigSetSpec,
  appConfigSpec,
} from "../../src/cli/command-specs/app-config.ts";
import { infoSpec } from "../../src/cli/command-specs/app-lifecycle.ts";
import { metaConfigSpec } from "../../src/cli/command-specs/meta-basic.ts";
import {
  metaGlobalConfigSetSpec,
  metaGlobalConfigSpec,
  metaGlobalInfoSpec,
} from "../../src/cli/command-specs/meta-global.ts";
import { maskNamedField } from "../../src/cli/commands/config-redaction.ts";
import { presentEventCommandResult } from "../../src/cli/event-command-presentation.ts";
import { renderBuiltInHumanResult } from "../../src/cli/human-result-render.ts";
import {
  type RenderContext,
  renderUiResult,
  runWithRendererHandling,
} from "../../src/cli/renderer-boundary.ts";
import type { LandoCommandSpec } from "../../src/cli/spec/command-spec.ts";
import { CliInvocation } from "../../src/runtime/invocation-context.ts";
import { service } from "./info-storage-fixtures.ts";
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
  services: {
    web: { type: "node:22", environment: variables },
    canarykey: { type: "node:22" },
    otherkey: { type: "node:22" },
  },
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
        LANDO_SECRET_OTHER: "otherkey",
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
          "[redacted] (2)": { type: "node:22" },
        },
        tooling: { seed: { cmd: "export API_TOKEN=[redacted]\nnpm run seed\necho done\n" } },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  sourceCliTestTimeout(2),
);

const terminal: RenderContext = {
  mode: "lando",
  format: "text",
  columns: 600,
  isTTY: true,
  colorMode: "always",
};
const piped: RenderContext = {
  mode: "plain",
  format: "text",
  columns: undefined,
  isTTY: false,
  colorMode: "never",
};
const resolved = (document: unknown) => Schema.decodeUnknownSync(LandofileShape)(document);
const views = {
  "app:config": {
    spec: appConfigSpec,
    result: (document: unknown) => ({ app: "document", source: "resolved", landofile: resolved(document) }),
  },
  "app:config --source merged": {
    spec: appConfigSpec,
    result: (document: unknown) => ({ app: "document", source: "merged", landofile: document }),
  },
  "app:config --source raw": {
    spec: appConfigSpec,
    result: (document: unknown) => ({
      source: "raw",
      layers: [{ layer: "canonical", file: "/app/.lando.yml", form: "yaml", document }],
    }),
  },
  "app:config --source raw --path x-app": {
    spec: appConfigSpec,
    result: (document: unknown) => ({
      source: "raw",
      path: "x-app",
      layers: [{ layer: "local", file: "/app/.lando.local.yml", form: "yaml", document: read(document) }],
    }),
  },
  "meta:config --source raw": {
    spec: metaConfigSpec,
    result: (document: unknown) => ({ format: "table", raw: document }),
  },
  "meta:global:config": {
    spec: metaGlobalConfigSpec,
    result: (document: unknown) => ({
      app: "global",
      source: "global",
      materialized: true,
      distLandofile: "/global/.lando.dist.yml",
      userLandofile: "/global/.lando.yml",
      paths: {
        root: "/global",
        distLandofile: "/global/.lando.dist.yml",
        userLandofile: "/global/.lando.yml",
      },
      landofile: resolved(document),
    }),
  },
};
/** Every text a document holds, under names no secret rule matches. */
const flattenText = (value: unknown): Record<string, string> => {
  const texts = (node: unknown): string[] =>
    typeof node === "string"
      ? [node]
      : typeof node === "object" && node !== null
        ? Object.values(node).flatMap(texts)
        : [];
  return Object.fromEntries(texts(value).map((text, index) => [`text${index}`, text]));
};
const viewNames = Object.keys(views) as ReadonlyArray<keyof typeof views>;

/** A value as a command reads it from its document. */
const read = (value: unknown) => maskNamedField("value", value);
/** Commands that print one selected value as text. */
const selections = {
  "app:config --path": {
    spec: appConfigSpec,
    result: (value: unknown) => ({ app: "document", source: "resolved", path: "x-app", value: read(value) }),
  },
  "app:config get": {
    spec: appConfigSpec,
    result: (value: unknown) => ({ source: "merged", subcommand: "get", key: "x-app", value: read(value) }),
  },
  "meta:config get": {
    spec: metaConfigSpec,
    result: (value: unknown) => ({ subcommand: "get", key: "x-app", value: read(value), format: "table" }),
  },
  "meta:global:config get": {
    spec: metaGlobalConfigSpec,
    result: (value: unknown) => ({ subcommand: "get", key: "x-app", value: read(value) }),
  },
};
const jsonSelections = ["app:config --path", "app:config get", "meta:global:config get"] as const;
/** `lando info` for a service whose command holds every text a document holds. */
const infoWithCommand = (value: unknown) => {
  const command = Object.values(flattenText(value));
  const helper = "/run/lando/helper/lando-service-run";
  return {
    app: "document",
    services: [
      service("web", undefined, {
        createConfig: {
          status: "described",
          source: "desired",
          engineApi: "libpod",
          name: "document-web",
          hostname: "web",
          image: { kind: "ref", ref: "node:22" },
          entrypointSource: "supervised",
          entrypoint: [helper, "2", "5", "--", ...command],
          supervision: { helper: "lando-service-run", executable: helper, wraps: "plan" },
          commandSource: "plan",
          command,
          userSource: "image",
          environment: [{ name: "API_TOKEN", kind: "literal" }],
          labels: { user: [], lando: 3 },
          exposedPorts: [],
          ports: [],
          tmpfs: [],
          healthcheck: { source: "image" },
          stop: { enforcedBy: "engine" },
          networks: [],
          completedAtStart: [],
          mounts: [],
        },
      }),
    ],
  };
};

/** Reports that print values as JSON text beside other fields. */
const reports = {
  "app:config:explain": {
    spec: appConfigExplainSpec,
    result: (value: unknown) => ({
      landofilePath: "/app/.lando.yml",
      form: "declarative",
      comparison: { status: "matched", snapshotVersion: "1.0.0" },
      bounds: { _tag: "complete" },
      services: [],
      options: Object.entries(flattenText(value)).map(([name, text]) => ({
        name,
        value: text,
        references: [],
        takenOver: [
          { path: `x-app.${name}`, generatedExpression: `{{ recipe.${name} }}`, currentValue: read(value) },
          { path: "x-gone", generatedExpression: `{{ recipe.${name} }}` },
        ],
      })),
    }),
  },
};
const written = { subcommand: "set", affectedPaths: ["x-app"], key: "x-app", changed: true, dryRun: false };
const writes = {
  "app:config set": {
    spec: appConfigSetSpec,
    result: (value: unknown) => ({ ...written, filePath: "/app/.lando.yml", value: read(value) }),
  },
  "meta:config set": {
    spec: metaConfigSpec,
    result: (value: unknown) => ({
      ...written,
      configPath: "/conf/config.yml",
      format: "table",
      value: read(value),
    }),
  },
  "meta:global:config set": {
    spec: metaGlobalConfigSetSpec,
    result: (value: unknown) => ({ ...written, filePath: "/global/.lando.yml", value: read(value) }),
  },
};
const writeNames = Object.keys(writes) as ReadonlyArray<keyof typeof writes>;
const infoCommands = {
  "app:info --create-config": { spec: infoSpec, result: infoWithCommand },
  "meta:global:info": { spec: metaGlobalInfoSpec, result: infoWithCommand },
};
const commands = { ...views, ...selections, ...reports, ...infoCommands, ...writes };
const commandNames = Object.keys(commands) as ReadonlyArray<keyof typeof commands>;

/** What one command prints for a document: a terminal panel, piped text, or `--format=yaml`. */
const show = (
  command: keyof typeof commands,
  document: unknown,
  service: ReturnType<typeof makeRedactionService>,
  redactionTokens: readonly string[],
  output: "panel" | "piped" | "yaml" = "panel",
): string => {
  const { spec, result } = commands[command];
  const ctx: RenderContext = output === "panel" ? terminal : piped;
  const write = Effect.runSync(
    renderBuiltInHumanResult<unknown>({
      value: result(document),
      resultSchema: spec.resultSchema,
      render: (value, context) =>
        spec.render?.(
          value as never,
          { args: {}, flags: { format: output === "yaml" ? "yaml" : "table" } },
          context,
        ),
      renderContext: ctx,
      hostEnv: {},
      redactionTokens,
    }).pipe(Effect.provideService(RedactionService, service)),
  );
  if (write?.channel === "document")
    return stripAnsi(renderUiResult(write.doc, ctx, output === "piped" ? write.plain : undefined));
  if (typeof write?.text !== "string") throw new Error("Expected text output.");
  return stripAnsi(write.text);
};

describe("the terminal panel", () => {
  test.each(viewNames)("%s keeps the lines after a masked token and shows no secret", (view) => {
    // Given: values that each leave a quote open, so a scan of the whole text would pair them.
    const document = landofileWith({
      ...unclosed,
      FIRST: 'PASSWORD="first-value\n',
      SECOND: "export API_TOKEN=abc\nPASSWORD='second-value\nlast-value",
      ...environment,
    });
    const service = makeRedactionService();
    Effect.runSync(service.registerValues(["drupal"], { match: "whole-token" }));
    // When
    const text = show(view, document, service, [pem, stored, "canarykey", "otherkey"]);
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
      "otherkey",
      "never closed",
      "next line",
      "first-value",
      "second-value",
      "last-value",
      "cd\\ef",
      "drupal ",
    ];
    expect(secrets.filter((secret) => text.includes(secret))).toEqual([]);
  });
});

describe("merge directives in the raw view", () => {
  const authored = {
    services: {
      web: {
        environment: { _tag: "LandofileOverride", value: { ACCESS_TOKEN: "hunter2", MODE: "dev" } },
        command: { _tag: "LandofileReset" },
        ports: { _tag: "LandofileOverride", value: ["8080"] },
        labels: { _tag: "LandofileOverride", value: { "x-old": { _tag: "LandofileReset" } } },
      },
    },
  };
  const whole = "app:config --source raw";
  const selected = "app:config --source raw --path x-app";
  /** The YAML inside the panel, without its frame. */
  const code = (command: typeof whole | typeof selected, document: unknown) => {
    const lines = show(command, document, makeRedactionService(), [])
      .split("\n")
      .map((line) => line.replace(/^│ ?/u, "").trimEnd());
    return lines.slice(lines.findIndex((line) => line.startsWith("File")) + 2, -1).join("\n");
  };

  test("the panel prints them as the tags the file uses", () => {
    expect(code(whole, authored)).toBe(`services:
  web:
    environment: !override
      ACCESS_TOKEN: "[redacted]"
      MODE: dev
    command: !reset null
    ports: !override
      - "8080"
    labels: !override
      x-old: !reset null`);
  });

  test.each([
    [authored.services.web.environment, '!override\nACCESS_TOKEN: "[redacted]"\nMODE: dev'],
    [authored.services.web.ports, '!override\n- "8080"'],
    [authored.services.web.command, "!reset null"],
    [["8080", "8443"], '- "8080"\n- "8443"'],
    ["dev", "dev"],
  ])("the panel prints the selected value %j", (document, expected) => {
    expect(code(selected, document)).toBe(expected);
  });

  test("piped text keeps the tagged objects", () => {
    expect(show(whole, authored, makeRedactionService(), [], "piped")).toContain(
      '"command":{"_tag":"LandofileReset"}',
    );
  });
});

describe("piped config text", () => {
  const example = {
    FIRST: 'PASSWORD="first-value\n',
    SECOND: "export API_TOKEN=abc\nPASSWORD='second-value\nlast-value",
    cmd,
  };
  const masked =
    String.raw`{"FIRST":"PASSWORD=[redacted]","SECOND":"export API_TOKEN=[redacted]\nPASSWORD=[redacted]",` +
    String.raw`"cmd":"export API_TOKEN=[redacted]\nnpm run seed\necho done\n"}`;

  test.each(jsonSelections)("%s masks each value and keeps the text after it", (command) => {
    expect(show(command, example, makeRedactionService(), [], "piped")).toBe(`${masked}\n`);
  });

  test("app:config --source raw masks each layer and keeps the text after it", () => {
    expect(show("app:config --source raw", example, makeRedactionService(), [], "piped")).toBe(
      `canonical\t/app/.lando.yml\t${masked}`,
    );
  });

  test("meta:config masks each table cell and keeps the text after it", () => {
    const table =
      "KEY     VALUE\nFIRST   PASSWORD=[redacted]\n" +
      "SECOND  export API_TOKEN=[redacted]\nPASSWORD=[redacted]\n" +
      "cmd     export API_TOKEN=[redacted]\nnpm run seed\necho done\n";
    const service = makeRedactionService();
    expect(show("meta:config --source raw", example, service, [], "piped")).toBe(table);
    expect(show("meta:config get", example, service, [], "piped")).toBe(`${table}\n`);
  });

  test("app:config --source merged masks the layer files, which the result schema omits", () => {
    const text = Effect.runSync(
      renderBuiltInHumanResult<unknown>({
        value: { app: "document", source: "merged", landofile: {}, layerFiles: ["/known-value/.lando.yml"] },
        resultSchema: appConfigSpec.resultSchema,
        render: (value, context) => appConfigSpec.render?.(value as never, { args: {}, flags: {} }, context),
        renderContext: piped,
        hostEnv: {},
        redactionTokens: ["known-value"],
      }),
    );
    expect(text).toMatchObject({ plain: "app\tdocument\nservices\t(none)\nlayers\t/[redacted]/.lando.yml" });
  });
});

describe("config set", () => {
  test.each(writeNames)("%s prints the text after a masked secret", (command) => {
    const second = "export API_TOKEN=abc\nPASSWORD='second-value\nlast-value";
    for (const output of ["panel", "piped"] as const) {
      const print = (value: unknown) => show(command, value, makeRedactionService(), [], output);
      expect(print(cmd)).toContain(
        String.raw`"export API_TOKEN=[redacted]\nnpm run seed\necho done\n" (text)`,
      );
      expect(print(second)).toContain(String.raw`"export API_TOKEN=[redacted]\nPASSWORD=[redacted]" (text)`);
    }
  });

  test(
    "writes the exact value while printing it masked",
    async () => {
      const root = await mkdtemp(join(tmpdir(), "lando-config-set-"));
      try {
        const landofile = join(root, ".lando.yml");
        const configFile = join(root, "home/conf/config.yml");
        const globalFile = join(root, "home/data/global/.lando.yml");
        const app = "name: document\nservices:\n  web:\n    type: node:22\n";
        await mkdir(join(root, "home/conf"), { recursive: true });
        await writeFile(landofile, app);
        const env = {
          ...process.env,
          LANDO_USER_CONF_ROOT: join(root, "home/conf"),
          LANDO_USER_DATA_ROOT: join(root, "home/data"),
          LANDO_USER_CACHE_ROOT: join(root, "home/cache"),
        };
        const set = async (command: string, key: string, value: string, ...flags: string[]) => {
          const args = [...command.split(" "), key, value, ...flags];
          const { exitCode, stdout, stderr } = await runSource({ root, env }, args);
          expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
          return stdout;
        };
        const printed = String.raw`"export API_TOKEN=[redacted]\nnpm run seed\necho done\n" (text)`;
        // When
        const key = "services.web.environment.NOTE";
        expect(await set("app:config:set", key, cmd)).toContain(printed);
        expect(await set("meta:global:config:set", key, cmd)).toContain(printed);
        expect(await set("meta:config set", "serviceDefaults.environment.NOTE", cmd)).toContain(printed);
        const json = await set(
          "app:config:set",
          "services.web.environment.API_TOKEN",
          "abc123",
          "--format=json",
        );
        // Then
        const authored = String.raw`"export API_TOKEN=abc123\nnpm run seed\necho done\n"`;
        expect(json).not.toContain("abc123");
        expect(await readFile(landofile, "utf8")).toBe(
          `${app}    environment:\n      NOTE: ${authored}\n      API_TOKEN: abc123\n`,
        );
        expect(await readFile(globalFile, "utf8")).toContain(`      NOTE: ${authored}\n`);
        expect(await readFile(configFile, "utf8")).toContain(authored);
        expect(Bun.YAML.parse(await readFile(configFile, "utf8"))).toEqual({
          serviceDefaults: { environment: { NOTE: cmd } },
        });
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
    sourceCliTestTimeout(4),
  );
});

describe("lando info --create-config", () => {
  test.each(["panel", "piped"] as const)("masks each argument and keeps the text after it, %s", (output) => {
    const command = {
      FIRST: 'PASSWORD="first-value\n',
      SECOND: "export API_TOKEN=abc\nPASSWORD='second-value\nlast-value",
      cmd,
    };
    const masked =
      String.raw`PASSWORD=[redacted] "export API_TOKEN=[redacted]\nPASSWORD=[redacted]" ` +
      String.raw`"export API_TOKEN=[redacted]\nnpm run seed\necho done\n"`;
    for (const name of ["app:info --create-config", "meta:global:info"] as const) {
      const lines = show(name, command, makeRedactionService(), [], output)
        .split("\n")
        .map((line) => line.replace(/\s+/gu, " ").trim());
      const row = (label: string) => lines.find((line) => line.includes(` ${label} `));
      expect(row("command")).toEndWith(masked);
      expect(row("entrypoint")).toEndWith(`lando-service-run wraps ${masked}`);
      expect(row("supervisor")).toEndWith(`-- ${masked}`);
      expect(row("env")).toEndWith("API_TOKEN");
    }
  });
});

test("no view shows a secret the JSON envelope hides, whatever quotes the values leave open", async () => {
  // `#` becomes a secret of its own, so one that is visible names the value that leaked it.
  const fragment = Arbitrary.schema(
    Schema.Literals([
      "export API_TOKEN=#",
      "PASSWORD='#",
      'PASSWORD="#',
      "password: #",
      "password: |",
      "token:",
      "--password #",
      "--token=\\",
      "Authorization: Bearer #",
      "https://u:#@h/",
      '{"password":"#"}',
      "known-value",
      "-----BEGIN PRIVATE KEY-----",
      "-----END PRIVATE KEY-----",
      "npm run seed",
      "'",
      '"',
      "",
      "  ",
      "\ttab",
    ]),
  );
  const text = Arbitrary.array(fragment, { minLength: 1, maxLength: 5 });
  const service = makeRedactionService();
  const redactionTokens = ["known-value"];
  const redactor = Effect.runSync(service.forProfile("secrets", { redactionTokens }));
  let hiddenSecrets = 0;
  await checkProperty(
    Arbitrary.array(text, { minLength: 7, maxLength: 7 }),
    { seed: 2410, runs: 300 },
    (values) => {
      let count = 0;
      const [first, second, third, fourth, fifth, sixth, seventh] = values.map((parts) =>
        parts.map((part) => part.replace("#", () => `planted${++count}x`)).join("\n"),
      );
      const document = {
        name: "document",
        services: {
          web: { type: "node:22", environment: { FIRST: first, SECOND: second, API_TOKEN: third } },
          "known-value": { type: "node:22" },
        },
        tooling: { seed: { service: "web", cmd: fourth } },
        "x-app": {
          "known-value": fifth,
          "known-value two": sixth,
          "two words": [[seventh, "known-value"], 1],
        },
      };
      const planted = Array.from({ length: count }, (_, index) => `planted${index + 1}x`).concat(
        "known-value",
      );
      const envelope = JSON.stringify(
        redactValueWithPolicy(redactor, structuralRedaction(LandofileShape), document),
      );
      for (const command of commandNames) {
        const { spec, result } = commands[command];
        const json = JSON.stringify(
          redactValueWithPolicy(
            redactor,
            structuralRedaction(spec.resultSchema),
            Schema.encodeUnknownSync(spec.resultSchema)(result(document)),
          ),
        );
        const hidden = planted.filter((secret) => !json.includes(secret));
        hiddenSecrets += hidden.length;
        for (const output of ["panel", "piped"] as const) {
          const shown = show(command, document, service, redactionTokens, output);
          expect(
            hidden.filter((secret) => shown.includes(secret)),
            `${command} ${output}`,
          ).toEqual([]);
        }
      }
      for (const command of jsonSelections)
        expect(JSON.parse(show(command, document, service, redactionTokens, "piped"))).toEqual(
          redactValueWithPolicy(redactor, structuralRedaction(Schema.Unknown), document),
        );
      const bare = show("app:config", document, service, redactionTokens, "yaml");
      expect(Bun.YAML.parse(bare)).toEqual(JSON.parse(envelope));
      return undefined;
    },
  );
  expect(hiddenSecrets).toBeGreaterThan(10_000);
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
    ) as Effect.Effect<void, unknown, never>,
  );
  const mcpSpec: LandoCommandSpec | undefined = appConfigMcpSpecs.find(({ id }) => id === "app:config:view");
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
