import { isAbsolute, resolve } from "node:path";
import { parseConfigPath } from "@lando/engine/config-write/selector";
import type { RendererIO } from "@lando/renderer/io";
import { CommandInputValidationError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import { stdinTerminalError } from "../command-stdio";
import {
  type ConfigFileInput,
  READ_LIMIT,
  decodeValueBytes,
  inputError,
  tooLargeError,
  unreadableError,
} from "./config-value-file-bytes";
import { readFileValue } from "./config-value-file-path";

const readStdinBytes = async (
  stream: ReadableStream<Uint8Array>,
  input: ConfigFileInput,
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
      if (done) return decodeValueBytes(bytes.subarray(0, total), input, "stdin");
      if (total + value.byteLength >= READ_LIMIT) {
        cancel();
        throw tooLargeError(input, "stdin");
      }
      bytes.set(value, total);
      total += value.byteLength;
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
};

type ConfigSource = ConfigFileInput & { readonly label: string };

const readStdinValue = Effect.fnUntraced(function* (input: ConfigSource, io: RendererIO) {
  const terminalError = () =>
    stdinTerminalError(input.command, {
      valueLabel: input.flag === "from-file" ? "a mapping" : "its value",
      remediation: `Pipe or redirect input, for example: producer | lando ${input.label} set ${input.flag === "from-file" ? "--from-file" : "<key.path> --value-file"} -`,
    });
  if (io.stdinIsTTY === true) return yield* Effect.fail(terminalError());
  const stream = yield* Effect.try({
    try: () => io.stdin,
    catch: () => unreadableError(input, "stdin"),
  });
  if (stream === undefined && process.stdin.isTTY === true) return yield* Effect.fail(terminalError());
  return yield* Effect.tryPromise({
    try: (signal) => readStdinBytes(stream ?? Bun.stdin.stream(), input, signal),
    catch: (cause) =>
      cause instanceof CommandInputValidationError ? cause : unreadableError(input, "stdin"),
  });
});

const readConfigSource = Effect.fnUntraced(function* (input: ConfigSource, path: string) {
  if (path === "")
    return yield* Effect.fail(
      inputError(
        input,
        "empty",
        `--${input.flag} requires a non-empty path.`,
        "Pass a file path, or - to read stdin.",
      ),
    );
  const { cwd, io } = yield* CliInvocation;
  if (path === "-") return yield* readStdinValue(input, io);
  const file = isAbsolute(path) ? path : resolve(cwd, path);
  const read = yield* Effect.tryPromise({
    try: (signal) => readFileValue({ ...input, file }, signal),
    catch: (cause) => (cause instanceof CommandInputValidationError ? cause : unreadableError(input, file)),
  });
  return "stdin" in read ? yield* readStdinValue(input, io) : read.value;
});

interface SetValueInput {
  readonly command: string;
  readonly label: string;
  readonly subcommand: string;
  readonly key?: string | undefined;
  readonly path?: string | undefined;
  readonly valueFile?: string | undefined;
  readonly fromFile?: string | undefined;
  readonly type?: string | undefined;
}

/** Read once before dispatch. A stale write can replay the captured input without rereading stdin. */
export const resolveConfigSetValue = Effect.fnUntraced(function* <
  T extends { readonly value?: string | undefined },
>(options: T, input: SetValueInput) {
  const { command, label, valueFile, fromFile } = input;
  const source: ConfigSource = { command, label, flag: fromFile === undefined ? "value-file" : "from-file" };
  if (fromFile !== undefined) {
    if (input.subcommand !== "set" || (command !== "app:config" && command !== "app:config:set"))
      return yield* Effect.fail(
        inputError(
          source,
          "unsupported",
          "--from-file only applies to app:config set.",
          "Use lando app:config set --from-file <path>.",
        ),
      );
    if (
      input.key !== undefined ||
      options.value !== undefined ||
      input.path !== undefined ||
      input.type !== undefined ||
      valueFile !== undefined
    )
      return yield* Effect.fail(
        inputError(
          source,
          "conflict",
          "--from-file supplies all keys and values.",
          "Omit the key, value, --path, --type and --value-file when using --from-file.",
        ),
      );
    const batchSource = yield* readConfigSource(source, fromFile);
    return { ...options, batchSource };
  }
  if (valueFile === undefined) {
    if (input.subcommand === "set" && options.value === undefined)
      return yield* Effect.fail(
        inputError(
          source,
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
        source,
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
        source,
        "conflict",
        "Pass either a value argument or --value-file, not both.",
        "Drop the value argument to read --value-file, or drop --value-file to use the argument.",
      ),
    );
  yield* Effect.fromResult(parseConfigPath(key, "", "set"));
  const value = yield* readConfigSource(source, valueFile);
  return { ...options, value, redactValue: true as const };
});
