import { MessageWarnEvent } from "@lando/sdk/events";
import type { CommandWarning } from "@lando/sdk/schema";
import { EventService, type EventServiceShape } from "@lando/sdk/services";
import { Context, DateTime, Effect, Option } from "effect";
import type { CommandWarningsShape } from "./command-warnings.ts";

export const UNCODED_WARNING_CODE = "LANDO_MESSAGE_WARN";
export const CommandWarnings = Context.Reference<CommandWarningsShape | undefined>(
  "@lando/engine/CommandWarnings",
  { defaultValue: () => undefined },
);

/** Captures may contain a third party's code or an uncoded event with context. */
export const externalWarningEvent = (warning: CommandWarning, timestamp: DateTime.Utc): MessageWarnEvent =>
  MessageWarnEvent.make({
    body: warning.message,
    ...(warning.code === UNCODED_WARNING_CODE ? {} : { code: warning.code }),
    ...(warning.remediation === undefined ? {} : { remediation: warning.remediation }),
    ...(warning.context === undefined ? {} : { context: warning.context }),
    ...(warning.issues === undefined ? {} : { issues: warning.issues }),
    timestamp,
  });

export interface PublishOptions {
  readonly events?: Pick<EventServiceShape, "publish">;
}

/** A publication failure must not fail the command it advises. */
export const warningPublisher = <W extends CommandWarning>(
  eventFor: (warning: W, timestamp: DateTime.Utc) => MessageWarnEvent,
) =>
  Effect.fnUntraced(function* (warnings: readonly W[], options?: PublishOptions) {
    if (warnings.length === 0) return;
    const events = options?.events ?? Option.getOrUndefined(yield* Effect.serviceOption(EventService));
    if (events === undefined) return;
    const timestamp = yield* DateTime.now;
    for (const warning of warnings) yield* events.publish(eventFor(warning, timestamp)).pipe(Effect.ignore);
  });

const publishExternalWarnings = warningPublisher(externalWarningEvent);

/** Provider and captured warnings aren't limited to Lando's codes. */
export const republishCommandWarnings = Effect.fnUntraced(function* (
  warnings: readonly CommandWarning[],
  options?: PublishOptions & { readonly omitted?: number },
) {
  const omitted = options?.omitted ?? 0;
  if (omitted > 0) {
    const collector = yield* CommandWarnings;
    if (collector !== undefined) yield* collector.noteOmitted(omitted);
  }
  yield* publishExternalWarnings(warnings, options);
});
