import { HOST_AS_TEXT, HOST_BY_EXPRESSION } from "@lando/landofile/event-host-data";
import { projectEventStepRefusal } from "@lando/sdk/command-result";
import {
  AppliedStateVersionError,
  CommandConfirmationError,
  ConfigExpressionError,
  EnvironmentValueResolutionError,
  LandofileEventStepFailedError,
  LandofileExpressionParseError,
  SecretNotFoundError,
  SecretReferenceInvalidError,
  SecretStoreUnavailableError,
  ToolingCompileError,
  ToolingDisabledError,
  ToolingInputError,
  ToolingStepConditionError,
  ToolingStepSelectorUnavailableError,
  causeMessage,
} from "@lando/sdk/errors";
import { formatValidationIssuePath } from "@lando/sdk/schema";
import { Predicate } from "effect";
import { approveStepAdvice } from "../commands/event-command-policy.ts";
import { markInvocationRefusal, preserveInvocationRefusal } from "../tooling/event-errors.ts";
import {
  containerUnavailableAdvice,
  idleContainerState,
  isContainerUnavailableEvent,
} from "./event-step-availability.ts";
import { eventStepFile } from "./event-step-identity.ts";

type EventStepSource = "host" | "project";

interface StepIdentity {
  readonly event: string;
  /** Human location of the step, e.g. `post-start step 2`. */
  readonly label: string;
  readonly index: number;
  readonly kind: "cmd" | "task" | "command";
  readonly source: EventStepSource | undefined;
  readonly service?: string | undefined;
  /** Service a step without its own `service` runs in: the app's primary service. */
  readonly defaultService?: string | undefined;
  /** True when the step's command was handed to Bun Shell on the host. */
  readonly hostShell?: boolean;
}

// The public error carries the authored index, but not its source.
const sources = new WeakMap<LandofileEventStepFailedError, EventStepSource>();

export const rememberEventStepSource = (
  error: LandofileEventStepFailedError,
  source: EventStepSource | undefined,
): LandofileEventStepFailedError => {
  sources.set(error, source ?? "project");
  return error;
};

// Canonical command executors can return public step errors with no source recorded here.
export const eventStepFailureSource = (error: LandofileEventStepFailedError): EventStepSource =>
  sources.get(error) ?? "project";

/** The refusal of a run whose expression picked `:host`, which no approval covers. No `ignoreError` hides it. */
export const hostByExpressionError = (event: string, index: number) =>
  markInvocationRefusal(
    new ToolingCompileError({
      message: `${formatValidationIssuePath(["events", event, index, "service"])}: ${HOST_BY_EXPRESSION}`,
      tool: "event step",
      remediation: HOST_AS_TEXT,
    }),
  );

const wrappedRemediation = (error: unknown): string | undefined =>
  Predicate.hasProperty(error, "remediation") &&
  typeof error.remediation === "string" &&
  /\S/u.test(error.remediation)
    ? error.remediation
    : undefined;

const processExitCode = (error: unknown): number | undefined =>
  Predicate.hasProperty(error, "exitCode") && typeof error.exitCode === "number" ? error.exitCode : undefined;

/**
 * A provider's "not running" refusal tells the user to start the app, which cannot help a step in
 * an event that runs while its service is down. Name where the step belongs instead.
 */
const idleTargetAdvice = (step: StepIdentity, error: unknown): string | undefined => {
  if (
    !isContainerUnavailableEvent(step.event) ||
    !Predicate.isTagged(error, "ServiceExecError") ||
    !Predicate.hasProperty(error, "details") ||
    !idleContainerState(error.details)
  )
    return undefined;
  const refused = Predicate.hasProperty(error, "service") ? String(error.service) : undefined;
  const service = step.service ?? step.defaultService ?? refused;
  return service === undefined ? undefined : containerUnavailableAdvice(step.event, service).suggestion;
};

/** The remediation for a step that ran and failed, or failed outside Lando's own refusals. */
export const stepRetryRemediation = (label: string, hostShell: boolean): string =>
  `Fix ${label}, then rerun the lifecycle command.${hostShell ? " The step runs in Bun Shell." : ""}`;

/** Failures raised while Lando resolves a step, before any process for it starts. */
const refusedBeforeStart = (error: unknown) =>
  error instanceof ToolingStepConditionError ||
  error instanceof ToolingStepSelectorUnavailableError ||
  error instanceof ToolingInputError ||
  error instanceof ConfigExpressionError ||
  error instanceof LandofileExpressionParseError;

/** A `cmd` step reads all its secrets first. A task or command could already have done some work. */
const missedSecret = (step: StepIdentity, error: unknown) =>
  step.kind === "cmd" &&
  (error instanceof SecretNotFoundError ||
    error instanceof SecretStoreUnavailableError ||
    error instanceof SecretReferenceInvalidError ||
    error instanceof EnvironmentValueResolutionError)
    ? error
    : undefined;

/**
 * The one projection of an event step failure. A step Lando refused before it started (its
 * command could not be compiled or a value it reads could not be resolved) keeps the refusal's
 * bounded, redacted diagnostic and reports no exit code. Any other failure keeps the exit code of
 * the process that exited, when one did, and the failure text as its output tail.
 */
export const eventStepFailure = (
  step: StepIdentity,
  error: unknown,
  redactor: { readonly redactString: (value: string) => string },
): LandofileEventStepFailedError => {
  const identity = {
    event: step.event,
    index: step.index,
    kind: step.kind,
    ...(step.service === undefined ? {} : { service: step.service }),
  };
  const projectRefusal = (
    diagnostic: Pick<
      Parameters<typeof projectEventStepRefusal>[0],
      "message" | "remediation" | "issues" | "omittedIssueCount" | "cause"
    >,
  ) =>
    rememberEventStepSource(
      preserveInvocationRefusal(
        error,
        new LandofileEventStepFailedError(
          projectEventStepRefusal(
            {
              ...diagnostic,
              ...identity,
              message: `Event ${step.label} did not run: ${diagnostic.message}`,
            },
            redactor,
          ),
        ),
      ),
      step.source,
    );
  // A generated client can refuse the applied plan before its tooling invocation is prepared.
  if (error instanceof AppliedStateVersionError) {
    const path = [step.source === "host" ? "hostEvents" : "events", step.event, step.index, step.kind];
    return projectRefusal({
      message: error.message,
      remediation: error.remediation,
      issues: [
        {
          rule: "landofile.tooling",
          reason: "applied-state-newer",
          path,
          ...(step.source === "host"
            ? { source: { layer: "config-file", file: eventStepFile("host", ""), path } }
            : {}),
          message: error.message,
          suggestion: error.remediation,
        },
      ],
      cause: error,
    });
  }
  if (error instanceof ToolingCompileError)
    return projectRefusal({
      message: error.message,
      remediation: error.remediation,
      issues: error.issues,
      omittedIssueCount: error.omittedIssueCount,
      cause: error.cause,
    });
  if (error instanceof CommandConfirmationError)
    // `ignoreError` covers a step that ran and failed, so it must not hide one nobody approved.
    return markInvocationRefusal(
      projectRefusal({
        message: `${error.commandId} is destructive, and this step does not approve it.`,
        remediation:
          step.source === "host"
            ? `Remove ${step.label} and run the command yourself; hostEvents steps cannot approve a destructive command.`
            : `${approveStepAdvice(error.flag)} The outer command's --yes does not reach event steps.`,
      }),
    );
  if (refusedBeforeStart(error))
    return projectRefusal({ message: error.message, remediation: error.remediation });
  const secret = missedSecret(step, error);
  if (secret !== undefined)
    return projectRefusal({ message: secret.message, remediation: secret.remediation, cause: secret });
  const exitCode = processExitCode(error);
  const wrapped = idleTargetAdvice(step, error) ?? wrappedRemediation(error);
  const remediation =
    error instanceof ToolingDisabledError
      ? redactor.redactString(error.remediation)
      : [
          stepRetryRemediation(step.label, step.hostShell === true),
          ...(wrapped === undefined ? [] : [redactor.redactString(wrapped)]),
        ].join(" ");
  return rememberEventStepSource(
    new LandofileEventStepFailedError({
      ...identity,
      message: `Event ${step.label} failed.`,
      ...(exitCode === undefined ? {} : { exitCode }),
      outputTail: redactor.redactString(causeMessage(error)),
      remediation,
    }),
    step.source,
  );
};
