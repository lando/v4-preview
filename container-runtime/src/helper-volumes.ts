import { redactProviderError } from "@lando/redaction/provider-error";
import { internalErrorRemediation } from "@lando/sdk/command-result";
import { VolumeOperationError } from "@lando/sdk/errors";
import type { EphemeralRunSpec } from "@lando/sdk/services";
import { Effect } from "effect";
import type { DataPlaneApiClient, ProviderDataPlaneOptions } from "./data-plane.ts";
import { ensureEphemeral2xx } from "./ephemeral-http-failure.ts";
import { confirmHelperEngine } from "./helper-engine.ts";
import { publicationVolumes } from "./snapshot-engine.ts";
import { volumeCreationLabels } from "./volume-creation.ts";

// Even a read-only mount can create a missing named volume. Check after the sweep and owner
// lookup, including when the helper is only discarding an unsuccessful import's staging.
export const confirmHelperMounts = Effect.fnUntraced(function* (
  options: ProviderDataPlaneOptions,
  mounts: EphemeralRunSpec["mounts"],
) {
  const bound = (yield* publicationVolumes)?.filter(({ name }) =>
    mounts?.some(({ store }) => store === name),
  );
  if (!bound?.length) return yield* confirmHelperEngine;
  for (const volume of bound) yield* volume.confirm(options, confirmHelperEngine);
});

export const ensureEphemeralVolumes = Effect.fnUntraced(function* (
  options: ProviderDataPlaneOptions,
  spec: EphemeralRunSpec,
  request: NonNullable<DataPlaneApiClient["request"]>,
) {
  const mounts = spec.mounts ?? [];
  if (mounts.length === 0) return;
  const owner = spec.owner;
  const plan = owner?.plan;
  if (owner === undefined || plan === undefined || plan.identity === undefined || plan.id !== owner.app) {
    return yield* redactProviderError(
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
    );
  }
  const bound = yield* publicationVolumes;
  const stores = [...new Set(mounts.map((mount) => mount.store))];
  for (const name of stores) {
    const store = plan.stores.find((candidate) => candidate.name === name);
    if (store === undefined) {
      return yield* redactProviderError(
        new VolumeOperationError({
          providerId: options.providerId,
          operation: "run.volume",
          message: "Lando's helper requested storage that isn't declared by the app plan.",
          remediation: internalErrorRemediation,
          details: { app: plan.id, store: name },
          store: name,
        }),
        options.redactor,
      );
    }
    if (bound?.some((volume) => volume.name === name)) continue;
    const labels = (options.volumeCreationLabels ?? volumeCreationLabels)(plan, store);
    yield* confirmHelperEngine;
    const response = yield* request({
      method: "POST",
      path: "/volumes/create",
      body: { Name: store.name, Labels: labels },
    });
    yield* ensureEphemeral2xx(options, spec, { operation: "run.volume", response });
  }
});
