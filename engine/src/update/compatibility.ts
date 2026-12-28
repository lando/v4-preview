import { mapFailures } from "@lando/sdk/command-result";
import { PluginOperationError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { validatePluginManifest } from "../operations/plugin-install.ts";
import { inspectInstalledPluginRegistry } from "../plugins/installed-registry.ts";
import { withPluginMutationLock } from "../plugins/mutation-lock.ts";
import { UpdatePermissionError } from "./errors.ts";
import { supportsCore } from "./plugin-plan.ts";

const compatibilityFailure = () =>
  new UpdatePermissionError({
    message:
      "Core replacement aborted: an installed plugin may be incompatible with the candidate Lando version.",
    remediation:
      "Update or remove incompatible plugins before replacing Lando, or choose a compatible Lando release.",
  });

export const checkCoreReplacement = Effect.fn("Update.checkCoreReplacement")(function* (input: {
  readonly pluginsRoot: string;
  readonly targetCoreVersion: string;
}) {
  const inspection = yield* Effect.tryPromise({
    try: () => inspectInstalledPluginRegistry(input.pluginsRoot),
    catch: compatibilityFailure,
  });
  if (inspection.failures.length > 0) return yield* Effect.fail(compatibilityFailure());
  for (const entry of Object.values(inspection.registry)) {
    const { manifest } = yield* Effect.tryPromise({
      try: () => validatePluginManifest(entry.path),
      catch: compatibilityFailure,
    });
    if (manifest.bundled !== true && !supportsCore(manifest.requires, input.targetCoreVersion)) {
      return yield* compatibilityFailure();
    }
  }
});

export const guardCoreReplacement = <A, E, R>(pluginsRoot: string, body: Effect.Effect<A, E, R>) =>
  withPluginMutationLock(pluginsRoot, "meta:update", body).pipe(
    mapFailures((error) =>
      error instanceof PluginOperationError
        ? new UpdatePermissionError({ message: error.message, remediation: error.remediation })
        : error,
    ),
  );
