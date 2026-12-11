import { describe, expect, test } from "bun:test";
import { TestRuntimeProvider, makeTestRuntime } from "@lando/core/testing";
import { createBufferedRendererIO } from "@lando/renderer/io";
import { AbsolutePath, AppId, ProviderId, ServiceName } from "@lando/sdk/schema";
import { AppPlanner, type RuntimeProviderShape } from "@lando/sdk/services";
import { Context, DateTime, Effect, Layer, Stream } from "effect";
import type { BuiltInCommandEntry } from "../../src/cli/built-in-command-registry.ts";
import { execSpec } from "../../src/cli/command-specs/app/exec.ts";
import { sshSpec } from "../../src/cli/command-specs/app/ssh.ts";
import { makeEventCommandExecutor } from "../../src/cli/event-command-executor.ts";
import { DEFAULT_SERVICE_LOGIN_SHELL } from "../../src/cli/service-login-shell.ts";
import { CliInvocation, processInvocationContext } from "../../src/runtime/invocation-context.ts";

const providerId = ProviderId.make("test");
const serviceName = ServiceName.make("appserver");
const runtimeTag = Context.Service<unknown>("exec-command-spec/runtime");

import type { CurrentExecutableAppPlan } from "@lando/sdk/schema";

const plan: CurrentExecutableAppPlan = {
  valueModel: 1,
  id: AppId.make("exec-command-spec"),
  name: "exec-command-spec",
  slug: "exec-command-spec",
  root: AbsolutePath.make("/test-runtime/app"),
  provider: providerId,
  primaryService: serviceName,
  services: {
    [serviceName]: {
      name: serviceName,
      type: "node",
      provider: providerId,
      environment: {},
      mounts: [],
      endpoints: [],
      routes: [],
      dependsOn: [],
      hostAliases: [],
      metadata: {
        resolvedAt: DateTime.makeUnsafe("2026-09-11T00:00:00Z"),
        source: "exec-command-spec.test",
        runtime: 4,
      },
      extensions: {},
    },
  },
  routes: [],
  stores: [],
  fileSync: [],
  metadata: {
    resolvedAt: DateTime.makeUnsafe("2026-09-11T00:00:00Z"),
    source: "exec-command-spec.test",
    runtime: 4,
  },
  extensions: {},
};

describe("exec command spec", () => {
  test.each([
    { command: "ssh", stdinTTY: true, stdoutTTY: false, tty: true },
    { command: "ssh", stdinTTY: false, stdoutTTY: true, tty: false },
    { command: "ssh", stdinTTY: false, stdoutTTY: true, tty: false, format: "json" },
    { command: "exec", stdinTTY: false, stdoutTTY: true, tty: false },
    { command: "exec", stdinTTY: false, stdoutTTY: true, tty: false, format: "json" },
    { command: "exec", stdinTTY: true, stdoutTTY: true, tty: true },
    // A person at a terminal attaches the keyboard without naming a flag.
    { command: "exec", stdinTTY: true, stdoutTTY: true, tty: true, implicit: true },
    // The explicit opt-out detaches it and keeps the PTY the terminal output asked for.
    { command: "exec", stdinTTY: true, stdoutTTY: true, tty: true, detach: true, keyboard: false },
    { command: "exec", stdinTTY: true, stdoutTTY: false, tty: false },
    // ndjson is the same frame stream as json, so it never allocates a PTY.
    { command: "exec", stdinTTY: true, stdoutTTY: true, tty: false, format: "ndjson", keyboard: false },
    { command: "ssh", stdinTTY: true, stdoutTTY: true, tty: false, format: "ndjson", keyboard: false },
  ])("applies CLI terminal rules for %j", async (scenario) => {
    // Given
    const controller = new AbortController();
    const commands: Array<{
      readonly signal?: AbortSignal;
      readonly tty?: boolean;
      readonly stdin?: string;
      readonly env?: Readonly<Record<string, string>>;
    }> = [];
    const provider: RuntimeProviderShape = {
      ...TestRuntimeProvider,
      execStream: (_target, command) => {
        commands.push(command);
        return Stream.fromIterable([{ exitCode: 0 }]);
      },
    };
    const runtime = makeTestRuntime({ bootstrap: "app", with: { RuntimeProvider: provider } });
    const spec = scenario.command === "ssh" ? sshSpec : execSpec;
    const entry: BuiltInCommandEntry = {
      spec: {
        ...spec,
        run: () =>
          spec.run({
            hostIo: "cli",
            signal: controller.signal,
            parsedArgv: ["cat"],
            flags: {
              ...("implicit" in scenario || "detach" in scenario ? {} : { interactive: true }),
              ...("detach" in scenario ? { "no-interactive": true } : {}),
              format: scenario.format,
            },
          }),
      },
      status: { kind: "implemented" },
    };
    const stdinIsTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    const stdoutIsTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    const savedTerm = process.env.TERM;
    const savedColorterm = process.env.COLORTERM;
    Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: scenario.stdinTTY });
    Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: scenario.stdoutTTY });
    process.env.TERM = "xterm-host";
    process.env.COLORTERM = "truecolor";

    try {
      // When
      await Effect.runPromise(
        Effect.scoped(
          Layer.build(runtime.layer).pipe(
            Effect.map((context) =>
              Context.add(
                Context.add(context, AppPlanner, { plan: () => Effect.succeed(plan) }),
                runtimeTag,
                {},
              ),
            ),
            Effect.flatMap((context) =>
              makeEventCommandExecutor(context, [entry]).run({
                command: spec.id,
                flags: {},
                args: {},
                argv: [],
                cwd: process.cwd(),
              }),
            ),
          ),
        ),
      );
    } finally {
      if (stdinIsTTY === undefined) Reflect.deleteProperty(process.stdin, "isTTY");
      else Object.defineProperty(process.stdin, "isTTY", stdinIsTTY);
      if (stdoutIsTTY === undefined) Reflect.deleteProperty(process.stdout, "isTTY");
      else Object.defineProperty(process.stdout, "isTTY", stdoutIsTTY);
      if (savedTerm === undefined) Reflect.deleteProperty(process.env, "TERM");
      else process.env.TERM = savedTerm;
      if (savedColorterm === undefined) Reflect.deleteProperty(process.env, "COLORTERM");
      else process.env.COLORTERM = savedColorterm;
    }

    // Then
    expect(commands[0]?.signal).toBe(controller.signal);
    expect(commands[0]?.tty === true).toBe(scenario.tty);
    // A machine run on a terminal forwards no keystrokes: there is no PTY to receive them.
    expect(commands[0]?.stdin).toBe("keyboard" in scenario ? undefined : "inherit");
    if (!scenario.tty) {
      expect(commands[0]?.env ?? {}).not.toHaveProperty("COLUMNS");
      expect(commands[0]?.env ?? {}).not.toHaveProperty("LINES");
    }
    if (!scenario.stdoutTTY) {
      expect(commands[0]?.env ?? {}).not.toHaveProperty("TERM");
      expect(commands[0]?.env ?? {}).not.toHaveProperty("COLORTERM");
    }
  });

  test.each(["explicit non-interactive", "default event", "exec json", "exec yaml", "ssh json", "ssh yaml"])(
    "isolates %s exec on an attached terminal",
    async (mode) => {
      // Given
      const controller = new AbortController();
      const commands: Array<{
        readonly signal?: AbortSignal;
        readonly stdin?: "inherit" | "ignore";
        readonly tty?: boolean;
        readonly env?: Readonly<Record<string, string>>;
      }> = [];
      const provider: RuntimeProviderShape = {
        ...TestRuntimeProvider,
        execStream: (_target, command) => {
          commands.push(command);
          return Stream.fromIterable([{ exitCode: 0 }]);
        },
      };
      const runtime = makeTestRuntime({ bootstrap: "app", with: { RuntimeProvider: provider } });
      const stdoutIsTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
      const stdinIsTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
      const savedTerm = process.env.TERM;
      const savedColorterm = process.env.COLORTERM;
      Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
      Object.defineProperty(process.stdin, "isTTY", { configurable: true, value: true });
      process.env.TERM = "xterm-host";
      process.env.COLORTERM = "truecolor";

      try {
        // When
        await Effect.runPromise(
          Effect.scoped(
            Layer.build(runtime.layer).pipe(
              Effect.map((context) => Context.add(context, AppPlanner, { plan: () => Effect.succeed(plan) })),
              Effect.flatMap((context) =>
                mode === "default event"
                  ? makeEventCommandExecutor(Context.add(context, runtimeTag, {}), [
                      { spec: execSpec, status: { kind: "implemented" } },
                    ]).run({
                      command: execSpec.id,
                      flags: {},
                      args: { command: ["cat"] },
                      argv: [],
                      cwd: process.cwd(),
                    })
                  : ((mode.startsWith("ssh") ? sshSpec : execSpec)
                      .run({
                        signal: controller.signal,
                        argv: [],
                        parsedArgv: ["cat"],
                        flags: { interactive: true, format: mode.split(" ")[1] },
                        args: {},
                        ...(mode === "explicit non-interactive" ? { interaction: "non-interactive" } : {}),
                      })
                      .pipe(Effect.provide(context)) as Effect.Effect<unknown, unknown>),
              ),
            ),
          ),
        );
      } finally {
        if (stdinIsTTY === undefined) Reflect.deleteProperty(process.stdin, "isTTY");
        else Object.defineProperty(process.stdin, "isTTY", stdinIsTTY);
        if (stdoutIsTTY === undefined) Reflect.deleteProperty(process.stdout, "isTTY");
        else Object.defineProperty(process.stdout, "isTTY", stdoutIsTTY);
        if (savedTerm === undefined) Reflect.deleteProperty(process.env, "TERM");
        else process.env.TERM = savedTerm;
        if (savedColorterm === undefined) Reflect.deleteProperty(process.env, "COLORTERM");
        else process.env.COLORTERM = savedColorterm;
      }

      // Then
      expect(commands).toHaveLength(1);
      if (mode !== "default event") expect(commands[0]?.signal).toBe(controller.signal);
      expect(commands[0]?.stdin).toBeUndefined();
      expect(commands[0]?.tty).not.toBe(true);
      expect(commands[0]?.env ?? {}).not.toHaveProperty("TERM");
      expect(commands[0]?.env ?? {}).not.toHaveProperty("COLORTERM");
      expect(commands[0]?.env ?? {}).not.toHaveProperty("COLUMNS");
      expect(commands[0]?.env ?? {}).not.toHaveProperty("LINES");
    },
  );

  test.each([
    { name: "one-shot default", interactive: false, spec: execSpec },
    { name: "explicit interactive event input", interactive: true, spec: execSpec },
    { name: "ssh event input", interactive: true, spec: sshSpec },
  ] as const)("routes $name to provider exec without host stdin", async ({ interactive, spec }) => {
    // Given
    const stdinModes: Array<"inherit" | "ignore" | undefined> = [];
    const commands: Array<readonly string[]> = [];
    const commandArgv = ["printf", "%s", "two words", "", "$(echo injected)", "*.ts"] as const;
    const provider: RuntimeProviderShape = {
      ...TestRuntimeProvider,
      execStream: (_target, command) => {
        stdinModes.push(command.stdin);
        commands.push(command.command);
        return Stream.fromIterable([{ exitCode: 0 }]);
      },
    };
    const runtime = makeTestRuntime({ bootstrap: "app", with: { RuntimeProvider: provider } });
    const entry: BuiltInCommandEntry = { spec, status: { kind: "implemented" } };

    // When
    await Effect.runPromise(
      Effect.scoped(
        Layer.build(runtime.layer).pipe(
          Effect.map((context) =>
            Context.add(
              Context.add(context, AppPlanner, { plan: () => Effect.succeed(plan) }),
              runtimeTag,
              {},
            ),
          ),
          Effect.flatMap((context) =>
            makeEventCommandExecutor(context, [entry]).run({
              command: spec.id,
              flags: spec === sshSpec ? {} : { interactive },
              args: { command: spec === sshSpec ? "cat" : commandArgv },
              argv: [],
              cwd: process.cwd(),
            }),
          ),
        ),
      ),
    );

    // Then
    expect(stdinModes).toEqual([undefined]);
    expect(commands).toEqual([spec === sshSpec ? ["cat"] : commandArgv]);
  });

  test("ssh default command prefers bash when present and falls back to sh", async () => {
    const commands: Array<ReadonlyArray<string>> = [];
    const provider: RuntimeProviderShape = {
      ...TestRuntimeProvider,
      execStream: (_target, command) => {
        commands.push(command.command);
        return Stream.fromIterable([{ exitCode: 0 }]);
      },
    };
    const runtime = makeTestRuntime({ bootstrap: "app", with: { RuntimeProvider: provider } });

    await Effect.runPromise(
      Effect.scoped(
        Layer.build(runtime.layer).pipe(
          Effect.map((context) => Context.add(context, AppPlanner, { plan: () => Effect.succeed(plan) })),
          Effect.flatMap(
            (context) =>
              sshSpec
                .run({ argv: [], parsedArgv: [], flags: {}, args: {} })
                .pipe(Effect.provide(context)) as Effect.Effect<unknown, unknown>,
          ),
        ),
      ),
    );

    expect(commands).toEqual([DEFAULT_SERVICE_LOGIN_SHELL]);
  });

  test("ssh respects an explicit command override", async () => {
    const commands: Array<ReadonlyArray<string>> = [];
    const provider: RuntimeProviderShape = {
      ...TestRuntimeProvider,
      execStream: (_target, command) => {
        commands.push(command.command);
        return Stream.fromIterable([{ exitCode: 0 }]);
      },
    };
    const runtime = makeTestRuntime({ bootstrap: "app", with: { RuntimeProvider: provider } });

    await Effect.runPromise(
      Effect.scoped(
        Layer.build(runtime.layer).pipe(
          Effect.map((context) => Context.add(context, AppPlanner, { plan: () => Effect.succeed(plan) })),
          Effect.flatMap(
            (context) =>
              sshSpec
                .run({ argv: [], parsedArgv: ["zsh", "-l"], flags: {}, args: {} })
                .pipe(Effect.provide(context)) as Effect.Effect<unknown, unknown>,
          ),
        ),
      ),
    );

    expect(commands).toEqual([["zsh", "-l"]]);
  });

  test.each([
    {
      command: "exec",
      stdinIsTTY: false,
      stdoutIsTTY: true,
      interactiveFlag: true,
      expectedTty: false,
      expectedStdinStream: true,
    },
    {
      command: "exec",
      stdinIsTTY: false,
      stdoutIsTTY: true,
      interactiveFlag: false,
      expectedTty: false,
      expectedStdinStream: true,
    },
    {
      command: "exec",
      stdinIsTTY: true,
      stdoutIsTTY: true,
      interactiveFlag: false,
      expectedTty: true,
      expectedStdinStream: true,
    },
    {
      command: "exec",
      stdinIsTTY: true,
      stdoutIsTTY: true,
      interactiveFlag: false,
      noInteractiveFlag: true,
      expectedTty: true,
      expectedStdinStream: false,
    },
    {
      command: "exec",
      stdinIsTTY: false,
      stdoutIsTTY: true,
      interactiveFlag: false,
      noInteractiveFlag: true,
      expectedTty: false,
      expectedStdinStream: true,
    },
    {
      command: "exec",
      stdinIsTTY: true,
      stdoutIsTTY: true,
      interactiveFlag: true,
      expectedTty: true,
      expectedStdinStream: true,
    },
    {
      command: "exec",
      stdinIsTTY: true,
      stdoutIsTTY: false,
      interactiveFlag: false,
      expectedTty: false,
      expectedStdinStream: false,
    },
    {
      command: "ssh",
      stdinIsTTY: false,
      stdoutIsTTY: true,
      interactiveFlag: true,
      expectedTty: false,
      expectedStdinStream: true,
    },
    {
      command: "ssh",
      stdinIsTTY: true,
      stdoutIsTTY: true,
      interactiveFlag: true,
      expectedTty: true,
      expectedStdinStream: true,
    },
    {
      command: "ssh",
      stdinIsTTY: true,
      stdoutIsTTY: false,
      interactiveFlag: true,
      expectedTty: true,
      expectedStdinStream: true,
    },
    {
      command: "exec",
      stdinIsTTY: true,
      stdoutIsTTY: true,
      interactiveFlag: true,
      format: "json",
      expectedTty: false,
      expectedStdinStream: false,
    },
    {
      command: "ssh",
      stdinIsTTY: true,
      stdoutIsTTY: true,
      interactiveFlag: true,
      format: "ndjson",
      expectedTty: false,
      expectedStdinStream: false,
    },
  ] as const)("applies injected IO PTY and stdin rules for %j", async (scenario) => {
    const captured: Array<{
      readonly tty?: boolean;
      readonly stdin?: string;
      readonly stdinStream?: AsyncIterable<Uint8Array>;
    }> = [];
    const provider: RuntimeProviderShape = {
      ...TestRuntimeProvider,
      execStream: (_target, command) => {
        captured.push(command);
        return Stream.fromIterable([{ exitCode: 0 }]);
      },
    };
    const runtime = makeTestRuntime({ bootstrap: "app", with: { RuntimeProvider: provider } });
    const io = createBufferedRendererIO({
      stdinIsTTY: scenario.stdinIsTTY,
      stdoutIsTTY: scenario.stdoutIsTTY,
      stdin: "input",
    });
    const invocation = { ...processInvocationContext(), io };
    const spec = scenario.command === "ssh" ? sshSpec : execSpec;

    await Effect.runPromise(
      Effect.scoped(
        Layer.build(runtime.layer).pipe(
          Effect.map((context) => Context.add(context, AppPlanner, { plan: () => Effect.succeed(plan) })),
          Effect.flatMap(
            (context) =>
              spec
                .run({
                  hostIo: "cli",
                  argv: [],
                  parsedArgv: ["cat"],
                  flags: {
                    interactive: scenario.interactiveFlag,
                    ...("noInteractiveFlag" in scenario ? { "no-interactive": true } : {}),
                    ...("format" in scenario ? { format: scenario.format } : {}),
                  },
                  args: {},
                })
                .pipe(Effect.provide(Context.add(context, CliInvocation, invocation))) as Effect.Effect<
                unknown,
                unknown
              >,
          ),
        ),
      ),
    );

    expect(captured).toHaveLength(1);
    expect(captured[0]?.tty === true).toBe(scenario.expectedTty);
    expect(captured[0]?.stdin).toBe(scenario.expectedStdinStream ? "inherit" : undefined);
    expect(captured[0]?.stdinStream).toBe(scenario.expectedStdinStream ? io.stdin : undefined);
  });

  test("forwards injected invocation.env terminal metadata without reading ambient process.env", async () => {
    const captured: Array<{ readonly env?: Readonly<Record<string, string>> }> = [];
    const provider: RuntimeProviderShape = {
      ...TestRuntimeProvider,
      execStream: (_target, command) => {
        captured.push(command);
        return Stream.fromIterable([{ exitCode: 0 }]);
      },
    };
    const runtime = makeTestRuntime({ bootstrap: "app", with: { RuntimeProvider: provider } });
    const io = createBufferedRendererIO({
      stdinIsTTY: true,
      stdoutIsTTY: true,
      terminalColumns: 110,
      terminalRows: 33,
      stdin: "hi",
    });
    const invocation = {
      ...processInvocationContext(),
      env: { TERM: "xterm-invocation", COLORTERM: "24bit", NO_COLOR: "1" },
      io,
    };

    await Effect.runPromise(
      Effect.scoped(
        Layer.build(runtime.layer).pipe(
          Effect.map((context) => Context.add(context, AppPlanner, { plan: () => Effect.succeed(plan) })),
          Effect.flatMap(
            (context) =>
              execSpec
                .run({
                  hostIo: "cli",
                  argv: [],
                  parsedArgv: ["cat"],
                  flags: { interactive: false },
                  args: {},
                })
                .pipe(Effect.provide(Context.add(context, CliInvocation, invocation))) as Effect.Effect<
                unknown,
                unknown
              >,
          ),
        ),
      ),
    );

    expect(captured[0]?.env).toMatchObject({
      TERM: "xterm-invocation",
      COLORTERM: "24bit",
      NO_COLOR: "1",
      COLUMNS: "110",
      LINES: "33",
    });
  });
});
