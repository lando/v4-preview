import { DataTransferError, SqlCommandFailedError, SqlDumpIncompatibleError } from "@lando/sdk/errors";
import { Option, Schema } from "effect";

const decodeWireFailure = Schema.decodeUnknownOption(
  Schema.Union([SqlCommandFailedError, DataTransferError, SqlDumpIncompatibleError]),
);

export const normalizeCommandFailure = (failure: unknown) =>
  failure instanceof SqlCommandFailedError ||
  failure instanceof DataTransferError ||
  failure instanceof SqlDumpIncompatibleError
    ? Option.some(failure)
    : decodeWireFailure(failure);

const ROUTINE_READ_DENIED =
  /^(?:mysqldump|mariadb-dump): [^'"`\r\n]* has insufficient privileges to SHOW CREATE (?:PROCEDURE|FUNCTION|PACKAGE(?: BODY)?)(?=[ \t\r\n]|$)/mu;

export const unreadableDumpRoutineError = (service: string, error: unknown, retry: string) => {
  const failure = Option.getOrUndefined(normalizeCommandFailure(error));
  if (
    failure?._tag !== "DataTransferError" ||
    failure.operation !== "execStream" ||
    failure.reason !== "exit" ||
    failure.exitCode === undefined ||
    failure.exitCode === 0
  )
    return undefined;
  if (!ROUTINE_READ_DENIED.test(failure.stderrTail ?? "")) return undefined;
  return new DataTransferError({
    ...failure,
    message: `The app database user cannot read a stored routine definition in ${service}.`,
    remediation: `Ask the routine owner or a database administrator to let the app database user read the routine definition, then retry ${retry}.`,
  });
};
