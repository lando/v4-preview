import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import { GlobalAppError } from "@lando/sdk/errors";
import { RuntimeProviderRegistry, StateStore } from "@lando/sdk/services";
import { Effect } from "effect";

import { installAndLoadGlobalPlan } from "./catalog.ts";
import { readGlobalPolicy } from "./enablement.ts";

/** Verify saved intent directly: a nested command can save policy before generation fails. */
const captureGlobalStartupAdmission = Effect.fn("GlobalApp.captureStartupAdmission")(function* () {
  const store = yield* StateStore;
  const expected = sha256Hex(canonicalJson(yield* readGlobalPolicy()));
  return Effect.gen(function* () {
    const current = sha256Hex(canonicalJson(yield* readGlobalPolicy()));
    if (current !== expected)
      return yield* Effect.fail(
        new GlobalAppError({
          operation: "startup-admission",
          message: "Global service policy changed after this command planned its services.",
          remediation:
            "Repeat the command to load the current policy. Run `lando global:list` to inspect enabled services.",
        }),
      );
  }).pipe(Effect.provideService(StateStore, store));
});

// Cold ensure and explicit activation share the policy snapshot that belongs to the
// installed plan. In particular, restart must not take a new snapshot after stop hooks.
export const loadGlobalActivation = Effect.fn("GlobalApp.loadActivation")(function* (
  services?: readonly string[],
) {
  const loaded = yield* installAndLoadGlobalPlan(services === undefined ? {} : { services });
  const verifyAdmission = yield* captureGlobalStartupAdmission();
  const selectProvider = Effect.flatMap(RuntimeProviderRegistry, (registry) => registry.select(loaded.plan));
  return { loaded, verifyAdmission, selectProvider };
});
