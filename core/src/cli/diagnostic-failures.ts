import { ValidationIssuePath, formatValidationIssuePath } from "@lando/sdk/schema";
import { Schema } from "effect";

export const formatDiagnosticPath = (value: unknown): string | undefined =>
  Schema.is(ValidationIssuePath)(value) ? formatValidationIssuePath(value) : undefined;
