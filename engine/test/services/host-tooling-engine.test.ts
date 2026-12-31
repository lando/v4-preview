import { describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExecutionPolicyError, ExecutionSessionClosedError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type ProviderCapabilities,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import {
  EnvironmentValueResolver,
  EventService,
  ProcessRunner,
  type RuntimeProviderShape,
  type ShellCommandOptions,
  ShellRunner,
  ToolingEngine,
  type ToolingInvocation,
} from "@lando/sdk/services";
import { TestRuntimeProvider, makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Cause, Context, Effect, Exit, Layer, Stream } from "effect";

import { ExecutionAdmission } from "../../src/execution/admission.ts";
import { provideRuntime } from "../../src/runtime/observability.ts";
import { HostExecutionDefaults } from "../../src/services/host-execution-context.ts";
import * as HostToolingEngine from "../../src/services/host-tooling-engine";
import {
  resolveScriptPath,
  runHostScript as runHostScriptEffect,
  runHostToolingWith as runHostToolingWithEffect,
} from "../../src/services/host-tooling-engine";
import * as BunProcessRunner from "../../src/services/process-runner.ts";
import * as BunShellRunner from "../../src/services/shell-runner.ts";

import { testEnvironmentResolverLayer } from "../environment-values.ts";

const runHostToolingWith = (...args: Parameters<typeof runHostToolingWithEffect>) =>
  runHostToolingWithEffect(...args).pipe(Effect.provide(testEnvironmentResolverLayer));
const hostShellLayer = BunShellRunner.layerWithPrivateFileAccess(() => {
  throw new TypeError("Interactive host tooling is unavailable in tests.");
}).pipe(Layer.provide(Layer.merge(PrivateFileAccessService.layer, BunProcessRunner.layer)));
const hostToolingEngineLayer = HostToolingEngine.layer.pipe(
  Layer.provide(Layer.mergeAll(hostShellLayer, BunProcessRunner.layer, testEnvironmentResolverLayer)),
);
const runHostScript = (...args: Parameters<typeof runHostScriptEffect>) =>
  runHostScriptEffect(...args).pipe(Effect.provide(hostShellLayer));

const providerId = ProviderId.make("lando");

const stubCapabilities: ProviderCapabilities = {
  artifactBuild: false,
  artifactPull: false,
  buildSecrets: false,
  buildSsh: false,
  multiServiceApply: false,
  serviceExec: false,
  serviceLogs: false,
  serviceLogSources: false,
  serviceHealth: "none" as const,
  hostReachability: "none" as const,
  sharedCrossAppNetwork: false,
  persistentStorage: false,
  bindMounts: false,
  bindMountPerformance: "none" as const,
  copyOnWriteAppRoot: false,
  volumeSnapshot: "none",
  serviceFileCopy: "none",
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

const web = ServiceName.make("web");
const baseServicePlan = (): ServicePlan =>
  makeServicePlanFixture({ name: web, type: "node", provider: providerId });

const makePlan = (): AppPlan =>
  makeAppPlanFixture({
    id: AppId.make("host-engine-test"),
    name: "host-engine-test",
    slug: "host-engine-test",
    root: AbsolutePath.make("/tmp/host-engine-test"),
    provider: providerId,
    services: { [web]: baseServicePlan() },
    primaryService: web,
  });

const stubProvider: RuntimeProviderShape = {
  ...TestRuntimeProvider,
  id: providerId,
  displayName: "Stub for host engine",
  version: "0.0.0",
  platform: "linux",
  capabilities: stubCapabilities,
  isAvailable: Effect.succeed(false),
  setup: () => Effect.void,
  getStatus: Effect.succeed({ state: "idle" }),
  getVersions: Effect.succeed({ provider: "0.0.0" }),
  buildArtifact: () => Effect.die("stub"),
  pullArtifact: () => Effect.die("stub"),
  removeArtifact: () => Effect.succeed({ kind: "absent" as const }),
  listArtifacts: () => Effect.succeed([]),
  apply: () => Effect.succeed({ changed: false }),
  restart: () => Effect.void,
  waitForExit: () => Effect.succeed({ exitCode: 0 }),
  exec: () => Effect.die("host engine must not call provider exec"),
  execStream: () => Effect.die("stub") as never,
  run: () => Effect.die("stub"),
  logs: () => Effect.die("stub") as never,
  inspect: () => Effect.die("stub"),
  list: () => Effect.succeed([]),
};

const runEngine = (invocation: ToolingInvocation, plan: AppPlan) =>
  Effect.flatMap(ToolingEngine, (engine) => engine.run(invocation, plan, stubProvider)).pipe(
    Effect.provide(hostToolingEngineLayer),
  );

type ShellExecCall = {
  readonly source: string;
  readonly argv: ReadonlyArray<string>;
};

type ShellRunScriptCall = {
  readonly path: string;
  readonly argv: ReadonlyArray<string>;
};

const makeRecordingShell = (): {
  readonly shell: Context.Service.Shape<typeof ShellRunner>;
  readonly calls: () => ReadonlyArray<ShellExecCall>;
  readonly runScriptCalls: () => ReadonlyArray<ShellRunScriptCall>;
} => {
  const calls: ShellExecCall[] = [];
  const runScriptCalls: ShellRunScriptCall[] = [];
  const shell: Context.Service.Shape<typeof ShellRunner> = ShellRunner.of({
    exec: (source: string, options?: ShellCommandOptions) =>
      Effect.sync(() => {
        calls.push({ source, argv: options?.argv ?? [] });
        return { exitCode: 0, stdout: "recorded", stderr: "" };
      }),
    run: (source, options) => shell.exec(source, options),
    runScript: (path, options) =>
      Effect.sync(() => {
        runScriptCalls.push({ path, argv: options?.argv ?? [] });
        return { exitCode: 0, stdout: "recorded-script", stderr: "" };
      }),
    interactive: () => Effect.die("not used"),
  });
  return { shell, calls: () => calls, runScriptCalls: () => runScriptCalls };
};

describe("HostToolingEngine.layer", () => {
  test("layer registers engine id 'host'", async () => {
    const engine = await Effect.runPromise(ToolingEngine.pipe(Effect.provide(hostToolingEngineLayer)));
    expect(engine.id).toBe("host");
  });

  test("runs a shell command and captures stdout/exitCode", async () => {
    const plan = makePlan();
    const invocation: ToolingInvocation = {
      tool: "echo-hi",
      commands: [["sh", "-c", "printf hi"]],
      hostSteps: [{ kind: "shell", source: "printf hi", argv: [] }],
    };

    const result = await Effect.runPromise(runEngine(invocation, plan));

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("hi");
    expect(result.stderr).toBe("");
    expect(result.tool).toBe("echo-hi");
    expect(result.service).toBe(":host");
  });

  test("returns the declared service in the result", async () => {
    const plan = makePlan();
    const invocation: ToolingInvocation = {
      tool: "echo-declared",
      service: ":host",
      commands: [["sh", "-c", "printf ok"]],
      hostSteps: [{ kind: "shell", source: "printf ok", argv: [] }],
    };

    const result = await Effect.runPromise(runEngine(invocation, plan));
    expect(result.service).toBe(":host");
  });

  test("propagates non-zero exit codes and stops at first failing command", async () => {
    const plan = makePlan();
    const invocation: ToolingInvocation = {
      tool: "fail-then-skip",
      commands: [
        ["sh", "-c", "printf 'first\\n'"],
        ["sh", "-c", "printf 'before-fail\\n' && exit 7"],
        ["sh", "-c", "printf 'never\\n'"],
      ],
      hostSteps: [
        { kind: "shell", source: "printf 'first\\n'", argv: [] },
        { kind: "shell", source: "printf 'before-fail\\n' && exit 7", argv: [] },
        { kind: "shell", source: "printf 'never\\n'", argv: [] },
      ],
    };

    const result = await Effect.runPromise(runEngine(invocation, plan));

    expect(result.exitCode).toBe(7);
    expect(result.stdout).toBe("first\nbefore-fail\n");
  });

  test("propagates cwd to the host command", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "lando-host-engine-cwd-"));
    try {
      await writeFile(join(cwd, "marker.txt"), "marker-content");
      const plan = makePlan();
      const invocation: ToolingInvocation = {
        tool: "read-marker",
        cwd,
        commands: [["sh", "-c", 'cat marker.txt; printf "\\n%s\\n" "$PWD"']],
        hostSteps: [{ kind: "shell", source: 'cat marker.txt; printf "\\n%s\\n" "$PWD"', argv: [] }],
      };

      const result = await Effect.runPromise(runEngine(invocation, plan));

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(`marker-content\n${await realpath(cwd)}\n`);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });

  test("propagates env overrides to the host command", async () => {
    const plan = makePlan();
    const invocation: ToolingInvocation = {
      tool: "echo-env",
      env: { LANDO_TEST_HOST_ENV: "from-invocation" },
      commands: [["sh", "-c", 'printf %s "$LANDO_TEST_HOST_ENV"']],
      hostSteps: [{ kind: "shell", source: 'printf %s "$LANDO_TEST_HOST_ENV"', argv: [] }],
    };

    const result = await Effect.runPromise(runEngine(invocation, plan));

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("from-invocation");
  });

  test("fails closed when the invocation has no structural host steps", async () => {
    const plan = makePlan();
    const invocation: ToolingInvocation = {
      tool: "empty",
      commands: [],
    };

    const exit = await Effect.runPromiseExit(runEngine(invocation, plan));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        expect(failure.value._tag).toBe("ToolingExecError");
        if (failure.value._tag === "ToolingExecError") {
          expect(failure.value.tool).toBe("empty");
          expect(failure.value.message).toContain("structural host steps");
        }
      }
    }
  });

  for (const denial of [
    new ExecutionPolicyError({ message: "Denied.", remediation: "Check policy." }),
    new ExecutionSessionClosedError({ message: "Closed.", remediation: "Open a session." }),
  ]) {
    test(`blocks injected shell dispatch on ${denial._tag} through a captured runtime`, async () => {
      const plan = makePlan();
      const recording = makeRecordingShell();
      const retained = Context.make(ShellRunner, recording.shell).pipe(
        Context.add(ExecutionAdmission, {
          authorizeSecret: () => Effect.void,
          authorizeHost: (_kind, cwd) => Effect.succeed(cwd),
        }),
      );
      const work = Effect.flatMap(ShellRunner, (shell) =>
        runHostToolingWith(
          shell,
          { tool: "fixture", cwd: plan.root, commands: [["sh", "-c", "first", "lando-tooling"]] },
          plan,
          stubProvider,
        ),
      );
      const error = await Effect.runPromise(
        provideRuntime(work, retained).pipe(
          Effect.provideService(ExecutionAdmission, {
            authorizeSecret: () => Effect.void,
            authorizeHost: () => Effect.fail(denial),
          }),
          Effect.flip,
        ),
      );
      expect(recording.calls()).toEqual([]);
      expect(error).toBe(denial);
    });

    test(`preserves injected ${denial._tag} and stops before the next shell step`, async () => {
      let calls = 0;
      const shell = ShellRunner.of({
        ...makeRecordingShell().shell,
        exec: () =>
          Effect.suspend(() => {
            calls++;
            return Effect.fail(denial);
          }),
      });
      const invocation: ToolingInvocation = {
        tool: "fixture",
        commands: [
          ["sh", "-c", "first", "lando-tooling"],
          ["sh", "-c", "next", "lando-tooling"],
        ],
      };
      const error = await Effect.runPromise(
        Effect.flip(runHostToolingWith(shell, invocation, makePlan(), stubProvider)),
      );
      expect(error).toBe(denial);
      expect(calls).toBe(1);
    });
  }

  test("blocks injected shell work before a denied argv sibling or environment access", async () => {
    const plan = makePlan();
    const recording = makeRecordingShell();
    const denied = new ExecutionPolicyError({ message: "Denied.", remediation: "Check permissions." });
    let opened = 0;
    const exit = await Effect.runPromiseExit(
      runHostToolingWithEffect(
        recording.shell,
        {
          tool: "fixture",
          cwd: plan.root,
          commands: [["sh", "-c", "first", "lando-tooling"], ["second"]],
        },
        plan,
        stubProvider,
      ).pipe(
        Effect.provideService(ExecutionAdmission, {
          authorizeSecret: () => Effect.void,
          authorizeHost: (kind, cwd) => (kind === "host-shell" ? Effect.succeed(cwd) : Effect.fail(denied)),
        }),
        Effect.provideService(EnvironmentValueResolver, {
          openSession: () => {
            opened++;
            return Effect.die("Unexpected session");
          },
        }),
      ),
    );
    expect(recording.calls()).toEqual([]);
    expect(opened).toBe(0);
    if (Exit.isSuccess(exit)) throw new Error("Expected denial");
    expect(Cause.squash(exit.cause)).toBe(denied);
  });

  test("rechecks the current invocation for each injected shell step and uses the authorized directory", async () => {
    const root = process.platform === "win32" ? "C:/fixture" : "/fixture";
    const canonical = join(root, "canonical");
    const closed = new ExecutionSessionClosedError({ message: "Closed.", remediation: "Open a session." });
    let open = true;
    const calls: unknown[] = [];
    const shell = ShellRunner.of({
      ...makeRecordingShell().shell,
      exec: (source, options) => {
        calls.push([source, options?.cwd]);
        open = false;
        return Effect.succeed({ exitCode: 0, stdout: "", stderr: "" });
      },
    });
    const work = runHostToolingWith(
      shell,
      {
        tool: "fixture",
        cwd: root,
        commands: [
          ["sh", "-c", "first", "lando-tooling"],
          ["sh", "-c", "second", "lando-tooling"],
        ],
      },
      makePlan(),
      stubProvider,
    );
    const exit = await Effect.runPromiseExit(
      work.pipe(
        Effect.provideService(ExecutionAdmission, {
          authorizeSecret: () => Effect.void,
          authorizeHost: () => (open ? Effect.succeed(canonical) : Effect.fail(closed)),
        }),
      ),
    );
    expect(calls).toEqual([["first", canonical]]);
    if (Exit.isSuccess(exit)) throw new Error("Expected session closure");
    expect(Cause.squash(exit.cause)).toBe(closed);
  });

  test.each(["legacy", "allowed", "closed", "denied", "changed"] as const)(
    "host argv checks the prepared directory at dispatch (%s)",
    async (mode) => {
      const root = await mkdtemp(join(tmpdir(), "host-argv-"));
      try {
        const canonical = await realpath(root);
        const original = mode === "legacy" ? canonical : join(canonical, "alias");
        const closed = new ExecutionSessionClosedError({ message: "Closed.", remediation: "Reopen." });
        const denied = new ExecutionPolicyError({ message: "Denied.", remediation: "Check policy." });
        const events: string[] = [];
        const calls: unknown[] = [];
        const runner = ProcessRunner.of({
          run: () => Effect.die("Unexpected capture"),
          stream: () => Stream.die("Unexpected stream"),
          streamWithExit: (request) => {
            calls.push([request.cmd, request.args, request.cwd]);
            return Stream.make({ exitCode: 7 });
          },
        });
        const work = runHostToolingWith(
          makeRecordingShell().shell,
          { tool: "fixture", commands: [["fixture", "two words"]], cwd: original },
          makePlan(),
          stubProvider,
        ).pipe(
          Effect.provideService(ProcessRunner, runner),
          Effect.provideService(HostExecutionDefaults, {
            cwd: canonical,
            env: { PATH: canonical },
            platform: process.platform,
          }),
          Effect.provideService(EventService, {
            publish: (event) =>
              Effect.sync(() => {
                events.push(event._tag);
              }),
            subscribe: () => Stream.die("unused"),
            subscribeQueue: Effect.die("unused"),
            query: () => Effect.die("unused"),
            waitFor: () => Effect.die("unused"),
            subscribeWithHistory: () => Effect.never,
            waitForAny: () => Effect.die("unused"),
          }),
        );
        const result = await Effect.runPromiseExit(
          mode === "legacy"
            ? work
            : work.pipe(
                Effect.provideService(ExecutionAdmission, {
                  authorizeSecret: () => Effect.die("Unexpected secret"),
                  authorizeHost: (kind, cwd) => {
                    if (kind !== "host-argv" || cwd !== original) return Effect.die("Unexpected authority");
                    if (mode === "denied") return Effect.fail(denied);
                    if (events.includes("pre-process-exec")) {
                      if (mode === "closed") return Effect.fail(closed);
                      if (mode === "changed") return Effect.succeed(join(canonical, "other"));
                    }
                    return Effect.succeed(canonical);
                  },
                }),
              ),
        );
        if (mode === "legacy" || mode === "allowed") {
          expect(calls).toEqual([["fixture", ["two words"], canonical]]);
          expect(events).toEqual(["pre-process-exec", "post-process-exec"]);
          if (Exit.isFailure(result)) throw new Error("Expected completion");
          expect(result.value.exitCode).toBe(7);
        } else {
          expect(calls).toEqual([]);
          expect(events).toEqual(mode === "denied" ? [] : ["pre-process-exec"]);
          if (Exit.isSuccess(result)) throw new Error("Expected refusal");
          const [reason] = result.cause.reasons;
          if (!reason || !Cause.isFailReason(reason)) throw new Error("Expected typed refusal");
          if (mode === "changed") expect(reason.error).toBeInstanceOf(ExecutionPolicyError);
          else expect(reason.error).toBe(mode === "closed" ? closed : denied);
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  test("decodes commands-only normalized sh -c arrays into structural shell without spawning sh", async () => {
    // Given a legacy commands form with the lando-tooling marker
    const plan = makePlan();
    const recording = makeRecordingShell();
    const invocation: ToolingInvocation = {
      tool: "normalized-shell",
      commands: [["sh", "-c", "printf %s", "lando-tooling", "hello"]],
    };

    // When the host engine runs with only commands (no hostSteps)
    const result = await Effect.runPromise(
      runHostToolingWith(recording.shell, invocation, plan, stubProvider),
    );

    // Then it decodes to structural Bun Shell source/argv and never launches sh -c
    expect(result.exitCode).toBe(0);
    expect(recording.calls()).toEqual([{ source: "printf %s", argv: ["hello"] }]);
  });

  test("decodes plain argv command arrays and executes them through ProcessRunner instead of ShellRunner", async () => {
    // Given a commands-only argv array (not sh -c)
    const plan = makePlan();
    const recording = makeRecordingShell();
    const invocation: ToolingInvocation = {
      tool: "argv-only",
      commands: [["printf", "%s", "${X} $@ >&2"]],
    };

    // When the host engine falls back to commands
    const result = await Effect.runPromise(
      runHostToolingWith(recording.shell, invocation, plan, stubProvider).pipe(
        Effect.provide(BunProcessRunner.layer),
      ),
    );

    // Then the real process receives literal bytes and the selected shell is not used.
    expect(result).toMatchObject({ exitCode: 0, stdout: "${X} $@ >&2", stderr: "" });
    expect(recording.calls()).toEqual([]);
  });

  test("prefers explicit hostSteps over commands when both are present", async () => {
    // Given both structural hostSteps and a conflicting commands array
    const plan = makePlan();
    const recording = makeRecordingShell();
    const invocation: ToolingInvocation = {
      tool: "host-steps-win",
      commands: [["sh", "-c", "printf from-commands"]],
      hostSteps: [{ kind: "shell", source: "printf from-host-steps", argv: [] }],
    };

    // When the host engine runs
    await Effect.runPromise(runHostToolingWith(recording.shell, invocation, plan, stubProvider));

    // Then only hostSteps execute
    expect(recording.calls()).toEqual([{ source: "printf from-host-steps", argv: [] }]);
  });

  test("rejects authored positional references decoded from normalized commands", async () => {
    // Given a normalized sh -c command whose authored source uses $1
    const plan = makePlan();
    const recording = makeRecordingShell();
    const invocation: ToolingInvocation = {
      tool: "positional-cmd",
      commands: [["sh", "-c", "echo $1", "lando-tooling", "arg"]],
    };

    // When the host engine tries to run it
    const exit = await Effect.runPromiseExit(
      runHostToolingWith(recording.shell, invocation, plan, stubProvider),
    );

    // Then compile fails closed and shell is never invoked
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        expect(failure.value._tag).toBe("ToolingCompileError");
        if (failure.value._tag === "ToolingCompileError") {
          expect(failure.value.message).toContain("$1 is not bound to forwarded arguments");
        }
      }
    }
    expect(recording.calls()).toEqual([]);
  });

  test("rejects authored positional references on explicit hostSteps", async () => {
    // Given an explicit shell host step with $@
    const plan = makePlan();
    const recording = makeRecordingShell();
    const invocation: ToolingInvocation = {
      tool: "positional-step",
      commands: [],
      hostSteps: [{ kind: "shell", source: 'printf %s "$@"', argv: ["x"] }],
    };

    // When run
    const exit = await Effect.runPromiseExit(
      runHostToolingWith(recording.shell, invocation, plan, stubProvider),
    );

    // Then compile rejects positional shell binding
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      if (failure._tag === "Some") {
        expect(failure.value._tag).toBe("ToolingCompileError");
      }
    }
    expect(recording.calls()).toEqual([]);
  });

  test("runs commands-only plain sh -c through the live host engine", async () => {
    // Given contract-style commands without hostSteps
    const plan = makePlan();
    const invocation: ToolingInvocation = {
      tool: "commands-only",
      commands: [
        ["sh", "-c", "printf one"],
        ["sh", "-c", "printf two"],
      ],
    };

    // When
    const result = await Effect.runPromise(runEngine(invocation, plan));

    // Then structural Bun Shell executes both steps
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("onetwo");
  });

  test("wraps shell launch failures as ToolingExecError carrying a ShellExecError cause", async () => {
    const plan = makePlan();
    const invocation: ToolingInvocation = {
      tool: "bad-syntax",
      commands: [["sh", "-c", "echo &&"]],
      hostSteps: [{ kind: "shell", source: "echo &&", argv: [] }],
    };

    const result = await Effect.runPromiseExit(runEngine(invocation, plan));

    if (Exit.isFailure(result)) {
      const failure = Cause.findErrorOption(result.cause);
      expect(failure._tag).toBe("Some");
      if (failure._tag === "Some") {
        expect(failure.value._tag).toBe("ToolingExecError");
        const cause = failure.value.cause as { _tag?: string; command?: string } | undefined;
        expect(cause?._tag).toBe("ShellExecError");
      }
      return;
    }
    expect(result.value.exitCode).not.toBe(0);
    expect(result.value.stderr.length).toBeGreaterThan(0);
  });
  test("host layer uses the selected context ShellRunner for shell steps", async () => {
    const plan = makePlan();
    const recording = makeRecordingShell();
    const layer = HostToolingEngine.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(ShellRunner, recording.shell),
          BunProcessRunner.layer,
          testEnvironmentResolverLayer,
        ),
      ),
    );
    const result = await Effect.runPromise(
      Effect.flatMap(ToolingEngine, (engine) =>
        engine.run(
          {
            tool: "injected-shell",
            commands: [],
            hostSteps: [{ kind: "shell", source: "printf from-injected", argv: [] }],
          },
          plan,
          stubProvider,
        ),
      ).pipe(Effect.provide(layer)),
    );
    expect(result).toMatchObject({ exitCode: 0, stdout: "recorded" });
    expect(recording.calls()).toEqual([{ source: "printf from-injected", argv: [] }]);
    expect(recording.runScriptCalls()).toEqual([]);
  });
});

describe("resolveScriptPath", () => {
  test("returns the realpath when the script is inside a permitted root", async () => {
    const base = await mkdtemp(join(tmpdir(), "lando-host-script-ok-"));
    try {
      const scriptPath = join(base, "task.bun.sh");
      await writeFile(scriptPath, "#!/usr/bin/env bun\nawait Bun.write(Bun.stdout, 'inside');\n");

      const resolved = await Effect.runPromise(resolveScriptPath(scriptPath, [base]));
      expect(resolved.endsWith("task.bun.sh")).toBe(true);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  test("rejects scripts outside every permitted root with ShellScriptOutsideRootError", async () => {
    const base = await mkdtemp(join(tmpdir(), "lando-host-script-base-"));
    const outside = await mkdtemp(join(tmpdir(), "lando-host-script-out-"));
    try {
      const outsideScript = join(outside, "evil.bun.sh");
      await writeFile(outsideScript, "#!/usr/bin/env bun\nawait Bun.write(Bun.stdout, 'evil');\n");

      const exit = await Effect.runPromiseExit(resolveScriptPath(outsideScript, [base]));

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          expect(failure.value._tag).toBe("ShellScriptOutsideRootError");
          expect(failure.value.path).toBe(outsideScript);
          expect(failure.value.remediation).toContain("Move the script inside");
        }
      }
    } finally {
      await rm(base, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("rejects symlinks that escape the permitted root via realpath", async () => {
    const base = await mkdtemp(join(tmpdir(), "lando-host-script-symlink-base-"));
    const outside = await mkdtemp(join(tmpdir(), "lando-host-script-symlink-out-"));
    try {
      const realScript = join(outside, "target.bun.sh");
      await writeFile(realScript, "#!/usr/bin/env bun\n");

      const symlinkInside = join(base, "linked.bun.sh");
      await symlink(realScript, symlinkInside);

      const exit = await Effect.runPromiseExit(resolveScriptPath(symlinkInside, [base]));

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(failure._tag).toBe("Some");
        if (failure._tag === "Some") {
          expect(failure.value._tag).toBe("ShellScriptOutsideRootError");
        }
      }
    } finally {
      await rm(base, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("rejects with ShellScriptOutsideRootError when no permitted roots are configured", async () => {
    const base = await mkdtemp(join(tmpdir(), "lando-host-script-empty-roots-"));
    try {
      const scriptPath = join(base, "any.bun.sh");
      await writeFile(scriptPath, "#!/usr/bin/env bun\n");

      const exit = await Effect.runPromiseExit(resolveScriptPath(scriptPath, []));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        if (failure._tag === "Some") {
          expect(failure.value._tag).toBe("ShellScriptOutsideRootError");
        }
      }
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});

describe("runHostScript", () => {
  test("executes a contained shell script via the host engine", async () => {
    const base = await mkdtemp(join(tmpdir(), "lando-host-run-script-"));
    try {
      const scriptPath = join(base, "say.bun.sh");
      await writeFile(scriptPath, "echo -n 'hello-from-bun-sh'\n");

      const result = await Effect.runPromise(runHostScript(scriptPath, [base]));

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("hello-from-bun-sh");
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  test("refuses scripts whose realpath escapes the permitted root", async () => {
    const base = await mkdtemp(join(tmpdir(), "lando-host-run-script-base-"));
    const outside = await mkdtemp(join(tmpdir(), "lando-host-run-script-out-"));
    try {
      const evilScript = join(outside, "evil.bun.sh");
      await writeFile(evilScript, "#!/usr/bin/env bun\nawait Bun.write(Bun.stdout, 'evil-output');\n");

      const exit = await Effect.runPromiseExit(runHostScript(evilScript, [base]));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        if (failure._tag === "Some") {
          expect(failure.value._tag).toBe("ShellScriptOutsideRootError");
        }
      }
    } finally {
      await rm(base, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });
});

describe("selected script runner", () => {
  test("an admitted cwd cannot grant a staged script to an injected runner", async () => {
    const recording = makeRecordingShell();
    const result = await Effect.runPromise(
      runHostScriptEffect("never-read", [], { cwd: makePlan().root }).pipe(
        Effect.provideService(ShellRunner, recording.shell),
        Effect.provideService(ExecutionAdmission, {
          authorizeSecret: () => Effect.void,
          authorizeHost: (_kind, cwd) => Effect.succeed(cwd),
        }),
        Effect.flip,
      ),
    );
    expect(result).toBeInstanceOf(ExecutionPolicyError);
    expect(recording.runScriptCalls()).toEqual([]);
  });

  test("uses the injected ShellRunner.runScript after containment", async () => {
    const base = await mkdtemp(join(tmpdir(), "lando-host-run-script-inject-"));
    try {
      const scriptPath = join(base, "say.bun.sh");
      await writeFile(scriptPath, "echo -n should-not-run\n");
      const recording = makeRecordingShell();
      const result = await Effect.runPromise(
        runHostScriptEffect(scriptPath, [base], { argv: ["a", "b"] }).pipe(
          Effect.provideService(ShellRunner, recording.shell),
        ),
      );
      expect(result).toEqual({ exitCode: 0, stdout: "recorded-script", stderr: "" });
      expect(recording.calls()).toEqual([]);
      expect(recording.runScriptCalls()).toEqual([{ path: await realpath(scriptPath), argv: ["a", "b"] }]);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});
