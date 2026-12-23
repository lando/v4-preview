import {
  dataVersionRemediation,
  startupLogsCommand,
  startupRetryCommand,
} from "@lando/container-runtime/data-version-diagnostic";
import { listenerAuthorityAction, listenerDiagnostic } from "@lando/container-runtime/listener-diagnostic";
import { parkRefusal, parkSuggestion } from "@lando/container-runtime/parking";
import { type StartLogFindings, startFailureEvidence } from "@lando/container-runtime/start-failure";
import type { DatabaseClientCheckState } from "@lando/sdk/database-creds";
import { ServiceNotReadyError, type ServiceStartError } from "@lando/sdk/errors";
import {
  type AppPlanBase,
  type DatabaseConnection,
  type ListenerObservation,
  type ServiceDataVersionFinding,
  ServiceName,
} from "@lando/sdk/schema";
import type { Redactor } from "@lando/sdk/secrets";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { databaseCredentialGuide } from "./database-credentials.ts";

/** A classified login rejection adds credential recovery advice; an unproven state adds none. */
const credentialRemediation = (
  connection: DatabaseConnection | undefined,
  state: DatabaseClientCheckState | undefined,
): string => {
  if (connection === undefined || state === undefined) return "";
  if (state !== "rejected" && state !== "database-missing") return "";
  return ` Check that the database credentials and database name match the running service, then retry the same command with the same selection. See ${databaseCredentialGuide(connection.family)}.`;
};

interface FailedService {
  readonly provider: Pick<RuntimeProviderShape, "id">;
  readonly plan: AppPlanBase;
  readonly service: ServiceName;
}

interface NotReadyEvidence extends StartLogFindings {
  readonly reason: ServiceNotReadyError["reason"];
  readonly state?: string | undefined;
  readonly exitCode?: number | undefined;
  readonly attempts?: number | undefined;
  readonly lastStatus?: string | undefined;
  /** Another run of the service took the place of the one Lando was waiting for. */
  readonly replaced?: true | undefined;
  readonly listener?: ListenerObservation | undefined;
  readonly dataVersion?: { readonly finding: ServiceDataVersionFinding; readonly hint?: string } | undefined;
  readonly logTail?: ServiceNotReadyError["logTail"];
}

/** Only a terminal state shows that a command stopped, or no state, when the provider could only say "not running". */
export const commandStopped = ({
  reason,
  state,
}: Pick<ServiceNotReadyError, "reason"> & { readonly state?: string | undefined }): boolean =>
  reason === "not-running" && (state === undefined || state === "exited" || state === "dead");

const notReadyMessage = (
  { plan, service }: FailedService,
  evidence: NotReadyEvidence,
  finding: string | undefined,
): string => {
  const { reason, state, exitCode, replaced } = evidence;
  if (commandStopped(evidence))
    return exitCode === undefined
      ? `Service ${service} stopped: its command is no longer running.`
      : `Service ${service} stopped: its command exited with code ${exitCode}.`;
  if (reason === "not-running") {
    if (replaced === true)
      return `Service ${service} was restarted or replaced while Lando waited for it to be ready.`;
    return state === "running"
      ? `Service ${service} is still running, but Lando expected its command to finish.`
      : `Service ${service} is not running (container state: ${state}).`;
  }
  const retained =
    plan.extensions["@lando/core/scratch"] === undefined ? " The applied app has been retained." : "";
  return `Service ${service} is not ready (${reason})${finding === undefined ? "" : `: ${finding}`}.${retained}`;
};

/** The one wording of a service that is not ready, for evidence gathered during or after apply. */
export const serviceNotReady = (
  target: FailedService,
  redactor: Pick<Redactor, "redactString">,
  evidence: NotReadyEvidence,
): ServiceNotReadyError => {
  const { plan } = target;
  const { reason, listener, dataVersion, logTail } = evidence;
  const service = plan.services[target.service];
  const name = String(target.service);
  const logs = startupLogsCommand(plan, name);
  const retry = startupRetryCommand(plan);
  const diagnose = reason === "healthcheck-failed" || reason === "healthcheck-timeout";
  const credentials = credentialRemediation(service?.connection, evidence.databaseClient);
  const watchRemediation = evidence.watchLimitExhausted
    ? " Startup logs indicate inotify watch-limit exhaustion. Run `lando doctor --section filesystem-watch` to check the CLI host; the provider runtime or VM may need separate inspection. Stop unnecessary file watchers first (on WSL, check all distributions), or ask an administrator to raise `fs.inotify.max_user_watches` on the affected kernel."
    : "";
  const diagnostic =
    listener !== undefined && service !== undefined ? listenerDiagnostic(listener, service) : undefined;
  const action = diagnostic?.action ?? (diagnose ? listenerAuthorityAction(service) : undefined);
  // A user service whose own command exits can still be entered parked, unless parking it is refused.
  const parkable =
    retry === "lando start" &&
    commandStopped(evidence) &&
    service !== undefined &&
    service.parked !== true &&
    parkRefusal(plan, service) === undefined;
  const parkRemediation = parkable ? ` ${parkSuggestion(name)}` : "";
  const healthcheckRemediation =
    diagnose && diagnostic === undefined
      ? " Check the readiness command; readiness: false disables startup readiness."
      : "";
  return new ServiceNotReadyError({
    message: notReadyMessage(target, evidence, diagnostic?.finding),
    app: String(plan.name),
    service: name,
    providerId: String(target.provider.id),
    reason,
    remediation:
      dataVersion !== undefined && service !== undefined
        ? redactor.redactString(
            `Run \`${logs}\` to inspect the failure. ${dataVersionRemediation(plan, service, dataVersion)}`,
          )
        : reason === "inspect-failed"
          ? "Run `lando doctor` to diagnose and restore the provider, then retry start."
          : `${action === undefined ? "" : `${redactor.redactString(action)}\n`}${diagnostic?.authority === undefined ? "" : `${redactor.redactString(diagnostic.authority)}\n`}Run \`${logs}\` to diagnose the service and fix it.${retry === undefined || credentials.length > 0 ? "" : ` Then retry \`${retry}\`.`}${parkRemediation}${healthcheckRemediation}${credentials}${watchRemediation}`,
    ...(listener === undefined ? {} : { listener }),
    ...(dataVersion === undefined ? {} : { dataVersion: dataVersion.finding }),
    ...(evidence.exitCode === undefined ? {} : { exitCode: evidence.exitCode }),
    ...(evidence.state === undefined ? {} : { state: redactor.redactString(evidence.state) }),
    ...(evidence.attempts === undefined ? {} : { attempts: evidence.attempts }),
    ...(evidence.lastStatus === undefined ? {} : { lastStatus: redactor.redactString(evidence.lastStatus) }),
    ...(logTail === undefined ? {} : { logTail }),
  });
};

/**
 * A provider sees a command stop right after starting it, or readiness sees it later; the user gets
 * one error for both. Built only from what the provider captured: apply did not commit, so reads
 * through applied state could answer for another container.
 */
export const commandStoppedDuringApply = (
  { provider, plan }: Pick<FailedService, "provider" | "plan">,
  redactor: Pick<Redactor, "redactString">,
  error: ServiceStartError,
): ServiceNotReadyError | undefined => {
  const startFailure = startFailureEvidence(error);
  if (startFailure === undefined) return undefined;
  const { status, dataVersionHint: hint, ...evidence } = startFailure;
  return serviceNotReady({ provider, plan, service: ServiceName.make(error.service) }, redactor, {
    ...evidence,
    reason: "not-running",
    state: status === "not-running" ? undefined : status,
    logTail: error.logTail,
    dataVersion:
      error.dataVersion === undefined
        ? undefined
        : { finding: error.dataVersion, ...(hint === undefined ? {} : { hint }) },
  });
};
