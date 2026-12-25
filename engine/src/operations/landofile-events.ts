import { hasCapturedLandofile } from "@lando/landofile/app-resolution";
import { presentLandofileLayers, representativeLandofileLayer } from "@lando/landofile/layers";
import { planRedactionValues } from "@lando/redaction/plan-values";
import { RedactionService } from "@lando/redaction/service";
import { mapFailures } from "@lando/sdk/command-result";
import { LandofileEventsSkippedError, LandofileValidationError } from "@lando/sdk/errors";
import { MessageInfoEvent } from "@lando/sdk/events";
import { type AppPlan, type LandofileEventsOutcome, formatValidationIssuePath } from "@lando/sdk/schema";
import {
  AppPlanner,
  EventService,
  InteractionService,
  LandofileService,
  type RuntimeProviderRegistry,
} from "@lando/sdk/services";
import { DateTime, Effect, Option, Result, Schema } from "effect";
import { type ResolvedAppTarget, loadUserLandofileAt } from "../landofile/app-resolution.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import type { UnavailableTeardownStep } from "./events.ts";

type LandofileEventSource =
  | { readonly kind: "plan"; readonly plan: AppPlan }
  | {
      readonly kind: "skip";
      readonly level: "info" | "warn";
      readonly reason: string;
      /** Loader or planner text; it may quote authored values, so it is published only redacted. */
      readonly detail?: string;
    };

const skip = (level: "info" | "warn", reason: string, detail?: string): LandofileEventSource => ({
  kind: "skip",
  level,
  reason,
  ...(detail === undefined ? {} : { detail }),
});

/** For a rejected Landofile, the first value to fix, since the error itself only counts them. */
const errorText = (error: unknown): string => {
  const [issue, ...others] = Schema.is(LandofileValidationError)(error) ? error.issues : [];
  const message = issue?.message ?? (error instanceof Error ? error.message : String(error));
  const at =
    issue === undefined || issue.path.length === 0 ? "" : `${formatValidationIssuePath(issue.path)}: `;
  const more = others.length === 0 ? "" : ` (and ${others.length} more)`;
  return `${at}${message.replace(/\.$/u, "")}${more}`;
};

/** Whether the applied root itself holds a Landofile; a Landofile in a parent folder is another app's. */
export const landofilePresentAt = (root: string): Effect.Effect<Result.Result<boolean, string>> =>
  presentLandofileLayers(root).pipe(
    mapFailures(errorText),
    Effect.map((layers) => representativeLandofileLayer(layers) !== undefined),
    Effect.result,
  );

/**
 * Plans the Landofile at the applied root so its events can run against the applied app, or
 * says why that is not possible: no Landofile there, it cannot be loaded, or it describes a
 * different app or provider than the one that is applied.
 */
const planLandofileEvents = Effect.fnUntraced(function* (
  target: ResolvedAppTarget,
): Effect.fn.Return<LandofileEventSource, never, AppPlanner | LandofileService | RuntimeProviderRegistry> {
  const root = target.root;
  const loadFailure = `the Landofile in ${root} could not be loaded`;
  const present = yield* landofilePresentAt(root);
  if (Result.isFailure(present)) return skip("warn", loadFailure, present.failure);
  if (!present.success) return skip("info", `no Landofile in ${root}`);
  const landofileService = yield* LandofileService;
  const planned = yield* loadUserLandofileAt(landofileService, root).pipe(
    Effect.flatMap((landofile) =>
      AppPlanner.use((planner) => planner.plan(landofile, { purpose: "existing" })),
    ),
    Effect.map((plan): LandofileEventSource => ({ kind: "plan", plan })),
    Effect.catch((error) => Effect.succeed(skip("warn", loadFailure, errorText(error)))),
  );
  if (planned.kind === "skip") return planned;
  const desired = planned.plan;
  if (desired.id !== target.plan.id) {
    return skip(
      "warn",
      `the Landofile in ${root} describes app ${desired.id} but ${target.plan.id} is applied`,
    );
  }
  if (desired.root !== root) {
    return skip("warn", `the Landofile in ${root} resolves to app root ${desired.root}`);
  }
  if (desired.provider !== target.plan.provider) {
    return skip(
      "warn",
      `the Landofile in ${root} selects provider ${desired.provider} but ${target.plan.provider} is applied`,
    );
  }
  return planned;
});

export interface LandofileEventPlan {
  /** The plan whose steps the operation runs; carries no events when they were skipped. */
  readonly plan: AppPlan;
  readonly outcome: LandofileEventsOutcome;
  /** `warn` when a Landofile is present but unusable; `info` when there is none to use. */
  readonly skipLevel?: "info" | "warn";
}

/** A resolved event plan whose skip notice, if any, is published only by `announce`. */
export interface PreparedLandofileEventPlan {
  readonly resolved: LandofileEventPlan;
  readonly announce: Effect.Effect<void, never, EventService>;
}

/**
 * The plan whose Landofile `events:` and `hostEvents` steps a lifecycle operation runs.
 *
 * A desired target that still holds its Landofile already carries them. Every other target —
 * one read back from applied state, or a desired target whose Landofile is no longer attached —
 * plans the Landofile at its root and runs the resolved steps only when that Landofile still
 * describes the same app and provider. Otherwise `announce` publishes one notice and the result
 * is `skipped`, so an operation never claims it ran hooks it could not resolve. Preparing
 * publishes nothing, so a caller can resolve the plan before it may emit events.
 */
export const prepareLandofileEventPlan = Effect.fnUntraced(function* (
  target: ResolvedAppTarget,
): Effect.fn.Return<
  PreparedLandofileEventPlan,
  never,
  AppPlanner | LandofileService | RuntimeProviderRegistry
> {
  // Only a plan that still holds the Landofile it was planned from may claim its steps ran. A
  // target marked applied keeps that field after teardown repoints its plan at the provider record.
  if (hasCapturedLandofile(target))
    return { resolved: { plan: target.plan, outcome: { status: "ran" } }, announce: Effect.void };
  const source = yield* planLandofileEvents(target);
  if (source.kind === "plan")
    return { resolved: { plan: source.plan, outcome: { status: "ran" } }, announce: Effect.void };
  const redaction = yield* Effect.serviceOption(RedactionService);
  const values = planRedactionValues(target.plan);
  // Without a redactor the loader text stays out of the notice rather than risk leaking a value.
  const detail =
    source.detail === undefined || Option.isNone(redaction)
      ? ""
      : `. ${(
          yield* redaction.value.forProfile("secrets", {
            sourceEnv: process.env,
            redactionTokens: values.substring,
            wholeTokenValues: values.wholeToken,
          })
        ).redactString(source.detail)}`;
  const reason = `${source.reason}${detail}`;
  const body = `Skipping Landofile events for ${target.plan.name}: ${reason}.`;
  const announce =
    source.level === "warn"
      ? publishCommandWarnings([
          {
            code: "LANDO_EVENTS_SKIPPED",
            message: body,
            remediation:
              "Check the reported reason and the Landofile at the recorded app root before retrying the lifecycle command.",
            context: { app: String(target.plan.id), reason },
          },
        ])
      : Effect.gen(function* () {
          const events = yield* EventService;
          yield* events
            .publish(MessageInfoEvent.make({ body, timestamp: DateTime.nowUnsafe() }))
            .pipe(Effect.ignore);
        });
  return {
    resolved: {
      plan: { ...target.plan, events: {} },
      outcome: { status: "skipped", reason },
      skipLevel: source.level,
    },
    announce,
  };
});

/** `prepareLandofileEventPlan`, publishing its skip notice right away. */
export const resolveLandofileEventPlan = Effect.fnUntraced(function* (target: ResolvedAppTarget) {
  const prepared = yield* prepareLandofileEventPlan(target);
  yield* prepared.announce;
  return prepared.resolved;
});

/** Why a data-removing destroy would run without some of its Landofile steps, and how to keep them. */
export interface DestroyStepGap {
  /** Leads the prompt and error, for example "Landofile events cannot run". */
  readonly summary: string;
  readonly reason: string;
  readonly remediation: string;
}

/** The gap left by a present Landofile that cannot source hooks, which may declare a `pre-destroy` backup step. */
export const landofileEventsGap = (outcome: LandofileEventsOutcome): DestroyStepGap | undefined =>
  outcome.status === "skipped"
    ? {
        summary: "Landofile events cannot run",
        reason: outcome.reason,
        remediation:
          "Fix the Landofile so its pre-destroy steps can run, or rerun with --yes to remove the data without them.",
      }
    : undefined;

/** The gap left by teardown steps that Lando refuses, or whose services are down, do not exist, or can't be resolved. */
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
            return `Lando can't tell which service ${label} runs in: ${step.reason.replace(/\.$/u, "")}`;
          case "refused-host":
            return `Lando refuses to run ${label}: ${step.reason.replace(/\.$/u, "")}`;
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
  yes: boolean,
): Effect.fn.Return<void, LandofileEventsSkippedError> {
  if (yes || gap === undefined) return;
  const skippedError = (message: string) =>
    new LandofileEventsSkippedError({ message, reason: gap.reason, remediation: gap.remediation });
  const interaction = yield* Effect.serviceOption(InteractionService);
  if (Option.isNone(interaction) || !(yield* interaction.value.isInteractive)) {
    return yield* skippedError(`${gap.summary} (${gap.reason}), and this destroy removes data.`);
  }
  const confirmed = yield* interaction.value
    .confirm({
      message: `${gap.summary} (${gap.reason}). Remove this app's data without them?`,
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
