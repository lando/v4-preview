import { MessageInfoEvent } from "@lando/sdk/events";
import type { AppPlan } from "@lando/sdk/schema";
import { type BuildError, BuildOrchestrator, EventService } from "@lando/sdk/services";
import { Cause, DateTime, Effect } from "effect";
import { withBuildProvider } from "../services/build-orchestrator.ts";
import { BUILD_RESULTS_OPERATION } from "../services/build-results.ts";
import type { AdmittedApp, BeforeStop } from "./app-activation.ts";
import { hasActiveStep } from "./event-step-availability.ts";
import type { SelectedRelaunchOperation } from "./selected-relaunch.ts";
import { projectStartOverlays } from "./start-overlays.ts";

/** Events whose steps run between the build here and the one of the relaunch, which can read what they write. */
const EVENTS_BEFORE_RELAUNCH_BUILD = ["pre-stop", "post-stop", "pre-start"] as const;

/** Whether an image could not be had, rather than something else that a build also needs. */
const isImageFailure = (error: BuildError): boolean => {
  switch (error._tag) {
    case "ArtifactBuildError":
    case "ProviderConfigError":
    case "ProviderUnavailableError":
      return true;
    case "ProviderInternalError":
      return error.operation !== BUILD_RESULTS_OPERATION;
    default:
      return false;
  }
};

const quoted = new Intl.ListFormat("en");

const laterBuildNotice = (plan: AppPlan, events: readonly string[], operation: SelectedRelaunchOperation) =>
  `The images could not be built while ${plan.name} runs. Its ${quoted.format(events.map((event) => `\`${event}\``))} steps can change that, so Lando stops the app and tries again after them. Steps that prepare a build belong in \`pre-${operation}\`, which runs first.`;

/**
 * Gets every image of a whole-app restart or rebuild while the app still runs, judges the database
 * versions in them, and finishes a secret check that was waiting for them, so a failure stops
 * nothing. Returns whether a missing secret can still stop the relaunch.
 */
export const getRelaunchImages = Effect.fnUntraced(function* (
  admitted: AdmittedApp,
  { plan, unsettled }: Effect.Success<BeforeStop>,
  operation: SelectedRelaunchOperation,
) {
  const { target, provider, overlays, secrets, judgeBuilt } = admitted;
  const builds = yield* BuildOrchestrator;
  const events = yield* EventService;
  const laterSteps = EVENTS_BEFORE_RELAUNCH_BUILD.filter((event) => hasActiveStep(plan, event));
  const built = yield* withBuildProvider(
    builds.build(plan, operation === "rebuild" ? { refresh: true } : undefined),
    provider,
  ).pipe(
    Effect.map((result) => result.plan),
    Effect.catchCause((cause) =>
      laterSteps.length > 0 &&
      cause.reasons.every((reason) => Cause.isFailReason(reason) && isImageFailure(reason.error))
        ? events
            .publish(
              MessageInfoEvent.make({
                body: laterBuildNotice(plan, laterSteps, operation),
                timestamp: DateTime.nowUnsafe(),
              }),
            )
            .pipe(Effect.as(undefined))
        : Effect.failCause(cause),
    ),
  );
  if (built === undefined) return unsettled;
  const open =
    unsettled &&
    (yield* secrets.changed({
      ...(yield* projectStartOverlays(built, target.app, overlays, provider)),
      afterStop: true,
      built: true,
    }));
  yield* judgeBuilt(built);
  return open;
});
