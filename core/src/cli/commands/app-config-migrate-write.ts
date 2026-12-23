import { withConfigRootResolution } from "@lando/engine/config/roots";
import { assertReadableRoot, ensureConsistentRoot } from "@lando/landofile/service";
import { publishSingleFile } from "@lando/managed-file/publish";
import { makeSnapshotBoundary } from "@lando/managed-file/snapshot-boundary";
import { resolveLandoRoots } from "@lando/paths";
import { mapFailures } from "@lando/sdk/command-result";
import { emitLandofileYamlEither } from "@lando/sdk/landofile";
import { PathsService } from "@lando/sdk/services";
import {
  type PrivateFileAccess,
  PrivateFileAccessError,
  PrivateFileAccessService,
} from "@lando/state-store/private-file-access";
import { Effect, Option, Schema } from "effect";
import { CliInvocation } from "../../runtime/invocation-context";
import { CANONICAL_LANDOFILE } from "./app-config-recipe-analysis.ts";
import { resolveSecretsRedactor } from "./secrets-redactor";

const fallbackPrivateFileAccess: PrivateFileAccess =
  process.platform === "win32"
    ? {
        enforce: async (path) => {
          throw new PrivateFileAccessError(path);
        },
        verify: async (path) => {
          throw new PrivateFileAccessError(path);
        },
      }
    : { enforce: async () => undefined, verify: async () => undefined };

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

export const invocationSnapshotBoundary = Effect.fnUntraced(function* (
  privateFileAccess?: PrivateFileAccess,
) {
  const pathsOpt = yield* Effect.serviceOption(PathsService);
  let userDataRoot: string;
  if (Option.isSome(pathsOpt)) {
    userDataRoot = pathsOpt.value.roots.userDataRoot;
  } else {
    const { env, coldConfig } = yield* CliInvocation;
    userDataRoot = (yield* withConfigRootResolution(() => resolveLandoRoots({ env, coldConfig })))
      .userDataRoot;
  }
  const accessOpt = yield* Effect.serviceOption(PrivateFileAccessService);
  const access =
    privateFileAccess ?? (Option.isSome(accessOpt) ? accessOpt.value : fallbackPrivateFileAccess);
  return makeSnapshotBoundary({
    journalRoot: () => userDataRoot,
    privateFileAccess: access,
  });
});

/** Dry-run inspects readiness without locking; writes recover any interrupted batch first. */
export const honorMigrationJournal = Effect.fnUntraced(function* (
  appRoot: string,
  dryRun: boolean,
  privateFileAccess?: PrivateFileAccess,
) {
  const snapshotBoundary = yield* invocationSnapshotBoundary(privateFileAccess);
  yield* dryRun
    ? assertReadableRoot(appRoot, { snapshotBoundary })
    : ensureConsistentRoot(appRoot, { snapshotBoundary });
});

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
  const content = yield* Effect.fromResult(emitLandofileYamlEither(document, { compactLists: true })).pipe(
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
