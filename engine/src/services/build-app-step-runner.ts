import { isProviderError, redactProviderError } from "@lando/redaction/provider-error";
import { mapDefectCause, mapFailureCause, mapStreamCause } from "@lando/sdk/command-result";
import type { SecretStoreError, ServiceExecError } from "@lando/sdk/errors";
import type { AppPlanBase, BuildStep } from "@lando/sdk/schema";
import type {
  EventService,
  PathsService,
  ProviderError,
  RuntimeProviderShape,
  StateStore,
} from "@lando/sdk/services";
import { requireObservedExit } from "@lando/sdk/services";
import { Cause, type Context, Effect, Stream } from "effect";
import { execExitUnobserved } from "../operations/exec-stream-drain.ts";
import type { HostProbeRunners } from "../subsystems/healthcheck/attempt.ts";
import { type AppStep, providerCommand } from "./build-app-plan.ts";
import type { BuildRedaction } from "./build-redaction.ts";
import type { BuildStepOutput, BuildStepOutputError } from "./build-step-output.ts";

export interface AppBuildInput {
  readonly hostProbeRunners?: HostProbeRunners;
  readonly events: Context.Service.Shape<typeof EventService>;
  readonly paths: Context.Service.Shape<typeof PathsService>;
  readonly plan: AppPlanBase;
  readonly provider: RuntimeProviderShape;
  readonly redaction: BuildRedaction;
  readonly stateStore: Context.Service.Shape<typeof StateStore>;
}

type AppBuildStepCompletion =
  | { readonly exitCode: number; readonly providerFailure?: never; readonly failureOrigin?: never }
  | {
      readonly exitCode?: never;
      readonly providerFailure: ProviderError;
      readonly failureOrigin: "provider";
    }
  | {
      readonly exitCode?: never;
      readonly providerFailure: ServiceExecError;
      readonly failureOrigin: "unobserved-exit";
    };

export type AppBuildStepResult = AppBuildStepCompletion & {
  readonly durationMs: number;
  readonly outputTail?: string;
};

const isSecretStoreError = (failure: ProviderError): failure is SecretStoreError =>
  failure._tag === "SecretNotFoundError" ||
  failure._tag === "SecretStoreUnavailableError" ||
  failure._tag === "SecretReferenceInvalidError";

export const appStepExitMessage = (step: BuildStep, exitCode: number): string =>
  `Build step ${step.id} for service ${String(step.service)} exited with code ${exitCode}.`;
export const appStepProviderFailureMessage = (step: BuildStep, providerMessage: string): string =>
  `Build step ${step.id} for service ${String(step.service)} did not complete: ${providerMessage}`;

export const runAppBuildStep = Effect.fn("BuildOrchestrator.runAppBuildStep")(function* (
  input: AppBuildInput,
  appStep: AppStep,
  output: BuildStepOutput,
): Effect.fn.Return<AppBuildStepResult, BuildStepOutputError | ProviderError> {
  const { command, step } = appStep;
  const started = performance.now();
  let exitCode: number | undefined;
  const sanitizeProviderCause = (cause: Cause.Cause<ProviderError>): Cause.Cause<ProviderError> =>
    mapDefectCause(
      mapFailureCause(cause, (failure) =>
        isSecretStoreError(failure) ? failure : redactProviderError(failure, input.redaction.redactor),
      ),
      (defect) => {
        if (!isProviderError(defect)) return input.redaction.redactor.redactValue(defect);
        if (isSecretStoreError(defect)) return defect;
        return redactProviderError(defect, input.redaction.redactor);
      },
    );
  const providerFailure = yield* input.provider
    .execStream(
      {
        app: input.plan.id,
        plan: input.plan,
        service: step.service,
        ...(step.user === undefined ? {} : { user: step.user }),
      },
      providerCommand(command),
    )
    .pipe(
      Stream.scoped,
      mapStreamCause((cause) => Effect.failCause(sanitizeProviderCause(cause))),
      Stream.runForEach((chunk) =>
        "exitCode" in chunk
          ? Effect.sync(() => {
              exitCode = chunk.exitCode;
            })
          : output.write(chunk.kind, chunk.chunk),
      ),
      Effect.as<ProviderError | undefined>(undefined),
      Effect.catchCause((cause) => {
        const reason = cause.reasons[0];
        // Only a single ordinary provider failure is a scheduler disposition. Mixed causes and secrets propagate intact.
        return cause.reasons.length === 1 &&
          reason !== undefined &&
          Cause.isFailReason(reason) &&
          isProviderError(reason.error) &&
          !isSecretStoreError(reason.error)
          ? Effect.succeed(reason.error)
          : Effect.failCause(cause);
      }),
    );
  yield* output.end;
  const completion: AppBuildStepCompletion =
    providerFailure === undefined
      ? yield* requireObservedExit(exitCode, {
          failure: () => execExitUnobserved(input.provider.id, step.service),
        }).pipe(
          Effect.match({
            onFailure: (providerFailure) => ({ providerFailure, failureOrigin: "unobserved-exit" as const }),
            onSuccess: (exitCode) => ({ exitCode }),
          }),
        )
      : { providerFailure, failureOrigin: "provider" };
  if (completion.providerFailure !== undefined)
    yield* output.note(`Error: ${completion.providerFailure.message}`);
  else if (completion.exitCode !== 0)
    yield* output.note(`Error: ${appStepExitMessage(step, completion.exitCode)}`);
  const outputTail = output.tail();
  return {
    durationMs: performance.now() - started,
    ...(outputTail === undefined ? {} : { outputTail }),
    ...completion,
  };
});
