import { CommandConfirmationError, InteractionUnavailableError } from "@lando/sdk/errors";
import {
  TaskCompleteEvent,
  TaskStartEvent,
  TaskTreeCompleteEvent,
  TaskTreeStartEvent,
} from "@lando/sdk/events";
import {
  type InteractionError,
  type InteractionServiceShape,
  interactionErrorConfirmationReason,
} from "@lando/sdk/services";
import { Clock, DateTime, Effect } from "effect";

import type { DbCommandStep } from "./schemas.ts";

export type SqlPublisher = (event: {
  readonly _tag: string;
  readonly [key: string]: unknown;
}) => Effect.Effect<void, unknown>;

export const confirmationFailure = (
  reason: "declined" | "non-interactive",
  message: string,
  steps: ReadonlyArray<DbCommandStep>,
  remediation?: string,
) =>
  new CommandConfirmationError({
    reason,
    message: `${message} Steps: ${steps
      .map((step) => `${step.label}${step.destructive ? " (destructive)" : ""}`)
      .join("; ")}.`,
    remediation:
      remediation ??
      (reason === "declined"
        ? "Re-run and confirm, or pass --yes after reviewing the listed steps."
        : "Re-run where the prompt can be displayed, or pass --yes after reviewing the listed steps."),
  });

/**
 * The production confirmation wiring over an interaction service. A
 * non-interactive surface fails unavailable instead of resolving the
 * prompt's default, which would read as a decline.
 */
export const confirmWithInteraction =
  (interaction: Pick<InteractionServiceShape, "isInteractive" | "confirm">) =>
  (message: string): Effect.Effect<boolean, InteractionError> =>
    Effect.gen(function* () {
      if (!(yield* interaction.isInteractive))
        return yield* new InteractionUnavailableError({
          message: "Confirmation cannot be presented on a non-interactive surface.",
          remediation: "Re-run where the prompt can be displayed, or pass --yes.",
        });
      return yield* Effect.scoped(interaction.confirm({ message, default: false }));
    });

/**
 * Ask before destructive SQL work. A declined or cancelled prompt and an
 * unavailable interaction surface are different failures (`declined` vs
 * `non-interactive`).
 */
export const confirmOrFail = (
  input: { readonly yes: boolean },
  confirm: (message: string) => Effect.Effect<boolean, InteractionError>,
  steps: ReadonlyArray<DbCommandStep>,
  message: string,
) => {
  if (input.yes) return Effect.void;
  return confirm(message).pipe(
    Effect.catch((error) =>
      Effect.fail(confirmationFailure(interactionErrorConfirmationReason(error), message, steps)),
    ),
    Effect.flatMap((accepted) =>
      accepted ? Effect.void : Effect.fail(confirmationFailure("declined", message, steps)),
    ),
  );
};

export type SqlProgressHandle = {
  readonly complete: Effect.Effect<void, unknown>;
};

export const publishTree = Effect.fnUntraced(function* (
  publish: SqlPublisher,
  label: string,
  steps: ReadonlyArray<DbCommandStep>,
): Effect.fn.Return<SqlProgressHandle, unknown> {
  const startedAt = yield* Clock.currentTimeMillis;
  const now = yield* DateTime.now;
  yield* publish(
    TaskTreeStartEvent.make({
      parentId: "db",
      label,
      children: steps.map((step) => ({ id: step.id, label: step.label })),
      timestamp: now,
    }),
  );
  for (const step of steps) {
    yield* publish(
      TaskStartEvent.make({ taskId: step.id, parentId: "db", label: step.label, timestamp: now }),
    );
  }
  return {
    complete: completeTree(publish, steps, startedAt),
  };
});

export const completeTree = Effect.fnUntraced(function* (
  publish: SqlPublisher,
  steps: ReadonlyArray<DbCommandStep>,
  startedAt?: number,
) {
  const now = yield* DateTime.now;
  const durationMs = startedAt === undefined ? 0 : Math.max(0, (yield* Clock.currentTimeMillis) - startedAt);
  for (const step of steps) {
    yield* publish(TaskCompleteEvent.make({ taskId: step.id, durationMs, timestamp: now }));
  }
  yield* publish(
    TaskTreeCompleteEvent.make({
      parentId: "db",
      succeeded: steps.length,
      failed: 0,
      durationMs,
      timestamp: now,
    }),
  );
});
