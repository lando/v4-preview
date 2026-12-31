import { HOST_AS_TEXT, HOST_BY_EXPRESSION } from "@lando/landofile/event-host-data";
import {
  AppliedStateVersionError,
  HostApprovalRequiredError,
  LandofileEventInvocationDepthError,
  LandofileEventLifecycleReentryError,
  LandofileEventStepFailedError,
  ToolingCompileError,
} from "@lando/sdk/errors";
import { type ValidationIssuePath, formatValidationIssuePath } from "@lando/sdk/schema";
import { type AdmissionError, isAdmissionError } from "../execution/admission.ts";

export type EventBoundaryError = LandofileEventInvocationDepthError | LandofileEventLifecycleReentryError;
export type EventRuntimeError =
  | AdmissionError
  | EventBoundaryError
  | LandofileEventStepFailedError
  | HostApprovalRequiredError;

export const isEventBoundaryError = (error: unknown): error is EventBoundaryError =>
  error instanceof LandofileEventInvocationDepthError || error instanceof LandofileEventLifecycleReentryError;

export const isEventRuntimeError = (error: unknown): error is EventRuntimeError =>
  isEventBoundaryError(error) ||
  error instanceof LandofileEventStepFailedError ||
  isAdmissionError(error) ||
  error instanceof HostApprovalRequiredError;

/** Stable reasons on located issues for refused public route-fact reads. */
export type ServiceUrlFailureReason =
  | "event-phase"
  | "unknown-service"
  | "app-not-started"
  | "applied-state-newer"
  | "applied-state-unreadable"
  | "runtime-unavailable"
  | "no-applied-route"
  | "routing-disabled"
  | "router-unsupported"
  | "authority-unavailable";

// Classify at the refusal site. Bounded/redacted diagnostics may not retain any evidence of it.
const invocationRefusals = new WeakSet<object>();

export const markInvocationRefusal = <A extends object>(error: A): A => {
  invocationRefusals.add(error);
  return error;
};

/**
 * A step refused because its public route facts or newer applied state cannot be read. `ignoreError`
 * covers a step that ran and failed, never one whose command Lando could not build.
 */
export const isInvocationRefusal = (error: unknown): boolean =>
  error instanceof AppliedStateVersionError ||
  isAdmissionError(error) ||
  error instanceof HostApprovalRequiredError ||
  (typeof error === "object" && error !== null && invocationRefusals.has(error));

export const preserveInvocationRefusal = <A extends object>(original: unknown, projected: A): A =>
  isInvocationRefusal(original) ? markInvocationRefusal(projected) : projected;

/** The refusal of a run whose expression picked `:host`, which no approval covers. */
export const hostByExpressionError = (path: ValidationIssuePath) =>
  markInvocationRefusal(
    new ToolingCompileError({
      message: `${formatValidationIssuePath(path)}: ${HOST_BY_EXPRESSION}`,
      tool: "event step",
      remediation: HOST_AS_TEXT,
    }),
  );

/** The refusal of a field that would put event data into host code. Lint and planning say more, and earlier. */
export const eventDataError = (path: ValidationIssuePath) =>
  markInvocationRefusal(
    new ToolingCompileError({
      message: `${formatValidationIssuePath(path)}: Part of this runs on your computer, so this field can't use \`event.*\`: the value could change after you approve the step.`,
      tool: "event step",
      remediation:
        "Give the value to a variable in `env` whose name starts with `LANDO_EVENT_`, and use that variable in the command.",
    }),
  );
