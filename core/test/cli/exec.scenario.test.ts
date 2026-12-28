import { describe, expect, test } from "bun:test";
import { execApp } from "@lando/core/cli/operations";
import { ProviderUnavailableError } from "@lando/core/errors";
import {
  AbsolutePath,
  AppId,
  type CurrentExecutableAppPlan,
  type LandofileShape,
  type ProviderCapabilities,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/core/schema";
import {
  AppPlanner,
  LandofileService,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
} from "@lando/core/services";
import { AGENT_CONTEXT_ENV_ALLOWLIST as AGENT_KEYS } from "@lando/engine/config/agent-env";
import { validateToolInput } from "@lando/mcp/registry";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { withOptionalStderrOutput } from "@lando/renderer/output";
import * as RendererRuntime from "@lando/renderer/runtime";
import {
  TestRuntimeProvider,
  makeExecutableAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { DateTime, Effect, Layer, Stream, Struct } from "effect";
import { compiledCommandInputFromArgv } from "../../src/cli/command-input";
import { execSpec } from "../../src/cli/command-specs/app-exec";
import type { LandoCommandSpec } from "../../src/cli/spec/command-spec";
import { environmentResolverLayer, literalLandofile } from "../_support/value-contracts.ts";
import { agentEnvConfigServiceLayer, emptyConfigServiceLayer } from "./agent-env-test-config.ts";

const providerId = ProviderId.make("lando");

const capabilities: ProviderCapabilities = {
  ...Struct.omit(TestRuntimeProvider.capabilities, [
    "composeKnobs",
    "composeServiceFields",
    "authoredNetworks",
    "composeProjectFields",
  ]),
  volumeSnapshot: "none",
  serviceFileCopy: "none",
  artifactExport: false,
  artifactImport: false,
  ephemeralMounts: false,
  architectureEmulation: false,
  composeSpec: "portable",
};

const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-05-18T00:00:00Z"),
  source: "exec.scenario.test",
  runtime: 4 as const,
};

const makeService = (name: string, environment: Readonly<Record<string, string>> = {}): ServicePlan =>
  makeServicePlanFixture({
    name: ServiceName.make(name),
    type: "node",
    provider: providerId,
    artifact: { kind: "ref", ref: "node:22-alpine" },
    environment,
  });

const makePlan = (services: ReadonlyArray<ServicePlan>, primaryName?: string): CurrentExecutableAppPlan =>
  makeExecutableAppPlanFixture({
    id: AppId.make("scenario"),
    name: "scenario",
    slug: "scenario",
    root: AbsolutePath.make("/tmp/scenario"),
    provider: providerId,
    primaryService: primaryName === undefined ? undefined : ServiceName.make(primaryName),
    services: Object.fromEntries(services.map((service) => [String(service.name), service])),
    metadata,
  });

interface ExecRecord {
  readonly service: string;
  readonly command: ReadonlyArray<string>;
  readonly user?: string;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly tty?: boolean;
  readonly stdin?: "inherit" | "ignore";
  readonly stdinStream?: AsyncIterable<Uint8Array>;
  readonly terminalSize?: { readonly columns: number; readonly rows: number };
}

const makeProvider = (
  responses: ReadonlyArray<{ exitCode: number; stdout?: string; stderr?: string }>,
): { provider: RuntimeProviderShape; calls: ReadonlyArray<ExecRecord> } => {
  const calls: ExecRecord[] = [];
  let i = 0;
  const provider: RuntimeProviderShape = {
    id: providerId,
    displayName: "Fake",
    version: "0.0.0",
    platform: "linux",
    capabilities,
    isAvailable: Effect.succeed(true),
    setup: () => Effect.void,
    getStatus: Effect.succeed({ state: "running" as const }),
    getVersions: Effect.succeed({ provider: "0.0.0" }),
    buildArtifact: () =>
      Effect.fail(
        new ProviderUnavailableError({
          providerId,
          operation: "buildArtifact",
          message: "n/a",
          remediation:
            "Install or start the selected runtime provider and confirm it can perform `buildArtifact`.",
        }),
      ),
    pullArtifact: () =>
      Effect.fail(
        new ProviderUnavailableError({
          providerId,
          operation: "pullArtifact",
          message: "n/a",
          remediation:
            "Install or start the selected runtime provider and confirm it can perform `pullArtifact`.",
        }),
      ),
    findArtifact: () => Effect.succeed(undefined),
    removeArtifact: () => Effect.succeed({ kind: "absent" as const }),
    listArtifacts: () => Effect.succeed([]),
    apply: () => Effect.succeed({ changed: false }),
    restart: () => Effect.void,
    waitForExit: () => Effect.succeed({ exitCode: 0 }),
    bringDown: () =>
      Effect.succeed({ kind: "removed" as const, containers: [], volumesRemoved: { data: 0, cache: 0 } }),
    bringDownObserved: (observed) => Effect.succeed({ service: observed.service, action: "absent" as const }),
    readContainerSecrets: () => Effect.succeed([]),
    exec: (target, spec) => {
      const record = {
        service: String(target.service),
        command: spec.command,
        ...(target.user === undefined ? {} : { user: target.user }),
        ...(spec.cwd === undefined ? {} : { cwd: spec.cwd }),
        ...(spec.env === undefined ? {} : { env: spec.env }),
        ...(spec.tty === undefined ? {} : { tty: spec.tty }),
        ...(spec.stdin === undefined ? {} : { stdin: spec.stdin }),
        ...(spec.stdinStream === undefined ? {} : { stdinStream: spec.stdinStream }),
        ...(spec.terminalSize === undefined ? {} : { terminalSize: spec.terminalSize }),
      };
      calls.push(record);
      const response = responses[i] ?? { exitCode: 0 };
      i += 1;
      return Effect.succeed({
        exitCode: response.exitCode,
        stdout: response.stdout ?? "",
        stderr: response.stderr ?? "",
      });
    },
    execStream: (target, spec) => {
      const record = {
        service: String(target.service),
        command: spec.command,
        ...(target.user === undefined ? {} : { user: target.user }),
        ...(spec.cwd === undefined ? {} : { cwd: spec.cwd }),
        ...(spec.env === undefined ? {} : { env: spec.env }),
        ...(spec.tty === undefined ? {} : { tty: spec.tty }),
        ...(spec.stdin === undefined ? {} : { stdin: spec.stdin }),
        ...(spec.stdinStream === undefined ? {} : { stdinStream: spec.stdinStream }),
        ...(spec.terminalSize === undefined ? {} : { terminalSize: spec.terminalSize }),
      };
      calls.push(record);
      const response = responses[i] ?? { exitCode: 0 };
      i += 1;
      const chunks = [];
      if ((response.stdout ?? "") !== "") {
        chunks.push({ kind: "stdout" as const, chunk: new TextEncoder().encode(response.stdout) });
      }
      if ((response.stderr ?? "") !== "") {
        chunks.push({ kind: "stderr" as const, chunk: new TextEncoder().encode(response.stderr) });
      }
      chunks.push({ exitCode: response.exitCode });
      return Stream.fromIterable(chunks);
    },
    run: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }),
    runStream: () => Stream.empty,
    logs: () => Stream.empty,
    inspect: () =>
      Effect.fail(
        new ProviderUnavailableError({
          providerId,
          operation: "inspect",
          message: "n/a",
          remediation: "Install or start the selected runtime provider and confirm it can perform `inspect`.",
        }),
      ),
    list: () => Effect.succeed([]),
    snapshotVolume: () => Effect.die("not used"),
    removeVolumeSnapshot: () => Effect.die("not used"),
    restoreVolume: () => Effect.die("not used"),
    locateVolume: () => Effect.die("not used"),
    volumeHolders: () => Effect.die("not used"),
    listVolumes: () => Effect.succeed([]),
    removeVolume: () => Effect.succeed({ outcome: "removed" as const }),
    copyToService: () => Effect.die("not used"),
    copyFromService: () => Stream.empty,
    exportVolume: () => Stream.empty,
    importVolume: () => Effect.void,
    exportArtifact: () => Stream.empty,
    importArtifact: () => Effect.die("not used"),
  };
  return { provider, calls };
};

const makeLayer = (options: {
  readonly landofile: LandofileShape;
  readonly plan: CurrentExecutableAppPlan;
  readonly provider: RuntimeProviderShape;
  readonly onDiscover?: () => void;
}) =>
  Layer.mergeAll(
    environmentResolverLayer(),
    Layer.succeed(
      LandofileService,
      LandofileService.of({
        discover: Effect.sync(() => {
          options.onDiscover?.();
          return literalLandofile(options.landofile, options.plan.root);
        }),
      }),
    ).pipe(Layer.provide(emptyConfigServiceLayer)),
    Layer.succeed(AppPlanner, AppPlanner.of({ plan: () => Effect.succeed(options.plan) })).pipe(
      Layer.provide(emptyConfigServiceLayer),
    ),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        list: Effect.succeed([providerId]),
        select: () => Effect.succeed(options.provider),
      }),
    ),
    emptyConfigServiceLayer,
  );

describe("execApp — provider-exec scenarios (US-022)", () => {
  test.each([
    { argv: ["-s", "database", "--", "psql"], service: "database", command: ["psql"] },
    { argv: ["--service", "database", "--", "psql"], service: "database", command: ["psql"] },
    { argv: ["database", "--", "psql"], service: "database", command: ["psql"] },
    { argv: ["database", "psql"], service: "database", command: ["psql"] },
    { argv: ["-s", "database", "web", "--", "psql"], service: "database", command: ["web", "--", "psql"] },
    { argv: ["database", "--user", "root", "--", "psql"], service: "database", command: ["psql"] },
    { argv: ["web", "--", "-tool"], service: "web", command: ["-tool"] },
    { argv: ["-s", "web", "--", "-tool"], service: "web", command: ["-tool"] },
    { argv: ["ls", "-la"], service: "web", command: ["ls", "-la"] },
    // A `--` before the first word makes that word the program, even when a service has its name.
    { argv: ["--", "database", "--version"], service: "web", command: ["database", "--version"] },
  ])("#2171 routes CLI exec argv $argv literally to $service", async ({ argv, service, command }) => {
    const plan = makePlan([makeService("web"), makeService("database")], "web");
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);
    const input = compiledCommandInputFromArgv("app:exec", argv);

    const result = await Effect.runPromise(
      execSpec
        .run({ ...input, interaction: "non-interactive" })
        .pipe(Effect.provide(makeLayer({ landofile: { name: "scenario" }, plan, provider }))),
    );

    expect(result.exitCode).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.service).toBe(service);
    expect(calls[0]?.command).toEqual(command);
  });

  test.each([[["web", "-c", "echo hi"]], [["web", "--user", "root", "whoami"]]])(
    "#2171 rejects %j: a dash command right after a positional service",
    async (argv) => {
      const plan = makePlan([makeService("web")], "web");
      const { provider, calls } = makeProvider([]);
      const input = compiledCommandInputFromArgv("app:exec", argv);

      const error = await Effect.runPromise(
        execSpec
          .run({ ...input, interaction: "non-interactive" })
          .pipe(Effect.provide(makeLayer({ landofile: { name: "scenario" }, plan, provider })), Effect.flip),
      );

      expect(error._tag).toBe("ToolingExecError");
      expect(calls).toHaveLength(0);
    },
  );

  test.each([
    // `--no-interactive` before the command is Lando's; after `--` it belongs to the command.
    { argv: ["--no-interactive", "--", "echo", "hi"], command: ["echo", "hi"] },
    { argv: ["-s", "web", "--no-interactive", "--", "echo", "hi"], command: ["echo", "hi"] },
    { argv: ["web", "--", "my-tool", "--no-interactive"], command: ["my-tool", "--no-interactive"] },
    { argv: ["--", "my-tool", "--no-interactive"], command: ["my-tool", "--no-interactive"] },
  ])("#2171 hands --no-interactive to Lando or the command by position (%j)", async ({ argv, command }) => {
    const plan = makePlan([makeService("web")], "web");
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);
    const input = compiledCommandInputFromArgv("app:exec", argv);

    await Effect.runPromise(
      execSpec
        .run({ ...input, interaction: "non-interactive" })
        .pipe(Effect.provide(makeLayer({ landofile: { name: "scenario" }, plan, provider }))),
    );

    expect(calls[0]?.command).toEqual(command);
  });

  test("refuses -i together with --no-interactive before anything runs", () => {
    // Given an invocation that both attaches and detaches the keyboard.
    const input = compiledCommandInputFromArgv("app:exec", ["-i", "--no-interactive", "--", "cat"]);

    // When the dispatch boundary validates it.
    const error = execSpec.validateInput?.(input);

    // Then it is a usage error naming both spellings.
    expect(error).toMatchObject({
      _tag: "CommandInputValidationError",
      target: "app:exec",
      field: "interactive",
      reason: "conflict",
    });
    expect(error?.message).toContain("--interactive");
    expect(error?.message).toContain("--no-interactive");
  });

  test.each([
    [["-i", "--", "cat"]],
    [["--no-interactive", "--", "cat"]],
    [["--", "cat"]],
    [["--", "cat", "-i"]],
  ])("accepts the coherent keyboard invocation %j", (argv) => {
    expect(execSpec.validateInput?.(compiledCommandInputFromArgv("app:exec", argv))).toBeUndefined();
  });

  test("#2171 preserves dash command argv for library calls without CLI provenance", async () => {
    const plan = makePlan([makeService("web")], "web");
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);

    const result = await Effect.runPromise(
      execApp({ command: ["web", "-tool", "--literal"] }).pipe(
        Effect.provide(makeLayer({ landofile: { name: "scenario" }, plan, provider })),
      ),
    );

    expect(result.exitCode).toBe(0);
    expect(calls[0]?.command).toEqual(["-tool", "--literal"]);
  });

  test("executes the named MCP argument vector without shell reparsing", async () => {
    // Given: a real command spec and a provider recording exact argument boundaries.
    const plan = makePlan([makeService("appserver")], "appserver");
    const { provider, calls } = makeProvider([{ exitCode: 0, stdout: "proof" }]);
    const command = ["appserver", "--", "printf", "%s", "one argument", "--flag", ""];
    const registrySpec: LandoCommandSpec = execSpec;
    const validated = validateToolInput(registrySpec, { args: { command } });
    // When: the canonical spec runs the decoded MCP input, without CLI argv.
    const result = await Effect.runPromise(
      execSpec
        .run({
          argv: [],
          flags: validated.flags,
          args: validated.args,
          interaction: "non-interactive",
        })
        .pipe(Effect.provide(makeLayer({ landofile: { name: "scenario" }, plan, provider }))),
    );
    // Then: the service selector is peeled while every command argument remains intact.
    expect(calls[0]?.command).toEqual(["printf", "%s", "one argument", "--flag", ""]);
    expect(result.stdout).toBe("proof");
  });

  test("returns verbatim exit code, stdout, and stderr from RuntimeProvider.exec", async () => {
    const plan = makePlan([makeService("appserver")], "appserver");
    const { provider, calls } = makeProvider([{ exitCode: 5, stdout: "ok-1\nok-2\n", stderr: "warn\n" }]);
    const landofile: LandofileShape = { name: "scenario" };

    const result = await Effect.runPromise(
      execApp({ service: "appserver", command: ["ls", "/srv"] }).pipe(
        Effect.provide(makeLayer({ landofile, plan, provider })),
      ),
    );

    expect(result.app).toBe("scenario");
    expect(result.service).toBe("appserver");
    expect(result.command).toEqual(["ls", "/srv"]);
    expect(result.exitCode).toBe(5);
    expect(result.stdout).toBe("ok-1\nok-2\n");
    expect(result.stderr).toBe("warn\n");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.service).toBe("appserver");
    expect(calls[0]?.command).toEqual(["ls", "/srv"]);
  });

  test("resolves to the primary service when --service is omitted", async () => {
    const plan = makePlan([makeService("web"), makeService("database")], "web");
    const { provider, calls } = makeProvider([{ exitCode: 0, stdout: "" }]);

    await Effect.runPromise(
      execApp({ command: ["whoami"] }).pipe(
        Effect.provide(makeLayer({ landofile: { name: "scenario" }, plan, provider })),
      ),
    );

    expect(calls[0]?.service).toBe("web");
    expect(calls[0]?.command).toEqual(["whoami"]);
  });

  test("fails with ToolingExecError when the requested service is unknown", async () => {
    const plan = makePlan([makeService("web"), makeService("database")], "web");
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);

    const exit = await Effect.runPromiseExit(
      execApp({ service: "missing", command: ["ls"] }).pipe(
        Effect.provide(makeLayer({ landofile: { name: "scenario" }, plan, provider })),
      ),
    );

    expect(exit._tag).toBe("Failure");
    expect(calls).toHaveLength(0);
    if (exit._tag !== "Failure") return;
    const flat = JSON.stringify(exit.cause);
    expect(flat).toContain("ToolingExecError");
    expect(flat).toContain("missing");
    expect(flat).toContain("web");
    expect(flat).toContain("Example: lando exec database -- <command>");
  });

  test("fails when no service is given and the app has no primary", async () => {
    const plan = makePlan([makeService("web"), makeService("database")]);
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);

    const exit = await Effect.runPromiseExit(
      execApp({ command: ["ls"] }).pipe(
        Effect.provide(makeLayer({ landofile: { name: "scenario" }, plan, provider })),
      ),
    );

    expect(exit._tag).toBe("Failure");
    expect(calls).toHaveLength(0);
    if (exit._tag !== "Failure") return;
    expect(JSON.stringify(exit.cause)).toContain("exec needs a service");
    expect(JSON.stringify(exit.cause)).toContain("Example: lando exec database -- <command>");
  });

  test("fails with ToolingExecError on empty command", async () => {
    const plan = makePlan([makeService("web")], "web");
    const { provider, calls } = makeProvider([]);

    const exit = await Effect.runPromiseExit(
      execApp({ command: [] }).pipe(
        Effect.provide(makeLayer({ landofile: { name: "scenario" }, plan, provider })),
      ),
    );

    expect(exit._tag).toBe("Failure");
    expect(calls).toHaveLength(0);
    if (exit._tag !== "Failure") return;
    expect(JSON.stringify(exit.cause)).toContain("exec requires a command to run");
    expect(JSON.stringify(exit.cause)).toContain("Example: lando exec web -- <command>");
  });

  test("peels a leading service name from command when --service is omitted", async () => {
    const plan = makePlan([makeService("appserver"), makeService("database")], "appserver");
    const { provider, calls } = makeProvider([{ exitCode: 0, stdout: "ok\n" }]);

    const result = await Effect.runPromise(
      execApp({ command: ["appserver", "ls", "/srv"] }).pipe(
        Effect.provide(makeLayer({ landofile: { name: "scenario" }, plan, provider })),
      ),
    );

    expect(result.service).toBe("appserver");
    expect(result.command).toEqual(["ls", "/srv"]);
    expect(calls[0]?.service).toBe("appserver");
    expect(calls[0]?.command).toEqual(["ls", "/srv"]);
  });

  test("peels a leading service name and drops a leftover argv terminator", async () => {
    const plan = makePlan([makeService("appserver"), makeService("database")], "appserver");
    const { provider, calls } = makeProvider([{ exitCode: 0, stdout: "ok\n" }]);

    const result = await Effect.runPromise(
      execApp({ command: ["appserver", "--", "ls", "/srv"] }).pipe(
        Effect.provide(makeLayer({ landofile: { name: "scenario" }, plan, provider })),
      ),
    );

    expect(result.service).toBe("appserver");
    expect(result.command).toEqual(["ls", "/srv"]);
    expect(calls[0]?.service).toBe("appserver");
    expect(calls[0]?.command).toEqual(["ls", "/srv"]);
  });

  test("does not peel a single positional that matches a service name", async () => {
    const plan = makePlan([makeService("ls")], "ls");
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);

    await Effect.runPromise(
      execApp({ command: ["ls"] }).pipe(
        Effect.provide(makeLayer({ landofile: { name: "scenario" }, plan, provider })),
      ),
    );

    expect(calls[0]?.service).toBe("ls");
    expect(calls[0]?.command).toEqual(["ls"]);
  });

  test("keeps nested text execution detached from host stdin and TTY", async () => {
    const plan = makePlan([makeService("appserver")], "appserver");
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);
    const input = {
      argv: ["true"],
      parsedArgv: ["true"],
      flags: { format: "text" },
      args: {},
    };

    await Effect.runPromise(
      execSpec
        .run(input)
        .pipe(Effect.provide(makeLayer({ landofile: { name: "scenario" }, plan, provider }))),
    );

    expect(calls[0]?.stdin).toBeUndefined();
    expect(calls[0]?.stdinStream).toBeUndefined();
    expect(calls[0]?.tty).toBeUndefined();
  });

  test("direct CLI text execution attaches redirected host stdin", async () => {
    const plan = makePlan([makeService("appserver")], "appserver");
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);
    const input = {
      argv: ["true"],
      parsedArgv: ["true"],
      flags: { format: "text" },
      args: {},
      hostIo: "cli" as const,
    };

    await Effect.runPromise(
      execSpec
        .run(input)
        .pipe(Effect.provide(makeLayer({ landofile: { name: "scenario" }, plan, provider }))),
    );

    expect(calls[0]?.stdin).toBe("inherit");
    expect(calls[0]?.stdinStream).toBeDefined();
    expect(calls[0]?.tty).toBeUndefined();
  });

  test("honors explicit tty without attaching host stdin", async () => {
    const plan = makePlan([makeService("appserver")], "appserver");
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);

    await Effect.runPromise(
      execApp({ service: "appserver", command: ["htop"], tty: true }).pipe(
        Effect.provide(makeLayer({ landofile: { name: "scenario" }, plan, provider })),
      ),
    );

    expect(calls[0]?.tty).toBe(true);
    expect(calls[0]?.stdin).toBeUndefined();
  });

  test("forwards attached terminal facts without synthesizing TERM", async () => {
    // Given
    const plan = makePlan([makeService("appserver")], "appserver");
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);

    // When
    await Effect.runPromise(
      execApp({
        service: "appserver",
        command: ["htop"],
        tty: true,
        hostTerminal: { term: "dumb", colorterm: "truecolor", columns: 132, rows: 43 },
      }).pipe(Effect.provide(makeLayer({ landofile: { name: "scenario" }, plan, provider }))),
    );

    // Then
    expect(calls[0]?.env).toMatchObject({
      COLUMNS: "132",
      LINES: "43",
      TERM: "dumb",
      COLORTERM: "truecolor",
    });
  });

  test("forced PTY without attachment gets dimensions but no invented terminal identity", async () => {
    // Given
    const plan = makePlan([makeService("appserver")], "appserver");
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);
    const savedColumns = process.env.COLUMNS;
    const savedLines = process.env.LINES;
    process.env.COLUMNS = "117";
    process.env.LINES = "39";

    // When
    try {
      await Effect.runPromise(
        execApp({ service: "appserver", command: ["htop"], tty: true }).pipe(
          Effect.provide(makeLayer({ landofile: { name: "scenario" }, plan, provider })),
        ),
      );
    } finally {
      if (savedColumns === undefined) Reflect.deleteProperty(process.env, "COLUMNS");
      else process.env.COLUMNS = savedColumns;
      if (savedLines === undefined) Reflect.deleteProperty(process.env, "LINES");
      else process.env.LINES = savedLines;
    }

    // Then
    expect(calls[0]?.env).toMatchObject({ COLUMNS: "117", LINES: "39" });
    expect(calls[0]?.env).not.toHaveProperty("TERM");
    expect(calls[0]?.env).not.toHaveProperty("COLORTERM");
  });

  test("attaches a provided stdin stream without requiring interactive TTY mode", async () => {
    const plan = makePlan([makeService("appserver")], "appserver");
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);
    const stdinStream = {
      [Symbol.asyncIterator]: async function* () {},
    };

    await Effect.runPromise(
      execApp({
        service: "appserver",
        command: ["htop"],
        tty: false,
        interactive: false,
        stdinStream,
      }).pipe(Effect.provide(makeLayer({ landofile: { name: "scenario" }, plan, provider }))),
    );

    expect(calls[0]?.tty).toBeUndefined();
    expect(calls[0]?.stdin).toBe("inherit");
    expect(calls[0]?.stdinStream).toBe(stdinStream);
  });

  test("does not allocate a TTY when tty is false", async () => {
    const plan = makePlan([makeService("appserver")], "appserver");
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);

    await Effect.runPromise(
      execApp({ service: "appserver", command: ["ls"], tty: false }).pipe(
        Effect.provide(makeLayer({ landofile: { name: "scenario" }, plan, provider })),
      ),
    );

    expect(calls[0]?.tty).toBeUndefined();
  });

  test("threads --user through to provider.exec", async () => {
    const plan = makePlan([makeService("appserver")], "appserver");
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);

    await Effect.runPromise(
      execApp({ service: "appserver", user: "www-data", command: ["id"] }).pipe(
        Effect.provide(makeLayer({ landofile: { name: "scenario" }, plan, provider })),
      ),
    );

    expect(calls[0]?.user).toBe("www-data");
  });

  test("plain execApp stays renderer-silent while returning captured stderr", async () => {
    const plan = makePlan([makeService("appserver")], "appserver");
    const { provider } = makeProvider([{ exitCode: 1, stdout: "", stderr: "boom\n" }]);

    const io = createBufferedRendererIO();
    const result = await Effect.runPromise(
      execApp({ service: "appserver", command: ["sh", "-c", "exit 1"] }).pipe(
        Effect.provide(
          Layer.merge(
            makeLayer({ landofile: { name: "scenario" }, plan, provider }),
            RendererRuntime.layerPlainService(io),
          ),
        ),
      ),
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("boom\n");
    expect(io.stderr()).toBe("");
  });

  test("the CLI boundary emits captured stderr verbatim", async () => {
    const plan = makePlan([makeService("appserver")], "appserver");
    const { provider } = makeProvider([{ exitCode: 1, stdout: "", stderr: "boom\n" }]);
    const io = createBufferedRendererIO();

    const result = await Effect.runPromise(
      withOptionalStderrOutput(execApp({ service: "appserver", command: ["sh", "-c", "exit 1"] })).pipe(
        Effect.provide(
          Layer.merge(
            makeLayer({ landofile: { name: "scenario" }, plan, provider }),
            RendererRuntime.layerPlainService(io),
          ),
        ),
      ),
    );

    expect(result.stderr).toBe("boom\n");
    expect(io.stderr()).toBe("boom\n");
  });

  test("provider stderr is returned in the typed result for library callers without a renderer", async () => {
    const plan = makePlan([makeService("appserver")], "appserver");
    const { provider } = makeProvider([{ exitCode: 1, stdout: "", stderr: "boom\n" }]);

    const result = await Effect.runPromise(
      execApp({ service: "appserver", command: ["sh", "-c", "exit 1"] }).pipe(
        Effect.provide(makeLayer({ landofile: { name: "scenario" }, plan, provider })),
      ),
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("boom\n");
  });

  test("threads --cwd through to provider.exec spec", async () => {
    const plan = makePlan([makeService("appserver")], "appserver");
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);

    await Effect.runPromise(
      execApp({ service: "appserver", cwd: "/srv/app", command: ["pwd"] }).pipe(
        Effect.provide(makeLayer({ landofile: { name: "scenario" }, plan, provider })),
      ),
    );

    expect(calls[0]?.cwd).toBe("/srv/app");
  });

  test("unknown --service fails with ToolingExecError even when provider selection would also fail", async () => {
    const plan = makePlan([makeService("web")], "web");
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);
    const failingRegistry = Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        list: Effect.succeed([providerId]),
        select: () =>
          Effect.fail(
            new ProviderUnavailableError({
              providerId,
              operation: "select",
              message: "boom",
              remediation:
                "Install or start the selected runtime provider and confirm it can perform `select`.",
            }),
          ),
      }),
    );
    const layer = Layer.mergeAll(
      environmentResolverLayer(),
      Layer.succeed(
        LandofileService,
        LandofileService.of({ discover: Effect.succeed(literalLandofile({ name: "scenario" }, plan.root)) }),
      ).pipe(Layer.provide(emptyConfigServiceLayer)),
      Layer.succeed(AppPlanner, AppPlanner.of({ plan: () => Effect.succeed(plan) })).pipe(
        Layer.provide(emptyConfigServiceLayer),
      ),
      failingRegistry,
    );

    const exit = await Effect.runPromiseExit(
      execApp({ service: "missing", command: ["ls"] }).pipe(
        Effect.provide(emptyConfigServiceLayer),
        Effect.provide(layer),
      ),
    );

    expect(exit._tag).toBe("Failure");
    expect(calls).toHaveLength(0);
    if (exit._tag !== "Failure") return;
    const flat = JSON.stringify(exit.cause);
    expect(flat).toContain("ToolingExecError");
    expect(flat).toContain("missing");
    expect(flat).not.toContain("ProviderUnavailableError");
    void provider;
  });
});

describe("execApp — host agent-context env forwarding", () => {
  const withHostEnv = async <A>(
    env: Record<string, string | undefined>,
    run: () => Promise<A>,
  ): Promise<A> => {
    const saved = new Map<string, string | undefined>();
    for (const key of AGENT_KEYS) saved.set(key, process.env[key]);
    try {
      for (const key of AGENT_KEYS) {
        const value = env[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      return await run();
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  };

  test("forwards present agent markers from the host env into the exec request", async () => {
    const plan = makePlan([makeService("appserver")], "appserver");
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);

    await withHostEnv({ CLAUDECODE: "1", OPENCODE: undefined, CI: "true", AGENT: undefined }, () =>
      Effect.runPromise(
        execApp({ service: "appserver", command: ["env"] }).pipe(
          Effect.provide(makeLayer({ landofile: { name: "scenario" }, plan, provider })),
        ),
      ),
    );

    expect(calls[0]?.env).toEqual({ CLAUDECODE: "1", CI: "true" });
  });

  test("omits the env entirely when no agent markers are present", async () => {
    const plan = makePlan([makeService("appserver")], "appserver");
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);

    await withHostEnv({ CLAUDECODE: undefined, OPENCODE: undefined, CI: undefined, AGENT: undefined }, () =>
      Effect.runPromise(
        execApp({ service: "appserver", command: ["env"] }).pipe(
          Effect.provide(makeLayer({ landofile: { name: "scenario" }, plan, provider })),
        ),
      ),
    );

    expect(calls[0]?.env).toBeUndefined();
  });

  test("explicit exec env wins over a forwarded agent value (precedence)", async () => {
    const plan = makePlan([makeService("appserver")], "appserver");
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);

    await withHostEnv({ CI: "host", CLAUDECODE: "1", OPENCODE: undefined, AGENT: undefined }, () =>
      Effect.runPromise(
        execApp({ service: "appserver", command: ["env"], env: { CI: "explicit" } }).pipe(
          Effect.provide(makeLayer({ landofile: { name: "scenario" }, plan, provider })),
        ),
      ),
    );

    expect(calls[0]?.env).toEqual({ CI: "explicit", CLAUDECODE: "1" });
  });

  test("service env wins over a forwarded agent value (precedence)", async () => {
    const plan = makePlan([makeService("appserver", { CI: "service" })], "appserver");
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);

    await withHostEnv({ CI: "host", CLAUDECODE: "1", OPENCODE: undefined, AGENT: undefined }, () =>
      Effect.runPromise(
        execApp({ service: "appserver", command: ["env"] }).pipe(
          Effect.provide(makeLayer({ landofile: { name: "scenario" }, plan, provider })),
        ),
      ),
    );

    expect(calls[0]?.env).toEqual({ CLAUDECODE: "1" });
  });

  test("global agentEnv.allow forwards an extra name and agentEnv.deny suppresses a built-in", async () => {
    const plan = makePlan([makeService("appserver")], "appserver");
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);
    const fooKey = "FOO_TOKEN";
    const savedFoo = process.env[fooKey];
    process.env[fooKey] = "tok";
    try {
      await withHostEnv({ CLAUDECODE: "1", CI: "true", AGENT: undefined }, () =>
        Effect.runPromise(
          execApp({ service: "appserver", command: ["env"] }).pipe(
            Effect.provide(
              Layer.mergeAll(
                makeLayer({ landofile: { name: "scenario" }, plan, provider }),
                agentEnvConfigServiceLayer({ allow: ["FOO_TOKEN"], deny: ["CI"] }),
              ),
            ),
          ),
        ),
      );
    } finally {
      if (savedFoo === undefined) delete process.env[fooKey];
      else process.env[fooKey] = savedFoo;
    }

    expect(calls[0]?.env).toEqual({ CLAUDECODE: "1", FOO_TOKEN: "tok" });
  });

  test("Landofile agentEnv.enabled:false opts the app out of all forwarding", async () => {
    const plan = makePlan([makeService("appserver")], "appserver");
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);

    await withHostEnv({ CLAUDECODE: "1", CI: "true", AGENT: undefined }, () =>
      Effect.runPromise(
        execApp({ service: "appserver", command: ["env"] }).pipe(
          Effect.provide(
            makeLayer({ landofile: { name: "scenario", agentEnv: { enabled: false } }, plan, provider }),
          ),
        ),
      ),
    );

    expect(calls[0]?.env).toBeUndefined();
  });

  test.each([false, true])(
    "resolved app targets use captured policy enabled=%s without discovery",
    async (enabled) => {
      const plan = makePlan([makeService("appserver")], "appserver");
      const { provider, calls } = makeProvider([{ exitCode: 0 }]);
      let discoveries = 0;

      await withHostEnv({ CLAUDECODE: "1", CI: "true", AGENT: undefined }, () =>
        Effect.runPromise(
          execApp(
            { service: "appserver", command: ["env"] },
            {
              plan,
              root: AbsolutePath.make(process.cwd()),
              app: { kind: "user", id: plan.id, root: plan.root },
              landofile: literalLandofile(
                { name: "scenario", ...(enabled ? {} : { agentEnv: { enabled: false } }) },
                plan.root,
              ),
            },
          ).pipe(
            Effect.provide(
              makeLayer({
                landofile: { name: "scenario", agentEnv: { enabled: !enabled } },
                plan,
                provider,
                onDiscover: () => {
                  discoveries++;
                },
              }),
            ),
          ),
        ),
      );

      expect(calls[0]?.env).toEqual(enabled ? { CLAUDECODE: "1", CI: "true" } : undefined);
      expect(discoveries).toBe(0);
    },
  );

  test("LANDO_AGENT_ENV=0 disables forwarding for a single invocation", async () => {
    const plan = makePlan([makeService("appserver")], "appserver");
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);
    const offKey = "LANDO_AGENT_ENV";
    const saved = process.env[offKey];
    process.env[offKey] = "0";
    try {
      await withHostEnv({ CLAUDECODE: "1", CI: "true", AGENT: undefined }, () =>
        Effect.runPromise(
          execApp({ service: "appserver", command: ["env"] }).pipe(
            Effect.provide(makeLayer({ landofile: { name: "scenario" }, plan, provider })),
          ),
        ),
      );
    } finally {
      if (saved === undefined) delete process.env[offKey];
      else process.env[offKey] = saved;
    }

    expect(calls[0]?.env).toBeUndefined();
  });

  test("global agentEnv.enabled:false disables forwarding", async () => {
    const plan = makePlan([makeService("appserver")], "appserver");
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);

    await withHostEnv({ CLAUDECODE: "1", CI: "true", AGENT: undefined }, () =>
      Effect.runPromise(
        execApp({ service: "appserver", command: ["env"] }).pipe(
          Effect.provide(
            Layer.mergeAll(
              makeLayer({ landofile: { name: "scenario" }, plan, provider }),
              agentEnvConfigServiceLayer({ enabled: false }),
            ),
          ),
        ),
      ),
    );

    expect(calls[0]?.env).toBeUndefined();
  });
});

describe("execApp — interactive TTY terminal-capability env", () => {
  const CAPABILITY_KEYS = [
    "TERM",
    "COLORTERM",
    "TERM_PROGRAM",
    "TERM_PROGRAM_VERSION",
    "VTE_VERSION",
    "WT_SESSION",
    "KONSOLE_VERSION",
    "COLUMNS",
    "LINES",
  ] as const;

  const HOST_KEYS = [...AGENT_KEYS, ...CAPABILITY_KEYS, "HOST_SECRET", "HOST_FOO"] as const;

  const withHostEnv = async <A>(
    env: Record<string, string | undefined>,
    run: () => Promise<A>,
  ): Promise<A> => {
    const saved = new Map<string, string | undefined>();
    for (const key of HOST_KEYS) saved.set(key, process.env[key]);
    try {
      for (const key of HOST_KEYS) {
        const value = env[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      return await run();
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  };

  const capabilityHost = {
    CLAUDECODE: undefined,
    CLAUDE_CODE: undefined,
    CURSOR_AGENT: undefined,
    OPENCODE: undefined,
    COPILOT_CLI: undefined,
    GEMINI_CLI: undefined,
    AGENT: undefined,
    CI: undefined,
    TERM: "xterm-ghostty",
    COLORTERM: "truecolor",
    TERM_PROGRAM: "ghostty",
    TERM_PROGRAM_VERSION: "1.2.0",
    VTE_VERSION: undefined,
    WT_SESSION: undefined,
    KONSOLE_VERSION: undefined,
    COLUMNS: "117",
    LINES: "39",
    HOST_SECRET: "shh",
    HOST_FOO: "nope",
  } as const;

  test("TTY without attached facts forwards dimensions only, not host TERM fingerprints", async () => {
    const plan = makePlan([makeService("appserver")], "appserver");
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);

    await withHostEnv({ ...capabilityHost }, () =>
      Effect.runPromise(
        execApp({ service: "appserver", command: ["htop"], tty: true }).pipe(
          Effect.provide(makeLayer({ landofile: { name: "scenario" }, plan, provider })),
        ),
      ),
    );

    expect(calls[0]?.env).toEqual({ COLUMNS: "117", LINES: "39" });
    expect(Object.hasOwn(calls[0]?.env ?? {}, "TERM")).toBe(false);
    expect(Object.hasOwn(calls[0]?.env ?? {}, "COLORTERM")).toBe(false);
    expect(Object.hasOwn(calls[0]?.env ?? {}, "TERM_PROGRAM")).toBe(false);
    expect(Object.hasOwn(calls[0]?.env ?? {}, "HOST_SECRET")).toBe(false);
  });

  test("TTY with attached facts forwards TERM and COLORTERM, not program fingerprints", async () => {
    const plan = makePlan([makeService("appserver")], "appserver");
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);

    await withHostEnv({ ...capabilityHost }, () =>
      Effect.runPromise(
        execApp({
          service: "appserver",
          command: ["htop"],
          tty: true,
          hostTerminal: { term: "xterm-ghostty", colorterm: "truecolor", columns: 132, rows: 43 },
        }).pipe(Effect.provide(makeLayer({ landofile: { name: "scenario" }, plan, provider }))),
      ),
    );

    expect(calls[0]?.env).toEqual({
      COLUMNS: "132",
      LINES: "43",
      TERM: "xterm-ghostty",
      COLORTERM: "truecolor",
    });
    expect(Object.hasOwn(calls[0]?.env ?? {}, "TERM_PROGRAM")).toBe(false);
    expect(Object.hasOwn(calls[0]?.env ?? {}, "HOST_SECRET")).toBe(false);
  });

  test("TTY with attached facts sizes the PTY from the host terminal", async () => {
    const plan = makePlan([makeService("appserver")], "appserver");
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);

    await withHostEnv({ ...capabilityHost }, () =>
      Effect.runPromise(
        execApp({
          service: "appserver",
          command: ["stty", "size"],
          tty: true,
          hostTerminal: { term: "xterm-ghostty", columns: 160, rows: 40 },
        }).pipe(Effect.provide(makeLayer({ landofile: { name: "scenario" }, plan, provider }))),
      ),
    );

    expect(calls[0]?.terminalSize).toEqual({ columns: 160, rows: 40 });
  });

  test("TTY off leaves capability vars absent even when set on the host", async () => {
    const plan = makePlan([makeService("appserver")], "appserver");
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);

    await withHostEnv({ ...capabilityHost }, () =>
      Effect.runPromise(
        execApp({ service: "appserver", command: ["env"], tty: false }).pipe(
          Effect.provide(makeLayer({ landofile: { name: "scenario" }, plan, provider })),
        ),
      ),
    );

    expect(calls[0]?.env).toBeUndefined();
  });

  test("TTY off keeps agent-env clean of capability fingerprints", async () => {
    const plan = makePlan([makeService("appserver")], "appserver");
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);

    await withHostEnv({ ...capabilityHost, CLAUDECODE: "1" }, () =>
      Effect.runPromise(
        execApp({ service: "appserver", command: ["env"] }).pipe(
          Effect.provide(makeLayer({ landofile: { name: "scenario" }, plan, provider })),
        ),
      ),
    );

    expect(calls[0]?.env).toEqual({ CLAUDECODE: "1" });
  });

  test("explicit empty/override wins over attached terminal facts", async () => {
    const plan = makePlan([makeService("appserver")], "appserver");
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);

    await withHostEnv({ ...capabilityHost }, () =>
      Effect.runPromise(
        execApp({
          service: "appserver",
          command: ["htop"],
          tty: true,
          hostTerminal: { term: "xterm-ghostty", colorterm: "truecolor", columns: 132, rows: 43 },
          env: { TERM: "xterm-explicit", COLORTERM: "" },
        }).pipe(Effect.provide(makeLayer({ landofile: { name: "scenario" }, plan, provider }))),
      ),
    );

    expect(calls[0]?.env).toEqual({
      COLUMNS: "132",
      LINES: "43",
      TERM: "xterm-explicit",
      COLORTERM: "",
    });
    expect(Object.hasOwn(calls[0]?.env ?? {}, "TERM_PROGRAM")).toBe(false);
  });

  test("does not forward random HOST_* or other junk", async () => {
    const plan = makePlan([makeService("appserver")], "appserver");
    const { provider, calls } = makeProvider([{ exitCode: 0 }]);

    await withHostEnv({ ...capabilityHost, HOST_SECRET: "shh", HOST_FOO: "nope" }, () =>
      Effect.runPromise(
        execApp({
          service: "appserver",
          command: ["htop"],
          tty: true,
          hostTerminal: { term: "xterm-ghostty", columns: 117, rows: 39 },
        }).pipe(Effect.provide(makeLayer({ landofile: { name: "scenario" }, plan, provider }))),
      ),
    );

    const env = calls[0]?.env ?? {};
    expect(Object.keys(env).filter((name) => name.startsWith("HOST_"))).toEqual([]);
    expect(Object.hasOwn(env, "FORCE_HYPERLINK")).toBe(false);
    expect(Object.hasOwn(env, "TERM_PROGRAM")).toBe(false);
    expect(env.TERM).toBe("xterm-ghostty");
  });
});
