import { quoteShellPath } from "@lando/paths/shell-quote";
import { RedactionService } from "@lando/redaction/service";
import { mapFailures } from "@lando/sdk/command-result";
import { ExecutionPolicyError, ToolingExecError } from "@lando/sdk/errors";
import {
  type ProcessResult,
  ProcessRunner,
  type ProcessSpawnOptions,
  type ShellCommandOptions,
  type ShellScriptOptions,
  StreamFrameSink,
  type StreamFrameSinkShape,
  collectExecStream,
} from "@lando/sdk/services";
import { Effect, Option, Stream } from "effect";
import { ExecutionAdmission, authorizeHost, isAdmissionError } from "../execution/admission.ts";
import { recheckShellDirectory } from "../execution/shell-receiver.ts";
import { processExitUnobserved } from "../operations/exec-stream-drain.ts";
import {
  type CapturedHostExecutionContext,
  captureScopedHostExecutionContext,
} from "./host-execution-context.ts";
import type { ProcessRedactionCarrier } from "./process-runner.ts";
import * as BunProcessRunner from "./process-runner.ts";
import { runnerEnvRedaction } from "./runner-redaction.ts";

// Preparation and pre-process observers can outlive the owner. Recheck on
// subscription and dispatch the exact request bound by withPreparedProcess.
const checkedArgvStream = (
  runner: ProcessRunner["Service"],
  request: ProcessSpawnOptions,
  requested: string,
  canonical: string,
) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const current = yield* authorizeHost("host-argv", requested);
      if (current !== canonical || current !== request.cwd)
        return yield* new ExecutionPolicyError({
          message: "The authorized host directory changed before dispatch.",
          remediation: "Retry with a stable, authorized working directory.",
        });
      return runner.streamWithExit(request);
    }),
  );

export const streamArgvCommand = Effect.fnUntraced(function* (
  argv: readonly string[],
  options: ShellCommandOptions,
  execution: { readonly tool: string; readonly redaction: ProcessRedactionCarrier },
) {
  const [cmd, ...args] = argv;
  if (cmd === undefined || cmd.length === 0)
    return yield* Effect.fail(
      new ToolingExecError({
        tool: execution.tool,
        message: `Host tooling task ${execution.tool} has an empty executable.`,
        remediation: "Set the first argv element to the host executable to run.",
      }),
    );
  const requested = options.cwd ?? "";
  const canonical =
    (yield* ExecutionAdmission) === undefined ? undefined : yield* authorizeHost("host-argv", requested);
  const cwd = canonical ?? options.cwd;
  const input = {
    cmd,
    args,
    ...(cwd === undefined ? {} : { cwd }),
    ...(options.env === undefined ? {} : { env: { ...options.env } }),
    ...(options.stdinStream === undefined ? {} : { stdinStream: options.stdinStream }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };
  const context = yield* captureScopedHostExecutionContext(input);
  const processRunner = yield* Effect.serviceOption(ProcessRunner);
  if (processRunner._tag === "None")
    return yield* Effect.fail(
      new ToolingExecError({
        tool: execution.tool,
        message: "ProcessRunner is unavailable for host argv execution.",
        remediation: "Provide ProcessRunner in the host tooling runtime.",
      }),
    );
  return yield* BunProcessRunner.withProcessRedactionTokens(
    execution.redaction,
    Effect.gen(function* () {
      const redactor = yield* BunProcessRunner.redactorForInput(context);
      const redaction = yield* Effect.serviceOption(RedactionService);
      if (redaction._tag === "Some") {
        const tiers = yield* runnerEnvRedaction(execution.redaction, context);
        yield* redaction.value.registerValues([...execution.redaction.substring, ...tiers.substring]);
        yield* redaction.value.registerValues(tiers.wholeToken, { match: "whole-token" });
      }
      const sink = yield* Effect.serviceOption(StreamFrameSink);
      return yield* BunProcessRunner.withPreparedProcess(
        input,
        (runner, request) =>
          Effect.gen(function* () {
            const event = {
              cmd,
              args,
              ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
              ...(input.env === undefined ? {} : { env: input.env }),
            };
            yield* BunProcessRunner.publishRedactedProcessEvent(context, {
              ...event,
              _tag: "pre-process-exec",
            });
            const stream =
              canonical === undefined
                ? runner.streamWithExit(request)
                : checkedArgvStream(runner, request, requested, canonical);
            const result = yield* collectExecStream(stream, sink, {
              signal: options.signal,
              failure: processExitUnobserved,
            });
            const output = {
              exitCode: result.exitCode,
              stdout: redactor.redactString(result.stdout ?? ""),
              stderr: redactor.redactString(result.stderr ?? ""),
            };
            yield* BunProcessRunner.publishRedactedProcessEvent(context, {
              ...event,
              ...output,
              _tag: "post-process-exec",
            });
            return output;
          }),
        context,
      ).pipe(
        Effect.provideService(ProcessRunner, processRunner.value),
        mapFailures((cause) =>
          isAdmissionError(cause)
            ? cause
            : new ToolingExecError({
                tool: execution.tool,
                message: redactor.redactString(
                  `Host tooling task ${execution.tool} failed: ${cause.message}`,
                ),
                remediation: redactor.redactString(cause.remediation),
                cause: redactor.redactValue(cause),
              }),
        ),
      );
    }),
  );
}, Effect.scoped);

// Scripts run on Lando's own binary as Bun, and Bun Shell exports BUN_BE_BUN and the
// no-orphans flag to every command with no way to unset them. A nested `lando` would run
// as Bun and reap its own detached workers, so only `lando` goes through a launcher that
// clears both. Other commands keep them: Bun Shell's `bun` fallback needs BUN_BE_BUN.

export const streamBunScript = Effect.fnUntraced(function* (
  path: string,
  options: ShellScriptOptions | undefined,
  output: {
    readonly sink: StreamFrameSinkShape | undefined;
    readonly context: CapturedHostExecutionContext;
    readonly redaction?: ProcessRedactionCarrier;
  },
) {
  const sink = Option.fromUndefinedOr(output.sink);
  const input = {
    cmd: output.context.runtime.execPath,
    args: [...(output.context.platform === "win32" ? [] : ["--no-orphans"]), path, ...(options?.argv ?? [])],
    ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
    env: { ...options?.env, BUN_BE_BUN: "1" },
    ...(options?.hostIo === undefined ? {} : { inheritStdin: true }),
    ...(options?.signal === undefined ? {} : { signal: options.signal }),
    ...(options?.capture === true ? { capture: true } : {}),
  };
  const run = BunProcessRunner.withPreparedProcess(
    input,
    (runner, request) =>
      options?.capture === true
        ? runner.run(request)
        : collectExecStream(runner.streamWithExit(request), sink, {
            signal: options?.signal,
            failure: processExitUnobserved,
          }).pipe(
            Effect.map(
              ({ exitCode, stdout, stderr }): ProcessResult => ({
                exitCode,
                stdout: stdout ?? "",
                stderr: stderr ?? "",
              }),
            ),
          ),
    { ...output.context, env: { ...output.context.env, BUN_BE_BUN: "1" } },
  );
  const result = yield* output.redaction === undefined
    ? run
    : BunProcessRunner.withProcessRedactionTokens(output.redaction, run);
  return result;
}, Effect.scoped);

export const streamBunCommand = Effect.fnUntraced(function* (
  command: string,
  options: ShellCommandOptions | undefined,
  execution: {
    readonly sink: Option.Option<StreamFrameSinkShape>;
    readonly context: CapturedHostExecutionContext;
    readonly redaction?: ProcessRedactionCarrier;
  },
) {
  const source = [command, ...(options?.argv ?? []).map(quoteShellPath)].join(" ");
  const input = {
    cmd: execution.context.runtime.execPath,
    args: [...(execution.context.platform === "win32" ? [] : ["--no-orphans"]), "exec", source],
    env: { ...options?.env, BUN_BE_BUN: "1" },
    ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options?.signal === undefined ? {} : { signal: options.signal }),
    ...(options?.stdinStream === undefined ? {} : { stdinStream: options.stdinStream }),
    ...(options?.capture === true ? { capture: true } : {}),
  };
  const carrier: ProcessRedactionCarrier = {
    ...execution.redaction,
    substring: [source, ...(execution.redaction?.substring ?? [])],
  };
  const result = yield* BunProcessRunner.withProcessRedactionTokens(
    carrier,
    BunProcessRunner.withPreparedProcess(
      input,
      (runner, request) =>
        Effect.gen(function* () {
          yield* recheckShellDirectory(options?.cwd, request.cwd);
          if (options?.capture === true) return yield* runner.run(request);
          const result = yield* collectExecStream(runner.streamWithExit(request), execution.sink, {
            signal: options?.signal,
            failure: processExitUnobserved,
          });
          return { exitCode: result.exitCode, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
        }),
      { ...execution.context, env: { ...execution.context.env, BUN_BE_BUN: "1" } },
    ),
  );
  return result;
}, Effect.scoped);
