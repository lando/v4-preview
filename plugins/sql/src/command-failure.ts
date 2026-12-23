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
