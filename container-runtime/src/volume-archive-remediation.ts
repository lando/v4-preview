import { ProviderInternalError, ProviderUnavailableError, VolumeOperationError } from "@lando/sdk/errors";
import { publicationOutageAdvice, snapshotRecoveryAdvice } from "./snapshot-engine.ts";
import { runtimeRemediation } from "./transport-error.ts";

export type ArchivePhase = "extract" | "publish" | "dispose";

const freeSpaceRemediation =
  "Free disk space and retry: replacing a volume's contents needs room for a second copy of its data while Lando swaps the new data in.";

export const outOfSpace = (stderr: string): boolean => /no space left on device/iu.test(stderr);

export interface ArchiveFailureInput {
  readonly seed?: boolean;
  readonly exitCode?: number | undefined;
  readonly stderr?: string | undefined;
  readonly store?: string | undefined;
  readonly cause?: unknown;
  readonly replaced?: string | undefined;
  readonly spaceHint?: boolean;
}

export const phaseRemediation = (phase: ArchivePhase, stderr: string, input: ArchiveFailureInput): string => {
  const { cause } = input;
  const verification =
    cause instanceof VolumeOperationError && cause.operation === "verifyPublicationEngine"
      ? cause.remediation
      : undefined;
  // Without a predecessor the probe fails directly. The helper's own run.* errors
  // can carry the same tags, but their advice may tell the user to repeat the restore.
  const outage =
    (cause instanceof ProviderUnavailableError || cause instanceof ProviderInternalError) &&
    !cause.operation.startsWith("run.");
  const recovery = outage ? publicationOutageAdvice(cause) : snapshotRecoveryAdvice;
  switch (phase) {
    case "extract":
      if (outOfSpace(stderr)) return freeSpaceRemediation;
      return input.spaceHint === true
        ? "The disk may be full. Free disk space, then retry. If it isn't full, run `lando doctor`."
        : runtimeRemediation;
    case "publish":
      if (verification) return `The new contents may already be installed. ${verification}`;
      if (input.exitCode === 0)
        return `The new contents may already be installed. ${recovery} Then run \`lando start\` to finish the swap.`;
      return `${outOfSpace(stderr) ? "Free disk space, then run" : "Run"} \`lando start\` to finish the swap.`;
    case "dispose":
      if (verification) return `The new contents are installed. ${verification}`;
      if (outage || (cause instanceof VolumeOperationError && cause.operation === "restoreVolume"))
        return `The new contents are installed. ${recovery} Then run \`lando start\` to remove the previous copy.`;
      return "The new contents are installed, so do not repeat the restore. The next `lando start` removes the previous copy.";
    default:
      return phase satisfies never;
  }
};
