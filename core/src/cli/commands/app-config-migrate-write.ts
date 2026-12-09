import { withConfigRootResolution } from "@lando/engine/config/roots";
import { makeManagedFileTransactions } from "@lando/managed-file/transaction";
import { resolveLandoRoots } from "@lando/paths";
import { mapFailures } from "@lando/sdk/command-result";
import { ManagedFileTransactionError } from "@lando/sdk/errors";
import { emitLandofileYamlEither } from "@lando/sdk/landofile";
import type { ManagedFileTransactionGuard } from "@lando/sdk/services";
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

/** Dry-run inspects journals without locking; writes recover through ensureConsistent. */
export const honorMigrationJournal = (
  guard: (typeof ManagedFileTransactionGuard)["Service"],
  appRoot: string,
  dryRun: boolean,
) => {
  if (!dryRun) return guard.ensureConsistent(appRoot);
  return guard.pending(appRoot).pipe(
    Effect.flatMap((report) =>
      report === null
        ? Effect.void
        : Effect.fail(
            new ManagedFileTransactionError({
              reason: report.state === "blocked" ? "blocked" : "checkpoint",
              phase: "inspect",
              path: appRoot,
              cause: report.state === "blocked" ? "invariant" : "interrupted-checkpoint",
              remediation:
                report.action === "manual-resolution"
                  ? "Resolve the blocked transaction."
                  : "Re-run without --dry-run so recovery can complete.",
            }),
          ),
    ),
  );
};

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
  const { redactor } = yield* resolveSecretsRedactor({ sourceEnv: (yield* CliInvocation).env });
  const { env, coldConfig } = yield* CliInvocation;
  const roots = yield* withConfigRootResolution(() => coldConfig?.roots() ?? resolveLandoRoots({ env }));
  yield* makeManagedFileTransactions({
    journalRoot: () => roots.userDataRoot,
    privateFileAccess,
  })
    .run({
      appRoot,
      operations: [
        {
          kind: "write",
          path: CANONICAL_LANDOFILE,
          content,
          expectedBefore: {
            present: true,
            digest: new Bun.CryptoHasher("sha256").update(expectedBefore).digest("hex"),
          },
        },
      ],
    })
    .pipe(
      mapFailures(
        (error) =>
          new AppConfigMigrateCommitError({
            phase: error.phase,
            reason: error.reason,
            message: redactor.redactString(
              `Recipe migration transaction failed (${error.phase}/${error.reason}) at ${error.path}.`,
            ),
            remediation: redactor.redactString(error.remediation),
          }),
      ),
    );
});
