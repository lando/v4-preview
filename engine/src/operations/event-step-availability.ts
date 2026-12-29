import {
  type AppPlan,
  type EventStep,
  HOST_EVENT_CONTAINER_FORBIDDEN_NAMES,
  type HostEventContainerForbiddenName,
} from "@lando/sdk/schema";

/** Exec details from a provider that refused because the container is idle. Other failures keep their own remediation. */
export const idleContainerState = (details: unknown): boolean => {
  if (typeof details !== "object" || details === null || !("containerState" in details)) return false;
  const state = details.containerState;
  return state === "absent" || state === "created" || state === "exited" || state === "dead";
};

/** Lifecycle events that run while their app's services are not running: before start, after stop, after destroy. */
export const CONTAINER_UNAVAILABLE_EVENTS = HOST_EVENT_CONTAINER_FORBIDDEN_NAMES;

/** Whether an event of the plan has a step that runs. */
export const hasActiveStep = ({ events }: Pick<AppPlan, "events">, event: string): boolean =>
  events?.[event]?.some(({ status }) => status === "active") === true;

/** Events that a start runs before it builds images. */
export const EVENTS_BEFORE_FIRST_BUILD = ["pre-init", "post-init", "pre-start"] as const;

export const STEP_CAN_WRITE_IT = "An event step that runs before the build can still change that.";

/** Whether a step runs before the last build of an operation, so that it can still write what the build reads. */
export const stepsCanPrepareBuild = (
  plan: Pick<AppPlan, "events">,
  operation: "start" | "restart" | "rebuild",
): boolean =>
  [
    ...EVENTS_BEFORE_FIRST_BUILD,
    ...(operation === "start" ? [] : [`pre-${operation}`, "pre-stop", "post-stop"]),
  ].some((event) => hasActiveStep(plan, event));

/** Events that run before Lando brings services down, where a service may already be down. */
const TEARDOWN_PRE_EVENTS = ["pre-stop", "pre-restart", "pre-rebuild", "pre-destroy"] as const;
type TeardownPreEvent = (typeof TEARDOWN_PRE_EVENTS)[number];

export const isTeardownPreEvent = (event: string): event is TeardownPreEvent =>
  (TEARDOWN_PRE_EVENTS as ReadonlyArray<string>).includes(event);

export const isContainerUnavailableEvent = (event: string): event is HostEventContainerForbiddenName =>
  (CONTAINER_UNAVAILABLE_EVENTS as ReadonlyArray<string>).includes(event);

/** A `cmd` step that runs in a one-off container of its service, which needs no running service. */
export const isEphemeralStep = (step: string | object): boolean =>
  typeof step !== "string" && "ephemeral" in step && step.ephemeral === true;

/** Destroy also runs the init and stop hooks, except for ephemeral post-stop steps. */
export const applicableTeardownHooks = (plan: AppPlan, operation: "stop" | "destroy") => {
  const events = ["pre-init", "post-init", "pre-destroy", "pre-stop", "post-stop", "post-destroy"] as const;
  return events.filter(
    (event) =>
      (operation === "destroy" || !event.endsWith("-destroy")) &&
      plan.events[event]?.some(
        ({ status, step }) =>
          status === "active" &&
          (typeof step === "string" || step.if !== false) &&
          !(operation === "destroy" && event === "post-stop" && isEphemeralStep(step)),
      ),
  );
};

/**
 * The service a project `cmd` step execs in, or undefined for a host step, an ephemeral step, and
 * `task:` and `lando:` steps, whose targets are decided by the task or command they run.
 */
export const containerCmdStepService = (step: EventStep, primary: string | undefined): string | undefined => {
  if (typeof step === "string") return primary;
  if (isEphemeralStep(step)) return undefined;
  if ("task" in step && step.task !== undefined) return undefined;
  if ("lando" in step && step.lando !== undefined) return undefined;
  const service = "service" in step && step.service !== undefined ? step.service : primary;
  return service === ":host" ? undefined : service;
};

/** Why a container step in an event that runs while its service is down cannot work, and where it belongs. */
export const containerUnavailableAdvice = (
  event: HostEventContainerForbiddenName,
  service: string,
): { readonly message: string; readonly suggestion: string } => {
  switch (event) {
    case "pre-start":
      return {
        message: `runs in service ${service} before Lando starts it, so the service may not be running.`,
        suggestion: `Set ephemeral: true to run it in a one-off container of ${service} before the service starts, move it to services.${service}.build.app to run it once in each new container or to post-start to run it on every start, or set service: ":host" to run it on the host.`,
      };
    case "post-stop":
      return {
        message: `runs in service ${service} after Lando stops it.`,
        suggestion: `Set ephemeral: true to run it in a one-off container of ${service}, move it to pre-stop, or set service: ":host" to run it on the host.`,
      };
    case "post-destroy":
      return {
        message: `runs in service ${service} after Lando removes it.`,
        suggestion: `Move the command to pre-destroy, or set service: ":host" to run it on the host.`,
      };
    default: {
      const unreachable: never = event;
      return unreachable;
    }
  }
};
