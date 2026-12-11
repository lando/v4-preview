import { parkRefusal } from "@lando/container-runtime/parking";
import { ServiceNotReadyError, ServiceStartError } from "@lando/sdk/errors";
import type { AppPlanBase, ServiceName, ToolingTaskShape } from "@lando/sdk/schema";

/** The task a tooling step belongs to, as advice about starting its service needs it. */
export interface ToolingStepTask {
  /** The name the task was run as, for the command that runs it again. */
  readonly tool: string;
  /** The task's key under `tooling:`. */
  readonly key: string;
  /** The Landofile declares the task, so its `whenStopped` can be changed there. */
  readonly authored: boolean;
  readonly shape: ToolingTaskShape;
}

const stepShape = (task: ToolingStepTask, index: number) =>
  task.shape.cmd === undefined ? task.shape.cmds?.[index] : undefined;

/** True when the task or the step states `whenStopped` instead of taking the default. */
export const declaresWhenStopped = (task: ToolingStepTask, index: number): boolean => {
  const step = stepShape(task, index);
  return task.shape.whenStopped !== undefined || (typeof step === "object" && step.whenStopped !== undefined);
};

/** The key that decides a step's `whenStopped`: the step's own once it names its service or mode. */
const whenStoppedKey = (task: ToolingStepTask, index: number): string => {
  const step = stepShape(task, index);
  return typeof step === "object" && (step.service !== undefined || step.whenStopped !== undefined)
    ? `tooling.${task.key}.cmds.${index}.whenStopped`
    : `tooling.${task.key}.whenStopped`;
};

/**
 * A start of `service` that failed because its own command stopped running: the provider saw it
 * exit before it ran, or readiness saw it stop. Parking runs Lando's holder instead, so neither
 * can happen to a parked start.
 */
export const commandStoppedStart = (
  error: { readonly _tag: string },
  service: ServiceName,
): error is ServiceNotReadyError | ServiceStartError =>
  (error instanceof ServiceNotReadyError && error.service === service && error.reason === "not-running") ||
  (error instanceof ServiceStartError &&
    error.service === service &&
    typeof error.details === "object" &&
    error.details !== null &&
    "startFailure" in error.details);

export const parkable = (plan: AppPlanBase, service: ServiceName): boolean => {
  const planned = plan.services[service];
  return planned !== undefined && parkRefusal(plan, planned) === undefined;
};

/**
 * What to do when the service a step needs stops before the step runs: change the Landofile task
 * so its tool parks the service, or, for a task the Landofile cannot change or a bracket step
 * (`index` undefined), whose mode no key of the task decides, park it by hand.
 */
export const parkedStartAdvice = (
  task: ToolingStepTask,
  index: number | undefined,
  service: ServiceName,
): string => {
  const rerun = `\`lando ${task.tool}\``;
  const fix =
    task.authored && index !== undefined
      ? `set \`${whenStoppedKey(task, index)}: park\` so Lando starts ${service} parked for it, then run ${rerun} again`
      : `run \`lando start -s ${service} --park\`, then run ${rerun} again`;
  return `If ${rerun} sets up what ${service}'s command needs, ${fix}. Otherwise run \`lando logs -s ${service}\` to see why ${service}'s command exited.`;
};

/** The same failure with `remediation` in place of its own. */
export const withRemediation = (
  error: ServiceNotReadyError | ServiceStartError,
  remediation: string,
): ServiceNotReadyError | ServiceStartError =>
  error instanceof ServiceNotReadyError
    ? new ServiceNotReadyError({ ...error, message: error.message, remediation })
    : new ServiceStartError({
        ...error,
        message: error.message,
        ...(error.cause === undefined ? {} : { cause: error.cause }),
        remediation,
      });
