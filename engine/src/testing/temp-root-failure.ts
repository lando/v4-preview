import { mapFailures } from "@lando/sdk/command-result";
import { causeMessage } from "@lando/sdk/errors";
import { PurgeProofFailure } from "@lando/sdk/schema";
import { Schema } from "effect";

export class TempRootRetirementError extends Schema.TaggedError<TempRootRetirementError>()(
  "TempRootRetirementError",
  {
    target: Schema.String,
    message: Schema.String,
    remediation: Schema.String,
    proofFailures: Schema.optionalKey(
      Schema.Array(
        Schema.Struct({ ...PurgeProofFailure.fields, phase: Schema.Literals(["preflight", "sweep"]) }),
      ),
    ),
  },
) {}

export const retirementError = (
  target: string,
  cause: unknown,
  proofFailures?: TempRootRetirementError["proofFailures"],
) =>
  new TempRootRetirementError({
    target,
    message: causeMessage(cause),
    ...(proofFailures?.length && { proofFailures }),
    remediation:
      "Preserve the temporary roots and inspect the failed cleanup stage before retrying with the original engine.",
  });

export const retirementFailures = (target: string) => mapFailures((cause) => retirementError(target, cause));
