import { ScratchAppError } from "@lando/sdk/errors";
import type { LandoCommandWarning } from "@lando/sdk/schema";
import type { SkippedScratchResource } from "./scanner.ts";

/** Volumes read as one list; a container names the reason the provider gave. */
const keptBecause = (skipped: ReadonlyArray<SkippedScratchResource>): string => {
  const volumes = skipped.filter(({ kind }) => kind !== "container").map(({ resource }) => resource);
  return [
    ...skipped
      .filter(({ kind }) => kind === "container")
      .map(({ resource, reason }) => `container ${resource} was not removed (${reason})`),
    ...(volumes.length === 0
      ? []
      : [`volume${volumes.length === 1 ? "" : "s"} ${volumes.join(", ")} changed after enumeration`]),
  ].join(" and ");
};

/** Names the explicit destroy: only that one forgets what another engine recorded. */
const retry = (id: string, skipped: ReadonlyArray<SkippedScratchResource>): string =>
  `Inspect ${skipped.map(({ kind, resource }) => `${kind} ${resource}`).join(", ")}, then run \`lando scratch:destroy ${id}\` again.`;

export const scratchRetainedError = (
  id: string,
  skipped: ReadonlyArray<SkippedScratchResource>,
): ScratchAppError =>
  new ScratchAppError({
    operation: "destroy",
    scratchId: id,
    message: `Scratch app ${id} was kept because ${keptBecause(skipped)}.`,
    remediation: retry(id, skipped),
  });

export const scratchRetainedWarnings = (
  id: string,
  skipped: ReadonlyArray<SkippedScratchResource>,
): ReadonlyArray<LandoCommandWarning> =>
  skipped.map((entry) => {
    const text = {
      message: `Scratch app ${id} was kept because ${keptBecause([entry])}.`,
      remediation: retry(id, [entry]),
    };
    return entry.kind === "container"
      ? { ...text, code: "LANDO_SCRATCH_RESOURCES_MAY_REMAIN", context: { scratch: id } }
      : {
          ...text,
          code: "LANDO_SCRATCH_VOLUME_RETAINED",
          context: { scratch: id, volume: entry.resource },
        };
  });
