import {
  dataVersionRemediation,
  incarnationLogSince,
  startupFailureLogLines,
  startupFailureLogLookback,
  startupLogsCommand,
} from "@lando/container-runtime/data-version-diagnostic";
import { completionIntentServices } from "@lando/container-runtime/dependency-gates";
import {
  compareIncarnations,
  confirmSameIncarnation,
  serviceIncarnation,
} from "@lando/container-runtime/incarnation";
import { listenerAuthorityAction, listenerDiagnostic } from "@lando/container-runtime/listener-diagnostic";
import { observeTcpListener } from "@lando/container-runtime/listener-observation";
import {
  type BoundedLogTail,
  SERVICE_LOG_TAIL_NOTICE,
  SERVICE_LOG_TAIL_REPORT,
  indicatesWatchLimitExhaustion,
  redactedLogTail,
} from "@lando/container-runtime/log-tail";
import { parkRefusal, parkSuggestion } from "@lando/container-runtime/parking";
import { isSupervisedService } from "@lando/container-runtime/supervision";
import { RedactionService, createStandaloneRedactor } from "@lando/redaction/service";
import { type DatabaseClientCheckState, classifyDatabaseClientResult } from "@lando/sdk/database-creds";
import { ServiceNotReadyError } from "@lando/sdk/errors";
import {
  type AppPlanBase,
  type DatabaseConnection,
  type ServiceName,
  classifyDataVersionRefusal,
} from "@lando/sdk/schema";
import type { RuntimeProviderShape, ServiceRuntimeInfo } from "@lando/sdk/services";
import { Cause, Duration, Effect, Option, Stream } from "effect";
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

/**
 * Classify the raw tail before redaction rewrites it: a configured password equal to a word in
 * the rejection text (for example `Login` in SQL Server's `Login failed for user`) would
 * otherwise erase the signal the recovery advice depends on. The raw text stays in this scope;
 * only the verdict leaves it.
 */
const classifyCredentialState = (
  connection: DatabaseConnection | undefined,
  exitCode: number | undefined,
  raw: string,
): DatabaseClientCheckState | undefined =>
  connection === undefined || exitCode === undefined || raw.length === 0
    ? undefined
    : classifyDatabaseClientResult(connection.family, { exitCode, stderr: raw });

export interface ReadinessTarget {
  readonly provider: RuntimeProviderShape;
  readonly plan: AppPlanBase;
  readonly service: ServiceName;
}

export const readinessCommands = (target: ReadinessTarget) => {
  const logs = startupLogsCommand(target.plan, target.service);
  if (target.plan.extensions["@lando/core/scratch"] !== undefined) return { logs, retry: undefined };
  if (String(target.plan.id) === "global") return { logs, retry: "lando global:start" };
  return { logs, retry: "lando start" };
};

export const isSupervisedTarget = (target: ReadinessTarget): boolean => {
  const service = target.plan.services[target.service];
  return (
    service !== undefined &&
    !completionIntentServices(target.plan).has(String(target.service)) &&
    isSupervisedService(service)
  );
};

export const redactorForReadiness = Effect.gen(function* () {
  const service = yield* Effect.serviceOption(RedactionService);
  return Option.isSome(service)
    ? yield* service.value.forProfile("secrets", { sourceEnv: { ...process.env } })
    : createStandaloneRedactor("secrets", { sourceEnv: { ...process.env } });
});

interface ReadinessFailureRecord {
  readonly runtime: ServiceRuntimeInfo;
  /** The short tail a restart notice quotes, bounded from the same lines as `logTail`. */
  readonly notice: BoundedLogTail | undefined;
}
const failureRecords = new WeakMap<ServiceNotReadyError, ReadinessFailureRecord>();
export const readinessFailureRuntime = (error: ServiceNotReadyError) => failureRecords.get(error)?.runtime;
export const readinessFailureNotice = (error: ServiceNotReadyError) => failureRecords.get(error)?.notice;

export const failReadiness = Effect.fn("ServiceReadiness.fail")(function* (
  target: ReadinessTarget,
  evidence: {
    readonly reason: ServiceNotReadyError["reason"];
    readonly runtime?: ServiceRuntimeInfo | undefined;
    readonly attempts?: number;
    readonly lastStatus?: string | undefined;
  },
) {
  const redactor = yield* redactorForReadiness;
  const service = target.plan.services[target.service];
  const runtime = evidence.runtime;
  const terminal =
    (runtime?.status === "exited" || runtime?.status === "dead") &&
    runtime.containerId !== undefined &&
    runtime.lastStartedAt !== undefined
      ? { runtime, since: runtime.lastStartedAt }
      : undefined;
  const contract = service?.dataVersion;
  const tail = startupFailureLogLookback(terminal === undefined ? "newest" : "incarnation");
  const logTarget = { app: target.plan.id, service: target.service };
  const diagnose = evidence.reason === "healthcheck-failed" || evidence.reason === "healthcheck-timeout";
  const [listener, logEvidence] = yield* Effect.all(
    [
      diagnose && service !== undefined
        ? observeTcpListener(service, (command) =>
            target.provider.execStream(
              { app: target.plan.id, service: target.service, plan: target.plan },
              command,
            ),
          )
        : Effect.succeed(undefined),
      Stream.runCollect(
        target.provider.logs(logTarget, {
          follow: false,
          tail,
          ...(terminal === undefined
            ? {}
            : { since: incarnationLogSince(terminal.since.getTime()), sources: [] }),
        }),
      ).pipe(
        Effect.flatMap(
          Effect.fnUntraced(function* (chunks) {
            if (chunks.length === 0) return undefined;
            const raw = chunks.map((chunk) => chunk.line).join("\n");
            // With `since`, display the same incarnation-filtered lines classification reads.
            const shown =
              terminal === undefined
                ? raw.split("\n")
                : startupFailureLogLines(chunks, terminal.since.getTime(), tail);
            const watchLimitExhausted = indicatesWatchLimitExhaustion(shown);
            const dataVersion =
              terminal !== undefined && contract !== undefined
                ? classifyDataVersionRefusal(contract, {
                    exitCode: terminal.runtime.exitCode,
                    lines: shown,
                  })
                : undefined;
            const current =
              dataVersion === undefined
                ? undefined
                : yield* target.provider
                    .inspect({ ...logTarget, plan: target.plan })
                    .pipe(Effect.catch(() => Effect.succeed(undefined)));
            const sameIncarnation =
              current !== undefined &&
              terminal !== undefined &&
              confirmSameIncarnation(serviceIncarnation(terminal.runtime), serviceIncarnation(current)) &&
              current.status === terminal.runtime.status &&
              current.exitCode === terminal.runtime.exitCode;
            return {
              tail:
                shown.length === 0
                  ? undefined
                  : {
                      service: String(target.service),
                      ...redactedLogTail(shown, redactor, SERVICE_LOG_TAIL_REPORT),
                      ...(evidence.runtime?.exitCode === undefined
                        ? {}
                        : { exitCode: evidence.runtime.exitCode }),
                      ...(evidence.reason === "healthcheck-timeout" ? { timedOut: true } : {}),
                    },
              notice: redactedLogTail(shown, redactor, SERVICE_LOG_TAIL_NOTICE),
              credentialState: classifyCredentialState(service?.connection, runtime?.exitCode, raw),
              watchLimitExhausted,
              dataVersion: sameIncarnation ? dataVersion : undefined,
            };
          }),
        ),
        Effect.timeout(Duration.seconds(4)),
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(undefined),
        ),
      ),
    ],
    { concurrency: "unbounded" },
  );
  const name = String(target.service);
  const commands = readinessCommands(target);
  const dataVersion = logEvidence?.dataVersion;
  const credentials = credentialRemediation(service?.connection, logEvidence?.credentialState);
  const watchRemediation = logEvidence?.watchLimitExhausted
    ? " Startup logs indicate inotify watch-limit exhaustion. Run `lando doctor --section filesystem-watch` to check the CLI host; the provider runtime or VM may need separate inspection. Stop unnecessary file watchers first (on WSL, check all distributions), or ask an administrator to raise `fs.inotify.max_user_watches` on the affected kernel."
    : "";
  const diagnostic =
    listener !== undefined && service !== undefined ? listenerDiagnostic(listener, service) : undefined;
  const action = diagnostic?.action ?? (diagnose ? listenerAuthorityAction(service) : undefined);
  // A user service whose own command exits can still be entered parked, unless parking it is refused.
  const parkable =
    commands.retry === "lando start" &&
    evidence.reason === "not-running" &&
    service !== undefined &&
    service.parked !== true &&
    parkRefusal(target.plan, service) === undefined;
  const parkRemediation = parkable ? ` ${parkSuggestion(name)}` : "";
  const healthcheckRemediation =
    diagnose && diagnostic === undefined
      ? " Check the readiness command; readiness: false disables startup readiness."
      : "";
  const error = new ServiceNotReadyError({
    message: `Service ${name} is not ready (${evidence.reason})${diagnostic === undefined ? "" : `: ${diagnostic.finding}`}.${target.plan.extensions["@lando/core/scratch"] === undefined ? " The applied app has been retained." : ""}`,
    app: String(target.plan.name),
    service: name,
    providerId: String(target.provider.id),
    reason: evidence.reason,
    remediation:
      dataVersion !== undefined && service !== undefined
        ? redactor.redactString(
            `Run \`${commands.logs}\` to inspect the failure. ${dataVersionRemediation(target.plan, service, dataVersion)}`,
          )
        : evidence.reason === "inspect-failed"
          ? "Run `lando doctor` to diagnose and restore the provider, then retry start."
          : `${action === undefined ? "" : `${redactor.redactString(action)}\n`}${diagnostic?.authority === undefined ? "" : `${redactor.redactString(diagnostic.authority)}\n`}Run \`${commands.logs}\` to diagnose the service and fix it.${commands.retry === undefined || credentials.length > 0 ? "" : ` Then retry \`${commands.retry}\`.`}${parkRemediation}${healthcheckRemediation}${credentials}${watchRemediation}`,
    ...(listener === undefined ? {} : { listener }),
    ...(dataVersion === undefined ? {} : { dataVersion: dataVersion.finding }),
    ...(evidence.runtime?.exitCode === undefined ? {} : { exitCode: evidence.runtime.exitCode }),
    ...(evidence.runtime === undefined ? {} : { state: redactor.redactString(evidence.runtime.status) }),
    ...(evidence.attempts === undefined ? {} : { attempts: evidence.attempts }),
    ...(evidence.lastStatus === undefined ? {} : { lastStatus: redactor.redactString(evidence.lastStatus) }),
    ...(logEvidence?.tail === undefined ? {} : { logTail: logEvidence.tail }),
  });
  if (evidence.runtime !== undefined)
    failureRecords.set(error, { runtime: evidence.runtime, notice: logEvidence?.notice });
  return yield* Effect.fail(error);
});

export const inspectReadinessRuntime = Effect.fn("ServiceReadiness.inspect")(function* (
  target: ReadinessTarget,
) {
  return yield* target.provider
    .inspect({ app: target.plan.id, service: target.service })
    .pipe(
      Effect.catch((error) => failReadiness(target, { reason: "inspect-failed", lastStatus: error.message })),
    );
});

/** Best-effort observation used only as failure evidence; an inspection failure leaves the primary verdict intact. */
export const observeReadinessRuntime = Effect.fn("ServiceReadiness.observeEvidence")(function* (
  target: ReadinessTarget,
) {
  return yield* target.provider
    .inspect({ app: target.plan.id, service: target.service })
    .pipe(Effect.catch(() => Effect.succeed(undefined)));
});

export const guardServiceRunning = Effect.fn("ServiceReadiness.guardRunning")(function* (
  target: ReadinessTarget,
  runtime: ServiceRuntimeInfo,
  initial?: ServiceRuntimeInfo,
) {
  const running = runtime.status === "running";
  const job = completionIntentServices(target.plan).has(String(target.service));
  if (initial !== undefined && readinessIncarnation(initial, runtime) !== "same")
    return yield* failReadinessIncarnation(target, runtime);
  if (!running && !(job && runtime.status === "exited" && runtime.exitCode === 0))
    return yield* failReadiness(target, {
      reason: "not-running",
      runtime,
    });
  return runtime;
});

export const readinessIncarnation = (initial: ServiceRuntimeInfo, observed: ServiceRuntimeInfo) =>
  compareIncarnations(serviceIncarnation(initial), serviceIncarnation(observed));

export const failReadinessIncarnation = (target: ReadinessTarget, runtime: ServiceRuntimeInfo) =>
  failReadiness(target, {
    reason: "not-running",
    runtime,
    lastStatus: "Container replaced or restarted during readiness.",
  });

export const inspectServiceRunning = (target: ReadinessTarget, initial?: ServiceRuntimeInfo) =>
  inspectReadinessRuntime(target).pipe(
    Effect.flatMap((runtime) => guardServiceRunning(target, runtime, initial)),
  );

export const inspectAppliedService = (target: ReadinessTarget) =>
  inspectReadinessRuntime(target).pipe(
    Effect.flatMap((runtime) =>
      isSupervisedTarget(target) ? Effect.succeed(runtime) : guardServiceRunning(target, runtime),
    ),
  );
