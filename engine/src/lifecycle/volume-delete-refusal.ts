import { VolumeOperationError } from "@lando/sdk/errors";
import type { Cause } from "effect";

/** Only a definitive delete refusal proves the volume was not removed. */
export const inUseHolders = (cause: Cause.Cause<unknown>): readonly string[] | undefined => {
  const [reason] = cause.reasons;
  return cause.reasons.length === 1 &&
    reason?._tag === "Fail" &&
    reason.error instanceof VolumeOperationError &&
    reason.error.operation === "removeVolume"
    ? reason.error.inUseBy
    : undefined;
};
