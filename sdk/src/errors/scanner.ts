import { Schema } from "effect";

const Remediation = Schema.NonEmptyString.check(Schema.isPattern(/\S/u));

export class ScannerError extends Schema.TaggedError<ScannerError>()("ScannerError", {
  message: Schema.String,
  scannerId: Schema.String,
  remediation: Remediation,
  cause: Schema.optional(Schema.Unknown),
}) {}
