import { isAbsolute, resolve } from "node:path";
import { parseConfigPath } from "@lando/engine/config-write/selector";
import type { RendererIO } from "@lando/renderer/io";
import { CommandInputValidationError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import { stdinTerminalError } from "../command-stdio";
import {
  READ_LIMIT,
  decodeValueBytes,
  inputError,
  tooLargeError,
  unreadableError,
} from "./config-value-file-bytes";
import { readFileValue } from "./config-value-file-path";

const readStdinBytes = async (
  stream: ReadableStream<Uint8Array>,
  command: string,
  signal: AbortSignal,
): Promise<string> => {
  signal.throwIfAborted();
  const reader = stream.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const bytes = new Uint8Array(READ_LIMIT);
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      // Cancel resolves pending reads as done; only real EOF ends a value.
      signal.throwIfAborted();
      if (done) return decodeValueBytes(bytes.subarray(0, total), command, "stdin");
      if (total + value.byteLength >= READ_LIMIT) {
        cancel();
        throw tooLargeError(command, "stdin");
      }
      bytes.set(value, total);
      total += value.byteLength;
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
};

const readStdinValue = Effect.fnUntraced(function* (input: SetValueInput, io: RendererIO) {
  const terminalError = () =>
    stdinTerminalError(input.command, {
      valueLabel: "its value",
      remediation: `Pipe or redirect the value, for example: producer | lando ${input.label} set <key.path> --value-file -`,
    });
  if (io.stdinIsTTY === true) return yield* Effect.fail(terminalError());
  const stream = io.stdin;
  if (stream === undefined && process.stdin.isTTY === true) return yield* Effect.fail(terminalError());
  return yield* Effect.tryPromise({
    try: (signal) => readStdinBytes(stream ?? Bun.stdin.stream(), input.command, signal),
    catch: (cause) =>
      cause instanceof CommandInputValidationError ? cause : unreadableError(input.command, "stdin"),
  });
});

interface SetValueInput {
  readonly command: string;
  readonly label: string;
  readonly subcommand: string;
  readonly key?: string | undefined;
  readonly path?: string | undefined;
  readonly valueFile?: string | undefined;
}

/** Resolve the value before dispatching to the same interpretation used for positional values. */
export const resolveConfigSetValue = Effect.fnUntraced(function* <
  T extends { readonly value?: string | undefined },
>(options: T, input: SetValueInput) {
  const { valueFile } = input;
  if (valueFile === undefined) {
    if (input.subcommand === "set" && options.value === undefined)
      return yield* Effect.fail(
        inputError(
          input.command,
          "required",
          `\`lando ${input.label} set\` requires a value or --value-file <path>.`,
          `Usage: \`lando ${input.label} set <key.path> <value>\` or \`lando ${input.label} set <key.path> --value-file <path>\` (- reads stdin).`,
        ),
      );
    return options;
  }
  if (input.subcommand !== "set")
    return yield* Effect.fail(
      inputError(
        input.command,
        "unsupported",
        `--value-file only applies to \`lando ${input.label} set\`.`,
        `Run \`lando ${input.label} set <key.path> --value-file <path>\`, or drop --value-file.`,
      ),
    );
  const key = input.key ?? input.path;
  if (key === undefined || key === "")
    return yield* Effect.fail(
      new CommandInputValidationError({
        message: `\`lando ${input.label} set\` requires a <key.path> before --value-file is read.`,
        target: input.command,
        field: "key",
        kind: "arg",
        reason: "required",
        remediation: `Usage: \`lando ${input.label} set <key.path> --value-file <path>\` (- reads stdin).`,
      }),
    );
  if (options.value !== undefined)
    return yield* Effect.fail(
      inputError(
        input.command,
        "conflict",
        "Pass either a value argument or --value-file, not both.",
        "Drop the value argument to read --value-file, or drop --value-file to use the argument.",
      ),
    );
  if (valueFile === "")
    return yield* Effect.fail(
      inputError(
        input.command,
        "empty",
        "--value-file requires a non-empty path.",
        "Pass a file containing the value, or - to read stdin.",
      ),
    );
  yield* Effect.fromResult(parseConfigPath(key, "", "set"));
  const { cwd, io } = yield* CliInvocation;
  if (valueFile === "-") {
    const value = yield* readStdinValue(input, io);
    return { ...options, value, redactValue: true as const };
  }
  const file = isAbsolute(valueFile) ? valueFile : resolve(cwd, valueFile);
  const read = yield* Effect.tryPromise({
    try: (signal) => readFileValue({ file, command: input.command }, signal),
    catch: (cause) =>
      cause instanceof CommandInputValidationError ? cause : unreadableError(input.command, file),
  });
  const value = "stdin" in read ? yield* readStdinValue(input, io) : read.value;
  return { ...options, value, redactValue: true as const };
});
