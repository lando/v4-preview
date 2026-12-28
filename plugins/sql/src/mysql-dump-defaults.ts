import { mapStreamFailures } from "@lando/sdk/command-result";
import { type DataTransferError, SqlCommandFailedError } from "@lando/sdk/errors";
import { Effect, Stream } from "effect";
import type { SqlExec } from "./actions.ts";
import { checkedSqlExecution } from "./checked-execution.ts";
import { unreadableDumpRoutineError } from "./command-failure.ts";
import { MYSQL_DUMP_SANDBOX_LINE } from "./dump-completeness.ts";
import type { SqlCredentialSecrets } from "./environment.ts";
import { byteText } from "./mysql-statement-scanner.ts";

type MysqlDatabaseDefaults = { readonly charset: string; readonly collation: string };
type CommandContext = {
  readonly service: string;
  readonly command: ReadonlyArray<string>;
  readonly retry: string;
};

const DEFAULTS_ROW = /^([A-Za-z_][A-Za-z0-9_]{0,63})\t([A-Za-z_][A-Za-z0-9_]{0,63})\r?\n(?![\s\S])/u;
const DEFAULTS_LIMIT = 64 + 1 + 64 + 2;
const PREAMBLE_LIMIT = 4096;

const unexpectedOutput = (context: CommandContext, message: string) =>
  new SqlCommandFailedError({
    service: context.service,
    command: context.command,
    reason: "protocol",
    message,
    remediation: `Check that ${context.service} is using the expected MySQL or MariaDB tools, then retry ${context.retry}.`,
  });

export const readMysqlDatabaseDefaults = Effect.fn("Sql.readMysqlDatabaseDefaults")(function* (
  execution: ReturnType<SqlExec>,
  context: CommandContext & { readonly secrets: SqlCredentialSecrets },
) {
  const { service, command, retry, secrets } = context;
  let ascii = true;
  // Check bytes before the UTF-8 decoder can consume a leading BOM.
  const checked = execution.pipe(
    Stream.map((frame) => {
      if ("kind" in frame && frame.kind === "stdout" && frame.chunk.byteLength <= DEFAULTS_LIMIT)
        ascii &&= !frame.chunk.some((byte) => byte > 0x7f);
      return frame;
    }),
  );
  const { stdout } = yield* checkedSqlExecution(checked, {
    service,
    command,
    secrets,
    stdoutLimit: DEFAULTS_LIMIT,
    deadline: "30 seconds",
    remediation: `Check the database connection and logs for ${service}, then retry ${retry}.`,
  });
  const [, charset, collation] = DEFAULTS_ROW.exec(stdout) ?? [];
  if (
    !ascii ||
    charset === undefined ||
    collation === undefined ||
    charset.toUpperCase() === "NULL" ||
    collation.toUpperCase() === "NULL"
  )
    return yield* Effect.fail(
      unexpectedOutput(context, `Could not read the database defaults for ${service}.`),
    );
  return { charset, collation } satisfies MysqlDatabaseDefaults;
});

/** Edits only the native comment preamble; SQL and trailer bytes are always opaque. */
export const withMysqlDatabaseDefaults = <E, R>(
  source: Stream.Stream<Uint8Array, E, R>,
  defaults: MysqlDatabaseDefaults,
  context: CommandContext,
): Stream.Stream<Uint8Array, E | SqlCommandFailedError | DataTransferError, R> =>
  Stream.suspend(() => {
    const preamble = new Uint8Array(PREAMBLE_LIMIT);
    let length = 0;
    let lineStart = 0;
    let sawSignature = false;
    let inserted = false;
    let invalid = false;
    const discard = (): ReadonlyArray<Uint8Array> => {
      invalid = true;
      return [];
    };

    return source.pipe(
      mapStreamFailures((error, role) =>
        role === undefined
          ? (unreadableDumpRoutineError(context.service, error, context.retry) ?? error)
          : error,
      ),
      Stream.map((chunk): ReadonlyArray<Uint8Array> => {
        if (inserted) return [chunk];
        if (invalid) return [];
        for (const [index, byte] of chunk.entries()) {
          if (length === PREAMBLE_LIMIT) return discard();
          preamble[length++] = byte;
          if (byte !== 0x0a) continue;

          const line = preamble.subarray(lineStart, length);
          const text = byteText(line);
          if (!sawSignature) {
            if (lineStart !== 0 || !MYSQL_DUMP_SANDBOX_LINE.test(text)) {
              if (!/^-- (?:MySQL|MariaDB) dump [^\r\n]+\r?\n$/u.test(text)) return discard();
              sawSignature = true;
            }
          } else if (text === "\n" || text === "\r\n") {
            inserted = true;
            const alter = new TextEncoder().encode(
              `ALTER DATABASE CHARACTER SET ${defaults.charset} COLLATE ${defaults.collation};${text}`,
            );
            const output: Uint8Array[] = [preamble.subarray(0, length), alter];
            if (index + 1 < chunk.length) output.push(chunk.subarray(index + 1));
            return output;
          } else if (!/^--(?: [^\r\n]*)?\r?\n$/u.test(text)) {
            return discard();
          }
          lineStart = length;
        }
        return [];
      }),
      Stream.flattenIterable,
      // Drain rejected stdout so native failures win; the completeness check handles zero bytes.
      Stream.concat(
        Stream.suspend(() =>
          inserted || length === 0
            ? Stream.empty
            : Stream.fail(
                unexpectedOutput(context, `Could not read the native dump header for ${context.service}.`),
              ),
        ),
      ),
    );
  });
