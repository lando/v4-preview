import { RedactionService } from "@lando/redaction/service";
import { mapFailures } from "@lando/sdk/command-result";
import { MessageInfoEvent } from "@lando/sdk/events";
import { type LandoCommandWarning, isIdleRunStatus } from "@lando/sdk/schema";
import {
  AppPlanner,
  BuildOrchestrator,
  EnvironmentValueResolver,
  EventService,
  FileSystem,
  GlobalAppService,
  ManagedFileTransactionGuard,
  PathsService,
  PluginRegistry,
  RouterService,
  RuntimeProviderRegistry,
  ShellRunner,
  StateStore,
} from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Context, DateTime, Effect } from "effect";
import type { ResolvedAppTarget } from "../landofile/app-resolution.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { observeServices } from "./service-observation.ts";
import { type StartAppError, startAppForTarget } from "./start.ts";
import type { ContainerStepPreparation, PrepareContainerStep } from "./tooling-compile.ts";
import {
  type ToolingStepTask,
  commandStoppedStart,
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

/**
 * Partial runtimes can exec but cannot activate. Capture services, not fiber-local references.
 * When a step's service stops on its own command before the step runs, the failure says how to
 * let `task` park it instead.
 */
export const prepareToolingContainerStep = Effect.fnUntraced(function* (
  target: ResolvedAppTarget,
  task: ToolingStepTask,
  signal: AbortSignal | undefined,
): Effect.fn.Return<PrepareContainerStep<StartAppError> | undefined> {
  const context = Context.pick(...activationServices)(yield* Effect.context<never>());
  if (activationServices.some((service) => !context.mapUnsafe.has(service.key))) return undefined;
  const activation = Context.makeUnsafe<Context.Service.Identifier<(typeof activationServices)[number]>>(
    context.mapUnsafe,
  );
  return Effect.fnUntraced(function* (provider, { index, service, whenStopped }) {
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
            remediation: "Run `lando start` to run the service's own process.",
            context: { service: String(service) },
          } satisfies LandoCommandWarning,
        ]);
      return idle;
    }
    const park = whenStopped === "park";
    const started = yield* startAppForTarget(
      {
        services: [service],
        ...(park ? { park } : {}),
        ...(signal === undefined ? {} : { signal }),
      },
      target,
      undefined,
      { pendingStartPolicy: "same-scope" },
    ).pipe(
      mapFailures((error, role) =>
        role === undefined && commandStoppedStart(error, service) && parkable(target.plan, service)
          ? withRemediation(error, parkedStartAdvice(task, index, service))
          : error,
      ),
    );
    const parked = started.servicesStarted.flatMap((entry) => (entry.parked === true ? [entry.name] : []));
    const events = yield* EventService;
    for (const name of parked) {
      yield* events.publish(
        MessageInfoEvent.make({
          body: `Started ${name} parked: its own process is not running. Run \`lando start\` to run it.`,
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
