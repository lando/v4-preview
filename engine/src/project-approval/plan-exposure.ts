import type { AppRef, CurrentExecutableAppPlan, LoadScopedLandofile } from "@lando/sdk/schema";
import type { AppPlanPurpose } from "@lando/sdk/services";
import { Context, Effect } from "effect";
import type { KnownEventSetResolution } from "../planner/event-set.ts";
import { recheckProjectExposure, rememberProjectExposure, requireProjectExposure } from "./exposure.ts";
import type { ExposureInput } from "./exposure-facts.ts";
import { retainGeneratedGlobalDefaults } from "./global-defaults.ts";

/** Full forks check effective mounts after dropping sources outside the copied workspace. */
export const DeferFullForkExposureCheck = Context.Reference<boolean>(
  "@lando/engine/DeferFullForkExposureCheck",
  { defaultValue: () => false },
);

export const planExposureGate = Effect.fnUntraced(function* (
  input: {
    readonly landofile: LoadScopedLandofile;
    readonly kind?: AppRef["kind"];
    readonly mode?: "validate";
    readonly purpose?: AppPlanPurpose;
    readonly scratchOwner?: ExposureInput["scratchOwner"];
  },
  {
    landofile,
    provenance,
    globalConfig,
  }: Pick<KnownEventSetResolution, "landofile" | "provenance" | "globalConfig">,
) {
  if (input.mode === "validate") return (_plan: CurrentExecutableAppPlan) => Effect.void;
  const create = (input.purpose ?? "create") === "create";
  const defer = input.kind === "scratch" && (yield* DeferFullForkExposureCheck);
  const approve = create && !defer ? yield* requireProjectExposure : undefined;
  const compiled = retainGeneratedGlobalDefaults(input.landofile, {
    ...input.landofile,
    document: landofile,
    provenance,
  });
  return Effect.fnUntraced(function* (plan: CurrentExecutableAppPlan) {
    const inputs = {
      landofile: compiled,
      plan,
      ...(input.scratchOwner === undefined ? {} : { scratchOwner: input.scratchOwner }),
      ...(globalConfig === undefined ? {} : { globalConfig }),
    };
    if (approve !== undefined) yield* approve(inputs);
    rememberProjectExposure(plan, inputs);
    if (approve === undefined && create && input.kind === "global") yield* recheckProjectExposure(plan);
  });
});
