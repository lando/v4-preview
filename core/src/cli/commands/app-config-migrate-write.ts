import { mapFailures } from "@lando/sdk/command-result";
import { emitLandofileYamlEither } from "@lando/sdk/landofile";
import { Effect, Schema } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import { applyCheckedFileWrites } from "../../services/atomic-file-writes.ts";
import { CANONICAL_LANDOFILE } from "./app-config-recipe-analysis.ts";
import { resolveSecretsRedactor } from "./secrets-redactor";

export class AppConfigMigrateError extends Schema.TaggedError<AppConfigMigrateError>()(
  "AppConfigMigrateError",
  {
    message: Schema.String,
    reason: Schema.Literals([
      "unknown-recipe",
      "identity-mismatch",
      "confirmation-required",
      "encode-failed",
    ]),
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

export class AppConfigMigrateCommitError extends Schema.TaggedError<AppConfigMigrateCommitError>()(
  "AppConfigMigrateCommitError",
  {
    message: Schema.String,
    phase: Schema.String,
    reason: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

interface WriteRecipeMigrationRequest {
  readonly appRoot: string;
  readonly document: Record<string, unknown>;
  readonly expectedBefore: Uint8Array;
}

export const writeRecipeMigration = Effect.fnUntraced(function* ({
  appRoot,
  document,
  expectedBefore,
}: WriteRecipeMigrationRequest) {
  const content = yield* Effect.fromResult(emitLandofileYamlEither(document)).pipe(
    mapFailures(
      () =>
        new AppConfigMigrateError({
          reason: "encode-failed",
          message: "Cannot losslessly encode the migrated Landofile.",
          remediation: "Correct unsupported authoring values before retrying.",
        }),
    ),
  );
  const { env } = yield* CliInvocation;
  const { redactor } = yield* resolveSecretsRedactor({ sourceEnv: env });
  yield* applyCheckedFileWrites({
    appRoot,
    writes: [
      {
        path: CANONICAL_LANDOFILE,
        content,
        expectedBefore: {
          present: true,
          digest: new Bun.CryptoHasher("sha256").update(expectedBefore).digest("hex"),
        },
      },
    ],
  }).pipe(
    mapFailures(
      (error) =>
        new AppConfigMigrateCommitError({
          phase: error.phase,
          reason: error.reason,
          message: redactor.redactString(
            `Recipe migration write failed (${error.phase}/${error.reason}) at ${error.path}.`,
          ),
          remediation: redactor.redactString(error.remediation),
        }),
    ),
  );
});
