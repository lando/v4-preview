import type { DestroyAppOptions } from "@lando/sdk/app";
import { LandofileEventsSkippedError } from "@lando/sdk/errors";
import type { AbsolutePath } from "@lando/sdk/schema";
import { InteractionService } from "@lando/sdk/services";
import { Effect, Option } from "effect";
import type { ResolvedAppTarget } from "../landofile/app-resolution.ts";
import type { UnavailableTeardownStep } from "./events.ts";
import { type LandofileEventPlan, readTeardownSeed, resolveLandofileEventPlan } from "./landofile-events.ts";

export const destroyRemovesData = (options: DestroyAppOptions) =>
  options.volumes === true || options.purgeCaches === true || options.purgeSnapshots === true;

export const prepareDestroySteps = Effect.fnUntraced(function* (
  root: AbsolutePath,
  applied: ResolvedAppTarget | undefined,
  options: DestroyAppOptions,
) {
  // Removal needs the record even without an applied plan or hooks. Reuse that read under the app lock.
  const checkedSeed =
    destroyRemovesData(options) && (applied === undefined || applied.app.kind === "user")
      ? Effect.succeed(yield* readTeardownSeed(root))
      : undefined;
  if (applied === undefined) return Effect.succeed(undefined);
  return resolveLandofileEventPlan(applied, "destroy", checkedSeed);
});

/** Why a data-removing destroy would run without some of its Landofile steps, and how to keep them. */
interface DestroyStepGap {
  /** Leads the prompt and error, for example "Landofile events cannot run". */
  readonly summary: string;
  readonly reason: string;
  readonly remediation: string;
}

/** Only warning skips need confirmation. A missing Landofile is informational. */
export const landofileEventsGap = (hooks: LandofileEventPlan | undefined): DestroyStepGap | undefined =>
  hooks?.outcome.status === "skipped" && hooks.skip?.level === "warn"
    ? {
        summary: "Landofile events cannot run",
        reason: hooks.outcome.reason,
        remediation:
          hooks.skip.remediation ??
          "Fix the Landofile so its pre-destroy steps can run, or rerun with --yes to remove the data without them.",
      }
    : undefined;

/** The gap left by teardown steps whose services are down, do not exist, or can't be used. */
export const unavailableTeardownStepsGap = (
  steps: ReadonlyArray<UnavailableTeardownStep>,
): DestroyStepGap | undefined => {
  if (steps.length === 0) return undefined;
  const fixes = new Set(steps.flatMap((step) => (step.cause === "down" ? [] : [step.remediation])));
  const rerun = "rerun with --yes to remove the data without them.";
  return {
    summary: "Some Landofile event steps cannot run",
    reason: steps
      .map((step) => {
        const label = `events.${step.event}[${step.index}]`;
        switch (step.cause) {
          case "unresolved-service":
            return `Lando can't use the \`service\` of ${label}: ${step.reason.replace(/\.$/u, "")}`;
          case "unknown-service":
            return `${label} needs service ${step.service}, but this app has no such service`;
          case "down":
            return `${label} needs service ${step.service}, which is not running`;
          default:
            return step satisfies never;
        }
      })
      .join("; "),
    remediation: [
      ...fixes,
      steps.some(({ cause }) => cause === "down")
        ? `Run \`lando start\` so those steps can run, or ${rerun}`
        : `Or ${rerun}`,
    ].join(" "),
  };
};

/**
 * When destroy would also remove data without some of its steps, that is a decision for the
 * caller: `--yes` accepts it, an interactive session is asked, and anything else fails closed.
 */
export const confirmDestroyWithoutSteps = Effect.fnUntraced(function* (
  gap: DestroyStepGap | undefined,
): Effect.fn.Return<void, LandofileEventsSkippedError> {
  if (gap === undefined) return;
  const skippedError = (message: string) =>
    new LandofileEventsSkippedError({ message, reason: gap.reason, remediation: gap.remediation });
  const interaction = yield* Effect.serviceOption(InteractionService);
  if (Option.isNone(interaction) || !(yield* interaction.value.isInteractive)) {
    return yield* skippedError(`${gap.summary} (${gap.reason}), and this destroy removes data.`);
  }
  const confirmed = yield* interaction.value
    .confirm({
      message: `${gap.summary} (${gap.reason}). ${gap.remediation} Remove this app's data without those steps?`,
      default: false,
    })
    .pipe(
      Effect.scoped,
      Effect.catch(() => Effect.succeed(false)),
    );
  if (!confirmed) {
    return yield* skippedError("Destroy cancelled. The app was not changed.");
  }
});
