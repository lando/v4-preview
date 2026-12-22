import { classifyDatabaseClientResult } from "@lando/sdk/database-creds";
import type { ServiceStartError } from "@lando/sdk/errors";
import { DatabaseClientCheckState, type ServicePlan } from "@lando/sdk/schema";
import { Option, Schema } from "effect";
import { indicatesWatchLimitExhaustion } from "./log-tail.ts";

/** What a failed service's raw log lines prove about the failure. */
export interface StartLogFindings {
  /** The verdict on the service's own database login; absent for a service without one. */
  readonly databaseClient?: DatabaseClientCheckState;
  readonly watchLimitExhausted?: true;
}

/**
 * Classify raw lines before redaction rewrites them: a configured password equal to a word in the
 * rejection text (for example `Login` in SQL Server's `Login failed for user`) would otherwise
 * erase the signal the recovery advice depends on. Only the verdicts leave the caller's scope.
 */
export const startLogFindings = (
  service: Pick<ServicePlan, "connection"> | undefined,
  exitCode: number | undefined,
  lines: ReadonlyArray<string>,
): StartLogFindings => ({
  ...(service?.connection === undefined || exitCode === undefined || lines.length === 0
    ? {}
    : {
        databaseClient: classifyDatabaseClientResult(service.connection.family, {
          exitCode,
          stderr: lines.join("\n"),
        }),
      }),
  ...(indicatesWatchLimitExhaustion(lines) ? { watchLimitExhausted: true } : {}),
});

/** `ServiceStartError.operation` when an unmet dependency gate kept the service from starting. */
export const DEPENDENCY_GATE_OPERATION = "bringUp.schedule";

/** `ServiceStartError.details.startFailure`: the start's own container did not reach or keep running. */
export const StartFailure = Schema.Struct({
  status: Schema.Literals(["exited", "dead", "not-running"]),
  exitCode: Schema.optionalKey(Schema.Number),
  since: Schema.optionalKey(Schema.String),
  restartCount: Schema.optionalKey(Schema.Number),
  databaseClient: Schema.optionalKey(DatabaseClientCheckState),
  watchLimitExhausted: Schema.optionalKey(Schema.Literal(true)),
  /** The matched refusal's own advice; its finding is `ServiceStartError.dataVersion`. */
  dataVersionHint: Schema.optionalKey(Schema.String),
});
export type StartFailure = typeof StartFailure.Type;

const decodeDetails = Schema.decodeUnknownOption(Schema.Struct({ startFailure: StartFailure }));

/** The stopped-command evidence of a start failure; `undefined` for every other cause. */
export const startFailureEvidence = (error: ServiceStartError): StartFailure | undefined =>
  Option.getOrUndefined(decodeDetails(error.details))?.startFailure;
