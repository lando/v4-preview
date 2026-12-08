import { Cron, DateTime, Result } from "effect";

import { scheduleCron, scheduleExpression } from "./cadence.ts";

export const nextRunAt = (every: string, now: DateTime.Utc, timezone: string): DateTime.Utc | undefined => {
  const schedule = scheduleExpression(every);
  if (schedule === undefined) return undefined;
  const cron = scheduleCron(schedule, timezone);
  if (cron === undefined) return undefined;
  // Cron.next throws for a calendar it can never satisfy (for example 31
  // February), which the schema and the scheduler both accept. One job with no
  // possible next run must not fail the whole listing.
  const next = Result.try({ try: () => Cron.next(cron, now), catch: () => undefined });
  if (Result.isFailure(next)) return undefined;
  return DateTime.makeUnsafe(next.success.toISOString());
};

export const formatNextRun = (value: DateTime.Utc | undefined): string | undefined =>
  value === undefined ? undefined : DateTime.formatIso(value);
