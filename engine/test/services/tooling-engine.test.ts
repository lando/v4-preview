import { describe, expect, test } from "bun:test";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  PortablePath,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { createPayloadRedactor } from "@lando/sdk/secrets";
import {
  type CommandSpec,
  type ExecChunk,
  type ExecResult,
  type ExecTarget,
  type RuntimeProviderShape,
  StreamFrameSink,
  ToolingEngine,
  type ToolingInvocation,
} from "@lando/sdk/services";
import { TestRuntimeProvider, makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Cause, Effect, Exit, Layer, Stream } from "effect";
import { AGENT_CONTEXT_ENV_ALLOWLIST as AGENT_ENV_NAMES } from "../../src/config/agent-env.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
import * as Events from "../../src/services/event-service.ts";
import { HostExecutionDefaults } from "../../src/services/host-execution-context.ts";
import * as ProviderExecToolingEngineSource from "../../src/services/tooling-engine";
import { testEnvironmentResolverLayer } from "../environment-values.ts";

const ProviderExecToolingEngine = {
  layer: ProviderExecToolingEngineSource.layer.pipe(Layer.provide(testEnvironmentResolverLayer)),
};

const providerId = ProviderId.make("lando");

const stubCapabilities = {
  artifactBuild: false,
  artifactPull: false,
  buildSecrets: false,
  buildSsh: false,
  multiServiceApply: false,
  serviceExec: true,
  serviceInit: true,
  serviceLogs: false,
  serviceLogSources: false,
  serviceHealth: "none" as const,
  hostReachability: "none" as const,
  sharedCrossAppNetwork: false,
  persistentStorage: false,
  bindMounts: false,
  bindMountPerformance: "none" as const,
  copyMounts: false,
  copyOnWriteAppRoot: false,
  volumeSnapshot: "none" as const,
  serviceFileCopy: "none" as const,
  artifactExport: false,
  artifactImport: false,
  ephemeralMounts: false,
  hostPortPublish: "none" as const,
  routeProvider: false,
  tlsCertificates: "none" as const,
  rootless: true,
  projectUserMapping: "unsupported" as const,
  bindOwnership: "unknown" as const,
  privilegedServices: false,
  architectureEmulation: false,
  composeSpec: "none" as const,
  providerExtensions: [],
};

const baseServicePlan = (name: string, environment: Readonly<Record<string, string>> = {}): ServicePlan =>
  makeServicePlanFixture({ name: ServiceName.make(name), type: "node", provider: providerId, environment });

const makePlan = (services: ReadonlyArray<ServicePlan>, primary = services[0]?.name): AppPlan => {
  const map: Record<string, ServicePlan> = {};
  for (const service of services) map[service.name] = service;
  return makeAppPlanFixture({
    id: AppId.make("tooling-engine-test"),
    name: "tooling-engine-test",
    slug: "tooling-engine-test",
    root: AbsolutePath.make("/tmp/tooling-engine-test"),
    provider: providerId,
    primaryService: primary,
    services: map,
  });
};

interface ExecCall {
  readonly target: ExecTarget;
  readonly command: CommandSpec;
}

interface FakeProvider extends RuntimeProviderShape {
  readonly calls: ReadonlyArray<ExecCall>;
}

const makeFakeProvider = (
  responses: ReadonlyArray<ExecResult> | ((index: number) => ExecResult),
): FakeProvider => {
  const calls: ExecCall[] = [];
  const responseFor = (index: number): ExecResult =>
    typeof responses === "function"
      ? responses(index)
      : (responses[index] ?? { exitCode: 0, stdout: "", stderr: "" });
  const provider: RuntimeProviderShape = {
    ...TestRuntimeProvider,
    id: providerId,
    displayName: "Fake provider",
    version: "0.0.0",
    platform: "linux",
    capabilities: stubCapabilities,
    isAvailable: Effect.succeed(true),
    setup: () => Effect.void,
    getStatus: Effect.succeed({ state: "running" as const }),
    getVersions: Effect.succeed({ provider: "0.0.0" }),
    buildArtifact: () => Effect.die("not used"),
    pullArtifact: () => Effect.die("not used"),
    removeArtifact: () => Effect.succeed({ kind: "absent" as const }),
    listArtifacts: () => Effect.succeed([]),
    apply: () => Effect.succeed({ changed: false }),
    restart: () => Effect.void,
    waitForExit: () => Effect.succeed({ exitCode: 0 }),
    exec: (target, command) => {
      const index = calls.length;
      calls.push({ target, command });
      return Effect.succeed(responseFor(index));
    },
    execStream: (target, command) => {
      const index = calls.length;
      calls.push({ target, command });
      const result = responseFor(index);
      const chunks: ExecChunk[] = [];
      if (result.stdout.length > 0) {
        chunks.push({ kind: "stdout", chunk: new TextEncoder().encode(result.stdout) });
      }
      if (result.stderr.length > 0) {
        chunks.push({ kind: "stderr", chunk: new TextEncoder().encode(result.stderr) });
      }
      chunks.push({ exitCode: result.exitCode });
      return Stream.fromIterable(chunks);
    },
    run: () => Effect.die("not used"),
    runStream: () => Stream.empty,
    logs: () => Stream.empty,
    inspect: () => Effect.die("not used"),
    list: () => Effect.succeed([]),
    snapshotVolume: () => Effect.die("not used"),
    removeVolumeSnapshot: () => Effect.die("not used"),
    restoreVolume: () => Effect.die("not used"),
    listVolumes: () => Effect.succeed([]),
    removeVolume: () => Effect.succeed({ outcome: "removed" as const }),
    copyToService: () => Effect.die("not used"),
    copyFromService: () => Stream.empty,
    exportArtifact: () => Stream.empty,
    importArtifact: () => Effect.die("not used"),
  };
  Object.defineProperty(provider, "calls", { get: () => calls });
  return provider as FakeProvider;
};

const runEngine = (invocation: ToolingInvocation, plan: AppPlan, provider: RuntimeProviderShape) =>
  Effect.flatMap(ToolingEngine, (engine) => engine.run(invocation, plan, provider)).pipe(
    Effect.provide(ProviderExecToolingEngine.layer),
  );

const withHostEnv = async <A>(env: Record<string, string | undefined>, run: () => Promise<A>): Promise<A> => {
  const saved = new Map<string, string | undefined>();
  for (const key of AGENT_ENV_NAMES) saved.set(key, process.env[key]);
  try {
    for (const key of AGENT_ENV_NAMES) {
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

describe("ProviderExecToolingEngine.layer", () => {
  test("Layer registers engine id 'providerExec'", async () => {
    const engine = await Effect.runPromise(
      ToolingEngine.pipe(Effect.provide(ProviderExecToolingEngine.layer)),
    );
    expect(engine.id).toBe("providerExec");
  });

  test("delegates to RuntimeProvider.exec with the declared service target", async () => {
    const plan = makePlan([baseServicePlan("web"), baseServicePlan("worker")]);
    const provider = makeFakeProvider([{ exitCode: 0, stdout: "ok", stderr: "" }]);
    const invocation: ToolingInvocation = {
      tool: "composer",
      service: "worker",
      commands: [["composer", "install"]],
    };

    const result = await Effect.runPromise(runEngine(invocation, plan, provider));

    expect(provider.calls.length).toBe(1);
    expect(provider.calls[0]?.target.service).toBe(ServiceName.make("worker"));
    expect(provider.calls[0]?.target.app).toBe(plan.id);
    expect(provider.calls[0]?.target.plan).toBe(plan);
    expect(provider.calls[0]?.command.command).toEqual(["composer", "install"]);
    expect(result.tool).toBe("composer");
    expect(result.service).toBe(ServiceName.make("worker"));
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("ok");
  });

  test("defaults provider exec cwd to the service app mount target", async () => {
    // Given: a Drupal-like service serves from a webroot below its mounted app root.
    const service = makeServicePlanFixture({
      ...baseServicePlan("appserver"),
      workingDirectory: PortablePath.make("/app/web"),
      mounts: [
        {
          type: "bind",
          role: "app",
          source: AbsolutePath.make("/workspace/drupal"),
          target: PortablePath.make("/app"),
          readOnly: false,
          realization: "passthrough",
          excludes: [],
          includes: [],
        },
      ],
    });
    const plan = makePlan([service]);
    const provider = makeFakeProvider([{ exitCode: 0, stdout: "", stderr: "" }]);
    const invocation: ToolingInvocation = {
      tool: "composer",
      service: "appserver",
      commands: [["composer", "create-project", "drupal/recommended-project", "."]],
    };

    // When: provider-exec tooling runs without an explicit cwd override.
    await Effect.runPromise(runEngine(invocation, plan, provider));

    // Then: Composer executes at the mounted project root, not the HTTP document root.
    expect(provider.calls[0]?.command.cwd).toBe("/app");
  });

  test.each([undefined, "/workspace/drupal/web"])(
    "maps the invocation host cwd with override %s to its container path",
    async (cwd) => {
      const service = makeServicePlanFixture({
        ...baseServicePlan("appserver"),
        workingDirectory: PortablePath.make("/app/web"),
        mounts: [
          {
            type: "bind",
            role: "app",
            source: AbsolutePath.make("/workspace/drupal"),
            target: PortablePath.make("/app"),
            readOnly: false,
            realization: "passthrough",
            excludes: [],
            includes: [],
          },
        ],
      });
      const plan = makePlan([service]);
      const provider = makeFakeProvider([{ exitCode: 0, stdout: "", stderr: "" }]);
      const invocation: ToolingInvocation = {
        tool: "drush",
        service: "appserver",
        ...(cwd === undefined ? {} : { cwd }),
        agentEnvAllowlist: AGENT_ENV_NAMES,
        tty: true,
        commands: [["drush", "status"]],
      };

      await Effect.runPromise(
        runEngine(invocation, plan, provider).pipe(
          Effect.provideService(HostExecutionDefaults, {
            cwd: cwd === undefined ? "/workspace/drupal/web" : "/workspace/drupal/other",
            env: { COLUMNS: "123", LINES: "41", CLAUDE_CODE: "invocation-agent" },
            platform: "linux",
          }),
        ),
      );

      expect(provider.calls[0]?.command.cwd).toBe("/app/web");
      expect(provider.calls[0]?.command.env).toMatchObject({
        COLUMNS: "123",
        LINES: "41",
        CLAUDE_CODE: "invocation-agent",
      });
    },
  );

  test("keeps an explicit container dir that is not under a host mount", async () => {
    const service = makeServicePlanFixture({
      ...baseServicePlan("appserver"),
      mounts: [
        {
          type: "bind",
          role: "app",
          source: AbsolutePath.make("/workspace/drupal"),
          target: PortablePath.make("/app"),
          readOnly: false,
          realization: "passthrough",
          excludes: [],
          includes: [],
        },
      ],
    });
    const plan = makePlan([service]);
    const provider = makeFakeProvider([{ exitCode: 0, stdout: "", stderr: "" }]);
    const invocation: ToolingInvocation = {
      tool: "drush",
      service: "appserver",
      cwd: "/app/web",
      commands: [["drush", "status"]],
    };

    await Effect.runPromise(runEngine(invocation, plan, provider));

    expect(provider.calls[0]?.command.cwd).toBe("/app/web");
  });

  test("host cwd outside every mount falls back to the app mount target", async () => {
    // Given: appserver is mounted at /workspace/drupal → /app, and process.cwd()
    // is outside every bind mount (app targeting from outside the app root).
    const service = makeServicePlanFixture({
      ...baseServicePlan("appserver"),
      workingDirectory: PortablePath.make("/app/web"),
      mounts: [
        {
          type: "bind",
          role: "app",
          source: AbsolutePath.make("/workspace/drupal"),
          target: PortablePath.make("/app"),
          readOnly: false,
          realization: "passthrough",
          excludes: [],
          includes: [],
        },
      ],
    });
    const plan = makePlan([service]);
    const provider = makeFakeProvider([{ exitCode: 0, stdout: "", stderr: "" }]);
    const invocation: ToolingInvocation = {
      tool: "drush",
      service: "appserver",
      commands: [["drush", "status"]],
    };

    // When: provider-exec tooling runs with no explicit cwd.
    await Effect.runPromise(runEngine(invocation, plan, provider));

    // Then: execution falls back to the app mount target, not the raw host path.
    expect(provider.calls[0]?.command.cwd).toBe("/app");
  });

  test("unmappable host cwd without an app mount falls back to the working directory", async () => {
    const service = {
      ...baseServicePlan("appserver"),
      workingDirectory: PortablePath.make("/srv/worker"),
    };
    const plan = makePlan([service]);
    const provider = makeFakeProvider([{ exitCode: 0, stdout: "", stderr: "" }]);
    const invocation: ToolingInvocation = {
      tool: "drush",
      service: "appserver",
      commands: [["drush", "status"]],
    };

    await Effect.runPromise(runEngine(invocation, plan, provider));

    expect(provider.calls[0]?.command.cwd).toBe("/srv/worker");
  });

  test("defaults provider exec cwd to the service working directory without an app mount", async () => {
    // Given: a service has no app mount and declares its only meaningful working directory.
    const service = {
      ...baseServicePlan("worker"),
      workingDirectory: PortablePath.make("/srv/worker"),
    };
    const plan = makePlan([service]);
    const provider = makeFakeProvider([{ exitCode: 0, stdout: "", stderr: "" }]);
    const invocation: ToolingInvocation = {
      tool: "worker-task",
      service: "worker",
      commands: [["worker", "run"]],
    };

    // When: provider-exec tooling runs without an explicit cwd override.
    await Effect.runPromise(runEngine(invocation, plan, provider));

    // Then: execution retains the service working directory.
    expect(provider.calls[0]?.command.cwd).toBe("/srv/worker");
  });

  test("runs on the elected service instead of web when no service is declared", async () => {
    const plan = makePlan([baseServicePlan("web"), baseServicePlan("worker")], ServiceName.make("worker"));
    const provider = makeFakeProvider([{ exitCode: 0, stdout: "primary", stderr: "" }]);
    const invocation: ToolingInvocation = {
      tool: "phpunit",
      commands: [["phpunit"]],
    };

    const result = await Effect.runPromise(runEngine(invocation, plan, provider));

    expect(provider.calls[0]?.target.service).toBe(ServiceName.make("worker"));
    expect(result.service).toBe(ServiceName.make("worker"));
  });

  test("returns a tagged ToolingExecError when no service is declared and no primary exists", async () => {
    const plan = { ...makePlan([]), services: { web: baseServicePlan("web") } };
    const provider = makeFakeProvider([]);
    const invocation: ToolingInvocation = {
      tool: "phpunit",
      commands: [["phpunit"]],
    };

    const exit = await Effect.runPromiseExit(runEngine(invocation, plan, provider));

    expect(Exit.isFailure(exit)).toBe(true);
    expect(provider.calls.length).toBe(0);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        expect(failure.value._tag).toBe("ToolingExecError");
        expect(failure.value.message).toContain("no primary service");
      }
    }
  });

  test("returns a tagged ToolingExecError when the declared service does not exist", async () => {
    const plan = makePlan([baseServicePlan("web")]);
    const provider = makeFakeProvider([]);
    const invocation: ToolingInvocation = {
      tool: "composer",
      service: "missing",
      commands: [["composer"]],
    };

    const exit = await Effect.runPromiseExit(runEngine(invocation, plan, provider));

    expect(Exit.isFailure(exit)).toBe(true);
    expect(provider.calls.length).toBe(0);
  });

  test("returns a tagged ToolingExecError when the declared service is an empty string", async () => {
    const plan = makePlan([baseServicePlan("web")]);
    const provider = makeFakeProvider([]);
    const invocation: ToolingInvocation = {
      tool: "composer",
      service: "",
      commands: [["composer"]],
    };

    const exit = await Effect.runPromiseExit(runEngine(invocation, plan, provider));

    expect(Exit.isFailure(exit)).toBe(true);
    expect(provider.calls.length).toBe(0);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        expect(failure.value._tag).toBe("ToolingExecError");
        expect(failure.value.message).toContain("no such service");
      }
    }
  });

  test("runs commands sequentially, accumulates stdout/stderr, and stops at first non-zero exit", async () => {
    const plan = makePlan([baseServicePlan("web")]);
    const provider = makeFakeProvider([
      { exitCode: 0, stdout: "first\n", stderr: "" },
      { exitCode: 2, stdout: "second\n", stderr: "boom\n" },
      { exitCode: 0, stdout: "never\n", stderr: "" },
    ]);
    const invocation: ToolingInvocation = {
      tool: "build",
      commands: [
        ["sh", "-c", "first"],
        ["sh", "-c", "second"],
        ["sh", "-c", "third"],
      ],
    };

    const result = await Effect.runPromise(runEngine(invocation, plan, provider));

    expect(provider.calls.length).toBe(2);
    expect(provider.calls[0]?.command.command).toEqual(["sh", "-c", "first"]);
    expect(provider.calls[1]?.command.command).toEqual(["sh", "-c", "second"]);
    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("first\nsecond\n");
    expect(result.stderr).toBe("boom\n");
  });

  test("passes user/cwd/env overrides through to RuntimeProvider.exec", async () => {
    const plan = makePlan([baseServicePlan("web")]);
    const provider = makeFakeProvider([{ exitCode: 0, stdout: "", stderr: "" }]);
    const invocation: ToolingInvocation = {
      tool: "composer",
      user: "www-data",
      cwd: "/app/sub",
      env: { COMPOSER_CACHE_DIR: "/tmp/composer" },
      commands: [["composer", "install"]],
    };

    await withHostEnv({}, () => Effect.runPromise(runEngine(invocation, plan, provider)));

    expect(provider.calls[0]?.target.user).toBe("www-data");
    expect(provider.calls[0]?.command.cwd).toBe("/app/sub");
    expect(provider.calls[0]?.command.env).toEqual({ COMPOSER_CACHE_DIR: "/tmp/composer" });
  });

  test("returns a tagged ToolingExecError when the invocation has no commands", async () => {
    const plan = makePlan([baseServicePlan("web")]);
    const provider = makeFakeProvider([]);
    const invocation: ToolingInvocation = {
      tool: "nothing",
      commands: [],
    };

    const exit = await Effect.runPromiseExit(runEngine(invocation, plan, provider));

    expect(Exit.isFailure(exit)).toBe(true);
    expect(provider.calls.length).toBe(0);
  });

  test("propagates ProviderError from RuntimeProvider.exec", async () => {
    const plan = makePlan([baseServicePlan("web")]);
    const provider: RuntimeProviderShape = {
      ...makeFakeProvider([]),
      exec: () =>
        Effect.fail(
          new (require("@lando/sdk/errors").ServiceExecError)({
            providerId,
            operation: "exec",
            service: ServiceName.make("web"),
            command: ["composer"],
            message: "exec failed in fake",
          }),
        ),
      execStream: () =>
        Stream.fail(
          new (require("@lando/sdk/errors").ServiceExecError)({
            providerId,
            operation: "exec",
            service: ServiceName.make("web"),
            command: ["composer"],
            message: "exec failed in fake",
          }),
        ),
    };
    const invocation: ToolingInvocation = {
      tool: "composer",
      commands: [["composer"]],
    };

    const exit = await Effect.runPromiseExit(runEngine(invocation, plan, provider));

    expect(Exit.isFailure(exit)).toBe(true);
  });

  test("emits execStream chunks to StreamFrameSink before the command exits", async () => {
    // Given: a provider that only streams, plus a sink that records emit order.
    const order: string[] = [];
    const plan = makePlan([baseServicePlan("web")]);
    const encoder = new TextEncoder();
    const provider: RuntimeProviderShape = {
      ...makeFakeProvider([]),
      exec: () => Effect.die("live tooling must use execStream"),
      execStream: () =>
        Stream.make({ kind: "stdout" as const, chunk: encoder.encode("downloading\n") }).pipe(
          Stream.tap(() => Effect.sync(() => order.push("chunk"))),
          Stream.concat(
            Stream.fromEffect(
              Effect.sync(() => {
                order.push("exit");
                return { exitCode: 0 };
              }),
            ),
          ),
        ),
    };
    const invocation: ToolingInvocation = { tool: "composer", commands: [["composer", "install"]] };
    const sink = {
      emit: (frame: { readonly chunk: string | Uint8Array }) =>
        Effect.sync(() => {
          const chunk = typeof frame.chunk === "string" ? frame.chunk : new TextDecoder().decode(frame.chunk);
          order.push(`sink:${chunk}`);
        }),
    };

    // When: provider-exec tooling runs with a live stream sink.
    const result = await Effect.runPromise(
      runEngine(invocation, plan, provider).pipe(Effect.provideService(StreamFrameSink, sink)),
    );

    // Then: the sink receives the chunk before the command's exit frame; live sink skips collection.
    expect(order).toEqual(["chunk", "sink:downloading\n", "exit"]);
    expect(result.stdout).toBe("");
    expect(result.exitCode).toBe(0);
  });

  test.each([
    { state: "running" as const, outcome: /restarted/u },
    { state: "exited" as const, outcome: /stopped \(exited\)/u },
  ])(
    "publishes one LANDO_EXEC_CONTAINER_ENDED warning when the container $state",
    async ({ state, outcome }) => {
      // Given
      const plan = makePlan([baseServicePlan("worker")]);
      const provider: RuntimeProviderShape = {
        ...makeFakeProvider([]),
        execStream: () => Stream.make({ exitCode: 137, containerEnded: { state } }),
      };
      const warnings = makeCommandWarnings();
      // When
      const result = await Effect.runPromise(
        runEngine({ tool: "worker", service: "worker", commands: [["worker"]] }, plan, provider).pipe(
          Effect.provide(Events.layerRuntime),
          Effect.provideService(CommandWarnings, warnings),
        ),
      );
      // Then
      expect(result.exitCode).toBe(137);
      expect(await Effect.runPromise(warnings.list)).toEqual([
        {
          code: "LANDO_EXEC_CONTAINER_ENDED",
          message: expect.stringMatching(outcome),
          remediation: expect.stringContaining("`lando logs -s worker`"),
          context: { service: "worker", state },
        },
      ]);
    },
  );

  test("does not publish a container-ended warning for a normal SIGKILL exit", async () => {
    // Given
    const plan = makePlan([baseServicePlan("worker")]);
    const provider: RuntimeProviderShape = {
      ...makeFakeProvider([]),
      execStream: () => Stream.make({ exitCode: 137 }),
    };
    const warnings = makeCommandWarnings();
    // When
    const result = await Effect.runPromise(
      runEngine({ tool: "worker", service: "worker", commands: [["worker"]] }, plan, provider).pipe(
        Effect.provide(Events.layerRuntime),
        Effect.provideService(CommandWarnings, warnings),
      ),
    );
    // Then
    expect(result.exitCode).toBe(137);
    expect(await Effect.runPromise(warnings.list)).toEqual([]);
  });

  test("keeps forwarded agent markers visible in split live bytes", async () => {
    // Given
    const prior = process.env.OPENCODE_CLIENT;
    // Agent markers identify the client; they are not secrets (CI forwards values like `true`).
    process.env.OPENCODE_CLIENT = "true";
    const plan = makePlan([baseServicePlan("web")]);
    const base = makeFakeProvider([{ exitCode: 0, stdout: '{"ok":true}', stderr: "" }]);
    const provider: RuntimeProviderShape = {
      ...base,
      execStream: (target, command) =>
        base
          .execStream(target, command)
          .pipe(
            Stream.flatMap(
              (chunk): Stream.Stream<ExecChunk> =>
                "exitCode" in chunk
                  ? Stream.succeed(chunk)
                  : Stream.make(
                      { ...chunk, chunk: chunk.chunk.subarray(0, 3) },
                      { ...chunk, chunk: chunk.chunk.subarray(3) },
                    ),
            ),
          ),
    };
    const service = makeRedactionService();
    const values = await Effect.runPromise(service.payloadValues());
    const payload = createPayloadRedactor(values);
    let stdout = "";
    try {
      // When
      await Effect.runPromise(
        runEngine(
          { tool: "agent", commands: [["print-agent"]], agentEnvAllowlist: ["OPENCODE_CLIENT"] },
          plan,
          provider,
        ).pipe(
          Effect.provideService(RedactionService, service),
          Effect.provideService(StreamFrameSink, {
            emit: (frame) =>
              Effect.sync(() => {
                const bytes =
                  typeof frame.chunk === "string" ? new TextEncoder().encode(frame.chunk) : frame.chunk;
                stdout += new TextDecoder().decode(payload.write(bytes));
              }),
          }),
        ),
      );
      // Then
      stdout += new TextDecoder().decode(payload.flush());
      expect(base.calls[0]?.command.env?.OPENCODE_CLIENT).toBe("true");
      expect(stdout).toBe('{"ok":true}');
      expect([...values().substring, ...values().wholeToken]).not.toContain("true");
    } finally {
      if (prior === undefined) Reflect.deleteProperty(process.env, "OPENCODE_CLIENT");
      else process.env.OPENCODE_CLIENT = prior;
    }
  });

  test("does not allocate a TTY on the exec spec without a stream sink", async () => {
    const plan = makePlan([baseServicePlan("web")]);
    const provider = makeFakeProvider([{ exitCode: 0, stdout: "ok", stderr: "" }]);
    const invocation: ToolingInvocation = { tool: "composer", commands: [["composer", "install"]] };

    await Effect.runPromise(runEngine(invocation, plan, provider));

    expect(provider.calls[0]?.command.tty).not.toBe(true);
  });

  test("does not request an exec TTY resize when a stream sink is present without PTY intent", async () => {
    // Given: live streaming is enabled without a PTY.
    const plan = makePlan([baseServicePlan("web")]);
    const provider = makeFakeProvider([{ exitCode: 0, stdout: "ok", stderr: "" }]);
    const invocation: ToolingInvocation = { tool: "composer", commands: [["composer", "install"]] };
    const sink = { emit: () => Effect.void };

    // When: provider-exec tooling runs with a stream sink.
    await Effect.runPromise(
      runEngine(invocation, plan, provider).pipe(Effect.provideService(StreamFrameSink, sink)),
    );

    // Then: the exec spec never includes terminalSize.
    expect(provider.calls[0]?.command.terminalSize).toBeUndefined();
  });

  test("a stream sink alone never allocates a PTY or strips CI", async () => {
    const plan = makePlan([baseServicePlan("web")]);
    const provider = makeFakeProvider([{ exitCode: 0, stdout: "ok", stderr: "" }]);
    const invocation: ToolingInvocation = {
      tool: "composer",
      commands: [["composer", "install"]],
      env: { CI: "true" },
    };
    const sink = { emit: () => Effect.void };
    await withHostEnv({ CI: "true", CLAUDECODE: undefined, OPENCODE: undefined, AGENT: undefined }, () =>
      Effect.runPromise(
        runEngine(invocation, plan, provider).pipe(Effect.provideService(StreamFrameSink, sink)),
      ),
    );

    expect(provider.calls[0]?.command.tty).toBeUndefined();
    expect(provider.calls[0]?.command.stdin).toBeUndefined();
    expect(provider.calls[0]?.command.env?.CI).toBe("true");
    expect(provider.calls[0]?.command.terminalSize).toBeUndefined();
  });

  test("explicit PTY intent with attached facts allocates a PTY and strips CI", async () => {
    // Given
    const plan = makePlan([baseServicePlan("web")]);
    const provider = makeFakeProvider([{ exitCode: 0, stdout: "ok", stderr: "" }]);
    const invocation: ToolingInvocation = {
      tool: "composer",
      commands: [["composer", "install"]],
      tty: true,
      hostTerminal: { term: "dumb", colorterm: "truecolor", columns: 132, rows: 43 },
      env: { CI: "true" },
    };

    // When
    await Effect.runPromise(runEngine(invocation, plan, provider));

    // Then
    expect(provider.calls[0]?.command).toMatchObject({
      tty: true,
      env: { TERM: "dumb", COLORTERM: "truecolor", COLUMNS: "132", LINES: "43" },
    });
    // Supervised execs attach their framed stdin; a keyboard-less PTY sends EOF, not an idle stream.
    expect(provider.calls[0]?.command.stdinStream).toBeUndefined();
    expect(provider.calls[0]?.command.env?.CI).toBeUndefined();
  });

  test("forced PTY without attachment preserves CI and invents no terminal identity", async () => {
    // Given
    const plan = makePlan([baseServicePlan("web")]);
    const provider = makeFakeProvider([{ exitCode: 0, stdout: "ok", stderr: "" }]);
    const invocation: ToolingInvocation = {
      tool: "composer",
      commands: [["composer", "install"]],
      tty: true,
      env: { CI: "true" },
    };

    // When
    await Effect.runPromise(runEngine(invocation, plan, provider));

    // Then
    expect(provider.calls[0]?.command.env).toMatchObject({ COLUMNS: "80", LINES: "24", CI: "true" });
    expect(provider.calls[0]?.command.env).not.toHaveProperty("TERM");
    expect(provider.calls[0]?.command.env).not.toHaveProperty("COLORTERM");
    expect(provider.calls[0]?.command.tty).toBe(true);
  });

  test("agent forwarding opt-out does not disable attached terminal forwarding", async () => {
    // Given
    const plan = makePlan([baseServicePlan("web")]);
    const provider = makeFakeProvider([{ exitCode: 0, stdout: "ok", stderr: "" }]);
    const invocation: ToolingInvocation = {
      tool: "composer",
      commands: [["composer"]],
      tty: true,
      hostTerminal: { term: "xterm-test", columns: 90, rows: 30 },
      agentEnvAllowlist: [],
    };

    // When
    await withHostEnv({ CI: "true", CLAUDECODE: "1", OPENCODE: undefined, AGENT: undefined }, () =>
      Effect.runPromise(runEngine(invocation, plan, provider)),
    );

    // Then
    expect(provider.calls[0]?.command.env).toEqual({
      COLUMNS: "90",
      LINES: "30",
      TERM: "xterm-test",
      PAGER: "cat",
    });
  });

  test("an attached PTY is sized from the host terminal", async () => {
    // Given
    const plan = makePlan([baseServicePlan("database")]);
    const provider = makeFakeProvider([{ exitCode: 0, stdout: "ok", stderr: "" }]);
    const invocation: ToolingInvocation = {
      tool: "psql",
      commands: [["psql", "-c", "select 1"]],
      tty: true,
      hostTerminal: { term: "xterm-test", columns: 160, rows: 40 },
    };

    // When
    await Effect.runPromise(runEngine(invocation, plan, provider));

    // Then
    expect(provider.calls[0]?.command.terminalSize).toEqual({ columns: 160, rows: 40 });
  });

  test("a tooling PTY defaults PAGER to cat when its stdin is not forwarded", async () => {
    // Given
    const plan = makePlan([baseServicePlan("database")]);
    const provider = makeFakeProvider([{ exitCode: 0, stdout: "ok", stderr: "" }]);
    const invocation: ToolingInvocation = {
      tool: "psql",
      commands: [["psql", "-c", "select generate_series(1, 200)"]],
      tty: true,
      hostTerminal: { columns: 160, rows: 40 },
    };

    // When
    await Effect.runPromise(runEngine(invocation, plan, provider));

    // Then
    expect(provider.calls[0]?.command.env?.PAGER).toBe("cat");
    expect(provider.calls[0]?.command.stdinStream).toBeUndefined();
  });

  test.each([true, false, undefined])(
    "uses forwarded input for every container command with tty=%s",
    async (tty) => {
      // Given
      const plan = makePlan([baseServicePlan("database")]);
      const stdinStream: AsyncIterable<Uint8Array> = {
        async *[Symbol.asyncIterator]() {
          yield new TextEncoder().encode("select 42;\r");
        },
      };
      const received: string[] = [];
      const specs: CommandSpec[] = [];
      const provider: RuntimeProviderShape = {
        ...makeFakeProvider([]),
        execStream: (_target, command) =>
          Stream.fromEffect(
            Effect.promise(async () => {
              specs.push(command);
              if (command.stdinStream !== undefined) {
                for await (const chunk of command.stdinStream) received.push(new TextDecoder().decode(chunk));
              }
              return { exitCode: 0 };
            }),
          ),
      };
      // When
      await Effect.runPromise(
        runEngine(
          {
            tool: "psql",
            ...(tty === undefined ? {} : { tty }),
            stdinStream,
            commands: [["first"], ["second"]],
          },
          plan,
          provider,
        ),
      );
      // Then
      expect(received).toEqual(["select 42;\r", "select 42;\r"]);
      expect(specs.map((spec) => spec.env?.PAGER)).toEqual([undefined, undefined]);
      expect(specs.map((spec) => spec.stdin)).toEqual(["inherit", "inherit"]);
      expect(specs.map((spec) => spec.stdinStream)).toEqual([stdinStream, stdinStream]);
      expect(specs.map((spec) => spec.tty === true)).toEqual([tty === true, tty === true]);
    },
  );

  test("forwards cancellation and resize independently of keyboard attachment", async () => {
    // Given
    const plan = makePlan([baseServicePlan("web")]);
    const provider = makeFakeProvider([]);
    const signal = new AbortController().signal;
    const terminalResize = Stream.make({ columns: 120, rows: 35 });
    // When
    await Effect.runPromise(
      runEngine(
        { tool: "wait", tty: true, commands: [["sleep", "300"]], signal, terminalResize },
        plan,
        provider,
      ),
    );
    // Then
    expect(provider.calls[0]?.command.signal).toBe(signal);
    expect(provider.calls[0]?.command.terminalResize).toBe(terminalResize);
  });

  test.each([
    { aborted: false, observed: undefined, pending: true, expected: undefined },
    { aborted: true, observed: undefined, pending: true, expected: undefined },
    { aborted: true, observed: 0, pending: true, expected: undefined },
    { aborted: true, observed: 0, pending: false, expected: 0 },
    { aborted: true, observed: 7, pending: true, expected: 7 },
  ])(
    "settles provider tooling with aborted=$aborted observed=$observed pending=$pending",
    async ({ aborted, observed, pending, expected }) => {
      // Given
      const plan = makePlan([baseServicePlan("web")]);
      const controller = new AbortController();
      let calls = 0;
      const provider: RuntimeProviderShape = {
        ...makeFakeProvider([]),
        execStream: () =>
          Stream.fromEffect(
            Effect.sync(() => {
              calls++;
              if (aborted) controller.abort();
            }),
          ).pipe(
            Stream.flatMap(() =>
              observed === undefined ? Stream.empty : Stream.make({ exitCode: observed }),
            ),
          ),
      };
      // When
      const exit = await Effect.runPromiseExit(
        runEngine(
          {
            tool: "wait",
            commands: pending ? [["first"], ["second"]] : [["first"]],
            signal: controller.signal,
          },
          plan,
          provider,
        ),
      );
      // Then
      if (expected !== undefined) {
        expect(Exit.isSuccess(exit) && exit.value.exitCode).toBe(expected);
      } else {
        if (Exit.isSuccess(exit)) throw new TypeError("tooling completed without observing an exit");
        if (aborted) expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
        else
          expect(Cause.findErrorOption(exit.cause)).toMatchObject({
            _tag: "Some",
            value: { _tag: "ServiceExecError", service: "web" },
          });
      }
      expect(calls).toBe(1);
    },
  );

  test("non-PTY tooling gets no PAGER default", async () => {
    const plan = makePlan([baseServicePlan("database")]);
    const provider = makeFakeProvider([{ exitCode: 0, stdout: "ok", stderr: "" }]);
    const invocation: ToolingInvocation = { tool: "psql", commands: [["psql", "-c", "select 1"]] };

    await Effect.runPromise(runEngine(invocation, plan, provider));

    expect(provider.calls[0]?.command.env?.PAGER).toBeUndefined();
  });

  test("tooling task env PAGER overrides the PTY default", async () => {
    const plan = makePlan([baseServicePlan("database")]);
    const provider = makeFakeProvider([{ exitCode: 0, stdout: "ok", stderr: "" }]);
    const invocation: ToolingInvocation = {
      tool: "psql",
      commands: [["psql"]],
      tty: true,
      hostTerminal: { columns: 160, rows: 40 },
      env: { PAGER: "less -S" },
    };

    await Effect.runPromise(runEngine(invocation, plan, provider));

    expect(provider.calls[0]?.command.env?.PAGER).toBe("less -S");
  });

  test("service environment PAGER suppresses the PTY default", async () => {
    // Given: the service image already declares its own pager.
    const plan = makePlan([baseServicePlan("database", { PAGER: "more" })]);
    const provider = makeFakeProvider([{ exitCode: 0, stdout: "ok", stderr: "" }]);
    const invocation: ToolingInvocation = {
      tool: "psql",
      commands: [["psql"]],
      tty: true,
      hostTerminal: { columns: 160, rows: 40 },
    };

    // When
    await Effect.runPromise(runEngine(invocation, plan, provider));

    // Then: the exec env does not mask the service value applied to the container.
    expect(provider.calls[0]?.command.env).not.toHaveProperty("PAGER");
  });

  describe("host agent-context env forwarding", () => {
    test("forwards present host agent markers into the provider exec spec", async () => {
      const plan = makePlan([baseServicePlan("web")]);
      const provider = makeFakeProvider([{ exitCode: 0, stdout: "", stderr: "" }]);
      const invocation: ToolingInvocation = {
        tool: "composer",
        commands: [["composer", "install"]],
        agentEnvAllowlist: AGENT_ENV_NAMES,
      };

      await withHostEnv({ CLAUDECODE: "1", OPENCODE: undefined, CI: "true", AGENT: undefined }, () =>
        Effect.runPromise(runEngine(invocation, plan, provider)),
      );

      expect(provider.calls[0]?.command.env).toEqual({ CLAUDECODE: "1", CI: "true" });
    });

    test("forwards nothing when the caller resolved no allowlist", async () => {
      const plan = makePlan([baseServicePlan("web")]);
      const provider = makeFakeProvider([{ exitCode: 0, stdout: "", stderr: "" }]);

      await withHostEnv({ CLAUDECODE: "1" }, () =>
        Effect.runPromise(runEngine({ tool: "composer", commands: [["composer"]] }, plan, provider)),
      );

      expect(provider.calls[0]?.command.env).toBeUndefined();
    });

    test("declared task env wins over a forwarded agent value (precedence)", async () => {
      const plan = makePlan([baseServicePlan("web")]);
      const provider = makeFakeProvider([{ exitCode: 0, stdout: "", stderr: "" }]);
      const invocation: ToolingInvocation = {
        tool: "composer",
        commands: [["composer"]],
        agentEnvAllowlist: AGENT_ENV_NAMES,
        env: { CI: "task" },
      };

      await withHostEnv({ CI: "host", CLAUDECODE: "1", OPENCODE: undefined, AGENT: undefined }, () =>
        Effect.runPromise(runEngine(invocation, plan, provider)),
      );

      expect(provider.calls[0]?.command.env).toEqual({ CI: "task", CLAUDECODE: "1" });
    });

    test("declared service env wins over a forwarded agent value (precedence)", async () => {
      const plan = makePlan([baseServicePlan("web", { CI: "service" })]);
      const provider = makeFakeProvider([{ exitCode: 0, stdout: "", stderr: "" }]);
      const invocation: ToolingInvocation = {
        tool: "composer",
        commands: [["composer"]],
        agentEnvAllowlist: AGENT_ENV_NAMES,
      };

      await withHostEnv({ CI: "host", CLAUDECODE: "1", OPENCODE: undefined, AGENT: undefined }, () =>
        Effect.runPromise(runEngine(invocation, plan, provider)),
      );

      expect(provider.calls[0]?.command.env).toEqual({ CLAUDECODE: "1" });
    });

    test("omits the exec env when no host agent markers are present", async () => {
      const plan = makePlan([baseServicePlan("web")]);
      const provider = makeFakeProvider([{ exitCode: 0, stdout: "", stderr: "" }]);
      const invocation: ToolingInvocation = {
        tool: "composer",
        commands: [["composer"]],
        agentEnvAllowlist: AGENT_ENV_NAMES,
      };

      await withHostEnv({ CLAUDECODE: undefined, OPENCODE: undefined, CI: undefined, AGENT: undefined }, () =>
        Effect.runPromise(runEngine(invocation, plan, provider)),
      );

      expect(provider.calls[0]?.command.env).toBeUndefined();
    });
  });
});
