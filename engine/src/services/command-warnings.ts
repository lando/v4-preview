import {
  MAX_COMMAND_WARNINGS,
  MAX_COMMAND_WARNING_BYTES,
  commandWarningOmission,
  mapFailures,
} from "@lando/sdk/command-result";
import { canonicalJson } from "@lando/sdk/digest";
import type { EventError } from "@lando/sdk/errors";
import { MessageWarnEvent, commandWarningEvent } from "@lando/sdk/events";
import type { CommandWarning, CommandWarningCode, ValidationIssue } from "@lando/sdk/schema";
import type { LandoEvent } from "@lando/sdk/services";
import { Cause, Context, DateTime, Effect, Schema } from "effect";
import { eventError } from "./event-validation.ts";
import {
  CommandWarnings,
  UNCODED_WARNING_CODE,
  externalWarningEvent,
  warningPublisher,
} from "./republish-command-warnings.ts";

export { CommandWarnings, MAX_COMMAND_WARNINGS };

/** One admitted warning: the raw report for machines, the redacted event for people. */
interface WarningEntry {
  readonly warning: CommandWarning;
  readonly event: LandoEvent;
}

/** The admitted warnings in publication order, for seeding a subscription and finishing a run. */
export interface CommandWarningsLedger {
  readonly count: () => number;
  /** The redacted events in `[from, to)`, in publication order. */
  readonly eventsBetween: (from: number, to: number) => ReadonlyArray<LandoEvent>;
  readonly omissionEvent: () => LandoEvent | undefined;
}

/**
 * The engine snapshots the redacted backlog, sizes the queue, and registers and seeds it without
 * yielding to a publisher.
 */
export interface EventSubscriptionSeed {
  /**
   * The collector whose admitted warnings may use this subscription's reserve. A queue seeded by
   * one invocation never extends that reserve to a detached or other-invocation publisher.
   */
  readonly owner?: object;
  readonly events: () => ReadonlyArray<LandoEvent>;
}

export const EventSubscriptionSeed = Context.Reference<EventSubscriptionSeed | undefined>(
  "@lando/engine/EventSubscriptionSeed",
  { defaultValue: () => undefined },
);

export interface CommandWarningsShape {
  /** A scoped observer shares the invocation's subscription reserve, not a new one. */
  readonly reservationOwner?: CommandWarningsShape;
  /** Records a publication. False when already admitted or when this collector delivers nothing. */
  readonly admit: (warning: CommandWarning, safe: LandoEvent) => boolean;
  /** Records event frames the output reader lost; they reach only the terminal document. */
  readonly noteDroppedEventFrames: (count: number) => Effect.Effect<void>;
  /** The admitted event-sourced warnings, in publication order, without the omission notice. */
  readonly list: Effect.Effect<ReadonlyArray<CommandWarning>>;
  /** Event frames the output reader lost, reported beside the warning bound. */
  readonly droppedEventFrames: Effect.Effect<number>;
  /** Publications the invocation bound omitted, plus what a republished capture dropped. */
  readonly omitted: Effect.Effect<number>;
  readonly noteOmitted: (count: number) => Effect.Effect<void>;
  /** True when the host prints notices after a failed command's error report. */
  readonly printsFailureNotices: boolean;
  readonly addFailureNotice: (body: string) => Effect.Effect<void>;
  readonly failureNotices: Effect.Effect<ReadonlyArray<string>>;
  readonly ledger: CommandWarningsLedger;
}

/** Ordinal comparison, so distinct Unicode keys never compare equal by locale rules. */
const byKey = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

// With no source context, the exact notice distinguishes warnings of the same code.
const commandWarningKey = (warning: CommandWarning): string => {
  const context = Object.entries(warning.context ?? {}).sort(([left], [right]) => byKey(left, right));
  const remediation = warning.remediation === undefined ? ["absent"] : ["present", warning.remediation];
  const identity =
    context.length === 0 ? [warning.code, [], warning.message, remediation] : [warning.code, context];
  return warning.issues === undefined
    ? JSON.stringify(identity)
    : canonicalJson([...identity, warning.issues]);
};

const encoder = new TextEncoder();
const warningBytes = (warning: CommandWarning): number => encoder.encode(JSON.stringify(warning)).byteLength;
const eventBytes = (event: LandoEvent): number => encoder.encode(JSON.stringify(event)).byteLength;

interface CommandWarningsOptions {
  readonly failureNotices?: boolean;
  /** False records without delivering, for a document evaluated several times before it is written. */
  readonly deliver?: boolean;
}

export const makeCommandWarnings = (options?: CommandWarningsOptions): CommandWarningsShape => {
  const entries: WarningEntry[] = [];
  /** Dedupe keys of the retained publications, bounded by the caps. */
  const admitted = new Set<string>();
  const failureNotices: string[] = [];
  const delivers = options?.deliver ?? true;
  let retainedBytes = 0;
  let omitted = 0;
  let framesDropped = 0;
  let omission: CommandWarning | undefined;
  const materializeOmission = (): CommandWarning | undefined => {
    if (omitted === 0) return undefined;
    omission ??= commandWarningOmission(omitted);
    return omission;
  };
  return {
    admit: (warning, safe) => {
      // Own the record: a publisher can mutate its event after publish returns.
      const owned: CommandWarning = {
        code: warning.code,
        message: warning.message,
        ...(warning.remediation === undefined ? {} : { remediation: warning.remediation }),
        ...(warning.context === undefined ? {} : { context: { ...warning.context } }),
        ...(warning.issues === undefined ? {} : { issues: structuredClone(warning.issues) }),
      };
      const key = commandWarningKey(owned);
      if (admitted.has(key)) return false;
      // Redaction can expand text, and the redacted event is what a subscription carries, so the
      // bound covers the larger of the record and its projection.
      const bytes = Math.max(warningBytes(owned), eventBytes(safe));
      // An over-bound warning is omitted whole, never clipped, and keeps no identity so a flood
      // cannot grow the key set.
      if (entries.length >= MAX_COMMAND_WARNINGS || retainedBytes + bytes > MAX_COMMAND_WARNING_BYTES) {
        omitted += 1;
        return false;
      }
      entries.push({ warning: owned, event: safe });
      admitted.add(key);
      retainedBytes += bytes;
      return delivers;
    },
    noteDroppedEventFrames: (count) =>
      Effect.sync(() => {
        framesDropped += Math.max(0, Math.trunc(count));
      }),
    list: Effect.sync(() => entries.map((entry) => entry.warning)),
    droppedEventFrames: Effect.sync(() => framesDropped),
    omitted: Effect.sync(() => omitted),
    noteOmitted: (count) =>
      Effect.sync(() => {
        omitted += Math.max(0, Math.trunc(count));
      }),
    printsFailureNotices: options?.failureNotices ?? false,
    addFailureNotice: (body) =>
      Effect.sync(() => {
        failureNotices.push(body);
      }),
    failureNotices: Effect.sync(() => [...failureNotices]),
    ledger: {
      count: () => entries.length,
      eventsBetween: (from, to) => entries.slice(from, to).map((entry) => entry.event),
      omissionEvent: () => {
        const omissionNotice = materializeOmission();
        return omissionNotice === undefined
          ? undefined
          : externalWarningEvent(omissionNotice, DateTime.nowUnsafe());
      },
    },
  };
};

const WarningEvent = Schema.Union([Schema.toEncoded(MessageWarnEvent), Schema.toType(MessageWarnEvent)]);

/** One validated publication: the warning the invocation owns, and the event it delivers for it. */
export interface DeliveredCommandWarning {
  readonly warning: CommandWarning;
  readonly event: MessageWarnEvent;
}

/** The warning the fields of a `message.warn` publication report, owned by the collector. */
const ownedWarning = (event: {
  readonly body: string;
  readonly code?: string | undefined;
  readonly remediation?: string | undefined;
  readonly context?: Readonly<Record<string, string>> | undefined;
  readonly issues?: readonly ValidationIssue[];
}): CommandWarning => ({
  code: event.code ?? UNCODED_WARNING_CODE,
  message: event.body,
  ...(event.remediation === undefined ? {} : { remediation: event.remediation }),
  ...(event.context === undefined ? {} : { context: { ...event.context } }),
  ...(event.issues === undefined ? {} : { issues: structuredClone(event.issues) }),
});

/** Event delivery can carry either the encoded or the decoded timestamp; delivery uses an instant. */
const deliveredEvent = (event: typeof WarningEvent.Type): MessageWarnEvent => ({
  ...event,
  timestamp: DateTime.isDateTime(event.timestamp)
    ? DateTime.toUtc(event.timestamp)
    : DateTime.makeUnsafe(event.timestamp),
});

/**
 * Decodes one warning publication once: the value this runtime delivers, with its timestamp
 * normalized to an instant, and the warning the invocation reports for it.
 */
export const decodePublishedWarning = (
  event: LandoEvent,
): Effect.Effect<DeliveredCommandWarning, EventError> =>
  Schema.decodeUnknownEffect(WarningEvent)(event, { onExcessProperty: "error" }).pipe(
    mapFailures((cause) => eventError("message.warn", "Event failed schema validation: message.warn", cause)),
    Effect.catchCauseIf(Cause.hasDies, (cause) =>
      Effect.fail(eventError("message.warn", "Event failed schema validation: message.warn", cause)),
    ),
    Effect.map((decoded) => {
      const delivered = deliveredEvent(decoded);
      return { warning: ownedWarning(delivered), event: delivered };
    }),
  );

/** Event delivery can carry either the encoded or decoded timestamp. */
export const commandWarningFromEvent = (event: LandoEvent): CommandWarning | undefined =>
  Schema.is(WarningEvent)(event) ? ownedWarning(event) : undefined;

/**
 * Admits one strictly validated publication with the invocation's collector. The event service runs
 * this inside the same synchronous commit that retains and delivers the event, so a refused repeat
 * is never retained, observed, or delivered, and interruption cannot spend a warning the commit
 * never stored. `{}` means this fiber has no collector and the event is delivered without admission.
 */
export const admitWarning = (
  collector: CommandWarningsShape | undefined,
  warning: CommandWarning,
  safe: LandoEvent,
): { readonly reservedBy?: object } | undefined => {
  if (collector === undefined) return {};
  if (!collector.admit(warning, safe)) return undefined;
  return { reservedBy: collector.reservationOwner ?? collector };
};

export const publishCommandWarnings = warningPublisher(commandWarningEvent);

/** Observe a scoped warning before invocation deduplication, without suppressing or replaying events. */
export const observeCommandWarning = Effect.fnUntraced(function* <A, E, R>(
  code: CommandWarningCode,
  effect: Effect.Effect<A, E, R>,
) {
  const collector = (yield* CommandWarnings) ?? makeCommandWarnings();
  const before = yield* collector.omitted;
  let reported = false;
  const observer: CommandWarningsShape = {
    ...collector,
    reservationOwner: collector.reservationOwner ?? collector,
    admit: (warning, safe) => {
      if (warning.code === code) reported = true;
      return collector.admit(warning, safe);
    },
  };
  const value = yield* effect.pipe(Effect.provideService(CommandWarnings, observer));
  return { value, reported, omitted: (yield* collector.omitted) - before };
});

/**
 * Runs `effect` in a collector of its own that records warnings without delivering them, so a
 * document evaluated several times warns nobody until its winner is published. A capture reports
 * what its own bound dropped, so the republisher can charge that count to the invocation.
 */
export const captureCommandWarnings = Effect.fnUntraced(function* <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.fn.Return<
  { readonly value: A; readonly warnings: ReadonlyArray<CommandWarning>; readonly omitted: number },
  E,
  R
> {
  const collector = makeCommandWarnings({ deliver: false });
  const value = yield* effect.pipe(Effect.provideService(CommandWarnings, collector));
  return { value, warnings: yield* collector.list, omitted: yield* collector.omitted };
});
