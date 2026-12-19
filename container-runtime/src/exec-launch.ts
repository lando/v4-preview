import { mapFailures } from "@lando/sdk/command-result";
import { ServiceExecError } from "@lando/sdk/errors";
import type { AppPlanBase, ContainerHelperTarget } from "@lando/sdk/schema";
import type { ExecContainerEnded, ExecTarget, ProviderError } from "@lando/sdk/services";
import { Effect, Option, Schema } from "effect";
import { containerHelperDelivery } from "./container-helper.ts";
import { hasContainerHelperMount } from "./container-helper-mount-proof.ts";
import { type EngineHttpApi, type ProviderErrorContext, isSuccessStatus } from "./engine-api.ts";
import { serviceNotRunning } from "./engine-errors.ts";
import { terminalSizeArgument } from "./exec-control.ts";
import { InspectMounts, InspectState, type NotRunningState, notRunningState } from "./exec-refusal.ts";
import type { ResolveContainerHelper } from "./log-source-binding.ts";
import { serviceContainerName } from "./plan.ts";
import { EXEC_UMASK_COMPENSATION, EXEC_UMASK_IF_ZERO_FLAG } from "./podman/exec-umask.ts";
import { restartCountFromInspect, runObservationFromInspectState } from "./run-observation.ts";

/** The helper options every supervised exec needs from its provider assembly. */
export interface SupervisedTargetOptions {
  readonly api?: EngineHttpApi;
  readonly resolveContainerHelper?: ResolveContainerHelper | undefined;
  readonly helperTarget?: ContainerHelperTarget | undefined;
}

/** What a failure message names: the provider and the service it tried to exec in. */
export interface SupervisedScope {
  readonly ctx: ProviderErrorContext;
  readonly target: ExecTarget;
}

export const supervisionFailure = (
  scope: SupervisedScope,
  stage: string,
  cause?: unknown,
): ServiceExecError =>
  new ServiceExecError({
    providerId: scope.ctx.providerId,
    operation: "exec",
    service: scope.target.service,
    message: `Container command supervision failed (${stage}).`,
    remediation:
      stage === "helper-mount-missing"
        ? "Run lando start to recreate the service with its container helper mount, then retry."
        : "Check the service container and provider connection, then retry.",
    ...(cause === undefined ? {} : { cause }),
  });

const Container = Schema.Struct({
  Id: Schema.NonEmptyString,
  State: Schema.optionalKey(InspectState),
  Mounts: Schema.optionalKey(InspectMounts),
  // A proxy can rewrite the bind source it reports, so the create-time label proves the delivery.
  Config: Schema.optionalKey(
    Schema.Struct({ Labels: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)) }),
  ),
  RestartCount: Schema.optionalKey(Schema.Unknown),
});
const decodeContainer = Schema.decodeUnknownOption(Schema.fromJsonString(Container));

/** One run of a container: a restart keeps the container id but starts a new run. */
interface ContainerInstance {
  readonly startedAt: string | undefined;
  readonly restartCount: number | undefined;
}

const containerInstance = (container: typeof Container.Type): ContainerInstance => ({
  startedAt: container.State?.StartedAt,
  restartCount: restartCountFromInspect(container),
});

export interface SupervisedTarget {
  readonly api: EngineHttpApi;
  readonly containerId: string;
  /** The container path of the helper this CLI delivered. */
  readonly helper: string;
  /** The container run the preflight inspection observed. */
  readonly instance: ContainerInstance;
}

/**
 * One inspection proves the container is up, is the container its activation handed the command, and
 * carries this CLI's read-only helper mount. Supervision fails closed on any of the three: a command
 * that cannot be cancelled must not run.
 */
export const inspectSupervisedTarget = (
  plan: AppPlanBase,
  scope: SupervisedScope,
  options: SupervisedTargetOptions,
): Effect.Effect<SupervisedTarget, ProviderError> =>
  Effect.gen(function* () {
    const { api, resolveContainerHelper, helperTarget } = options;
    const notRunning = (containerState: "absent" | NotRunningState) =>
      serviceNotRunning(scope.ctx, scope.target.service, containerState);
    if (
      api?.request === undefined ||
      api.stream === undefined ||
      resolveContainerHelper === undefined ||
      helperTarget === undefined
    )
      return yield* Effect.fail(supervisionFailure(scope, "helper-unavailable"));
    const response = yield* api.request({
      method: "GET",
      path: `/containers/${encodeURIComponent(serviceContainerName(plan, scope.target.service))}/json`,
    });
    if (response.status === 404) return yield* Effect.fail(notRunning("absent"));
    if (response.status < 200 || response.status >= 300)
      return yield* Effect.fail(supervisionFailure(scope, "container-inspect"));
    const container = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Container))(response.body).pipe(
      mapFailures((cause) => supervisionFailure(scope, "container-inspect", cause)),
    );
    if (scope.target.expectedContainerId !== undefined && container.Id !== scope.target.expectedContainerId)
      return yield* Effect.fail(supervisionFailure(scope, "container-identity-changed"));
    const stopped = notRunningState(runObservationFromInspectState(container.State).status);
    if (stopped !== undefined) return yield* Effect.fail(notRunning(stopped));
    const helper = yield* resolveContainerHelper(helperTarget).pipe(
      mapFailures(
        (cause) =>
          new ServiceExecError({
            providerId: scope.ctx.providerId,
            operation: "exec",
            service: scope.target.service,
            message: cause.message,
            remediation: cause.remediation,
            cause,
          }),
      ),
    );
    const delivery = containerHelperDelivery(helper);
    if (
      !hasContainerHelperMount(
        { mounts: container.Mounts ?? [], labels: container.Config?.Labels ?? {} },
        delivery,
      )
    )
      return yield* Effect.fail(supervisionFailure(scope, "helper-mount-missing"));
    return {
      api,
      containerId: container.Id,
      helper: delivery.executable,
      instance: containerInstance(container),
    };
  });

const instanceEnded = (
  preflight: ContainerInstance,
  container: typeof Container.Type,
): ExecContainerEnded | undefined => {
  const status = runObservationFromInspectState(container.State).status;
  switch (status) {
    case "running":
    case "paused":
    case "unknown": {
      const current = containerInstance(container);
      return current.startedAt !== preflight.startedAt || current.restartCount !== preflight.restartCount
        ? { state: status }
        : undefined;
    }
    case "absent":
    case "created":
    case "restarting":
    case "removing":
    case "exited":
    case "dead":
      return { state: status };
    default:
      return status satisfies never;
  }
};

/**
 * The container state when the run a supervised exec started in has ended: the container is
 * gone or not running, or it started again since the preflight inspection. The kernel kills
 * every process in a container's pid namespace when that run ends, so an exec observed this
 * way was SIGKILLed with it. One container inspection; an inspection that fails or cannot be
 * decoded proves nothing (`undefined`).
 */
export const supervisedInstanceEnded = (
  target: SupervisedTarget,
): Effect.Effect<ExecContainerEnded | undefined> =>
  Effect.suspend(() => {
    const request = target.api.request;
    if (request === undefined) return Effect.succeed(undefined);
    return request({
      method: "GET",
      path: `/containers/${encodeURIComponent(target.containerId)}/json`,
    }).pipe(
      Effect.map((response): ExecContainerEnded | undefined => {
        if (response.status === 404) return { state: "absent" };
        if (!isSuccessStatus(response.status)) return undefined;
        const container = decodeContainer(response.body);
        return Option.isSome(container) ? instanceEnded(target.instance, container.value) : undefined;
      }),
      Effect.catch(() => Effect.succeed(undefined)),
    );
  });

/**
 * The payload argv the in-container supervisor runs. A terminal payload is named with its initial
 * size here; every later resize travels as a frame on the framed stdin channel.
 */
export const supervisedCommand = (
  helper: string,
  nonce: string,
  argv: ReadonlyArray<string>,
  terminal: { readonly columns?: number; readonly rows?: number } | undefined,
): ReadonlyArray<string> => [
  helper,
  "exec-run",
  "--nonce",
  nonce,
  ...(terminal === undefined ? [] : ["--tty", terminalSizeArgument(terminal)]),
  EXEC_UMASK_IF_ZERO_FLAG,
  EXEC_UMASK_COMPENSATION,
  "--",
  ...argv,
];
