import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type ShellExecError, ShellScriptOutsideRootError, ToolingExecError } from "@lando/sdk/errors";
import type { AppPlanBase } from "@lando/sdk/schema";
import {
  EnvironmentValueResolver,
  ProcessRunner,
  type RuntimeProviderShape,
  type ShellCommandOptions,
  ShellRunner,
  type ShellScriptOptions,
  ToolingEngine,
  type ToolingEngineResult,
  type ToolingHostStep,
  type ToolingInvocation,
} from "@lando/sdk/services";
import { type Context, Effect, Layer } from "effect";

import { ExecutionAdmission, authorizeHost } from "../execution/admission.ts";
import { admittedShell, requireUnmanagedShell } from "../execution/shell-receiver.ts";
import { validateHostShellSteps } from "./host-shell-validation.ts";
import { ShellRedactionTokens } from "./shell-runner.ts";
import { streamArgvCommand } from "./shell-script-stream.ts";
import { recoverToolingShellResult } from "./tooling-shell-result.ts";

const HOST_SERVICE = ":host";
const LANDO_TOOLING_MARKER = "lando-tooling";

const wrapShellAsToolingError = (tool: string, shellError: ShellExecError): ToolingExecError =>
  new ToolingExecError({
    message: `Host tooling task ${tool} failed: ${shellError.message}`,
    tool,
    ...(shellError.exitCode === undefined ? {} : { exitCode: shellError.exitCode }),
    cause: shellError,
    remediation:
      shellError.remediation ??
      `Fix the host shell command for tooling.${tool} so it exits 0, then rerun the task.`,
  });

const missingHostStepsError = (tool: string): ToolingExecError =>
  new ToolingExecError({
    message: `Host tooling task ${tool} has no structural host steps to run.`,
    tool,
    remediation: `Add host: steps under tooling.${tool}.`,
  });

/**
 * Decode a provider-form command argv into a structural host step without spawning `sh`.
 * `["sh","-c",source,"lando-tooling",...argv]` drops the `$0` marker from its arguments;
 * plain argv arrays become argv steps.
 */
const decodeCommandToHostStep = (command: ReadonlyArray<string>): ToolingHostStep => {
  if (command.length >= 3 && command[0] === "sh" && command[1] === "-c") {
    return {
      kind: "shell",
      source: command[2] ?? "",
      argv: command.slice(command[3] === LANDO_TOOLING_MARKER ? 4 : 3),
    };
  }
  return { kind: "argv", argv: command };
};

/** Prefer explicit hostSteps; otherwise decode legacy commands structurally. */
export const resolveHostSteps = (invocation: ToolingInvocation): ReadonlyArray<ToolingHostStep> => {
  if (invocation.hostSteps !== undefined && invocation.hostSteps.length > 0) {
    return invocation.hostSteps;
  }
  return invocation.commands.map(decodeCommandToHostStep);
};

const hostStepCommand = (
  step: ToolingHostStep,
): { readonly source: string; readonly argv: ReadonlyArray<string> } => {
  switch (step.kind) {
    case "shell":
      return { source: step.source, argv: step.argv };
    case "argv":
      return { source: "", argv: step.argv };
    default:
      return step satisfies never;
  }
};

const hostRun = Effect.fn("ToolingEngine.run")(function* (
  shell: Context.Service.Shape<typeof ShellRunner>,
  invocation: ToolingInvocation,
  _plan: AppPlanBase,
  _provider: RuntimeProviderShape,
) {
  const steps = resolveHostSteps(invocation);
  const receiver = admittedShell(shell);
  // The shell runner refuses one bad step; checking them all first keeps an invocation all-or-nothing.
  yield* validateHostShellSteps(invocation.tool, steps);
  const admission = yield* ExecutionAdmission;
  // Direct host tooling may mix argv and shell steps. Check the known
  // operations before resolving values or dispatching any part of the task.
  if (admission !== undefined) {
    for (const kind of new Set(steps.map((step) => step.kind))) {
      yield* authorizeHost(kind === "shell" ? "host-shell" : "host-argv", invocation.cwd ?? "");
    }
  }
  const session = yield* (yield* EnvironmentValueResolver).openSession();
  const env = invocation.env === undefined ? undefined : yield* session.resolveEnvironment(invocation.env);
  if (steps.length === 0) return yield* Effect.fail(missingHostStepsError(invocation.tool));
  let exitCode = 0;
  let stdout = "";
  let stderr = "";
  for (const step of steps) {
    if (invocation.signal?.aborted) return yield* Effect.interrupt;
    const command = hostStepCommand(step);
    const cwd =
      step.kind === "argv" && admission !== undefined
        ? yield* authorizeHost("host-argv", invocation.cwd ?? "")
        : invocation.cwd;
    const options: ShellCommandOptions = {
      ...(cwd === undefined ? {} : { cwd }),
      ...(env === undefined ? {} : { env }),
      argv: command.argv,
      ...(invocation.stdinStream === undefined ? {} : { stdinStream: invocation.stdinStream }),
      ...(invocation.signal === undefined ? {} : { signal: invocation.signal }),
    };
    const result = yield* step.kind === "argv"
      ? streamArgvCommand(step.argv, options, {
          tool: invocation.tool,
          redaction: yield* ShellRedactionTokens,
        })
      : receiver
          .exec(command.source, options)
          .pipe(
            recoverToolingShellResult<ShellExecError, ToolingExecError>((cause) =>
              wrapShellAsToolingError(invocation.tool, cause),
            ),
          );
    stdout += result.stdout;
    stderr += result.stderr;
    exitCode = result.exitCode;
    if (exitCode !== 0) break;
  }
  const out: ToolingEngineResult = {
    tool: invocation.tool,
    service: invocation.service ?? HOST_SERVICE,
    exitCode,
    stdout,
    stderr,
  };
  return out;
}, Effect.scoped);

export const runHostToolingWith = (
  shell: Context.Service.Shape<typeof ShellRunner>,
  invocation: ToolingInvocation,
  plan: AppPlanBase,
  provider: RuntimeProviderShape,
) => hostRun(shell, invocation, plan, provider);

const makeHostToolingEngine = (
  shell: Context.Service.Shape<typeof ShellRunner>,
  resolver: Context.Service.Shape<typeof EnvironmentValueResolver>,
  runner: Context.Service.Shape<typeof ProcessRunner>,
) =>
  ToolingEngine.of({
    id: "host",
    run: (invocation: ToolingInvocation, plan: AppPlanBase, provider: RuntimeProviderShape) =>
      hostRun(shell, invocation, plan, provider).pipe(
        Effect.provideService(EnvironmentValueResolver, resolver),
        Effect.provideService(ProcessRunner, runner),
      ),
  });

export const layer = Layer.effect(
  ToolingEngine,
  Effect.gen(function* () {
    return makeHostToolingEngine(yield* ShellRunner, yield* EnvironmentValueResolver, yield* ProcessRunner);
  }),
);

const normalizeRoot = async (root: string): Promise<string> => {
  const resolved = await fs.realpath(root);
  return path.resolve(resolved);
};

const isWithinRoot = (target: string, root: string): boolean => {
  if (target === root) return true;
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return target.startsWith(prefix);
};

const outsideRootError = (
  scriptPath: string,
  permittedRoots: ReadonlyArray<string>,
  realpathValue?: string,
  cause?: unknown,
) =>
  new ShellScriptOutsideRootError({
    message: `Host shell script ${scriptPath} resolves outside the permitted base directories.`,
    path: scriptPath,
    ...(realpathValue === undefined ? {} : { realpath: realpathValue }),
    permittedRoots,
    remediation: "Move the script inside the app root and ensure no symlinks escape it.",
    ...(cause === undefined ? {} : { cause }),
  });

export const resolveScriptPath = (
  scriptPath: string,
  permittedRoots: ReadonlyArray<string>,
): Effect.Effect<string, ShellScriptOutsideRootError> =>
  Effect.tryPromise({
    try: async () => {
      if (permittedRoots.length === 0) {
        throw outsideRootError(scriptPath, permittedRoots);
      }
      let resolvedScript: string;
      try {
        resolvedScript = path.resolve(await fs.realpath(scriptPath));
      } catch (cause) {
        throw outsideRootError(scriptPath, permittedRoots, undefined, cause);
      }
      const normalizedRoots: string[] = [];
      for (const root of permittedRoots) {
        try {
          normalizedRoots.push(await normalizeRoot(root));
        } catch {
          // Skip a root that cannot be resolved; a script cannot be contained by a missing root.
        }
      }
      const contained = normalizedRoots.some((root) => isWithinRoot(resolvedScript, root));
      if (!contained) {
        throw outsideRootError(scriptPath, permittedRoots, resolvedScript);
      }
      return resolvedScript;
    },
    catch: (cause) =>
      cause instanceof ShellScriptOutsideRootError
        ? cause
        : outsideRootError(scriptPath, permittedRoots, undefined, cause),
  });

export const runHostScript = Effect.fn("ShellRunner.runHostScript")(function* (
  scriptPath: string,
  permittedRoots: ReadonlyArray<string>,
  options?: ShellScriptOptions,
) {
  yield* requireUnmanagedShell(options?.cwd);
  const resolved = yield* resolveScriptPath(scriptPath, permittedRoots);
  if (options?.signal?.aborted) return yield* Effect.interrupt;
  return yield* (yield* ShellRunner).runScript(resolved, options);
});
