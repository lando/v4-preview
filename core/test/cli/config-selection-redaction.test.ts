import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as ConfigLayer from "@lando/engine/services/config";
import * as FileSystemLayer from "@lando/engine/services/file-system";
import { validateToolInput } from "@lando/mcp/registry";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { stripAnsi } from "@lando/renderer/console-layout";
import { createBufferedRendererIO } from "@lando/renderer/io";
import {
  encodeCommandResult,
  maskedSelections,
  redactValueWithPolicy,
  structuralRedaction,
} from "@lando/sdk/command-result";
import { emitLandofileYaml } from "@lando/sdk/landofile";
import { formatValidationIssuePath } from "@lando/sdk/schema";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Arbitrary, Effect, Layer, Schema } from "effect";
import {
  appConfigMcpSpecs,
  appConfigSetSpec,
  appConfigSpec,
} from "../../src/cli/command-specs/app-config.ts";
import { metaConfigSpec } from "../../src/cli/command-specs/meta-basic.ts";
import { metaGlobalConfigSetSpec, metaGlobalConfigSpec } from "../../src/cli/command-specs/meta-global.ts";
import {
  AppConfigResultSchema,
  appConfig,
  renderAppConfigResult,
} from "../../src/cli/commands/app-config.ts";
import { mcpRegistryFromBuiltIns } from "../../src/cli/commands/meta/mcp-registry.ts";
import { renderBuiltInHumanResult } from "../../src/cli/human-result-render.ts";
import { type RenderContext, renderUiResult } from "../../src/cli/renderer-boundary.ts";
import type { LandoCommandSpec } from "../../src/cli/spec/command-spec.ts";
import { CliInvocation } from "../../src/runtime/invocation-context.ts";
import { builtInSpec, loadedBuiltIns } from "../_support/built-in-specs.ts";
import { globalConfigLayer } from "../_support/global-config-layer.ts";
import { layer as landofileLayer, testStateStoreLayer } from "../_support/landofile-layer.ts";
import { withCwd } from "../_support/temp-cwd.ts";

type Input = {
  readonly args?: Record<string, unknown>;
  readonly flags?: Record<string, unknown>;
  readonly stdin?: string;
};
type Path = ReadonlyArray<string | number>;
type Redaction = ReturnType<typeof makeRedactionService>;

const mcpSpec = (id: string): LandoCommandSpec => {
  const spec: LandoCommandSpec | undefined = appConfigMcpSpecs.find((entry) => entry.id === id);
  if (spec === undefined) throw new Error(`Missing ${id}.`);
  return spec;
};

/** Runs a command as the CLI does, inside a root that holds an app, its global app, and a config.yml. */
const execute = (root: string, service: Redaction, spec: LandoCommandSpec, { stdin, ...input }: Input) =>
  withCwd(root, () =>
    Effect.runPromise(
      spec.run({ args: {}, flags: {}, ...input }).pipe(
        Effect.provide(
          Layer.mergeAll(
            globalConfigLayer(join(root, "global")),
            testStateStoreLayer,
            landofileLayer,
            ConfigLayer.layer,
            FileSystemLayer.layer,
            Layer.succeed(ConfigLayer.GlobalConfigSources, {
              env: {},
              host: {},
              rootOverrides: { userConfRoot: join(root, "conf") },
              sources: { user: true, env: false },
            }),
            PrivateFileAccessService.layer,
            Layer.succeed(RedactionService, service),
            Layer.succeed(CliInvocation, {
              cwd: root,
              env: { LANDO_USER_CONF_ROOT: join(root, "conf") },
              io: {
                ...createBufferedRendererIO(),
                ...(stdin === undefined ? {} : { stdin: new Blob([stdin]).stream() }),
              },
              setExitCode: () => undefined,
            }),
          ),
        ),
      ) as Effect.Effect<unknown>,
    ),
  );

const redactionTokens = (spec: LandoCommandSpec, value: unknown) => spec.redactionTokens?.(value) ?? [];

/** The `result` of the machine envelope, which JSON, YAML and MCP all serialize. */
const envelope = async (root: string, service: Redaction, spec: LandoCommandSpec, input: Input) => {
  const value = await execute(root, service, spec, input);
  const redactor = await Effect.runPromise(
    service.forProfile("secrets", { redactionTokens: redactionTokens(spec, value) }),
  );
  return redactValueWithPolicy(
    redactor,
    structuralRedaction(spec.resultSchema),
    Schema.encodeUnknownSync(spec.resultSchema)(value),
  ) as Record<string, unknown>;
};

/** What a person sees, on a terminal and piped. */
const texts = async (root: string, service: Redaction, spec: LandoCommandSpec, input: Input) => {
  const value = await execute(root, service, spec, input);
  const contexts: ReadonlyArray<RenderContext> = [
    { mode: "lando", format: "text", columns: 400, isTTY: true, colorMode: "always" },
    { mode: "plain", format: "text", columns: undefined, isTTY: false, colorMode: "never" },
  ];
  return contexts.map((ctx) => {
    const write = Effect.runSync(
      renderBuiltInHumanResult<unknown>({
        value,
        resultSchema: spec.resultSchema,
        render: (result, context) =>
          spec.render?.(result as never, { args: {}, flags: {}, ...input } as never, context),
        renderContext: ctx,
        hostEnv: {},
        redactionTokens: redactionTokens(spec, value),
      }).pipe(Effect.provideService(RedactionService, service)),
    );
    if (write === undefined) return "";
    return stripAnsi(
      write.channel === "document"
        ? renderUiResult(write.doc, ctx, ctx.isTTY ? undefined : write.plain)
        : String(write.text),
    );
  });
};

/** The masked document at a path; below a field the view masks whole, that mask is the answer. */
const at = (document: unknown, path: Path): unknown => {
  let node = document;
  for (const segment of path) {
    if (typeof node !== "object" || node === null) return node;
    node = Reflect.get(node, segment);
  }
  return node;
};

const pathsOf = (node: unknown, path: Path = []): ReadonlyArray<Path> => [
  ...(path.length === 0 ? [] : [path]),
  ...(Array.isArray(node)
    ? node.flatMap((item, index) => pathsOf(item, [...path, index]))
    : typeof node === "object" && node !== null
      ? Object.entries(node).flatMap(([key, item]) => pathsOf(item, [...path, key]))
      : []),
];

/** Every selector a user can write for a path: canonical, dotted indexes, quoted keys, and entries by field. */
const spellingsOf = (document: unknown, path: Path): ReadonlySet<string> => {
  const bare = (segment: string | number) =>
    /^\w+$/u.test(String(segment)) ? `.${segment}` : `[${JSON.stringify(segment)}]`;
  const quoted = (segment: string | number) => `[${JSON.stringify(segment)}]`;
  const matching = (segment: string | number, position: number) => {
    const list = at(document, path.slice(0, position));
    if (typeof segment !== "number" || !Array.isArray(list)) return bare(segment);
    const field = Object.entries(Object(list[segment])).find(
      ([name, value]) =>
        typeof list[segment] === "object" &&
        typeof value === "string" &&
        list.filter((entry) => Object(entry)[name] === value).length === 1,
    );
    return field === undefined ? bare(segment) : `[${JSON.stringify(field[0])}=${JSON.stringify(field[1])}]`;
  };
  return new Set([
    formatValidationIssuePath(path),
    ...[bare, quoted, matching].map((spell) => path.map(spell).join("").replace(/^\./u, "")),
  ]);
};

const layerDocument = (layers: unknown) =>
  Array.isArray(layers) ? (layers[0] as { readonly document?: unknown }).document : undefined;

/** Every way to read one selected value, beside the whole-document view it must agree with. */
const reads: ReadonlyArray<{
  readonly name: string;
  readonly spec: LandoCommandSpec;
  /** Shows the whole document; `spec` does unless it can only select. */
  readonly documentSpec?: LandoCommandSpec;
  readonly document: Input;
  readonly select: (path: string) => Input;
  readonly documentOf: (result: Record<string, unknown>) => unknown;
  readonly valueOf: (result: Record<string, unknown>) => unknown;
}> = [
  ...(["raw", "merged", "resolved"] as const).flatMap((source) => {
    const app = {
      document: { flags: { source } },
      documentOf: (result: Record<string, unknown>) =>
        source === "raw" ? layerDocument(result.layers) : result.landofile,
    };
    const selected = (field: "layers" | "value") => (result: Record<string, unknown>) =>
      source === "raw" ? layerDocument(result[field]) : result.value;
    const get = (path: string) => ({ args: { subcommand: "get", key: path }, flags: { source } });
    const view = (path: string) => ({ flags: { source, path } });
    return [
      {
        ...app,
        name: `app:config get ${source}`,
        spec: appConfigSpec,
        select: get,
        valueOf: selected("value"),
      },
      {
        ...app,
        name: `app:config --path ${source}`,
        spec: appConfigSpec,
        select: view,
        valueOf: selected("layers"),
      },
      {
        ...app,
        name: `MCP app:config:get ${source}`,
        spec: mcpSpec("app:config:get"),
        documentSpec: mcpSpec("app:config:view"),
        select: get,
        valueOf: selected("value"),
      },
      {
        ...app,
        name: `MCP app:config:view ${source}`,
        spec: mcpSpec("app:config:view"),
        select: view,
        valueOf: selected("layers"),
      },
    ];
  }),
  ...(["get", "view"] as const).flatMap((verb) => [
    {
      name: `meta:global:config ${verb}`,
      spec: metaGlobalConfigSpec,
      document: {},
      select: (path: string) =>
        verb === "get" ? { args: { subcommand: "get", key: path } } : { flags: { path } },
      documentOf: (result: Record<string, unknown>) => result.landofile,
      valueOf: (result: Record<string, unknown>) => result.value,
    },
    {
      name: `meta:config ${verb} raw`,
      spec: metaConfigSpec,
      document: { flags: { source: "raw" } },
      select: (path: string) => ({
        args: verb === "get" ? { subcommand: "get", key: path } : {},
        flags: { source: "raw", ...(verb === "get" ? {} : { path }) },
      }),
      documentOf: (result: Record<string, unknown>) => result.raw,
      valueOf: (result: Record<string, unknown>) => result.value,
    },
  ]),
];

const withRoot = async (run: (root: string) => Promise<void>) => {
  const root = await mkdtemp(join(tmpdir(), "lando-config-selection-"));
  try {
    await mkdir(join(root, "global"));
    await mkdir(join(root, "conf"));
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};
const writeDocument = async (root: string, document: Record<string, unknown>) => {
  await writeFile(join(root, ".lando.yml"), emitLandofileYaml({ name: "selection", ...document }));
  await writeFile(join(root, "global/.lando.dist.yml"), emitLandofileYaml({ name: "global", lando: "^4" }));
  await writeFile(join(root, "global/.lando.yml"), emitLandofileYaml(document));
  await writeFile(join(root, "conf/config.yml"), emitLandofileYaml(document));
};

const secretNames = ["DB_PASSWORD", "api_token", "clientSecret", "tokens", "DB_PASSWORD_HINT", "a.password"];

test("a selected value is masked as the whole-document view masks it, at every path", async () => {
  const names = Schema.Literals([...secretNames, "plain", "notes"]);
  const leaf = Schema.Literals(["text", "secret text", "number", "true", "false", "null", "public"]);
  const entry = Arbitrary.schema(
    Schema.Struct({
      name: names,
      inner: names,
      branch: Schema.Literals(["scalar", "list", "map", "secret map", "integer map"]),
      first: leaf,
      second: leaf,
    }),
  );
  let masked = 0;
  let matched = 0;
  await withRoot(async (root) => {
    const samples = Effect.runSync(
      Arbitrary.sampleEffect(Arbitrary.array(entry, { minLength: 2, maxLength: 4 }), {
        seed: 4242,
        count: 12,
      }),
    );
    for (const entries of samples) {
      let count = 0;
      const value = (kind: typeof leaf.Type): unknown => {
        count += 1;
        switch (kind) {
          case "text":
            return `planted${count}x`;
          case "secret text":
            return `export API_TOKEN=planted${count}x\nnpm run seed\n`;
          case "number":
            return 80_000_000 + count;
          case "public":
            return "lando";
          case "null":
            return null;
          default:
            return kind === "true";
        }
      };
      const data = Object.fromEntries(
        entries.map(({ name, inner, branch: shape, first, second }, index) => {
          const [one, two] = [value(first), value(second)];
          const shapes = {
            scalar: one,
            list: [one, { [inner]: two }],
            map: { note: one, other: [two] },
            "integer map": { "0": one, "1": [two] },
            "secret map": { [inner]: one, plain: { [inner]: two } },
          };
          return [index === 0 ? name : `${name}${index}`, shapes[shape]];
        }),
      );
      const document = { "x-data": data };
      await writeDocument(root, document);
      const service = makeRedactionService();
      for (const read of reads) {
        const whole = read.documentOf(
          await envelope(root, service, read.documentSpec ?? read.spec, read.document),
        );
        expect(Object.keys(Object(at(whole, ["x-data"]))), read.name).toEqual(Object.keys(data));
        for (const path of pathsOf(document)) {
          const expected = at(whole, path);
          const spellings = spellingsOf(document, path);
          for (const spelling of spellings) {
            if (spelling.includes("=")) matched += 1;
            const result = await envelope(root, service, read.spec, read.select(spelling));
            expect(read.valueOf(result), `${read.name} ${spelling}`).toEqual(expected);
          }
          const selector = formatValidationIssuePath(path);
          const input = read.select(selector);
          const original = at(document, path);
          if (typeof original !== "number" || expected !== "[redacted]") continue;
          masked += 1;
          for (const text of await texts(root, service, read.spec, input))
            expect(text, `${read.name} ${selector}`).not.toContain(String(original));
        }
      }
    }
  });
  expect(masked).toBeGreaterThan(100);
  expect(matched).toBeGreaterThan(40);
}, 120_000);

test.each([
  ["app:config:set", appConfigSetSpec, ".lando.yml"],
  ["meta:global:config:set", metaGlobalConfigSetSpec, "global/.lando.yml"],
] as const)("%s reports the selectors, not the numbers it writes", async (_, spec, relativeFile) => {
  await withRoot(async (root) => {
    await writeDocument(root, { "x-data": { plain: "kept" } });
    const service = makeRedactionService();
    const input = { args: { key: "x-data.api_token", value: "80000001" }, flags: { type: "number" } };
    const receipt = await envelope(root, service, spec, input);
    expect(receipt).toMatchObject({
      key: "x-data.api_token",
      changed: true,
    });
    expect(receipt).not.toHaveProperty("value");
    const other = { args: { key: "x-data.other_token", value: "80000002" }, flags: { type: "number" } };
    for (const text of await texts(root, service, spec, other)) {
      expect(text).toContain("x-data.other_token");
      expect(text).not.toMatch(/\[redacted\]|80000002/u);
    }
    const appended = { args: { key: "x-data.tokens[+]", value: "80000004" }, flags: { type: "number" } };
    expect(await envelope(root, service, spec, appended)).toMatchObject({
      changed: true,
      affectedPaths: ["x-data.tokens"],
    });
    const plain = { args: { key: "x-data.port", value: "80000003" }, flags: { type: "number" } };
    const plainReceipt = await envelope(root, service, spec, plain);
    expect(plainReceipt).toMatchObject({ key: "x-data.port", changed: true });
    expect(plainReceipt).not.toHaveProperty("value");
    expect(Bun.YAML.parse(await readFile(join(root, relativeFile), "utf8"))).toMatchObject({
      "x-data": { api_token: 80_000_001, other_token: 80_000_002, port: 80_000_003, tokens: [80_000_004] },
    });
  });
});

test("config set from stdin produces the same value-free receipt before and after writing", async () => {
  await withRoot(async (root) => {
    await writeDocument(root, {});
    const key = "serviceDefaults.environment";
    const value = "TEAM: stdin-canary";
    const input = {
      args: { subcommand: "set", key },
      flags: { "value-file": "-", type: "yaml" },
      stdin: value,
    };
    const file = join(root, "conf/config.yml");
    const original = "defaultRenderer: plain\n";
    await writeFile(file, original);
    const service = makeRedactionService();
    for (const [dryRun, changed] of [
      [true, true],
      [false, true],
      [false, false],
    ] as const) {
      const receipt = await envelope(root, service, metaConfigSpec, {
        ...input,
        flags: { ...input.flags, "dry-run": dryRun },
      });
      expect(receipt).toMatchObject({ subcommand: "set", key, configPath: file, changed, dryRun });
      expect(receipt).not.toHaveProperty("value");
      const saved = await readFile(file, "utf8");
      if (dryRun) expect(saved).toBe(original);
      else
        expect(Bun.YAML.parse(saved)).toEqual({
          defaultRenderer: "plain",
          serviceDefaults: { environment: { TEAM: "stdin-canary" } },
        });
    }
  });
});

test.each([
  ["meta:config", { subcommand: "set", key: "serviceDefaults.environment.NOTE" }, "conf/config.yml"],
  ["meta:global:config:set", { key: "x-note" }, "global/.lando.yml"],
] as const)("%s returns a value-free receipt through its MCP projection", async (id, args, file) => {
  await withRoot(async (root) => {
    await writeDocument(root, {});
    const spec = mcpRegistryFromBuiltIns(loadedBuiltIns).commandEntries.find(
      ({ spec }) => spec.id === id,
    )?.spec;
    if (spec === undefined) throw new Error(`Missing MCP entry for ${id}`);
    const value = "mcp-canary";
    const input = validateToolInput(spec, { args: { ...args, value } });
    const result = await execute(root, makeRedactionService(), builtInSpec(id), input);
    const receipt = Schema.encodeUnknownSync(spec.resultSchema)(result);
    expect(receipt).toMatchObject({ subcommand: "set", key: args.key, changed: true });
    expect(receipt).not.toHaveProperty("value");
    expect(await readFile(join(root, file), "utf8")).toContain(value);
  });
});

test("list selectors, secret references and published defaults select what the document shows", async () => {
  await withRoot(async (root) => {
    await writeDocument(root, {
      services: {
        web: {
          type: "node:22",
          environment: { DB_PASSWORD: 80_000_001, REF_TOKEN: "${secret:VAULT_REF}" },
          secrets: ["db", { source: "api", target: "/run/secrets/api" }],
        },
      },
      secrets: { db: { file: "./db.txt" }, api: { environment: "API_FILE" } },
      "x-data": {
        items: [{ name: "one", api_token: 80_000_002 }],
        list_password: [80_000_003],
        tokens: { "0": 80_000_004 },
      },
    });
    const service = makeRedactionService();
    const select = async (key: string, source = "resolved") =>
      (await envelope(root, service, appConfigSpec, { args: { subcommand: "get", key }, flags: { source } }))
        .value;
    expect(await select("services.web.environment.DB_PASSWORD")).toBe("[redacted]");
    expect(await select("services.web.environment.REF_TOKEN")).toEqual({
      _tag: "SecretRef",
      reference: "VAULT_REF",
    });
    expect(await select("services.web.environment.REF_TOKEN.reference")).toBe("VAULT_REF");
    expect(await select("x-data.items[name=one].api_token", "merged")).toBe("[redacted]");
    expect(await select("x-data.items[name=one].name", "merged")).toBe("one");
    expect(await select("x-data.list_password.0", "merged")).toBe("[redacted]");
    expect(await select("x-data.tokens.0", "merged")).toBe("[redacted]");
    const { landofile } = await envelope(root, service, appConfigSpec, { flags: { source: "resolved" } });
    for (const path of pathsOf(at(landofile, ["services", "web", "secrets"]))) {
      const expected = at(landofile, ["services", "web", "secrets", ...path]);
      expect(await select(formatValidationIssuePath(["services", "web", "secrets", ...path]))).toEqual(
        expected,
      );
      expect(await select(["services", "web", "secrets", ...path].join("."))).toEqual(expected);
    }
  });
});

test.each(["raw", "merged"] as const)(
  "the %s view shows references beside masked literals",
  async (source) => {
    await withRoot(async (root) => {
      const references = {
        STORE_TOKEN: "${secret:EXISTING}",
        ESCAPED_TOKEN: "$${secret:EXISTING}",
        PATH_TOKEN: "{{ services.db.creds.password }}",
      };
      await writeDocument(root, {
        services: {
          web: { type: "node:22", environment: { ...references, DB_PASSWORD: "literalsecret77" } },
        },
      });
      const service = makeRedactionService();
      const read = reads.find(({ name }) => name === `app:config get ${source}`);
      if (read === undefined) throw new Error(`Missing ${source}.`);
      // Composition reads the escape, so the merged document holds the literal text it stands for.
      const shown = source === "raw" ? references : { ...references, ESCAPED_TOKEN: "${secret:EXISTING}" };
      const environment = { ...shown, DB_PASSWORD: "[redacted]" };
      const whole = read.documentOf(await envelope(root, service, read.spec, read.document));
      expect(at(whole, ["services", "web", "environment"])).toEqual(environment);
      const input = read.select("services.web.environment");
      expect(read.valueOf(await envelope(root, service, read.spec, input))).toEqual(environment);
      for (const text of await texts(root, service, read.spec, input)) {
        for (const reference of Object.values(shown)) expect(text).toContain(reference);
        expect(text).not.toContain("literalsecret77");
      }
      const written = { args: { key: "services.web.environment.STORE_TOKEN", value: "${secret:OTHER}" } };
      expect(await envelope(root, service, appConfigSetSpec, written)).not.toHaveProperty("value");
      expect(read.valueOf(await envelope(root, service, read.spec, read.select(written.args.key)))).toBe(
        "${secret:OTHER}",
      );
    });
  },
);

test("a selector below a field the view masks whole shows that mask, and a missing one shows nothing", async () => {
  await withRoot(async (root) => {
    const tokens = { "0": 80_000_001, "1": true, "2": null, "3": { note: ["kept"] } };
    await writeDocument(root, { "x-data": { tokens } });
    const service = makeRedactionService();
    const read = (key: string) => ({ args: { subcommand: "get", key }, flags: { source: "merged" } });
    const { landofile } = await envelope(root, service, appConfigSpec, { flags: { source: "merged" } });
    expect(at(landofile, ["x-data", "tokens"])).toBe("[redacted]");
    for (const below of [".0", '["0"]', ".1", ".2", '["2"]', ".3", ".3.note", ".3.note[0]", ".3.note.0"]) {
      const input = read(`x-data.tokens${below}`);
      expect((await envelope(root, service, appConfigSpec, input)).value, below).toBe("[redacted]");
      for (const text of await texts(root, service, appConfigSpec, input))
        expect(text.trim(), below).toBe("[redacted]");
    }
    for (const missing of [".9", ".3.other", ".3.note[1]", ".0.deeper"])
      expect(
        await envelope(root, service, appConfigSpec, read(`x-data.tokens${missing}`)),
      ).not.toHaveProperty("value");
  });
});

test.each(reads)("$name masks copies of a secret the selection leaves out", async (read) => {
  await withRoot(async (root) => {
    await writeDocument(root, {
      services: {
        web: {
          type: "node:22",
          command: "serve planted-copy-1 now",
          environment: { DB_PASSWORD: "planted-copy-1" },
        },
      },
    });
    for (const [key, shown] of [
      ["services.web.command", "serve [redacted] now"],
      [
        "services.web",
        {
          type: "node:22",
          command: "serve [redacted] now",
          environment: { DB_PASSWORD: "[redacted]" },
        },
      ],
    ] as const) {
      const input = read.select(key);
      expect(read.valueOf(await envelope(root, makeRedactionService(), read.spec, input)), key).toEqual(
        shown,
      );
      for (const text of await texts(root, makeRedactionService(), read.spec, input))
        expect(text, key).not.toContain("planted-copy-1");
    }
  });
});

test("a raw variant selector masks fields below a native replacement value", async () => {
  await withRoot(async (root) => {
    await writeDocument(root, {});
    await writeFile(
      join(root, ".lando.yml"),
      "name: selection\nvariants:\n  - config:\n      x-data: !override\n        api_token: 80000001\n        plain: 7\n",
    );
    const service = makeRedactionService();
    const select = async (key: string) =>
      layerDocument(
        (await envelope(root, service, appConfigSpec, { args: { subcommand: "get", key } })).value,
      );
    expect(await select("variants[0].config.x-data")).toEqual({
      _tag: "LandofileOverride",
      value: { api_token: "[redacted]", plain: 7 },
    });
    expect(await select("variants[0].config.x-data.api_token")).toBe("[redacted]");
    expect(await select("variants[0].config.x-data.plain")).toBe(7);
  });
});

test("the library result keeps the selected value, which a host uses as data", async () => {
  await withRoot(async (root) => {
    await writeDocument(root, { "x-data": { api_token: 80_000_001 } });
    const layer = Layer.mergeAll(
      testStateStoreLayer,
      landofileLayer,
      PrivateFileAccessService.layer,
      Layer.succeed(RedactionService, makeRedactionService()),
    );
    const result = await withCwd(root, () =>
      Effect.runPromise(
        appConfig({ subcommand: "get", key: "x-data.api_token" }).pipe(
          Effect.provide(layer),
        ) as Effect.Effect<unknown>,
      ),
    );
    expect(result).toMatchObject({ value: 80_000_001 });
  });
});

test.each(["raw", "merged", "resolved"] as const)(
  "the %s view and what it selects show definitions whose names look secret",
  async (source) => {
    await withRoot(async (root) => {
      const service = { image: "node:22", command: "npm start" };
      const task = { service: "web", description: "Reset it", cmd: "drush upwd admin" };
      await writeDocument(root, {
        services: {
          web: { type: "node:22", secrets: ["db_password"] },
          "auth-token": { ...service, environment: { DB_PASSWORD: "literalsecret77" } },
        },
        secrets: { db_password: { file: "./db.txt" } },
        tooling: { "reset-password": { ...task, env: { API_TOKEN: "literalsecret78" } } },
      });
      const redaction = makeRedactionService();
      const select = async (key: string) => {
        const input = { args: { subcommand: "get", key }, flags: { source } };
        const { value } = await envelope(root, redaction, appConfigSpec, input);
        return source === "raw" ? layerDocument(value) : value;
      };
      const view = { flags: { source } };
      const shown = await envelope(root, redaction, appConfigSpec, view);
      const whole = source === "raw" ? layerDocument(shown.layers) : shown.landofile;
      expect(whole).toMatchObject({
        services: {
          web: { secrets: [source === "resolved" ? { source: "db_password" } : "db_password"] },
          "auth-token": { ...service, environment: { DB_PASSWORD: "[redacted]" } },
        },
        secrets: { db_password: { file: "./db.txt" } },
        tooling: { "reset-password": { ...task, env: { API_TOKEN: "[redacted]" } } },
      });
      for (const path of [
        ["services"],
        ["services", "auth-token"],
        ["tooling"],
        ["services", "web", "secrets"],
      ])
        expect(await select(formatValidationIssuePath(path))).toEqual(at(whole, path));
      expect(await select("tooling.reset-password.cmd")).toBe("drush upwd admin");
      const panel = (await texts(root, redaction, appConfigSpec, view))[0];
      for (const text of ["npm start", "drush upwd admin", "db_password\n"]) expect(panel).toContain(text);
      expect(panel).not.toContain("literalsecret");
    });
  },
);

test("--json= projection shows the same definitions the full envelope shows", async () => {
  await withRoot(async (root) => {
    await writeDocument(root, {
      services: {
        "auth-token": {
          type: "compose",
          image: "nginx:1.27",
          environment: { DB_PASSWORD: "literalsecret77" },
        },
      },
    });
    const redaction = makeRedactionService();
    const projected = async (input: Input, keys: ReadonlyArray<string>) => {
      const value = await execute(root, redaction, appConfigSpec, input);
      const redactor = await Effect.runPromise(
        redaction.forProfile("secrets", { redactionTokens: redactionTokens(appConfigSpec, value) }),
      );
      const line = Effect.runSync(
        encodeCommandResult({
          command: "app:config",
          resultSchema: appConfigSpec.resultSchema,
          outcome: { _tag: "success", value },
          redactor,
          projectResultKeys: keys,
        }),
      );
      expect(line).not.toContain("literalsecret77");
      return JSON.parse(line).result;
    };
    const definition = {
      type: "compose",
      image: "nginx:1.27",
      environment: { DB_PASSWORD: "[redacted]" },
    };
    expect(await projected({ flags: { source: "merged" } }, ["landofile"])).toMatchObject({
      landofile: { services: { "auth-token": definition } },
    });
    const raw = await projected({ flags: { source: "raw" } }, ["layers"]);
    expect(layerDocument(raw.layers)).toMatchObject({
      services: { "auth-token": definition },
    });
    expect(await projected({ args: { subcommand: "get", key: "services" }, flags: {} }, ["value"])).toEqual({
      value: { "auth-token": definition },
    });
    expect(
      await projected({ flags: { source: "merged" } }, [
        "landofile.services.auth-token.environment.DB_PASSWORD",
      ]),
    ).toEqual({
      landofile: { services: { "auth-token": { environment: { DB_PASSWORD: "[redacted]" } } } },
    });
  });
});

test.each(["raw", "merged"] as const)(
  "the %s view and what it selects show secret references and secret names, not other text",
  async (source) => {
    await withRoot(async (root) => {
      const long = { source: "${secret:op://vault/item/key}", target: "npmrc" };
      const grants = (text: string) => ["db", "${secret:NPM_TOKEN}", long, text, { source: text }];
      const services = (text: string) => ({
        web: { type: "node:22", secrets: grants(text), build: { secrets: grants(text) } },
      });
      await writeDocument(root, {
        services: services("hunter2 literalcanary"),
        secrets: { db: { file: "./db.txt" } },
      });
      const redaction = makeRedactionService();
      const view = { flags: { source } };
      const read = async (input: Parameters<typeof envelope>[3]) =>
        envelope(root, redaction, appConfigSpec, input);
      const shown = await read(view);
      expect(source === "raw" ? layerDocument(shown.layers) : shown.landofile).toMatchObject({
        services: services("[redacted]"),
      });
      for (const [key, expected] of [
        ["services.web.secrets", grants("[redacted]")],
        ["services.web.build.secrets", grants("[redacted]")],
      ] as const) {
        const { value } = await read({ args: { subcommand: "get", key }, flags: { source } });
        expect(source === "raw" ? layerDocument(value) : value).toEqual(expected);
      }
      const panel = (await texts(root, redaction, appConfigSpec, view))[0];
      for (const shownText of ["${secret:NPM_TOKEN}", "${secret:op://vault/item/key}", "- db\n"])
        expect(panel).toContain(shownText);
      expect(panel).not.toContain("literalcanary");
    });
  },
);

test("a host that renders a library result masks secret names inside the selected value", () => {
  const services = { web: { environment: { DB_PASSWORD: 80_000_001, TEAM: "web" } } };
  const layer = { layer: "canonical", file: "/app/.lando.yml", form: "yaml", document: services } as const;
  for (const text of [
    renderAppConfigResult({ source: "merged", subcommand: "get", key: "services", value: services }),
    renderAppConfigResult({ source: "raw", subcommand: "get", key: "services", value: [layer] }),
    renderAppConfigResult({ source: "raw", path: "services", layers: [layer] }),
  ]) {
    expect(text).toContain("web");
    expect(text).not.toContain("80000001");
  }
});

test.each(["raw", "merged", "resolved"] as const)(
  "a one-line task whose name looks secret does not mask its words in the %s view",
  async (source) => {
    await withRoot(async (root) => {
      await writeDocument(root, {
        services: { web: { type: "node:22", command: "sleep infinity" } },
        tooling: { "reset-password": "sleep" },
      });
      const input = { flags: { source } };
      const shown = await envelope(root, makeRedactionService(), appConfigSpec, input);
      expect(source === "raw" ? layerDocument(shown.layers) : shown.landofile).toMatchObject({
        services: { web: { command: "sleep infinity" } },
        tooling: { "reset-password": source === "resolved" ? { cmd: "sleep" } : "sleep" },
      });
    });
  },
);

test.each([
  ["app:config:set", appConfigSetSpec, ".lando.yml"],
  ["meta:global:config:set", metaGlobalConfigSetSpec, "global/.lando.yml"],
] as const)("%s writes whole definitions without echoing any fields", async (_, spec, relativeFile) => {
  await withRoot(async (root) => {
    await writeDocument(root, {});
    const definition = {
      type: "node:22",
      command: "npm start",
      environment: { DB_PASSWORD: "literalsecret79" },
    };
    const input = {
      args: { key: "services.auth-token", value: JSON.stringify(definition) },
      flags: { type: "json" },
    };
    const service = makeRedactionService();
    const receipt = await envelope(root, service, spec, input);
    expect(receipt).toMatchObject({ key: "services.auth-token", changed: true });
    expect(receipt).not.toHaveProperty("value");
    for (const text of await texts(root, service, spec, input)) {
      expect(text).toContain("services.auth-token");
      expect(text).not.toMatch(/npm start|literalsecret79|\[redacted\]/u);
    }
    const task = { args: { key: "tooling.reset-password", value: "drush upwd admin" }, flags: {} };
    const taskReceipt = await envelope(root, service, spec, task);
    expect(taskReceipt).toMatchObject({ key: "tooling.reset-password", changed: true });
    expect(taskReceipt).not.toHaveProperty("value");
    expect(Bun.YAML.parse(await readFile(join(root, relativeFile), "utf8"))).toMatchObject({
      services: { "auth-token": definition },
      tooling: { "reset-password": "drush upwd admin" },
    });
  });
});

// One canary per leak: what each document plants must stay hidden in the whole view and in every value it selects.
const numberCanary = 78_124_321;
const canary = /literalcanary|78124321/u;
const literalContent = "postgres://app:literalcanary@db/${secret:DB_NAME}";
test.each<{ readonly planted: string; readonly document: Record<string, unknown>; readonly invalid?: true }>([
  {
    planted: "a misplaced content in a service secret",
    invalid: true,
    document: {
      services: {
        web: { type: "node:22", secrets: [{ source: "db_password", content: "literalcanary" }] },
        "auth-token": { type: "node:22", secrets: [{ source: "db_password", content: "literalcanary" }] },
      },
      secrets: { db_password: { file: "./db.txt" } },
    },
  },
  {
    planted: "the text around a reference in a secret's content",
    document: {
      services: { web: { type: "node:22", secrets: ["dsn"] } },
      secrets: { dsn: { content: literalContent } },
    },
  },
  {
    planted: "build args as a list",
    document: {
      services: {
        web: { build: { context: ".", args: ["NPM_TOKEN=a b literalcanary", "MYSQL_PASS=literalcanary2"] } },
      },
    },
  },
  {
    planted: "build args as a map",
    document: {
      services: {
        web: {
          build: { context: ".", args: { NPM_TOKEN: "a b literalcanary", MYSQL_PASS: "literalcanary2" } },
        },
      },
    },
  },
  {
    planted: "a number under a variable whose name only a variable list reads as secret",
    invalid: true,
    document: {
      services: {
        web: {
          build: { context: ".", args: { MYSQL_PASS: numberCanary } },
          environment: { MYSQL_PASS: numberCanary },
        },
      },
      tooling: { a: { cmd: "seed", env: { MYSQL_PASS: numberCanary } } },
    },
  },
  {
    planted: "a config's content",
    document: {
      services: { web: { type: "node:22", configs: ["db_password"] } },
      configs: { db_password: { content: "literalcanary" } },
    },
  },
  {
    planted: "a default misplaced in a flag's prompt",
    invalid: true,
    document: {
      tooling: {
        a: { cmd: "seed", flags: { password: { prompt: { message: "?", default: "literalcanary" } } } },
      },
    },
  },
])("$planted is masked in every view and selection", async ({ document, invalid }) => {
  await withRoot(async (root) => {
    await writeDocument(root, document);
    const service = makeRedactionService();
    let shown = 0;
    for (const read of reads) {
      // config.yml has no services, and only the authored views show a document that does not decode.
      if (read.name.startsWith("meta:config")) continue;
      if (invalid && !/ (?:raw|merged)$/u.test(read.name)) continue;
      const whole = await envelope(root, service, read.documentSpec ?? read.spec, read.document);
      expect(JSON.stringify(whole), read.name).not.toMatch(canary);
      for (const path of pathsOf(read.documentOf(whole))) {
        const input = read.select(formatValidationIssuePath(path));
        const value = await envelope(root, service, read.spec, input);
        expect(JSON.stringify(value), `${read.name} ${path.join(".")}`).not.toMatch(canary);
        for (const text of await texts(root, service, read.spec, input)) {
          expect(text, `${read.name} ${path.join(".")}`).not.toMatch(canary);
          shown += 1;
        }
      }
    }
    expect(shown).toBeGreaterThan(20);
  });
});

test.each([
  { registered: [], count: 128_000 },
  { registered: ["128000"], count: "[redacted]" },
])(
  "a count of tokens reads $count in every view and selection with $registered registered",
  async (entry) => {
    const { registered, count } = entry;
    await withRoot(async (root) => {
      const plain = { type: "node:22", environment: { TEAM: "ops" } };
      await writeDocument(root, {
        services: {
          "auth-token": {
            ...plain,
            environment: { MAX_TOKENS: 128_000 },
            build: { context: ".", args: { LANDO_SECRET_SEED_TOKENS: "64000001" } },
          },
        },
        tooling: {
          "reset-password": { cmd: "seed", flags: { "max-tokens": { default: 128_000 } } },
          copy: "echo 64000001",
        },
      });
      const service = makeRedactionService();
      await Effect.runPromise(service.registerValues(registered));
      const counts: ReadonlyArray<Path> = [
        ["services", "auth-token", "environment", "MAX_TOKENS"],
        ["tooling", "reset-password", "flags", "max-tokens", "default"],
      ];
      for (const read of reads) {
        if (read.name.startsWith("meta:config")) continue;
        const whole = await envelope(root, service, read.documentSpec ?? read.spec, read.document);
        expect(JSON.stringify(whole), read.name).not.toContain("64000001");
        for (const path of counts) {
          expect(String(at(read.documentOf(whole), path)), read.name).toBe(String(count));
          for (let length = 1; length <= path.length; length += 1) {
            const input = read.select(formatValidationIssuePath(path.slice(0, length)));
            const label = `${read.name} ${path.slice(0, length).join(".")}`;
            const value = read.valueOf(await envelope(root, service, read.spec, input));
            expect(String(at(value, path.slice(length))), label).toBe(String(count));
            for (const text of await texts(root, service, read.spec, input)) {
              expect(text, label).toContain(String(count));
              expect(text, label).not.toContain("64000001");
              if (count !== 128_000) expect(text, label).not.toContain("128000");
            }
          }
        }
      }
    });
  },
);

test.each([
  ["app:config:set", appConfigSetSpec, ".lando.yml"],
  ["meta:global:config:set", metaGlobalConfigSetSpec, "global/.lando.yml"],
] as const)("%s stores each variable form without exposing any entries", async (_, spec, relativeFile) => {
  await withRoot(async (root) => {
    await writeDocument(root, {
      services: { web: { type: "node:22" }, "auth-token": { type: "node:22" } },
    });
    for (const name of ["web", "auth-token"])
      for (const [field, value] of [
        ["environment", ["DB_PASSWORD=a b literalcanary", "TEAM=ops"]],
        ["environment", { MYSQL_PASS: "literalcanary", TEAM: "ops" }],
        ["build", { context: ".", args: ["NPM_TOKEN=a b literalcanary", "TEAM=ops"] }],
        ["build", { context: ".", args: { MYSQL_PASS: "literalcanary", TEAM: "ops" } }],
      ] as const) {
        const input = {
          args: { key: `services.${name}.${field}`, value: JSON.stringify(value) },
          flags: { type: "json" },
        };
        const service = makeRedactionService();
        const receipt = await envelope(root, service, spec, input);
        expect(receipt, `${name} ${JSON.stringify(value)}`).not.toHaveProperty("value");
        expect(Bun.YAML.parse(await readFile(join(root, relativeFile), "utf8"))).toMatchObject({
          services: { [name]: { [field]: value } },
        });
        for (const text of await texts(root, service, spec, input))
          expect(text).not.toMatch(/literalcanary|ops|\[redacted\]/u);
      }
    for (const key of ["services.web.environment.MYSQL_PASS", "services.auth-token.environment.MYSQL_PASS"]) {
      const input = { args: { key, value: String(numberCanary) }, flags: { type: "number" } };
      const service = makeRedactionService();
      expect(await envelope(root, service, spec, input), key).not.toHaveProperty("value");
      for (const text of await texts(root, service, spec, input)) expect(text, key).not.toMatch(canary);
    }
  });
});

test("a host config command masks copies of any secret in its document", async () => {
  await withRoot(async (root) => {
    await writeFile(
      join(root, "conf/config.yml"),
      emitLandofileYaml({
        defaultSecretStore: "literalcanary",
        serviceDefaults: { environment: { API_TOKEN: "literalcanary" } },
        commandAliases: { custom: { deploy: "app:start literalcanary" } },
      }),
    );
    const service = makeRedactionService();
    const written = await envelope(root, service, metaConfigSpec, {
      args: { subcommand: "set", key: "defaultSecretStore", value: "literalcanary" },
      flags: { "dry-run": true },
    });
    expect(written).toMatchObject({ key: "defaultSecretStore", dryRun: true, changed: false });
    expect(written).not.toHaveProperty("value");
    for (const input of ["raw", "resolved"].flatMap((source) => [
      { flags: { source } },
      ...["defaultSecretStore", "commandAliases.custom", "serviceDefaults.environment"].flatMap((key) => [
        { args: { subcommand: "get", key }, flags: { source } },
        { flags: { source, path: key } },
      ]),
    ])) {
      const shown = JSON.stringify(await envelope(root, service, metaConfigSpec, input));
      expect(shown, JSON.stringify(input)).toContain("[redacted]");
      expect(shown, JSON.stringify(input)).not.toMatch(canary);
      for (const text of await texts(root, service, metaConfigSpec, input))
        expect(text, JSON.stringify(input)).not.toMatch(canary);
    }
    // config.yml refuses a number there, so only the raw view can show one.
    await writeFile(
      join(root, "conf/config.yml"),
      emitLandofileYaml({ serviceDefaults: { environment: { MYSQL_PASS: numberCanary } } }),
    );
    for (const path of [undefined, "serviceDefaults", "serviceDefaults.environment.MYSQL_PASS"]) {
      const input = { flags: { source: "raw", ...(path === undefined ? {} : { path }) } };
      expect(JSON.stringify(await envelope(root, service, metaConfigSpec, input)), path).not.toMatch(canary);
      for (const text of await texts(root, service, metaConfigSpec, input))
        expect(text, path).not.toMatch(canary);
    }
  });
});

// `invalid` definitions are ones only the authored views show, because the Landofile does not load with them.
const namedDefinitions: ReadonlyArray<{
  readonly section: Path;
  readonly definitions: readonly unknown[];
  readonly invalid?: true;
}> = [
  {
    section: ["services"],
    definitions: [
      {
        image: "node:22",
        environment: { DB_PASSWORD: "hunter2canary" },
        "x-note": { token: "hunter2canary" },
      },
    ],
  },
  { section: ["tooling"], definitions: [{ cmd: "npm run seed", env: { API_TOKEN: "hunter2canary" } }] },
  { section: ["volumes"], definitions: [{ name: "shared", external: true }] },
  { section: ["commandAliases", "custom"], definitions: ["app:info"] },
  {
    section: ["services"],
    invalid: true,
    definitions: [
      { image: "node:22", bogus: "plain" },
      { image: "node:22", creds: "plain" },
      { image: "node:22", environment: "plain" },
      { image: "node:22", environment: ["plain"] },
      { image: ["node:22"], ports: "8080", secrets: [{ source: "db", content: "hunter2canary" }] },
      ["plain", { password: "hunter2canary" }],
      null,
    ],
  },
  { section: ["tooling"], invalid: true, definitions: [{ cmds: "npm run seed", bogus: { a: 1 } }, null] },
];
/** `lando config` without a source; it drops the keys config.yml does not have. */
const hostReads: typeof reads = (["get", "view"] as const).map((verb) => ({
  name: `meta:config ${verb} resolved`,
  spec: metaConfigSpec,
  document: {},
  select: (path) => (verb === "get" ? { args: { subcommand: "get", key: path } } : { flags: { path } }),
  documentOf: (result) => result.config,
  valueOf: (result) => result.value,
}));
test("renaming a definition changes nothing a config command shows, in any format", async () => {
  const names = ["auth-token", "db-password", "api_key"];
  const masks = (text: string) => text.split("[redacted]").length - 1;
  await withRoot(async (root) => {
    const service = makeRedactionService();
    for (const { section, definitions, invalid } of namedDefinitions)
      for (const definition of definitions) {
        const shown = new Map<string, string>();
        // A list where a service belongs has no field names to judge, so a secret-looking name masks it.
        const misplaced = section[0] === "services" && Array.isArray(definition);
        const baseline = misplaced ? names[0] : "web";
        for (const name of ["web", ...names]) {
          const record = section.reduceRight<unknown>((inner, key) => ({ [key]: inner }), {
            [name]: definition,
          });
          await writeDocument(root, record as Record<string, unknown>);
          for (const read of [...reads, ...hostReads]) {
            if (read.name.startsWith("meta:config") && section[0] !== "commandAliases") continue;
            if (invalid && !/ (?:raw|merged)$/u.test(read.name)) continue;
            const path = [...section, name];
            const inputs = [
              { at: "document", spec: read.documentSpec ?? read.spec, input: read.document },
              { at: "section", spec: read.spec, input: read.select(formatValidationIssuePath(section)) },
              { at: "definition", spec: read.spec, input: read.select(formatValidationIssuePath(path)) },
            ];
            const whole = read.documentOf(
              await envelope(root, service, read.documentSpec ?? read.spec, read.document),
            );
            for (const { at: place, spec, input } of inputs) {
              const label = `${read.name} ${place} ${section.join(".")} ${JSON.stringify(definition)}`;
              const result = await envelope(root, service, spec, input);
              if (place !== "document")
                expect(read.valueOf(result) ?? null, label).toEqual(
                  at(whole, place === "section" ? section : path) ?? null,
                );
              const formats = [JSON.stringify(result), ...(await texts(root, service, spec, input))];
              for (const [index, text] of formats.entries()) {
                expect(text, label).not.toContain("hunter2canary");
                // The panel and the plain text hide exactly what JSON hides; a piped Landofile view is a summary.
                if (place !== "document" || index < 2)
                  expect(masks(text), `${label} ${index}`).toBe(masks(formats[0] ?? ""));
                // Quoting and box widths follow the name's spelling, not the rule.
                const normal = text.replaceAll(name, "NAME").replace(/["'\\[\]. ─]+/gu, " ");
                const key = `${label} ${index}`;
                if (misplaced && name !== "web") expect(text, key).not.toContain("plain");
                if (name === baseline) shown.set(key, normal);
                else if (name !== "web") expect(normal, key).toBe(shown.get(key) ?? "");
              }
            }
          }
        }
      }
  });
}, 120_000);

const selectedSecret = { plain: "kept", api_token: 80_000_001 };

test("every command whose schema says its selections were masked masks them", async () => {
  const specs: ReadonlyArray<LandoCommandSpec> = [
    ...loadedBuiltIns.map(({ spec }) => spec),
    ...mcpRegistryFromBuiltIns(loadedBuiltIns).commandEntries.map(({ spec }) => spec as LandoCommandSpec),
  ].filter(({ resultSchema }) =>
    Object.keys(maskedSelections).every((id) => resultSchema.ast.annotations?.[id] === true),
  );
  const selecting = new Set<string>();
  await withRoot(async (root) => {
    for (const spec of specs) {
      await writeDocument(root, { "x-data": selectedSecret });
      const get = { subcommand: "get", key: "x-data", value: JSON.stringify(selectedSecret) };
      const service = makeRedactionService();
      for (const input of [
        { args: get, flags: { type: "json", editor: "true" } },
        { args: get, flags: { type: "json", editor: "true", source: "raw" } },
        { flags: { path: "x-data", editor: "true" } },
      ]) {
        if (input.args === undefined && /:(?:set|unset|get)$/u.test(spec.id)) continue;
        const shown = JSON.stringify(await envelope(root, service, spec, input));
        expect(shown, spec.id).not.toContain("80000001");
        if (shown.includes("[redacted]")) selecting.add(spec.id);
      }
    }
  });
  expect([...selecting].sort()).toEqual([
    "app:config",
    "app:config:get",
    "app:config:view",
    "meta:config",
    "meta:global:config",
  ]);
});

test("a command or host that encodes an unmasked selection gets the name rule", async () => {
  await withRoot(async (root) => {
    await writeDocument(root, { "x-data": selectedSecret });
    for (const source of ["raw", "merged"] as const) {
      const spec: LandoCommandSpec = {
        ...appConfigSpec,
        resultSchema: AppConfigResultSchema,
        run: () => appConfig({ subcommand: "get", key: "x-data", source }),
      };
      const shown = JSON.stringify(await envelope(root, makeRedactionService(), spec, {}));
      expect(shown).toContain('"plain":"kept"');
      expect(shown).toContain('"api_token":"[redacted]"');
    }
  });
});

test("config.yml as written shows settings whose names look secret and masks everything else", async () => {
  await withRoot(async (root) => {
    const settings = { defaultSecretStore: "env", commandAliases: { custom: { "auth-token": "app:info" } } };
    await writeFile(
      join(root, "conf/config.yml"),
      emitLandofileYaml({ ...settings, api_token: "literalsecret80", telemetry: { token: 80_000_005 } }),
    );
    const flags = { source: "raw" };
    const service = makeRedactionService();
    const { config } = await envelope(root, service, metaConfigSpec, {});
    expect(config).toMatchObject(settings);
    const { raw } = await envelope(root, service, metaConfigSpec, { flags });
    expect(raw).toEqual({ ...settings, api_token: "[redacted]", telemetry: { token: "[redacted]" } });
    for (const [key, value] of Object.entries(raw as Record<string, unknown>))
      expect(
        await envelope(root, service, metaConfigSpec, { args: { subcommand: "get", key }, flags }),
      ).toMatchObject({ value });
    for (const text of await texts(root, service, metaConfigSpec, { flags })) {
      expect(text).toMatch(/defaultSecretStore:? +env/u);
      expect(text).toMatch(/auth-token:? +app:info/u);
      expect(text).not.toMatch(/literalsecret80|80000005/u);
    }
  });
});
