import type { ServiceRuntimeInfo } from "@lando/sdk/services";
import { DateTime, Option } from "effect";

/**
 * The identity terms of one container run: the native container ID plus what the runtime reports
 * about the run itself. A restart keeps the container ID and advances the restart count or the
 * millisecond start time; a replacement changes the ID.
 */
export interface IncarnationSnapshot {
  readonly containerId?: string;
  readonly restartCount?: number;
  readonly startedAtMillis?: number;
}

export type IncarnationVerdict = "same" | "restarted" | "different";

const finiteMillis = (value: number | undefined): number | undefined =>
  value !== undefined && Number.isFinite(value) ? value : undefined;

export const startedAtMillis = (date: Date | undefined): number | undefined => {
  if (date === undefined) return undefined;
  const parsed = DateTime.make(date);
  return Option.isNone(parsed) ? undefined : finiteMillis(DateTime.toEpochMillis(parsed.value));
};

export const startedAtIsoMillis = (value: string | undefined): number | undefined => {
  if (value === undefined) return undefined;
  const parsed = DateTime.make(value);
  return Option.isNone(parsed) ? undefined : finiteMillis(DateTime.toEpochMillis(parsed.value));
};

export const serviceIncarnation = (
  runtime: Pick<ServiceRuntimeInfo, "containerId" | "restartCount" | "lastStartedAt">,
): IncarnationSnapshot => {
  const millis = startedAtMillis(runtime.lastStartedAt);
  return {
    ...(runtime.containerId === undefined ? {} : { containerId: runtime.containerId }),
    ...(runtime.restartCount === undefined ? {} : { restartCount: runtime.restartCount }),
    ...(millis === undefined ? {} : { startedAtMillis: millis }),
  };
};

const startTimeRelation = (
  before: IncarnationSnapshot,
  after: IncarnationSnapshot,
): "same" | "newer" | "older" | "incomparable" => {
  if (before.startedAtMillis !== undefined && after.startedAtMillis !== undefined) {
    if (after.startedAtMillis > before.startedAtMillis) return "newer";
    if (after.startedAtMillis < before.startedAtMillis) return "older";
    return "same";
  }
  if (before.startedAtMillis === undefined && after.startedAtMillis === undefined) return "same";
  return "incomparable";
};

/**
 * Classifies one observation against another. `different` is a replacement, a missing container
 * identity, or an unprovable identity; `restarted` is the same verified container in a newer run,
 * proven by a higher restart count or a newer millisecond start time.
 */
export const compareIncarnations = (
  before: IncarnationSnapshot,
  after: IncarnationSnapshot,
): IncarnationVerdict => {
  const time = startTimeRelation(before, after);
  if (before.containerId === undefined && after.containerId === undefined)
    return time === "same" ? "same" : "different";
  if (
    before.containerId === undefined ||
    after.containerId === undefined ||
    before.containerId !== after.containerId
  )
    return "different";
  if (time === "older") return "different";
  const beforeCount = before.restartCount;
  const afterCount = after.restartCount;
  if (beforeCount !== undefined && afterCount !== undefined) {
    if (afterCount > beforeCount) return "restarted";
    if (afterCount < beforeCount && time === "newer") return "restarted";
  }
  if (time === "incomparable") return "different";
  if (time === "newer") return "restarted";
  if (beforeCount !== undefined && afterCount !== undefined && afterCount < beforeCount) return "different";
  return "same";
};

/**
 * A stricter confirmation for diagnostic evidence: when either sample reports a restart count,
 * both must report the same count. General supervision keeps `compareIncarnations` semantics.
 */
export const confirmSameIncarnation = (before: IncarnationSnapshot, after: IncarnationSnapshot): boolean => {
  if (compareIncarnations(before, after) !== "same") return false;
  if (before.restartCount === undefined && after.restartCount === undefined) return true;
  return (
    before.restartCount !== undefined &&
    after.restartCount !== undefined &&
    before.restartCount === after.restartCount
  );
};
