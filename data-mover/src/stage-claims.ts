import { mapFailures } from "@lando/sdk/command-result";
import { DataTransferError, errnoCode, safeFileIoError } from "@lando/sdk/errors";
import { ADVISORY_LOCK_SUFFIX } from "@lando/state-store/lock";
import { type StageDirectory, makeStageClaims } from "@lando/state-store/stage-claims";
import { Effect } from "effect";

const stagePrefix = ".lando-stage-";
const claims = makeStageClaims(
  "transfer staging file",
  (prefix) => prefix.startsWith(stagePrefix) && prefix.length > stagePrefix.length,
);

export const claimStagePath = Effect.fn("DataMover.claimStagePath")(function* (
  directory: StageDirectory,
  prefix: string,
) {
  return yield* claims.reserve(directory, `${stagePrefix}${prefix}`).pipe(
    mapFailures((error) => {
      const path = error.path?.endsWith(ADVISORY_LOCK_SUFFIX)
        ? error.path.slice(0, -ADVISORY_LOCK_SUFFIX.length)
        : directory.path;
      const cause =
        errnoCode(error.cause) === undefined ? error : safeFileIoError("stage", path, error.cause);
      return new DataTransferError({
        operation: "stage",
        toEndpoint: "hostPath",
        message: "Failed to reserve a transfer staging file.",
        cause,
        remediation: cause.remediation,
      });
    }),
  );
});
