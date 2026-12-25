import { expandCronMacro, isMappableEveryDurationMs, parseEveryDurationMs } from "@lando/sdk/schema";
import { Cron, Result } from "effect";

const EVERY_PREFIX = /^@every\s+/u;
const AUTHORED_CRON_FIELD_COUNT = 5;

const everyExpression = (every: string): string | undefined => {
  const ms = parseEveryDurationMs(every);
  if (ms === undefined || !isMappableEveryDurationMs(ms)) return undefined;
  const seconds = ms / 1000;
  if (seconds < 60) return seconds === 1 ? "* * * * * *" : `*/${seconds} * * * * *`;
  const minutes = seconds / 60;
  if (minutes < 60) return minutes === 1 ? "0 * * * * *" : `0 */${minutes} * * * *`;
  const hours = minutes / 60;
  if (hours === 1) return "0 0 * * * *";
  return hours === 24 ? "0 0 0 * * *" : `0 0 */${hours} * * *`;
};

/**
 * The schedule text Lando hands to every evaluator: six fields (`second
 * minute hour day month weekday`) joined by single spaces. `@every` maps by
 * its duration, so every spelling of one duration (`60s`, `1m`, `60000ms`)
 * yields one string. Anything that is not an `@every`, a named schedule, or
 * five cron fields has no schedule text.
 */
export const scheduleExpression = (every: string): string | undefined => {
  const trimmed = every.trim();
  if (EVERY_PREFIX.test(trimmed)) return everyExpression(trimmed);
  const fields = expandCronMacro(trimmed).split(/\s+/u);
  return fields.length === AUTHORED_CRON_FIELD_COUNT ? `0 ${fields.join(" ")}` : undefined;
};

/**
 * Parse schedule text in a zone with Lando's fall-back rule: a schedule whose
 * hour field is unrestricted (its first list item is a bare star or a star
 * with step 1) runs in both passes of a repeated hour, so interval jobs never
 * pause for an hour; a schedule with restricted hours runs once, in the first
 * pass.
 */
export const scheduleCron = (schedule: string, timezone: string): Cron.Cron | undefined => {
  const probe = Cron.parse(schedule, timezone);
  if (Result.isFailure(probe)) return undefined;
  const onDstOverlap = probe.success.hours.size === 0 ? "both" : "earlier";
  return Result.getOrUndefined(Cron.parse(schedule, timezone, { onDstOverlap }));
};
