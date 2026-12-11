import type { JsonSchema } from "../../../scripts/schema-compatibility/model.ts";
import { loadBuildFamilies, replaceReviewedBuild } from "./x-extension-build-steps-proof.ts";

// The reviewed projections of `services.<name>.build` before and after the optional
// `prepare` script key, frozen per published shape. Applied after the build steps
// delta, whose successor is this delta's witness.
export const buildPrepareFamilies = await loadBuildFamilies("x-extension-build-prepare.delta.json");

export const evolveHistoricalBuildPrepare = (historical: JsonSchema): JsonSchema =>
  replaceReviewedBuild(historical, buildPrepareFamilies);
