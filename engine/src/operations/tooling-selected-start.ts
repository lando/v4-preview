import { RedactionService } from "@lando/redaction/service";
import { mapFailures, unscopedFailureReason } from "@lando/sdk/command-result";
import type { ServiceNotReadyError, ServiceStartError } from "@lando/sdk/errors";
import { MessageInfoEvent } from "@lando/sdk/events";
import { COMMAND_WARNING_CODES, type LandoCommandWarning, isIdleRunStatus } from "@lando/sdk/schema";
import {
  AppPlanner,
  BuildOrchestrator,
  EnvironmentValueResolver,
  EventService,
  FileSystem,
  GlobalAppService,
  LandofileService,
  ManagedFileTransactionGuard,
  PathsService,
  PluginRegistry,
  RouterService,
  RuntimeProviderRegistry,
  ShellRunner,
  StateStore,
} from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { type Cause, Context, DateTime, Effect } from "effect";
import type { DesiredAppTarget } from "../landofile/app-resolution.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { observeServices } from "./service-observation.ts";
import { type StartAppError, startAppForTarget } from "./start.ts";
import type { ContainerStepPreparation, PrepareContainerStep } from "./tooling-compile.ts";
import {
  type ToolingStepTask,
  commandStoppedStart,
  declaresWhenStopped,
  parkable,
  parkedStartAdvice,
  withRemediation,
} from "./tooling-start-advice.ts";

const activationServices = [
  AppPlanner,
  BuildOrchestrator,
  EnvironmentValueResolver,
  EventService,
  FileSystem,
  GlobalAppService,
  LandofileService,
  ManagedFileTransactionGuard,
  PathsService,
  PluginRegistry,
  PrivateFileAccessService,
  RedactionService,
  RouterService,
  RuntimeProviderRegistry,
  ShellRunner,
  StateStore,
] as const;

/** Asks the person running a tool whether to start its stopped service parked; `false` when nobody can answer. */
export type ConfirmParkedStart = (question: string) => Effect.Effect<boolean>;

export interface ToolingStepStartOptions {
  readonly signal?: AbortSignal;
  /** Present only for a person at a terminal, never for machine output or MCP. */
  readonly confirmParkedStart?: ConfirmParkedStart;
}

/**
 * Partial runtimes can exec but cannot activate. Capture services, not fiber-local references.
 * When a step's service stops on its own command before the step runs, the failure says how to
 * let `task` park it instead; a task that leaves `whenStopped` to its default may also ask to
 * start the service parked and run the step once. A bracket step has no `whenStopped` of its own,
 * so its failure says to park the service by hand and nobody is asked.
 */
export const prepareToolingContainerStep = Effect.fnUntraced(function* (
  target: DesiredAppTarget,
  task: ToolingStepTask,
  { signal, confirmParkedStart }: ToolingStepStartOptions,
): Effect.fn.Return<PrepareContainerStep<StartAppError> | undefined> {
  const context = Context.pick(...activationServices)(yield* Effect.context<never>());
  if (activationServices.some((service) => !context.mapUnsafe.has(service.key))) return undefined;
  const activation = Context.makeUnsafe<Context.Service.Identifier<(typeof activationServices)[number]>>(
    context.mapUnsafe,
  );
  return Effect.fnUntraced(function* (provider, { index, service, whenStopped, bracket }) {
    const idle: ContainerStepPreparation = { refreshed: false, started: [], parked: [], inconclusive: false };
    const observed = (yield* observeServices(Effect.succeed(provider), target.plan, [service])).get(
      String(service),
    );
    if (signal?.aborted) return yield* Effect.interrupt;
    if (observed === undefined) return { ...idle, inconclusive: true };
    if (!isIdleRunStatus(observed.status)) {
      // A running service is used as it is; a parked one lacks what a `start` step expects.
      if (observed.parked === true && whenStopped === "start")
        yield* publishCommandWarnings([
          {
            code: "LANDO_SERVICE_PARKED",
            message: `Service ${service} is parked, so its own process is not running.`,
            remediation: COMMAND_WARNING_CODES.LANDO_SERVICE_PARKED.remediation,
            context: { service: String(service) },
          } satisfies LandoCommandWarning,
        ]);
      return idle;
    }
    const start = (park: boolean) =>
      startAppForTarget(
        {
          services: [service],
          ...(park ? { park } : {}),
          ...(signal === undefined ? {} : { signal }),
        },
        target,
        undefined,
        { pendingStartPolicy: "same-scope" },
      );
    const stoppedOnItsCommand = (error: StartAppError): error is ServiceNotReadyError | ServiceStartError =>
      commandStoppedStart(error, service) && parkable(target.plan, service);
    const retryParked = (cause: Cause.Cause<StartAppError>) => {
      const reason = unscopedFailureReason(cause);
      return confirmParkedStart === undefined ||
        bracket === true ||
        declaresWhenStopped(task, index) ||
        reason?._tag !== "Fail" ||
        !stoppedOnItsCommand(reason.error)
        ? Effect.failCause(cause)
        : confirmParkedStart(
            `${service} exited before it could run \`${task.tool}\`. Start ${service} parked and run it?`,
          ).pipe(Effect.flatMap((accepted) => (accepted ? start(true) : Effect.failCause(cause))));
    };
    const started =
      whenStopped === "park"
        ? yield* start(true)
        : yield* start(false).pipe(
            mapFailures((error, role) =>
              role === undefined && stoppedOnItsCommand(error)
                ? withRemediation(error, parkedStartAdvice(task, bracket ? undefined : index, service))
                : error,
            ),
            Effect.catchCause(retryParked),
          );
    const parked = started.servicesStarted.flatMap((entry) => (entry.parked === true ? [entry.name] : []));
    const events = yield* EventService;
    for (const name of parked) {
      yield* events.publish(
        MessageInfoEvent.make({
          body: `Started ${name} parked: its own process is not running. Run \`lando start\` to run it, which discards files written outside the app and its storage.`,
          timestamp: DateTime.nowUnsafe(),
        }),
      );
    }
    return {
      refreshed: true,
      started: started.servicesStarted.map((startedService) => startedService.name),
      parked,
      inconclusive: false,
    };
  }, Effect.provide(activation));
});
