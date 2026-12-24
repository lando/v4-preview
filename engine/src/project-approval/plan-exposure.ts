import type { AppRef, CurrentExecutableAppPlan, LoadScopedLandofile } from "@lando/sdk/schema";
import type { AppPlanPurpose } from "@lando/sdk/services";
import { Effect } from "effect";
import type { KnownEventSetResolution } from "../planner/event-set.ts";
import { recheckProjectExposure, rememberProjectExposure, requireProjectExposure } from "./exposure.ts";
import type { ExposureInput } from "./exposure-facts.ts";
import { retainGeneratedGlobalDefaults } from "./global-defaults.ts";
import { ScratchForkApproval } from "./scratch-fork.ts";

export const planExposureGate = Effect.fnUntraced(function* (
  input: {
    readonly landofile: LoadScopedLandofile;
    readonly kind?: AppRef["kind"];
    readonly mode?: "validate";
    readonly purpose: AppPlanPurpose;
    readonly scratchOwner?: ExposureInput["scratchOwner"];
  },
  {
    landofile,
    provenance,
    globalConfig,
  }: Pick<KnownEventSetResolution, "landofile" | "provenance" | "globalConfig">,
) {
  if (input.mode === "validate") return (_plan: CurrentExecutableAppPlan) => Effect.void;
  const create = input.purpose === "create";
  const fork = input.kind === "scratch" ? yield* ScratchForkApproval : undefined;
  // A full fork is checked once its mounts outside the copied workspace are dropped.
  const defer = fork?.copy !== undefined;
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
      ...(fork === undefined ? {} : { fork }),
    };
    if (approve !== undefined) yield* approve(inputs);
    rememberProjectExposure(plan, inputs);
    if (approve === undefined && create && input.kind === "global") yield* recheckProjectExposure(plan);
  });
});
