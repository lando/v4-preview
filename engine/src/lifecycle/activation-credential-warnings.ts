import { RedactionService } from "@lando/redaction/service";
import { runProbeDetailed } from "@lando/sdk/probe";
import type { LandoCommandWarning } from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import {
  type DatabaseAdminSeedFailure,
  databaseAdminSeedRemedy,
} from "@lando/state-store/database-admin-seed-policy";
import { Duration, Effect, Option } from "effect";
import {
  ROOT_PRIVACY_REPAIR_ADVICE,
  rootPrivacyDefaultRoots,
  rootPrivacyRefusalIsEligible,
} from "../host/root-privacy-repair.ts";
import {
  type DatabaseCredentialCheckInput,
  checkDatabaseCredentials,
} from "../operations/database-credentials.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { resolveScopedHostEnv } from "../services/host-execution-context.ts";

type LoginContext = Extract<
  LandoCommandWarning,
  { code: "LANDO_DATABASE_CREDENTIALS_REJECTED" | "LANDO_DATABASE_MISSING" }
>["context"];

const observationWindowMs = 8_000;
const observationDelayMs = 250;

export interface AdminSeedUnavailableNotice {
  readonly failure: DatabaseAdminSeedFailure | undefined;
  readonly seedPath: string;
  /** The configured data root, so a refusal naming it can point at the directory repair. */
  readonly dataRoot: string;
}

/** Report one database administrator seed refusal with its path and the specific remedy. */
export const publishAdminSeedUnavailable = Effect.fn("Activation.publishAdminSeedUnavailable")(function* (
  notice: AdminSeedUnavailableNotice,
) {
  const redaction = yield* RedactionService;
  const profile = yield* redaction.forProfile("secrets");
  const { failure } = notice;
  const refusal = failure?._tag === "DatabaseAdminSeedRefusal" ? failure : undefined;
  const rawPath =
    refusal?.path ??
    (failure === undefined || failure._tag === "DatabaseAdminSeedRefusal" ? notice.seedPath : failure.path);
  const path = profile.redactString(rawPath);
  const reason =
    refusal?.reason ?? (failure?._tag === "DatabaseAdminSeedMissing" ? "missing" : "unavailable");
  const seedExists = failure?.seedExists === true;
  const seedNote = seedExists ? " Do not replace an existing seed." : "";
  const paths = Option.getOrUndefined(yield* Effect.serviceOption(PathsService));
  const env = yield* resolveScopedHostEnv();
  const defaultDataRoot =
    paths === undefined || env === undefined
      ? undefined
      : rootPrivacyDefaultRoots({ env, platform: paths.platform }).userDataRoot;
  const advice =
    refusal !== undefined &&
    rootPrivacyRefusalIsEligible({
      policy: "go-w",
      platform: paths?.platform ?? process.platform,
      path: refusal.path,
      configuredRoot: notice.dataRoot,
      defaultRoot: defaultDataRoot,
      reason: refusal.reason,
    })
      ? ` ${ROOT_PRIVACY_REPAIR_ADVICE}`
      : "";
  const remediation =
    refusal === undefined
      ? seedExists
        ? "Check ownership and permissions on db-admin/key.v1 in your Lando data directory, or restore the original seed from backup. Do not replace an existing seed."
        : "Check ownership and permissions on db-admin/key.v1 in your Lando data directory."
      : `${profile.redactString(databaseAdminSeedRemedy({ reason: refusal.reason, path }))}${seedNote}${advice}`;
  yield* publishCommandWarnings([
    {
      code: "LANDO_DATABASE_ADMIN_SEED_UNAVAILABLE",
      message:
        "Could not read or initialize the private database administrator seed. Lando will try the previous or desired administrator credentials without adopting lando_admin.",
      remediation,
      context: { reason, path },
    },
  ]);
});

export const observeUnmanagedCredentials = Effect.fn("Activation.observeUnmanagedCredentials")(function* (
  input: DatabaseCredentialCheckInput,
) {
  const { last } = yield* runProbeDetailed(
    {
      id: "unmanaged-database-credentials",
      // Attempts are at least one delay apart, so the window, not the count, ends the retries.
      policy: {
        maxAttempts: observationWindowMs / observationDelayMs + 1,
        delay: Duration.millis(observationDelayMs),
        timeout: Duration.millis(observationWindowMs),
      },
      classify: (outcomes) =>
        outcomes.length > 0 && outcomes.every(({ state }) => state === "unverified") ? "red" : "green",
    },
    checkDatabaseCredentials(input),
  );
  const finding = last?.value.find(({ state }) => state === "rejected" || state === "database-missing");
  if (finding === undefined) return;
  const { service, family, login, state, changedMembers } = finding;
  yield* publishCommandWarnings([
    {
      code: state === "rejected" ? "LANDO_DATABASE_CREDENTIALS_REJECTED" : "LANDO_DATABASE_MISSING",
      message:
        state === "rejected"
          ? `Service ${service} rejected the configured ${login} login for ${family}.`
          : `The configured database for ${service} is not accessible to the ${login} login for ${family}.`,
      remediation: `${
        state === "rejected"
          ? "Restore the previous creds or update the database account in your image."
          : "Restore the previous database name or make the configured database accessible in your image."
      } lando db:creds:apply does not manage custom images or launchers.`,
      context: {
        service,
        family,
        login,
        ...(changedMembers.length === 0
          ? {}
          : ({ changedMembers: changedMembers.join(",") } satisfies Partial<LoginContext>)),
      },
    },
  ]);
});
