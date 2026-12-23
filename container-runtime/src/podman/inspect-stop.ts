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
const SignedStopTimeout = Schema.Number.check(Schema.isInt());

/**
 * The shutdown grace a container actually carries, as the stop transport deadline reads it.
 * `finite` includes an explicit zero, which kills immediately; a negative engine timeout is
 * the engines' spelling for no kill deadline, so it is `unlimited`, never a short grace.
 * `unknown` means inspection carried no usable value, so the engine default applies.
 */
export type StopGrace =
  | { readonly kind: "finite"; readonly seconds: number }
  | { readonly kind: "unlimited" }
  | { readonly kind: "unknown" };

export const stopGraceFromInspect = (inspect: unknown): StopGrace => {
  const timeout = Schema.decodeUnknownOption(StopInspect)(inspect).pipe(
    Option.flatMap(({ Config }) => Schema.decodeUnknownOption(SignedStopTimeout)(Config.StopTimeout)),
  );
  if (Option.isNone(timeout)) return { kind: "unknown" };
  return timeout.value < 0 ? { kind: "unlimited" } : { kind: "finite", seconds: timeout.value };
};

const InspectBody = Schema.fromJsonString(Schema.Unknown);

export const stopGraceFromInspectBody = (body: string): StopGrace =>
  stopGraceFromInspect(Option.getOrUndefined(Schema.decodeUnknownOption(InspectBody)(body)));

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
