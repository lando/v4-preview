import { oneShotJobConsumers } from "@lando/container-runtime/podman/service-change";
import { ExecutionPolicyError } from "@lando/sdk/errors";
import type { AppPlan, SecretFileSource, ServiceName } from "@lando/sdk/schema";
import { Effect } from "effect";
import { ExecutionAdmission, checkSecretSources } from "../execution/admission.ts";
import { preflightEnvironment } from "../execution/environment-preflight.ts";
import { preflightEventHost } from "../execution/tooling-preflight.ts";
import { referencesIn } from "../project-approval/environment-exposure.ts";
import { dispatchesArtifactBuild } from "../services/build-artifact-runner.ts";
import { artifactBuildTargets } from "../services/build-artifact-sharing.ts";
import { EVENTS_BEFORE_FIRST_BUILD } from "./event-step-availability.ts";
import { selectParkedStartPlan } from "./parked-start.ts";
import { selectRebuildPlan } from "./service-selection.ts";

interface StartScope {
  readonly services?: readonly ServiceName[] | undefined;
  readonly park?: boolean | undefined;
  readonly reconcile?: boolean | undefined;
}

export const selectStartPlan = (plan: AppPlan, { services, park }: StartScope) => {
  if (park === true) return selectParkedStartPlan(plan, services);
  return services?.length ? selectRebuildPlan(plan, services) : Effect.succeed(plan);
};

/** Check the bindings eligible for use. Only the provider can decide what to reuse.
 * The resolver still authorizes each actual read. File paths and host variables are separate authority. */
export const preflightStart = Effect.fnUntraced(function* (
  plan: AppPlan,
  scope: StartScope = {},
  phase: "captured" | "effective" = "effective",
) {
  const admission = yield* ExecutionAdmission;
  if (admission === undefined) return;
  yield* preflightEventHost(plan, [...EVENTS_BEFORE_FIRST_BUILD, "post-start"]);
  // A captured plan can lack services that live planning adds. Check the known subset now.
  // Only the effective plan under the lock validates the entire selection.
  const services =
    phase === "captured" && scope.services?.length
      ? scope.services.filter((name) => Object.hasOwn(plan.services, name))
      : scope.services;
  if (scope.services?.length && services?.length === 0) return;
  const selected = yield* selectStartPlan(plan, { ...scope, services });
  const checkSecretValueReferences = Effect.fnUntraced(function* (
    grants: readonly { readonly source: SecretFileSource }[] = [],
  ) {
    yield* checkSecretSources(grants);
    for (const { source } of grants) {
      if (source.kind !== "value") continue;
      for (const { reference } of referencesIn(source.value)) yield* admission.authorizeSecret(reference);
    }
  });
  for (const service of Object.values(selected.services)) {
    // Reconcile checks every runtime binding, even for an otherwise idle job.
    if (scope.services?.length && scope.reconcile !== true) {
      const consumers = oneShotJobConsumers(service);
      if (consumers.length > 0 && !consumers.some((name) => Object.hasOwn(selected.services, name))) continue;
    }
    // Even "../shared" is marked app-relative. Until invocation admission can
    // verify bind custody through provider handoff, no host bind is supported.
    if (service.mounts.some((mount) => mount.type === "bind"))
      return yield* new ExecutionPolicyError({
        message: "This invocation cannot verify a host bind mount for app start.",
        remediation: "Remove host bind mounts before starting the app in this invocation.",
      });
    yield* preflightEnvironment(service.environment);
    yield* checkSecretValueReferences(service.secretFiles);
  }
  for (const target of Object.values(artifactBuildTargets(selected.services, plan.services))) {
    if (dispatchesArtifactBuild(target)) yield* checkSecretValueReferences(target.buildSecrets);
  }
  return selected;
});
