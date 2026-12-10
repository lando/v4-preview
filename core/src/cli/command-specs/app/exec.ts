import {
  type ExecAppError,
  type ExecAppServices,
  execApp,
  execAppRedactionTokens,
} from "@lando/engine/operations/exec";
import { commandCompletionFromExitCode } from "@lando/sdk/command-result";
import { CommandInputValidationError } from "@lando/sdk/errors";
import { ExecAppResult, StreamFrame } from "@lando/sdk/schema";
import { Effect } from "effect";
import { CliInvocation } from "../../../runtime/invocation-context";
import { renderExecAppResult } from "../../commands/exec";
import { resolveCliExecHostIo, withInheritedStdinRawMode } from "../../exec-host-io";
import { isMachineResultFormat } from "../../format-flags";
import { type LandoCommandSpec, extractSpecAbortSignal } from "../../spec/command-base";
import { extractSpecParsedArgv } from "../../spec/command-boundary";
import {
  booleanFlag,
  commandResultFormat,
  specArgsOf,
  specFlagsOf,
  stringFlag,
} from "../../spec/input-coercion";
import { Args, Flags } from "../../spec/metadata";

export const execInputUsesCliHostIo = (input: unknown): boolean =>
  typeof input === "object" && input !== null && "hostIo" in input && input.hostIo === "cli";

const execFlags = {
  service: Flags.string({
    char: "s",
    description: "Service to run the command in (default: the primary service).",
  }),
  user: Flags.string({ char: "u", description: "User to run the command as inside the service." }),
  cwd: Flags.string({ description: "Working directory inside the service." }),
  interactive: Flags.boolean({
    char: "i",
    description:
      "Attach your terminal keyboard to the command (default when stdin and stdout are terminals). Piped stdin is always attached.",
  }),
  "no-interactive": Flags.boolean({
    description: "Keep your terminal keyboard detached, even on a terminal. Piped stdin is still attached.",
  }),
};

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

// Where the user typed `--` among the command words, or -1 without one.
const cliSeparatorAt = (input: unknown): number =>
  typeof input === "object" &&
  input !== null &&
  "separatorAt" in input &&
  typeof input.separatorAt === "number"
    ? input.separatorAt
    : -1;

export const execSpec: LandoCommandSpec<ExecAppResult, ExecAppError, ExecAppServices> = {
  resultSchema: ExecAppResult,
  id: "app:exec",
  helpGroup: "common",
  mcpAllowed: true,
  summary: "Run a command in a Lando service.",
  namespace: "app",
  topLevelAlias: true,
  bootstrap: "app",
  strict: false,
  usage: "[--service SERVICE | SERVICE] -- [COMMAND...]",
  examples: ["lando exec -- echo hello", "lando exec -s db -- psql", "lando exec appserver -- echo hello"],
  flags: execFlags,
  args: {
    command: Args.string({
      name: "command",
      multiple: true,
      description: "Command argv after `--`. An optional service name may come first.",
    }),
  },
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
  streamFrames: (value) => {
    const result = value;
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
