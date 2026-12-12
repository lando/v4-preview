import {
  type ExecAppError,
  type ExecAppServices,
  execApp,
  execAppRedactionTokens,
} from "@lando/engine/operations/exec";
import { LogsAppResult, followLogsApp, logsApp } from "@lando/engine/operations/logs";
import { buildLogsApp } from "@lando/engine/operations/logs-build";
import { commandCompletionFromExitCode } from "@lando/sdk/command-result";
import { CommandInputValidationError, NotImplementedError } from "@lando/sdk/errors";
import { ExecAppResult, StreamFrame } from "@lando/sdk/schema";
import { Effect } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import { builtInMeta } from "../built-in-command-meta";
import { renderExecAppResult } from "../commands/exec";
import { renderLogsAppResult } from "../commands/logs";
import { ShellAppResult, renderShellAppResult, shellApp } from "../commands/shell";
import { resolveCliExecHostIo, withInheritedStdinRawMode } from "../exec-host-io";
import { serviceLoginShellCommand, withSessionNoHistoryEnv } from "../service-login-shell";
import { extractSpecParsedArgv } from "../spec/command-boundary";
import { type LandoCommandSpec, extractSpecAbortSignal } from "../spec/command-spec";
import { isMachineResultFormat } from "../spec/format-capabilities";
import {
  booleanFlag,
  commandResultFormat,
  specArgsOf,
  specFlagsOf,
  stringFlag,
} from "../spec/input-coercion";
import {
  logBuildConflictFromInput,
  logBuildFromInput,
  logFollowFromInput,
  logLinesToStreamFrames,
  logOptionsFromInput,
  logSignalFromInput,
  logTimestampsFromInput,
  redactLogLineStreams,
} from "./shared";

export const execInputUsesCliHostIo = (input: unknown): boolean =>
  typeof input === "object" && input !== null && "hostIo" in input && input.hostIo === "cli";

/**
 * An exec call attaches the keyboard when it is a person at a terminal, unless
 * the caller detached it. A machine format, MCP call, or any other structured
 * caller never attaches one.
 */
const execKeyboardInteractive = (input: {
  readonly flags: Readonly<Record<string, unknown>>;
  readonly machine: boolean;
  readonly stdinIsTTY: boolean;
  readonly stdoutIsTTY: boolean;
}): boolean =>
  !input.machine &&
  (booleanFlag(input.flags, "interactive") ||
    (!booleanFlag(input.flags, "no-interactive") && input.stdinIsTTY && input.stdoutIsTTY));

const execInteractiveConflict = (
  flags: Readonly<Record<string, unknown>>,
): CommandInputValidationError | undefined =>
  booleanFlag(flags, "interactive") && booleanFlag(flags, "no-interactive")
    ? new CommandInputValidationError({
        message: "lando exec: --interactive cannot be combined with --no-interactive.",
        target: "app:exec",
        field: "interactive",
        kind: "flag",
        reason: "conflict",
        remediation: "Keep --interactive to attach your terminal keyboard, or --no-interactive to detach it.",
      })
    : undefined;

const cliSeparatorAt = (input: unknown): number =>
  typeof input === "object" &&
  input !== null &&
  "separatorAt" in input &&
  typeof input.separatorAt === "number"
    ? input.separatorAt
    : -1;

export const execSpec: LandoCommandSpec<ExecAppResult, ExecAppError, ExecAppServices> = {
  ...builtInMeta("app:exec"),
  resultSchema: ExecAppResult,
  streaming: StreamFrame,
  streamingMode: "live",
  quietInterruption: true,
  validateInput: (input) => execInteractiveConflict(specFlagsOf(input)),
  run: Effect.fn("ExecCommand.run")(function* (input: unknown) {
    const invocation = yield* CliInvocation;
    const flags = specFlagsOf(input);
    const user = stringFlag(flags, "user");
    const service = stringFlag(flags, "service");
    const cwd = stringFlag(flags, "cwd");
    const parsedArgv = extractSpecParsedArgv(input);
    const namedCommand = specArgsOf(input).command;
    const command =
      parsedArgv.length > 0
        ? parsedArgv
        : Array.isArray(namedCommand)
          ? namedCommand.filter((arg): arg is string => typeof arg === "string")
          : [];
    const machine = isMachineResultFormat(commandResultFormat(input));
    const signal = extractSpecAbortSignal(input);
    const base = {
      ...(signal === undefined ? {} : { signal }),
      command,
      ...(execInputUsesCliHostIo(input) ? { cliSeparatorAt: cliSeparatorAt(input) } : {}),
      ...(service === undefined ? {} : { service }),
      ...(user === undefined ? {} : { user }),
      ...(cwd === undefined ? {} : { cwd }),
    };
    const nonInteractive =
      typeof input === "object" &&
      input !== null &&
      "interaction" in input &&
      input.interaction === "non-interactive";
    if (!execInputUsesCliHostIo(input) || nonInteractive)
      return yield* execApp({ ...base, tty: false, interactive: false });
    const interactive = execKeyboardInteractive({
      flags,
      machine,
      stdinIsTTY: invocation.io.stdinIsTTY === true,
      stdoutIsTTY: invocation.io.stdoutIsTTY === true,
    });
    const resolved = resolveCliExecHostIo({
      invocation,
      base,
      machine,
      interactive,
      ttyRequested: invocation.io.stdoutIsTTY === true,
    });
    return yield* withInheritedStdinRawMode(resolved.rawMode, execApp(resolved.options));
  }),
  streamFrames: (result) => {
    const frames = [];
    if (result.stdout !== undefined && result.stdout.length > 0)
      frames.push({ _tag: "stdout" as const, service: result.service, chunk: result.stdout });
    if (result.stderr !== undefined && result.stderr.length > 0)
      frames.push({ _tag: "stderr" as const, service: result.service, chunk: result.stderr });
    return frames;
  },
  redactionTokens: execAppRedactionTokens,
  completion: (result) => commandCompletionFromExitCode(result.exitCode),
  render: (result) => renderExecAppResult(result),
};

const subsystemDeferred = (kind: "subsystem" | "sidecar"): NotImplementedError =>
  new NotImplementedError({
    message: `\`lando ssh --${kind}\`: SSH ${kind} is not supported. Default ssh is provider-exec TTY command behavior only.`,
    commandId: "app:ssh",
    remediation:
      "Drop the unsupported flag. `lando ssh` runs the default service login shell (bash when present, otherwise sh) inside the selected service via provider-exec.",
  });

export const sshSpec: LandoCommandSpec<ExecAppResult, ExecAppError | NotImplementedError, ExecAppServices> = {
  ...builtInMeta("app:ssh"),
  resultSchema: ExecAppResult,
  streaming: StreamFrame,
  streamingMode: "live",
  quietInterruption: true,
  run: Effect.fn("SshCommand.run")(function* (input: unknown) {
    const invocation = yield* CliInvocation;
    const flags = specFlagsOf(input);
    const parsedArgv = extractSpecParsedArgv(input);
    if (stringFlag(flags, "subsystem") !== undefined)
      return yield* Effect.fail(subsystemDeferred("subsystem"));
    if (booleanFlag(flags, "sidecar")) return yield* Effect.fail(subsystemDeferred("sidecar"));
    const service = stringFlag(flags, "service");
    const user = stringFlag(flags, "user");
    const machine = isMachineResultFormat(commandResultFormat(input));
    const signal = extractSpecAbortSignal(input);
    const base = {
      ...(signal === undefined ? {} : { signal }),
      command: serviceLoginShellCommand(parsedArgv),
      ...(booleanFlag(flags, "no-history") ? { env: withSessionNoHistoryEnv({}) } : {}),
      ...(service === undefined ? {} : { service }),
      ...(user === undefined ? {} : { user }),
    };
    if (!execInputUsesCliHostIo(input)) return yield* execApp({ ...base, interactive: false, tty: false });
    const resolved = resolveCliExecHostIo({
      invocation,
      base,
      machine,
      interactive: !machine && invocation.io.stdinIsTTY === true,
      ttyRequested: true,
    });
    return yield* withInheritedStdinRawMode(resolved.rawMode, execApp(resolved.options));
  }),
  completion: (result) => commandCompletionFromExitCode(result.exitCode),
  render: (result) => renderExecAppResult(result),
};

export const appShellSpec: LandoCommandSpec<ShellAppResult> = {
  ...builtInMeta("app:shell"),
  resultSchema: ShellAppResult,
  // A host shell finishes its own line; only a service shell runs the user's process.
  quietInterruption: (input) => stringFlag(specFlagsOf(input), "service") !== undefined,
  run: (input) => {
    const flags = specFlagsOf(input);
    const service = stringFlag(flags, "service");
    const signal = extractSpecAbortSignal(input);
    return shellApp({
      host: booleanFlag(flags, "host"),
      noHistory: booleanFlag(flags, "no-history"),
      noInteractive: booleanFlag(flags, "no-interactive"),
      ...(signal === undefined ? {} : { signal }),
      ...(service === undefined ? {} : { service }),
    });
  },
  completion: (result) => commandCompletionFromExitCode(result.exitCode),
  render: renderShellAppResult,
};

export interface LogsFlags {
  readonly service?: ReadonlyArray<string>;
  readonly build?: boolean;
  readonly follow?: boolean;
  readonly timestamps?: boolean;
  readonly tail?: number;
  readonly since?: string;
  readonly source?: string;
  readonly "no-viewer"?: boolean;
}

export const logsOptionsFromInput = (input: unknown): Parameters<typeof logsApp>[0] => {
  const source = stringFlag(specFlagsOf(input), "source");
  return {
    ...logOptionsFromInput(input),
    ...(source === undefined ? {} : { source }),
  };
};

export const logsFollowFromInput = (input: unknown): boolean => logFollowFromInput(input);

export const logsSpec: LandoCommandSpec<LogsAppResult> = {
  ...builtInMeta("app:logs"),
  resultSchema: LogsAppResult,
  streaming: StreamFrame,
  streamingMode: (input) => (logsFollowFromInput(input) ? "live" : undefined),
  run: (input) => {
    const conflict = logBuildConflictFromInput(input);
    if (conflict !== undefined) return Effect.fail(conflict);
    if (logBuildFromInput(input)) {
      const options = logOptionsFromInput(input);
      return buildLogsApp({
        ...(options.services === undefined ? {} : { services: options.services }),
        ...(options.tail === undefined ? {} : { tail: options.tail }),
      }).pipe(Effect.flatMap(redactLogLineStreams));
    }
    const options = logsOptionsFromInput(input);
    if (!logsFollowFromInput(input)) return logsApp(options).pipe(Effect.flatMap(redactLogLineStreams));
    const signal = logSignalFromInput(input);
    return followLogsApp({
      ...options,
      follow: true,
      timestamps: logTimestampsFromInput(input),
      ...(signal === undefined ? {} : { signal }),
    });
  },
  streamFrames: logLinesToStreamFrames,
  render: (result, input) =>
    renderLogsAppResult(result, {
      buildOutput: logBuildFromInput(input),
      timestamps: logTimestampsFromInput(input),
    }),
};
