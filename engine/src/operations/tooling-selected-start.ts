import { RedactionService } from "@lando/redaction/service";
import { isIdleRunStatus } from "@lando/sdk/schema";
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
import { Context, Effect } from "effect";
import type { ResolvedAppTarget } from "../landofile/app-resolution.ts";
import { observeServices } from "./service-observation.ts";
import { type StartAppError, startAppForTarget } from "./start.ts";
import type { ContainerStepPreparation, PrepareContainerStep } from "./tooling-compile.ts";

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

/** Partial runtimes can exec but cannot activate. Capture services, not fiber-local references. */
export const prepareToolingContainerStep = Effect.fnUntraced(function* (
  target: ResolvedAppTarget,
  signal: AbortSignal | undefined,
): Effect.fn.Return<PrepareContainerStep<StartAppError> | undefined> {
  const context = Context.pick(...activationServices)(yield* Effect.context<never>());
  if (activationServices.some((service) => !context.mapUnsafe.has(service.key))) return undefined;
  const activation = Context.makeUnsafe<Context.Service.Identifier<(typeof activationServices)[number]>>(
    context.mapUnsafe,
  );
  return Effect.fnUntraced(function* (provider, service) {
    const idle: ContainerStepPreparation = { refreshed: false, started: [], inconclusive: false };
    const observed = yield* observeServices(Effect.succeed(provider), target.plan, [service]);
    const status = observed.get(String(service))?.status;
    if (signal?.aborted) return yield* Effect.interrupt;
    if (status === undefined) return { ...idle, inconclusive: true };
    if (!isIdleRunStatus(status)) return idle;
    const started = yield* startAppForTarget(
      { services: [service], ...(signal === undefined ? {} : { signal }) },
      target,
      undefined,
      { pendingStartPolicy: "same-scope" },
    ).pipe(Effect.provide(activation));
    return {
      refreshed: true,
      started: started.servicesStarted.map((startedService) => startedService.name),
      inconclusive: false,
    };
  });
});
