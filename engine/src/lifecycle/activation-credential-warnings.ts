import { runProbeDetailed } from "@lando/sdk/probe";
import type { LandoCommandWarning } from "@lando/sdk/schema";
import { Duration, Effect } from "effect";
import {
  type DatabaseCredentialCheckInput,
  checkDatabaseCredentials,
} from "../operations/database-credentials.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";

type LoginContext = Extract<
  LandoCommandWarning,
  { code: "LANDO_DATABASE_CREDENTIALS_REJECTED" | "LANDO_DATABASE_MISSING" }
>["context"];

const observationWindowMs = 8_000;
const observationDelayMs = 250;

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
