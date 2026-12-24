import { type PathInputs, makeLandoPaths } from "@lando/paths";
import { InvalidConfigFile, InvalidConfigRoot, RejectedEnvRoot } from "@lando/paths/config-sources";

/** Lando's paths, or undefined when the global config or environment cannot say where they are. */
export const resolvableLandoPaths = (
  inputs: PathInputs,
  required: Parameters<typeof makeLandoPaths>[1],
): ReturnType<typeof makeLandoPaths> | undefined => {
  try {
    return makeLandoPaths(inputs, required);
  } catch (error) {
    if (
      error instanceof InvalidConfigFile ||
      error instanceof InvalidConfigRoot ||
      error instanceof RejectedEnvRoot
    )
      return undefined;
    throw error;
  }
};
