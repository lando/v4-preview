import type { Environment } from "@lando/sdk/schema";
import { Effect } from "effect";
import { referencesIn } from "../project-approval/environment-exposure.ts";
import { ExecutionAdmission } from "./admission.ts";

/** Check known bindings without fetching values. Resolution still checks the live caller on every use. */
export const preflightEnvironment = Effect.fnUntraced(function* (
  environment: Environment | undefined,
  overrides?: Environment,
) {
  if (environment === undefined) return;
  const admission = yield* ExecutionAdmission;
  if (admission === undefined) return;
  for (const [name, value] of Object.entries(environment)) {
    if (overrides !== undefined && Object.hasOwn(overrides, name)) continue;
    for (const { reference } of referencesIn(value)) yield* admission.authorizeSecret(reference);
  }
});
