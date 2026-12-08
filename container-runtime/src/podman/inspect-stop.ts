import type { ServiceStopObservation } from "@lando/sdk/schema";
import { Option, Schema } from "effect";
import { observedStopSignalName } from "../stop-signal.ts";

const StopInspect = Schema.Struct({
  Config: Schema.Struct({
    StopSignal: Schema.optionalKey(Schema.Unknown),
    StopTimeout: Schema.optionalKey(Schema.Unknown),
  }),
});
// Podman's compat inspect reports the signal as a decimal string, libpod as a number.
const StopSignal = Schema.Union([Schema.String, Schema.Number.check(Schema.isInt())]);
const StopTimeout = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));

/**
 * Decode each setting independently so a malformed value never hides the other.
 */
export const stopObservationFromInspect = (inspect: unknown): ServiceStopObservation | undefined => {
  const config = Schema.decodeUnknownOption(StopInspect)(inspect).pipe(Option.map(({ Config }) => Config));
  const signal = config.pipe(
    Option.flatMap(({ StopSignal: value }) => Schema.decodeUnknownOption(StopSignal)(value)),
    Option.map(String),
    Option.filter((value) => value.trim().length > 0),
    // A spelling Lando does not recognize is still what the container has, so it is kept as is.
    Option.map((value) => observedStopSignalName(value) ?? value),
  );
  const grace = config.pipe(
    Option.flatMap(({ StopTimeout: value }) => Schema.decodeUnknownOption(StopTimeout)(value)),
  );
  if (Option.isNone(signal) && Option.isNone(grace)) return undefined;
  return {
    ...(Option.isSome(signal) ? { signal: signal.value } : {}),
    ...(Option.isSome(grace) ? { gracePeriodSeconds: grace.value } : {}),
  };
};
