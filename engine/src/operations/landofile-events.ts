import { dirname, relative } from "node:path";
import { hasCapturedLandofile } from "@lando/landofile/app-resolution";
import { presentLandofileLayers, representativeLandofileLayer } from "@lando/landofile/layers";
import { shellArg } from "@lando/paths/shell-quote";
import { planRedactionValues } from "@lando/redaction/plan-values";
import { RedactionService } from "@lando/redaction/service";
import { mapFailures } from "@lando/sdk/command-result";
import { HostApprovalRequiredError, LandofileValidationError, StateStoreError } from "@lando/sdk/errors";
import { MessageInfoEvent } from "@lando/sdk/events";
import {
  type AbsolutePath,
  type AppPlan,
  type LandofileEventsOutcome,
  formatValidationIssuePath,
} from "@lando/sdk/schema";
import {
  AppPlanner,
  EventService,
  LandofileService,
  type RuntimeProviderRegistry,
  type StateStore,
} from "@lando/sdk/services";
import { storeErrorRemediation } from "@lando/state-store";
import { DateTime, Effect, Option, Result, Schema } from "effect";
import { type ResolvedAppTarget, loadUserLandofileAt } from "../landofile/app-resolution.ts";
import { PluginContributionGraph } from "../plugins/contribution-graph.ts";
import { isMissingGrant } from "../project-approval/authorize.ts";
import { STOP_EVENTS, firedEventNeeds, requireFiredEvents } from "../project-approval/plan-exposure.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { diagnosticRedactionOptions } from "../services/diagnostic-redaction.ts";
import { applicableTeardownHooks } from "./event-step-availability.ts";
import { readProvision } from "./worktree-provision.ts";

const unreadableAdvice =
  "Check `lando worktree:list`. Restore access to the worktree seed record or recover it from a backup before removing data.";

type TeardownSeedCheck = Effect.Effect<
  "absent" | "unfinished" | "unreadable" | { readonly kind: "unreadable"; readonly remediation: string },
  StateStoreError,
  StateStore
>;

/** Only hook sourcing during a retaining operation can tolerate an unreadable record. */
export const readTeardownSeed = Effect.fnUntraced(function* (root: AbsolutePath) {
  const record = yield* readProvision(root).pipe(
    mapFailures((error) =>
      error.reason === "decode" ? new StateStoreError({ ...error, remediation: unreadableAdvice }) : error,
    ),
  );
  if (record === null) return "absent" as const;
  if (record.appRoot !== root)
    return yield* new StateStoreError({
      operation: "get",
      reason: "path",
      message: "The worktree seed record belongs to a different app root.",
      remediation: unreadableAdvice,
    });
  return "unfinished" as const;
});

type LandofileEventSource =
  | { readonly kind: "plan"; readonly plan: AppPlan }
  | {
      readonly kind: "skip";
      readonly level: "info" | "warn";
      readonly reason: string;
      readonly remediation?: string;
      /** Loader or planner text; it may quote authored values, so it is published only redacted. */
      readonly detail?: string;
    };

const skip = (level: "info" | "warn", reason: string, detail?: string): LandofileEventSource => ({
  kind: "skip",
  level,
  reason,
  ...(detail === undefined ? {} : { detail }),
});

const eventDiagnosticRedactor = Effect.fnUntraced(function* (plan: ResolvedAppTarget["plan"]) {
  const redaction = yield* Effect.serviceOption(RedactionService);
  if (Option.isNone(redaction)) return undefined;
  const values = planRedactionValues(plan);
  return yield* redaction.value.forProfile("secrets", {
    ...(yield* diagnosticRedactionOptions(values.substring)),
    wholeTokenValues: values.wholeToken,
  });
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

/** An approval that is missing names what waits, since a notice lists no items. */
const skipForError = (root: string, reason: string, error: unknown): LandofileEventSource => {
  if (!Schema.is(HostApprovalRequiredError)(error)) return skip("warn", reason, errorText(error));
  const waiting = error.items.map(({ kind, file }) => {
    const path = relative(root, file);
    return kind === "plugin" ? `the plugin in ${dirname(path)}` : path;
  });
  return {
    kind: "skip",
    level: "warn",
    reason,
    remediation: error.remediation,
    detail: isMissingGrant(error) ? `Lando needs your approval for ${waiting.join(", ")}` : errorText(error),
  };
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
      AppPlanner.use((planner) => planner.plan(landofile, { purpose: "existing" })).pipe(
        // A plugin that waits leaves its service types unknown, which says nothing about why.
        Effect.catch(
          Effect.fnUntraced(function* (error) {
            const graph = yield* Effect.serviceOption(PluginContributionGraph);
            const refusal = Option.isNone(graph)
              ? undefined
              : yield* graph.value.appPluginRefusal?.(root) ?? Effect.void;
            return yield* Effect.fail(refusal ?? error);
          }),
        ),
      ),
    ),
    Effect.map((plan): LandofileEventSource => ({ kind: "plan", plan })),
    Effect.catch((error) => Effect.succeed(skipForError(root, loadFailure, error))),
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
  /** Missing Landofiles are informational. Warnings require confirmation before removing data. */
  readonly skip?: { readonly level: "info" | "warn"; readonly remediation: string | undefined };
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
  operation: "stop" | "destroy" = "stop",
  provision: TeardownSeedCheck = readTeardownSeed(target.root).pipe(
    Effect.catch((error) =>
      Effect.succeed({
        kind: "unreadable" as const,
        remediation: storeErrorRemediation(error, unreadableAdvice),
      }),
    ),
  ),
): Effect.fn.Return<
  PreparedLandofileEventPlan,
  StateStoreError,
  AppPlanner | LandofileService | RuntimeProviderRegistry | StateStore
> {
  // Only a plan that still holds the Landofile it was planned from may claim its steps ran. A
  // target marked applied keeps that field after teardown repoints its plan at the provider record.
  let source: LandofileEventSource = hasCapturedLandofile(target)
    ? { kind: "plan", plan: target.plan }
    : yield* planLandofileEvents(target);
  if (source.kind === "plan") {
    const run = {
      resolved: { plan: source.plan, outcome: { status: "ran" as const } },
      announce: Effect.void,
    };
    if (target.app.kind !== "user" || applicableTeardownHooks(source.plan, operation).length === 0)
      return run;
    const seed = yield* provision;
    if (seed === "absent") return run;
    const unreadable = seed === "unreadable" || typeof seed === "object";
    source = {
      kind: "skip",
      level: "warn",
      reason: unreadable
        ? "Lando cannot verify the worktree seed record and hooks could write to incomplete data"
        : "the worktree seed is unfinished and hooks could write to incomplete data",
      remediation: unreadable
        ? typeof seed === "object"
          ? seed.remediation
          : unreadableAdvice
        : "Check `lando worktree:list` and preserve any data you need before removing volumes.",
    };
  }
  // Without a redactor the loader text stays out of the notice rather than risk leaking a value.
  const redactor = source.detail === undefined ? undefined : yield* eventDiagnosticRedactor(target.plan);
  const detail =
    source.detail === undefined || redactor === undefined ? "" : `. ${redactor.redactString(source.detail)}`;
  const reason = `${source.reason}${detail}`;
  const body = `Skipping Landofile events for ${target.plan.name}: ${reason}.`;
  const announce =
    source.level === "warn"
      ? publishCommandWarnings([
          {
            code: "LANDO_EVENTS_SKIPPED",
            message: body,
            remediation:
              source.remediation ??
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
      skip: { level: source.level, remediation: source.remediation },
    },
    announce,
  };
});

/** The event plan of an operation that goes by the record alone. It reads no Landofile. */
export const withoutLandofileEvents = ({ plan }: ResolvedAppTarget): PreparedLandofileEventPlan => ({
  resolved: {
    plan: { ...plan, events: {} },
    outcome: { status: "skipped", reason: "the operation runs no Landofile events" },
  },
  announce: Effect.void,
});

/** A workspace stop uses the current event plan only if it can run the whole set without asking. */
export const prepareWorkspaceStopEvents = Effect.fnUntraced(function* (
  target: ResolvedAppTarget,
  workspaceName: string,
) {
  const prepared = yield* prepareLandofileEventPlan(target);
  if (prepared.resolved.outcome.status === "skipped") return prepared;
  const { plan } = prepared.resolved;
  const approval = yield* Effect.result(
    firedEventNeeds(plan, STOP_EVENTS).pipe(
      Effect.flatMap((needs) => requireFiredEvents(plan, { ...needs, mode: "check" }, needs.steps)),
    ),
  );
  if (Result.isSuccess(approval)) return prepared;

  const missing = approval.failure._tag === "HostApprovalRequiredError" && isMissingGrant(approval.failure);
  const redactor = missing ? undefined : yield* eventDiagnosticRedactor(plan);
  const reason = missing
    ? "changes nobody approved"
    : (redactor?.redactString(approval.failure.message) ??
      "Lando could not check approval for the stop events.");
  const remediation = missing
    ? `Run \`lando workspace:start ${shellArg(workspaceName)}\` in a terminal to be asked about those changes.`
    : (redactor?.redactString(approval.failure.remediation) ??
      "Check access to project approvals and host code.");
  return {
    resolved: {
      plan: { ...plan, events: {} },
      outcome: { status: "skipped", reason },
      skip: { level: "warn", remediation },
    },
    announce: publishCommandWarnings([
      {
        code: "LANDO_EVENTS_SKIPPED",
        message: missing
          ? `Skipped the workspace's stop events because they have ${reason}.`
          : `Skipped the workspace's stop events: ${reason}`,
        remediation,
        context: { app: String(plan.id), reason },
      },
    ]),
  } satisfies PreparedLandofileEventPlan;
});

/** `prepareLandofileEventPlan`, publishing its skip notice right away. */
export const resolveLandofileEventPlan = Effect.fnUntraced(function* (
  target: ResolvedAppTarget,
  operation: "stop" | "destroy" = "stop",
  provision?: TeardownSeedCheck,
) {
  const prepared = yield* prepareLandofileEventPlan(target, operation, provision);
  yield* prepared.announce;
  return prepared.resolved;
});
