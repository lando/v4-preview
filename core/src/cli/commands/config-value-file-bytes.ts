import { CommandInputValidationError } from "@lando/sdk/errors";

const CONFIG_VALUE_FILE_MAX_BYTES = 1_048_576;

// One byte beyond the worst-case framing (BOM + CRLF) proves overflow.
export const READ_LIMIT = CONFIG_VALUE_FILE_MAX_BYTES + 3 + 2 + 1;

export const inputError = (
  command: string,
  reason: string,
  message: string,
  remediation: string,
): CommandInputValidationError =>
  new CommandInputValidationError({
    message,
    target: command,
    field: "value-file",
    kind: "flag",
    reason,
    remediation,
  });

export const tooLargeError = (command: string, source: string): CommandInputValidationError =>
  inputError(
    command,
    "too-large",
    `The value from ${source} exceeds the ${CONFIG_VALUE_FILE_MAX_BYTES}-byte limit.`,
    "Pass a smaller value, or edit the config file directly with the edit command.",
  );

export const unreadableError = (command: string, source: string): CommandInputValidationError =>
  inputError(
    command,
    "unreadable",
    `Could not read the value from ${source}.`,
    "Check the --value-file path and its permissions, then retry.",
  );

export const decodeValueBytes = (bytes: Uint8Array, command: string, source: string): string => {
  const start = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  let end = bytes.byteLength;
  if (end - start >= 2 && bytes[end - 2] === 0x0d && bytes[end - 1] === 0x0a) end -= 2;
  else if (end > start && (bytes[end - 1] === 0x0a || bytes[end - 1] === 0x0d)) end -= 1;
  const value = bytes.subarray(start, end);
  if (value.byteLength === 0)
    throw inputError(
      command,
      "empty-content",
      `The value from ${source} is empty.`,
      "Check the file or stdin producer. To set an empty string, replace --value-file and its path with '' --type string.",
    );
  if (value.byteLength > CONFIG_VALUE_FILE_MAX_BYTES) throw tooLargeError(command, source);
  if (value.includes(0))
    throw inputError(
      command,
      "nul-byte",
      `The value from ${source} contains a NUL byte, which a config file cannot store.`,
      "Pass a text value without NUL bytes.",
    );
  try {
    // The framing code stripped one BOM; a second one belongs to the value.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(value);
  } catch (cause) {
    if (!(cause instanceof TypeError)) throw cause;
    throw inputError(
      command,
      "invalid-utf8",
      `The value from ${source} is not valid UTF-8 text.`,
      "Pass a text value, or edit the config file directly with the edit command.",
    );
  }
};
