import { withConfigRootResolution } from "@lando/engine/config/roots";
import { assertReadableRoot, ensureConsistentRoot } from "@lando/landofile/service";
import { publishSingleFile } from "@lando/managed-file/publish";
import { resolveLandoRoots } from "@lando/paths";
import { mapFailures } from "@lando/sdk/command-result";
import { emitLandofileYamlEither } from "@lando/sdk/landofile";
import type { PrivateFileAccess } from "@lando/state-store/private-file-access";
import { Effect, Schema } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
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

/** Dry-run inspects readiness without locking; writes recover any interrupted batch first. */
export const honorMigrationJournal = (appRoot: string, dryRun: boolean) =>
  dryRun ? assertReadableRoot(appRoot) : ensureConsistentRoot(appRoot);

interface WriteRecipeMigrationRequest {
  readonly appRoot: string;
  readonly document: Record<string, unknown>;
  readonly expectedBefore: Uint8Array;
  readonly privateFileAccess: PrivateFileAccess;
}

export const writeRecipeMigration = Effect.fnUntraced(function* ({
  appRoot,
  document,
  expectedBefore,
  privateFileAccess,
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
  const { env, coldConfig } = yield* CliInvocation;
  const { redactor } = yield* resolveSecretsRedactor({ sourceEnv: env });
  const roots = yield* withConfigRootResolution(() => resolveLandoRoots({ env, coldConfig }));
  yield* publishSingleFile({
    appRoot,
    path: CANONICAL_LANDOFILE,
    content,
    expectedBefore: {
      present: true,
      digest: new Bun.CryptoHasher("sha256").update(expectedBefore).digest("hex"),
    },
    journalRoot: () => roots.userDataRoot,
    privateFileAccess,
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
