/**
 * Advisory app steps: work a feature adds after a container is created that must never shape a
 * start. They run before the build phase, outside its task tree and dependency gates, with their
 * output kept in the transcript only. A success is recorded like any app step, so it runs once
 * per container; a failure is reported only as the step's coded warning, and its failed receipt
 * makes the next start try again. A build-results cache that cannot be read or written is
 * reported the same way: the step's bookkeeping never fails a start either.
 */
import { mapFailures } from "@lando/sdk/command-result";
import { Effect, Result } from "effect";

import { makeAppBuildObservation } from "./build-app-observation.ts";
import type { AppStep } from "./build-app-plan.ts";
import { makeAppBuildReceipts } from "./build-app-receipts.ts";
import {
  type AppBuildInput,
  appStepExitMessage,
  appStepProviderFailureMessage,
  runAppBuildStep,
} from "./build-app-step-runner.ts";
import { BuildOwner } from "./build-owner.ts";
import { buildResultsError, findCompleteBuildResult, invalidateAppBuildResult } from "./build-results.ts";
import { openBuildStepOutput } from "./build-step-output.ts";
import { makeBuildTranscriptPath } from "./build-transcript.ts";
import { publishCommandWarnings } from "./command-warnings.ts";

/**
 * Runs each advisory step that this container has not completed. Reports whether any ran, and
 * whether a step's result could not be recorded, so its transcript is not swept as unreferenced.
 */
export const runAdvisoryAppSteps = Effect.fnUntraced(function* (
  input: AppBuildInput,
  steps: ReadonlyArray<AppStep>,
  force: boolean,
) {
  if (steps.length === 0) return { dispatched: false, unrecorded: false };
  const receipts = makeAppBuildReceipts(input);
  const cache = yield* receipts.load.pipe(Effect.result);
  const observe = makeAppBuildObservation(input);
  const redact = (text: string) => input.redaction.redactor.redactString(text);
  let dispatched = false;
  let unrecorded = false;
  for (const appStep of steps) {
    const { step, advisory } = appStep;
    if (advisory === undefined) continue;
    let ran = false;
    const transcriptPath = makeBuildTranscriptPath({
      userDataRoot: input.paths.roots.userDataRoot,
      owner: BuildOwner.fromPlan(input.plan),
      phase: "app",
      serviceName: String(step.service),
      buildKey: step.buildKey,
    });
    const attemptStep = Effect.gen(function* () {
      if (Result.isFailure(cache)) return yield* Effect.fail(cache.failure);
      const containerId = yield* observe(step.service);
      const lookup = {
        buildKey: step.buildKey,
        phase: "app" as const,
        service: step.service,
        step: step.id,
        containerId,
      };
      const cached = force ? undefined : findCompleteBuildResult(cache.success.entries, lookup);
      if (cached !== undefined) {
        yield* receipts.markUsed(cached);
        return undefined;
      }
      yield* invalidateAppBuildResult(cache.success.bucket, lookup).pipe(
        mapFailures((cause) => buildResultsError(input.provider.id, cause)),
      );
      const attempt = { transcriptPath, containerId };
      dispatched = true;
      ran = true;
      const started = performance.now();
      // A provider or output failure of the step is its warning too.
      const outcome = yield* Effect.scoped(
        Effect.gen(function* () {
          const output = yield* openBuildStepOutput({
            events: input.events,
            taskId: step.id,
            transcriptPath,
            providerId: input.provider.id,
            userDataRoot: input.paths.roots.userDataRoot,
            redaction: input.redaction,
            quiet: true,
          });
          return yield* runAppBuildStep(input, appStep, output);
        }),
      ).pipe(
        Effect.map((result) =>
          result.providerFailure === undefined
            ? { exitCode: result.exitCode, durationMs: result.durationMs }
            : {
                detail: appStepProviderFailureMessage(step, result.providerFailure.message),
                durationMs: result.durationMs,
              },
        ),
        Effect.catch((failure) =>
          Effect.succeed({
            detail: appStepProviderFailureMessage(step, failure.message),
            durationMs: performance.now() - started,
          }),
        ),
      );
      const { durationMs } = outcome;
      if ("exitCode" in outcome && outcome.exitCode === 0) {
        yield* receipts.record(appStep, attempt, { outcome: "complete", durationMs, exitCode: 0 });
        return undefined;
      }
      const failed = "detail" in outcome ? outcome.detail : appStepExitMessage(step, outcome.exitCode);
      return yield* receipts.record(appStep, attempt, { outcome: "fail", durationMs }).pipe(
        Effect.map((recorded) => {
          if (!recorded) unrecorded = true;
          return failed;
        }),
        Effect.catch((cause) => {
          unrecorded = true;
          return Effect.succeed(`${failed} Lando could not record the result: ${cause.message}`);
        }),
      );
    });
    // Nothing about the step, its bookkeeping included, may fail the start.
    const detail = yield* attemptStep.pipe(
      Effect.catch((failure) => {
        unrecorded = true;
        return Effect.succeed(
          `Lando could not use the build-results cache for step ${step.id}: ${failure.message}`,
        );
      }),
    );
    if (detail === undefined) continue;
    yield* publishCommandWarnings(
      [
        {
          code: advisory.code,
          message: redact(`${advisory.message} ${detail}`),
          // A step that never ran has no transcript for `lando logs --build` to show.
          remediation: redact(
            ran
              ? advisory.remediation
              : "Restore access to the build-results cache; Lando runs the step again on the next start.",
          ),
          context: { service: redact(step.service), step: redact(step.id), transcriptPath },
        },
      ],
      { events: input.events },
    );
  }
  return { dispatched, unrecorded };
});
