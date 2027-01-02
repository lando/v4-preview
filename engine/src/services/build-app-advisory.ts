/**
 * Advisory app steps: work a feature adds after a container is created that must never shape a
 * start. They run before the build phase, outside its task tree and dependency gates, with their
 * output kept in the transcript only. A success is recorded like any app step, so it runs once
 * per container; a failure is reported only as the step's coded warning, and its failed receipt
 * makes the next start try again. Skips for cleanly exited containers leave no receipt.
 * A build-results cache that cannot be read or written also warns without failing startup.
 */
import { mapFailures } from "@lando/sdk/command-result";
import type { ServiceRuntimeInfo } from "@lando/sdk/services";
import { Effect, Result } from "effect";

import { serviceStateOf } from "../operations/connection-state.ts";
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

// A clean exit makes the advisory irrelevant even when readiness requires the service to stay up.
const completed = (runtime: ServiceRuntimeInfo | undefined) =>
  runtime !== undefined && serviceStateOf(runtime, true) === "completed";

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
  const { observe, inspect } = makeAppBuildObservation(input);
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
      const runtime = yield* observe(step.service);
      if (completed(runtime)) return undefined;
      if (Result.isFailure(cache)) return yield* Effect.fail(cache.failure);
      const containerId = runtime?.containerId || undefined;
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
      ).pipe(Effect.result);
      const result = Result.isSuccess(outcome) ? outcome.success : undefined;
      if (result?.exitCode === 0) {
        yield* receipts.record(appStep, attempt, {
          outcome: "complete",
          durationMs: result.durationMs,
          exitCode: 0,
        });
        return undefined;
      }
      // Only an exec the provider refused or the container's exit ended can race with that exit. A
      // command that reported a failure of its own, or no exit status, still needs its warning.
      const mayHaveRaced =
        result?.providerFailure === undefined
          ? result?.containerEnded !== undefined
          : result.failureOrigin === "provider";
      if (mayHaveRaced) {
        const latest = yield* inspect(step.service);
        if (completed(latest) && (containerId === undefined || latest?.containerId === containerId))
          return undefined;
      }
      const durationMs = result?.durationMs ?? performance.now() - started;
      const failed = Result.isFailure(outcome)
        ? appStepProviderFailureMessage(step, outcome.failure.message)
        : outcome.success.providerFailure === undefined
          ? appStepExitMessage(step, outcome.success.exitCode)
          : appStepProviderFailureMessage(step, outcome.success.providerFailure.message);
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
