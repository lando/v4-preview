import { withDiscoveryCwd } from "@lando/landofile/operation-discovery";
import type { LoadScopedLandofile } from "@lando/sdk/schema";
import { AppPlanner } from "@lando/sdk/services";
import { Effect } from "effect";

export const resolveToolingPlan = Effect.fnUntraced(function* (input: {
  readonly landofile: LoadScopedLandofile;
  readonly appRoot: string | undefined;
}) {
  const plan = AppPlanner.use((planner) => planner.plan(input.landofile));
  return yield* input.appRoot === undefined ? plan : withDiscoveryCwd(input.appRoot, plan);
});
