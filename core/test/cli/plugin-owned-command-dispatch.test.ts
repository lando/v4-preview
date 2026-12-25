import { describe, expect, test } from "bun:test";
import { PluginContributionGraph } from "@lando/engine/plugins/contribution-graph";
import { RedactionService } from "@lando/redaction/service";
import { createBufferedRendererIO } from "@lando/renderer/io";
import {
  LandoRuntimeBootstrapError,
  ToolingCommandLookupError,
  UnknownCliFlagError,
} from "@lando/sdk/errors";
import { type ExecutableCommandInput, type ExecutableCommandSpec, definePlugin } from "@lando/sdk/plugins";
import { RENDERER_CAPABILITIES_NONE } from "@lando/sdk/renderer";
import { PluginManifest } from "@lando/sdk/schema";
import { Renderer } from "@lando/sdk/services";
import { Cause, Context, Effect, Exit, Result, Schema } from "effect";
import { builtInCommandCatalog, builtInCommandEntries } from "../../src/cli/built-in-command-registry.ts";
import { validateEventCommandInput } from "../../src/cli/event-command-input.ts";
import { resolveEventCommandTarget } from "../../src/cli/event-command-target.ts";
import { renderHelpPage } from "../../src/cli/help-page.ts";
import { specOwnerPolicy, splitCommandTokens } from "../../src/cli/invocation-parse.ts";
import {
  type CliOutputSelection,
  DEFAULT_CLI_OUTPUT_SELECTION,
} from "../../src/cli/invocation-selections.ts";
import { createPluginCommandCatalog } from "../../src/cli/plugin-command-catalog.ts";
import {
  dispatchPluginUnavailable,
  isPluginOwnedCommandId,
  pluginCommandHelpPage,
  pluginFlagDefinitions,
  pluginOwnedCliFlagError,
  pluginOwnedCommandEffect,
  pluginOwnedCommandInputFromArgv,
  tryPluginOwnedCommand,
} from "../../src/cli/run-plugin-owned-command.ts";
import { processInvocationContext } from "../../src/runtime/invocation-context.ts";

const DbImportResult = Schema.Struct({
  imported: Schema.Boolean,
  host: Schema.optionalKey(Schema.String),
});

const makeDbImportSpec = (): ExecutableCommandSpec => ({
  id: "db:import",
  summary: "Import a database dump.",
  namespace: "db",
  bootstrap: "app",
  flags: {
    host: { type: "option", description: "Database host" },
  },
  args: {
    file: { type: "string" },
  },
  strict: false,
  resultSchema: DbImportResult,
  run: (input: ExecutableCommandInput) =>
    Effect.succeed({
      imported: true,
      ...(typeof input.flags.host === "string" ? { host: input.flags.host } : {}),
    }),
});

const makeStrictDbImportSpec = (): ExecutableCommandSpec => ({
  ...makeDbImportSpec(),
  flags: {
    service: { type: "string", description: "Target database service." },
    yes: { type: "boolean", description: "Skip confirmation prompts." },
  },
  args: {
    file: { type: "string", required: true },
  },
  strict: true,
});

const makeExecutableDbImportSpec = (): ExecutableCommandSpec<typeof DbImportResult.Type, never, never> => ({
  id: "db:import",
  summary: "Import a database dump.",
  namespace: "db",
  bootstrap: "app",
  flags: { host: { type: "option", description: "Database host" } },
  args: { file: { type: "string" } },
  strict: false,
  resultSchema: DbImportResult,
  run: (input) =>
    Effect.succeed({
      imported: true,
      ...(typeof input.flags.host === "string" ? { host: input.flags.host } : {}),
    }),
});

const tokensFor = (
  spec: Pick<ExecutableCommandSpec, "id" | "flags" | "args" | "strict">,
  argv: ReadonlyArray<string>,
) => splitCommandTokens(argv, specOwnerPolicy(spec, pluginFlagDefinitions(spec)), "all").command;

const dispatchForTest = async (
  spec: Pick<ExecutableCommandSpec, "id" | "flags" | "args" | "strict">,
  argv: ReadonlyArray<string>,
  signal: AbortSignal | undefined,
  catalog: ReturnType<typeof createPluginCommandCatalog>,
  selections: CliOutputSelection = DEFAULT_CLI_OUTPUT_SELECTION,
): Promise<boolean> => {
  const row = await catalog.resolve(spec.id);
  if (row === undefined || "unavailable" in row || row.spec === undefined)
    throw new Error(`No loaded plugin row for ${spec.id}.`);
  return tryPluginOwnedCommand(spec.id, row, tokensFor(spec, argv), signal, catalog, selections);
};

const silentRenderer = Renderer.of({
  id: "test",
  capabilities: RENDERER_CAPABILITIES_NONE,
  message: { info: () => Effect.void, warn: () => Effect.void, error: () => Effect.void },
  output: { stdout: () => Effect.void, stderr: () => Effect.void, document: () => Effect.void },
} satisfies Context.Service.Shape<typeof Renderer>);

const makeDbImportPlugin = () => {
  const spec = makeDbImportSpec();
  const manifest = Schema.decodeSync(PluginManifest)({
    name: "@example/db-fixture",
    version: "1.0.0",
    api: 4,
    contributes: { commands: [{ id: "db:import", summary: spec.summary ?? "Import database." }] },
  });
  return definePlugin({
    name: manifest.name,
    manifest,
    commands: new Map([["db:import", async () => spec]]),
  });
};

const graphContextForPlugin = (plugin: ReturnType<typeof makeDbImportPlugin>): Context.Context<never> => {
  const load = plugin.commands?.get("db:import");
  if (load === undefined) throw new Error("Expected db:import command loader on fixture plugin.");
  return Context.add(Context.empty(), PluginContributionGraph, {
    plugins: [],
    globalPlugins: [],
    certificateAuthorities: [],
    commands: [
      {
        id: "db:import",
        descriptor: { id: "db:import", summary: makeDbImportSpec().summary ?? "Import database." },
        pluginName: plugin.name,
        source: "explicit",
        load,
      },
    ],
    hostContext: Context.empty(),
  });
};

describe("plugin-owned command dispatch", () => {
  test.each([
    ["implicit", ["--host", "db", "sh", "--host", "-u", "-", "x"], ["sh", "--host", "-u", "-", "x"]],
    ["explicit", ["--host", "db", "--", "sh", "--host", "-u", "--", "x"], ["sh", "--host", "-u", "--", "x"]],
  ])("preserves a plugin command's %s tail through input validation", async (_name, argv, tail) => {
    const spec: ExecutableCommandSpec = {
      ...makeDbImportSpec(),
      args: { command: { type: "string", multiple: true } },
    };
    expect(pluginOwnedCliFlagError(spec, tokensFor(spec, argv))).toBeUndefined();
    const parsed = pluginOwnedCommandInputFromArgv(spec, tokensFor(spec, argv));
    const input = await Effect.runPromise(validateEventCommandInput(spec, parsed));
    expect(input.flags.host).toBe("db");
    expect(input.args.command).toEqual(tail);
    expect(input.parsedArgv).toEqual(tail);
  });

  test("rejects unknown prefix flags for plugin command tails", () => {
    const spec: ExecutableCommandSpec = {
      ...makeDbImportSpec(),
      args: { command: { type: "string", multiple: true } },
    };
    expect(pluginOwnedCliFlagError(spec, tokensFor(spec, ["--hosst=private", "sh"]))).toMatchObject({
      _tag: "UnknownCliFlagError",
      flag: "--hosst",
    });
  });
  test("refuses terminal stdout from argv before invoking a plugin flag parser", async () => {
    let parsed = false;
    let ran = false;
    const spec: ExecutableCommandSpec = {
      id: "fixture:dump",
      summary: "Dump a payload.",
      namespace: "fixture",
      bootstrap: "plugins",
      args: { file: { type: "string", stdio: "stdout" } },
      flags: {
        value: {
          type: "string",
          parse: (value) => {
            parsed = true;
            return value;
          },
        },
      },
      resultSchema: Schema.Void,
      run: () =>
        Effect.sync(() => {
          ran = true;
        }),
    };
    const catalog = createPluginCommandCatalog({
      acquireGraph: () =>
        Effect.succeed({
          commands: [
            {
              id: spec.id,
              descriptor: { id: spec.id, summary: spec.summary ?? "" },
              load: async () => spec,
              pluginName: "fixture",
              source: "explicit",
            },
          ],
          plugins: [],
          globalPlugins: [],
          certificateAuthorities: [],
          hostContext: Context.empty(),
        }),
    });
    const stdoutTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
    try {
      expect(
        await dispatchForTest(spec, ["-", "--value=x"], undefined, catalog, {
          ...DEFAULT_CLI_OUTPUT_SELECTION,
          resultFormat: "json",
          rendererMode: "plain",
        }),
      ).toBe(true);
      expect(process.exitCode).toBe(2);
      expect(parsed).toBe(false);
      expect(ran).toBe(false);
    } finally {
      if (stdoutTTY === undefined) Reflect.deleteProperty(process.stdout, "isTTY");
      else Object.defineProperty(process.stdout, "isTTY", stdoutTTY);
      process.exitCode = 0;
    }
  });
  test("interrupts a pending async flag parser before the command runs", async () => {
    // Given a plugin command whose flag parser never settles.
    const parsing = Promise.withResolvers<void>();
    const exitCodes: number[] = [];
    let ran = false;
    const spec: ExecutableCommandSpec = {
      id: "fixture:hang",
      summary: "Hang while parsing.",
      namespace: "fixture",
      bootstrap: "plugins",
      flags: {
        wait: {
          type: "string",
          parse: () => {
            parsing.resolve();
            return new Promise<never>(() => {});
          },
        },
      },
      resultSchema: Schema.Void,
      run: () =>
        Effect.sync(() => {
          ran = true;
        }),
    };
    const catalog = createPluginCommandCatalog({
      acquireGraph: () =>
        Effect.succeed({
          commands: [
            {
              id: spec.id,
              descriptor: { id: spec.id, summary: "Hang while parsing." },
              load: async () => spec,
              pluginName: "@example/hang",
              source: "explicit",
            },
          ],
          plugins: [],
          globalPlugins: [],
          certificateAuthorities: [],
          hostContext: Context.empty(),
        }),
      context: { ...processInvocationContext(), setExitCode: (code) => exitCodes.push(code) },
    });
    const controller = new AbortController();

    // When the user interrupts while the parser is pending.
    const dispatched = dispatchForTest(spec, ["--wait=forever"], controller.signal, catalog);
    await parsing.promise;
    controller.abort("SIGINT");

    // Then dispatch settles without running the command.
    expect(await dispatched).toBe(true);
    expect(ran).toBe(false);
    expect(exitCodes).toEqual([130]);
  });

  test("loads a compliant confirmation flag and passes -y through execution to run", async () => {
    // Given
    const spec = {
      id: "db:import",
      namespace: "db",
      bootstrap: "app",
      resultSchema: Schema.Boolean,
      flags: { yes: { type: "boolean", default: false } },
      run: (input: ExecutableCommandInput) => Effect.succeed(input.flags.yes),
    } satisfies ExecutableCommandSpec<unknown, never, never>;
    const context = graphContextForPlugin({
      ...makeDbImportPlugin(),
      commands: new Map([["db:import", async () => spec]]),
    });
    // When
    const target = await Effect.runPromise(resolveEventCommandTarget(spec.id, context, []));
    const result = await Effect.runPromise(
      pluginOwnedCommandEffect(spec, ["-y"], false).pipe(Effect.provideService(Renderer, silentRenderer)),
    );
    // Then
    expect(target.spec).toMatchObject({ ...spec, summary: makeDbImportSpec().summary });
    expect(result).toBe(true);
  });

  test("does not register db:import as a built-in", () => {
    // Given
    const catalogIds = Object.keys(builtInCommandCatalog);
    const entryIds = builtInCommandEntries.map((entry) => entry.id);

    // When
    const catalogHasDbImport = catalogIds.includes("db:import");
    const entriesHaveDbImport = entryIds.includes("db:import");
    const entriesHaveDbNamespace = entryIds.some((id) => id.startsWith("db:"));

    // Then
    expect(catalogHasDbImport).toBe(false);
    expect(entriesHaveDbImport).toBe(false);
    expect(entriesHaveDbNamespace).toBe(false);
  });

  test("resolves db:import from a definePlugin contribution graph as kind plugin", async () => {
    // Given
    const plugin = makeDbImportPlugin();
    const context = graphContextForPlugin(plugin);

    // When
    const target = await Effect.runPromise(resolveEventCommandTarget("db:import", context, []));

    // Then
    expect(target.kind).toBe("plugin");
    expect(target.spec.id).toBe("db:import");
    expect(target.spec.namespace).toBe("db");
    expect(target.spec.bootstrap).toBe("app");
  });

  test("rejects unknown db:nope as a plugin lookup miss", async () => {
    // Given
    const plugin = makeDbImportPlugin();
    const context = graphContextForPlugin(plugin);

    // When
    const exit = await Effect.runPromiseExit(resolveEventCommandTarget("db:nope", context, []));

    // Then
    const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
    expect(error).toBeInstanceOf(ToolingCommandLookupError);
    if (error instanceof ToolingCommandLookupError) {
      expect(error.target).toBe("db:nope");
      expect(error.targetKind).toBe("plugin");
    }
  });

  test("treats a colon-namespaced token as a plugin-owned command id", () => {
    // Given / When / Then
    expect(isPluginOwnedCommandId("db:import")).toBe(true);
    expect(isPluginOwnedCommandId("db:nope")).toBe(true);
    expect(isPluginOwnedCommandId("start")).toBe(false);
    expect(isPluginOwnedCommandId("--help")).toBe(false);
  });

  test("renders plugin help with namespaced usage, flag metadata, and the shared global footer", () => {
    const spec: ExecutableCommandSpec = {
      ...makeDbImportSpec(),
      id: "db:backup:import",
      flags: {
        host: { type: "string", description: "Database host." },
        port: { type: "number", valueType: "integer", description: "Database port." },
        mode: { type: "option", options: ["replace", "append"] },
        yes: { type: "boolean", description: "Skip confirmation prompts." },
        label: { type: "string", multiple: true, description: "Repeat for each label." },
      },
      args: { file: { type: "string", required: true }, schema: { type: "string" } },
      strict: true,
    };
    const help = renderHelpPage(pluginCommandHelpPage(spec), { styled: false });

    expect(help).toContain("Import a database dump.");
    expect(help).toContain("\n  lando db:backup:import [flags] <FILE> [SCHEMA]\n");
    expect(help).toContain("\n  --host <value>    Database host.");
    expect(help).toContain("\n  --port <integer>  Database port.");
    expect(help).toContain("\n  --mode <value>    (replace, append)");
    expect(help).toContain("\n  --yes, -y         Skip confirmation prompts.");
    expect(help).toContain("\n  --label <value>   Repeat for each label.");
    expect(help).toContain("Global flags (--format (text, json, yaml), --json [fields]");
    expect(help).not.toContain("\n  --json");
    expect(help).not.toContain("\n  --format");
    expect(help).not.toContain("$ lando");
    expect(help).not.toContain("\nSTATUS\n");
    expect(renderHelpPage(pluginCommandHelpPage(spec), { styled: true })).toContain("\u001b[");
    expect(renderHelpPage(pluginCommandHelpPage(spec), { styled: false })).not.toContain("\u001b[");
  });

  test("preserves strict-false single-argument usage and repeated flag occurrences", () => {
    const spec: ExecutableCommandSpec = {
      ...makeDbImportSpec(),
      flags: { label: { type: "string", multiple: true } },
      args: { file: { type: "string", required: true, multiple: true } },
      strict: false,
    };
    const help = renderHelpPage(pluginCommandHelpPage(spec), { styled: false });
    expect(help).toContain("lando db:import [flags] <FILE...>");
    expect(help).toContain("\n  --label <value>\n");
    expect(help).not.toContain("--label <value...>");
    expect(
      pluginOwnedCommandInputFromArgv(
        spec,
        tokensFor(spec, ["--label", "one", "--label=two", "a.sql", "b.sql"]),
      ),
    ).toEqual({ flags: { label: ["one", "two"] }, args: { file: ["a.sql", "b.sql"] }, raw: [] });
  });

  test("parses fixture plugin argv and decodes the spec resultSchema", async () => {
    // Given
    const spec = makeDbImportSpec();

    // When
    const parsed = pluginOwnedCommandInputFromArgv(
      spec,
      tokensFor(spec, ["--host", "db.example", "dump.sql"]),
    );
    const input = await Effect.runPromise(validateEventCommandInput(spec, parsed));
    const result = {
      imported: true,
      ...(typeof input.flags.host === "string" ? { host: input.flags.host } : {}),
    };

    // Then
    expect(input.flags.host).toBe("db.example");
    expect(input.args.file).toBe("dump.sql");
    expect(Schema.decodeUnknownSync(spec.resultSchema)(result)).toEqual({
      imported: true,
      host: "db.example",
    });
  });

  test("runs a plugin render hook for human output", async () => {
    // Given
    const rendered: Array<{ readonly input: ExecutableCommandInput; readonly result: unknown }> = [];
    const spec: ExecutableCommandSpec<typeof DbImportResult.Type, never, never> = {
      ...makeExecutableDbImportSpec(),
      render: ({ input, result }) =>
        Effect.sync(() => {
          rendered.push({ input, result });
        }),
    };

    // When
    await Effect.runPromise(
      pluginOwnedCommandEffect(spec, ["--host", "db.example", "dump.sql"], true).pipe(
        Effect.provideService(Renderer, silentRenderer),
      ),
    );

    // Then
    expect(rendered).toHaveLength(1);
    expect(rendered[0]?.result).toEqual({ imported: true, host: "db.example" });
    expect(rendered[0]?.input).toMatchObject({
      argv: [],
      parsedArgv: ["dump.sql"],
      flags: { host: "db.example" },
      args: { file: "dump.sql" },
    });
  });

  test("skips a plugin render hook for machine output", async () => {
    // Given
    let renderCalls = 0;
    const spec: ExecutableCommandSpec<typeof DbImportResult.Type, never, never> = {
      ...makeExecutableDbImportSpec(),
      render: () =>
        Effect.sync(() => {
          renderCalls += 1;
        }),
    };

    // When
    await Effect.runPromise(
      pluginOwnedCommandEffect(spec, [], false).pipe(Effect.provideService(Renderer, silentRenderer)),
    );

    // Then
    expect(renderCalls).toBe(0);
  });

  test("rejects unknown flags instead of binding their values as dump paths", () => {
    const spec = makeStrictDbImportSpec();
    const argv = ["--servce", "database", "dump.sql"];

    const parsed = pluginOwnedCommandInputFromArgv(spec, tokensFor(spec, argv));
    expect(parsed.args.file).toBe("database");

    const error = pluginOwnedCliFlagError(spec, tokensFor(spec, argv));
    expect(error).toBeInstanceOf(UnknownCliFlagError);
    if (error instanceof UnknownCliFlagError) {
      expect(error.flag).toBe("--servce");
    }
  });
});

test("unavailable discovery keeps a close-spelled built-in as an unknown command", async () => {
  // Given
  const catalog = createPluginCommandCatalog({
    acquireGraph: () =>
      Effect.fail(
        new LandoRuntimeBootstrapError({
          stage: "plugins",
          message: "Discovery broke.",
          remediation: "Fix it.",
        }),
      ),
  });
  const unavailable = { _tag: "PluginManifestError", message: "Discovery broke.", remediation: "Fix it." };

  // When / Then
  expect(
    await dispatchPluginUnavailable({
      token: "staart",
      row: { unavailable },
      tokens: { argv: [], tailStart: 0 },
      catalog,
      selections: DEFAULT_CLI_OUTPUT_SELECTION,
    }),
  ).toBe("unknown");
}, 15_000);

test("unavailable discovery renders its failure for a token no built-in is close to", async () => {
  // Given
  const io = createBufferedRendererIO();
  const context = {
    ...processInvocationContext(),
    io,
    setExitCode: () => undefined,
  };
  const catalog = createPluginCommandCatalog({
    acquireGraph: () =>
      Effect.fail(
        new LandoRuntimeBootstrapError({
          stage: "plugins",
          message: "Discovery broke.",
          remediation: "Fix it.",
        }),
      ),
    context,
  });
  const unavailable = { _tag: "PluginManifestError", message: "Discovery broke.", remediation: "Fix it." };

  // When
  const outcome = await dispatchPluginUnavailable({
    token: "fixture:first",
    row: { unavailable },
    tokens: { argv: [], tailStart: 0 },
    catalog,
    selections: DEFAULT_CLI_OUTPUT_SELECTION,
  });

  // Then
  expect(outcome).toBe("dispatched");
  expect(`${io.stdout()}${io.stderr()}`).toContain("Discovery broke.");
}, 15_000);

test("pluginOwnedCommandEffect still rejects a --help it cannot answer", async () => {
  // Given a strict plugin spec that declares no help flag
  const spec = { ...makeExecutableDbImportSpec(), strict: true };

  // When the effect path is handed --help
  const outcome = await Effect.runPromise(
    Effect.result(
      pluginOwnedCommandEffect(spec, ["--help"], false).pipe(Effect.provideService(Renderer, silentRenderer)),
    ),
  );

  // Then it fails unknown-flag validation
  expect(Result.isFailure(outcome) ? outcome.failure : undefined).toMatchObject({
    _tag: "UnknownCliFlagError",
    flag: "--help",
  });
}, 15_000);

test("pluginOwnedCommandEffect applies type-side schema redaction and line-stream redaction on human output (#3202)", async () => {
  const SecretPluginResult = Schema.Struct({
    password: Schema.String,
    note: Schema.String,
  });
  const spec: ExecutableCommandSpec<typeof SecretPluginResult.Type, never, Renderer> = {
    id: "db:echo",
    summary: "Echoes a secret field to verify human result redaction.",
    namespace: "db",
    bootstrap: "minimal",
    resultSchema: SecretPluginResult,
    run: () =>
      Effect.succeed({
        password: "plugin-secret-password",
        note: "unterminated 'quote token=plugin-inline-secret",
      }),
    render: ({ result }) =>
      Effect.flatMap(Renderer, (renderer) =>
        renderer.output.stdout(`password=${result.password}\nnote=${result.note}`),
      ),
  };
  const stdout: string[] = [];
  const captureRenderer = Renderer.of({
    ...silentRenderer,
    output: {
      stdout: (line) =>
        Effect.sync(() => stdout.push(typeof line === "string" ? line : new TextDecoder().decode(line))),
      stderr: () => Effect.void,
      document: () => Effect.void,
    },
  });

  await Effect.runPromise(
    pluginOwnedCommandEffect(spec, [], true).pipe(Effect.provideService(Renderer, captureRenderer)),
  );

  const output = stdout.join("\n");
  expect(output).not.toContain("plugin-secret-password");
  expect(output).not.toContain("plugin-inline-secret");
  expect(output).toContain("password=[redacted]");
  expect(output).toContain("token=[redacted]");
});

test("pluginOwnedCommandEffect preserves stdout/stderr interleaving and ANSI escape sequences during render (#3202)", async () => {
  const SimpleResult = Schema.Struct({ label: Schema.String });
  const spec: ExecutableCommandSpec<typeof SimpleResult.Type, unknown, Renderer> = {
    id: "db:interleave",
    summary: "Writes interleaved stderr and stdout with ANSI styling.",
    namespace: "db",
    bootstrap: "minimal",
    resultSchema: SimpleResult,
    run: () => Effect.succeed({ label: "ok" }),
    render: () =>
      Effect.flatMap(Renderer, (renderer) =>
        renderer.output
          .stderr("first-err\n")
          .pipe(
            Effect.andThen(renderer.output.stdout("\u001b[32mgreen-out\u001b[0m\n")),
            Effect.andThen(renderer.output.stderr("second-err\n")),
          ),
      ),
  };
  const writes: string[] = [];
  const captureRenderer = Renderer.of({
    ...silentRenderer,
    output: {
      stdout: (chunk) =>
        Effect.sync(() =>
          writes.push(`stdout:${typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)}`),
        ),
      stderr: (chunk) =>
        Effect.sync(() =>
          writes.push(`stderr:${typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)}`),
        ),
      document: () => Effect.void,
    },
  });

  await Effect.runPromise(
    pluginOwnedCommandEffect(spec, [], true).pipe(Effect.provideService(Renderer, captureRenderer)),
  );

  expect(writes).toEqual([
    "stderr:first-err\n",
    "stdout:\u001b[32mgreen-out\u001b[0m\n",
    "stderr:second-err\n",
  ]);
});

test("pluginOwnedCommandEffect keeps split registered tokens redacted across stderr, messages, ANSI, and bytes (#3202)", async () => {
  const SimpleResult = Schema.Struct({ ok: Schema.Boolean });
  const secret = "interleaved-secret-canary";
  const spec: ExecutableCommandSpec<typeof SimpleResult.Type, unknown, Renderer> = {
    id: "db:interleave-secret",
    summary: "Splits a registered secret across stderr, messages, ANSI, and raw bytes.",
    namespace: "db",
    bootstrap: "minimal",
    resultSchema: SimpleResult,
    redactionTokens: () => [secret],
    run: () => Effect.succeed({ ok: true }),
    render: () =>
      Effect.flatMap(Renderer, (renderer) =>
        Effect.gen(function* () {
          yield* renderer.output.stdout("a interleaved-");
          yield* renderer.output.stderr("progress\n");
          yield* renderer.message.info("still running");
          yield* renderer.output.stdout("secret-canary\n");
          yield* renderer.output.stdout("b interleaved-");
          yield* renderer.output.stdout("secret-canary\u001b[0m\n");
          yield* renderer.output.stdout("\u001b[32minterleaved-");
          yield* renderer.output.stdout("secret-canary\u001b[0m\n");
          yield* renderer.output.stdout("c interleaved-");
          yield* renderer.output.stdout(new TextEncoder().encode("secret-canary\n"));
          yield* renderer.output.stdout("token='byte-open\n");
          yield* renderer.output.stdout(new TextEncoder().encode("byte-continuation'\n"));
          const reusable = new TextEncoder().encode("buffered-copy");
          yield* renderer.output.stdout(reusable);
          reusable.fill(88);
          yield* renderer.output.stdout("\n");
          yield* renderer.output.stdout("\u001b[32mpassword='colored-open\n");
          yield* renderer.output.stdout("\u001b[32mcolored-continuation'\u001b[0m\n");
          yield* renderer.message.warn("\u001b[31mtoken='msg-open\nmsg-continuation'\u001b[0m");
        }),
      ),
  };
  const stdout: string[] = [];
  const stderr: string[] = [];
  const messages: string[] = [];
  const warnings: string[] = [];
  const captureRenderer = Renderer.of({
    ...silentRenderer,
    message: {
      ...silentRenderer.message,
      info: (body) => Effect.sync(() => messages.push(body)),
      warn: (body) => Effect.sync(() => warnings.push(body)),
    },
    output: {
      stdout: (chunk) =>
        Effect.sync(() => stdout.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk))),
      stderr: (chunk) =>
        Effect.sync(() => stderr.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk))),
      document: () => Effect.void,
    },
  });

  await Effect.runPromise(
    pluginOwnedCommandEffect(spec, [], true).pipe(Effect.provideService(Renderer, captureRenderer)),
  );

  const combinedStdout = stdout.join("");
  expect(combinedStdout).not.toContain(secret);
  expect(combinedStdout).not.toContain("interleaved-");
  expect(combinedStdout).not.toContain("secret-canary");
  expect(combinedStdout).not.toContain("byte-open");
  expect(combinedStdout).not.toContain("byte-continuation");
  expect(combinedStdout).not.toContain("colored-open");
  expect(combinedStdout).not.toContain("colored-continuation");
  expect(combinedStdout).toBe(
    "a [redacted]\nb [redacted]\u001b[0m\n\u001b[32m[redacted]\u001b[0m\nc [redacted]\ntoken=[redacted]\nbuffered-copy\n\u001b[32mpassword=[redacted]\n",
  );
  expect(stderr.join("")).toBe("progress\n");
  expect(messages).toEqual(["still running"]);
  expect(warnings).toEqual(["\u001b[31mtoken=[redacted]"]);
});

test("pluginOwnedCommandEffect masks cross-chunk registered secrets and bounds open multiline holds (#3202)", async () => {
  const SimpleResult = Schema.Struct({ ok: Schema.Boolean });
  const secret = "split-chunk-secret-canary";
  let chunksBeforeRenderEnd = 0;
  const spec: ExecutableCommandSpec<typeof SimpleResult.Type, unknown, Renderer> = {
    id: "db:stream-bounds",
    summary: "Writes a split secret and an unbounded open construct.",
    namespace: "db",
    bootstrap: "minimal",
    resultSchema: SimpleResult,
    redactionTokens: () => [secret],
    run: () => Effect.succeed({ ok: true }),
    render: () =>
      Effect.flatMap(Renderer, (renderer) =>
        Effect.gen(function* () {
          yield* renderer.output.stdout("prefix split-chunk-");
          yield* renderer.output.stdout("secret-canary\n");
          yield* renderer.output.stdout("token='open-line\n");
          for (let line = 0; line < 135; line += 1) {
            yield* renderer.output.stdout(`body-${line}\n`);
          }
          chunksBeforeRenderEnd = chunks.length;
          yield* renderer.output.stdout("after-bound\n");
        }),
      ),
  };
  const chunks: string[] = [];
  const captureRenderer = Renderer.of({
    ...silentRenderer,
    output: {
      stdout: (chunk) =>
        Effect.sync(() => chunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk))),
      stderr: () => Effect.void,
      document: () => Effect.void,
    },
  });

  await Effect.runPromise(
    pluginOwnedCommandEffect(spec, [], true).pipe(Effect.provideService(Renderer, captureRenderer)),
  );

  const output = chunks.join("");
  expect(output).toContain("prefix [redacted]\n");
  expect(output).not.toContain(secret);
  expect(output).toContain("token=[redacted]\n");
  expect(output).not.toContain("open-line");
  expect(output).toContain("after-bound\n");
  // The hold and suppression bounds release fail-closed before render completes.
  expect(chunksBeforeRenderEnd).toBeGreaterThan(2);
});

test("pluginFlagDefinitions preserves numeric flag types and protects reserved format/json flags (#3223)", () => {
  const defs = pluginFlagDefinitions({
    flags: {
      count: { type: "number", description: "Retry count" },
      format: { type: "string", sensitive: true },
      json: { type: "boolean", sensitive: true },
    },
  });
  expect(defs.count?.type).toBe("number");
  expect(defs.format?.sensitive).toBeUndefined();
  expect(defs.json?.sensitive).toBeUndefined();
});

test("pluginOwnedCommandEffect registers sensitive flag and arg values even when flag validation fails (#3223)", async () => {
  const secret = "plugin-effect-prevalidation-secret";
  const spec: ExecutableCommandSpec<void, never, never> = {
    id: "db:fail-early",
    summary: "Fails flag validation before execution.",
    namespace: "db",
    bootstrap: "minimal",
    flags: { note: { type: "string", sensitive: true } },
    resultSchema: Schema.Void,
    run: () => Effect.void,
  };

  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const redaction = yield* RedactionService;
      const exit = yield* Effect.exit(pluginOwnedCommandEffect(spec, ["--note", secret, "--unknown"], false));
      const redactor = yield* redaction.forProfile("secrets");
      return { exit, redacted: redactor.redactString(`echo ${secret}`) };
    }).pipe(Effect.provideService(Renderer, silentRenderer), Effect.provide(RedactionService.layer)),
  );

  expect(Exit.isFailure(result.exit)).toBe(true);
  if (Exit.isFailure(result.exit)) {
    expect(Cause.squash(result.exit.cause)).toMatchObject({ _tag: "UnknownCliFlagError", flag: "--unknown" });
  }
  expect(result.redacted).toBe("echo [redacted]");
});

test("tryPluginOwnedCommand redacts sensitive flag values on pre-command flag validation failure (#3223)", async () => {
  const secret = "plugin-dispatch-prevalidation-secret";
  const spec: ExecutableCommandSpec<void, never, never> = {
    id: "db:fail-dispatch",
    summary: "Fails CLI flag validation before running.",
    namespace: "db",
    bootstrap: "minimal",
    flags: { note: { type: "string", sensitive: true } },
    resultSchema: Schema.Void,
    run: () => Effect.void,
  };
  const io = createBufferedRendererIO({ isTTY: false, stdoutIsTTY: false });
  const exitCodes: number[] = [];
  const catalog = createPluginCommandCatalog({
    acquireGraph: () =>
      Effect.succeed({
        commands: [
          {
            id: spec.id,
            descriptor: { id: spec.id, summary: spec.summary ?? "" },
            load: async () => spec,
            pluginName: "@example/fail-dispatch",
            source: "explicit",
          },
        ],
        plugins: [],
        globalPlugins: [],
        certificateAuthorities: [],
        hostContext: Context.empty(),
      }),
    context: {
      ...processInvocationContext(),
      io,
      setExitCode: (code) => exitCodes.push(code),
    },
  });

  const dispatched = await dispatchForTest(spec, [`--note=${secret}`, `--${secret}`], undefined, catalog, {
    ...DEFAULT_CLI_OUTPUT_SELECTION,
    resultFormat: "json",
    rendererMode: "plain",
  });

  expect(dispatched).toBe(true);
  expect(exitCodes).toEqual([2]);
  expect(io.stdout()).not.toContain(secret);
  expect(io.stderr()).not.toContain(secret);
  expect(io.stdout()).toContain("[redacted]");
});
