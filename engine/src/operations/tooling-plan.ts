import { withDiscoveryCwd } from "@lando/landofile/operation-discovery";
import type { LoadScopedLandofile } from "@lando/sdk/schema";
import { AppPlanner } from "@lando/sdk/services";
import { Effect } from "effect";

export const resolveToolingPlan = Effect.fnUntraced(function* (input: {
  readonly landofile: LoadScopedLandofile;
  readonly appRoot: string | undefined;
}) {
  // A task runs in a service the app already has. A step that must start one goes through
  // activation, which replans live and keeps creation fail-closed.
  const plan = AppPlanner.use((planner) => planner.plan(input.landofile, { purpose: "existing" }));
  return yield* input.appRoot === undefined ? plan : withDiscoveryCwd(input.appRoot, plan);
});
