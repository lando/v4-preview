import { ScratchAppError } from "@lando/sdk/errors";
import type { LandoCommandWarning } from "@lando/sdk/schema";
import type { SkippedScratchVolume } from "./scanner.ts";

const volumeList = (skipped: ReadonlyArray<SkippedScratchVolume>) =>
  skipped.map((entry) => entry.resource).join(", ");

export const scratchVolumeRetainedError = (
  id: string,
  skipped: ReadonlyArray<SkippedScratchVolume>,
): ScratchAppError => {
  const volumes = volumeList(skipped);
  const plural = skipped.length === 1 ? "" : "s";
  return new ScratchAppError({
    operation: "destroy",
    scratchId: id,
    message: `Scratch app ${id} was kept because volume${plural} ${volumes} changed after enumeration.`,
    remediation: `Inspect volume${plural} ${volumes}, then run the same command again.`,
  });
};

export const scratchVolumeRetainedWarnings = (
  id: string,
  skipped: ReadonlyArray<SkippedScratchVolume>,
): ReadonlyArray<LandoCommandWarning> =>
  skipped.map((entry) => ({
    code: "LANDO_SCRATCH_VOLUME_RETAINED",
    message: `Scratch app ${id} was kept because volume ${entry.resource} changed after enumeration.`,
    remediation: `Inspect volume ${entry.resource}, then run \`lando scratch:destroy ${id}\` again.`,
    context: { scratch: id, volume: entry.resource },
  }));
