import { redactProviderError } from "@lando/redaction/provider-error";
import { internalErrorRemediation } from "@lando/sdk/command-result";
import { VolumeOperationError } from "@lando/sdk/errors";
import type { EphemeralRunSpec } from "@lando/sdk/services";
import { Effect } from "effect";
import type { DataPlaneApiClient, ProviderDataPlaneOptions } from "./data-plane.ts";
import { ensureEphemeral2xx } from "./ephemeral-http-failure.ts";
import { confirmHelperEngine } from "./helper-engine.ts";
import { volumeCreationLabels } from "./volume-creation.ts";

export const ensureEphemeralVolumes = (
  options: ProviderDataPlaneOptions,
  spec: EphemeralRunSpec,
  request: NonNullable<DataPlaneApiClient["request"]>,
) => {
  const mounts = spec.mounts ?? [];
  if (mounts.length === 0) return Effect.void;
  const owner = spec.owner;
  const plan = owner?.plan;
  if (owner === undefined || plan === undefined || plan.identity === undefined || plan.id !== owner.app) {
    return Effect.fail(
      redactProviderError(
        new VolumeOperationError({
          providerId: options.providerId,
          operation: "run.volume",
          message:
            "Lando couldn't attach storage to its helper container because the app's ownership information is missing.",
          remediation: internalErrorRemediation,
          ...(owner === undefined ? {} : { details: { app: String(owner.app) } }),
          ...(mounts[0] === undefined ? {} : { store: mounts[0].store }),
        }),
        options.redactor,
      ),
    );
  }
  const stores = [...new Set(mounts.map((mount) => mount.store))];
  return Effect.forEach(stores, (name) => {
    const store = plan.stores.find((candidate) => candidate.name === name);
    if (store === undefined) {
      return Effect.fail(
        redactProviderError(
          new VolumeOperationError({
            providerId: options.providerId,
            operation: "run.volume",
            message: "Lando's helper requested storage that isn't declared by the app plan.",
            remediation: internalErrorRemediation,
            details: { app: plan.id, store: name },
            store: name,
          }),
          options.redactor,
        ),
      );
    }
    const labels = (options.volumeCreationLabels ?? volumeCreationLabels)(plan, store);
    return confirmHelperEngine.pipe(
      Effect.andThen(() =>
        request({
          method: "POST",
          path: "/volumes/create",
          body: { Name: store.name, Labels: labels },
        }),
      ),
      Effect.flatMap((response) => ensureEphemeral2xx(options, spec, { operation: "run.volume", response })),
    );
  }).pipe(Effect.asVoid);
};
