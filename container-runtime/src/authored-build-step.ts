/** Ids of the build steps a Landofile wrote. Planning refuses the prefix in every other step's id. */
export const AUTHORED_BUILD_STEP_PREFIX = "authored-";

export const isAuthoredBuildStep = (step: { readonly id?: unknown }): boolean =>
  typeof step.id === "string" && step.id.startsWith(AUTHORED_BUILD_STEP_PREFIX);
