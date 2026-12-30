import { join } from "node:path";
import { mapFailures } from "@lando/sdk/command-result";
import { PluginOperationError } from "@lando/sdk/errors";
import { Effect, Result } from "effect";
import { validatePluginManifest } from "../operations/plugin-install.ts";
import { inspectInstalledPluginRegistry } from "../plugins/installed-registry.ts";
import { installedPluginRegistryPath } from "../plugins/installed-registry-file.ts";
import { withPluginMutationLock } from "../plugins/mutation-lock.ts";
import { UpdatePermissionError } from "./errors.ts";
import { supportsCore } from "./plugin-plan.ts";

export const checkCoreReplacement = Effect.fn("Update.checkCoreReplacement")(function* (input: {
  readonly pluginsRoot: string;
  readonly targetCoreVersion: string;
}) {
  const { pluginsRoot, targetCoreVersion } = input;
  const registryPath = installedPluginRegistryPath(pluginsRoot);
  const repairRegistry = `Repair the installed plugin registry at ${registryPath} before retrying.`;
  const refusal = `Cannot replace Lando with ${targetCoreVersion}:`;
  const inspection = yield* Effect.tryPromise({
    try: () => inspectInstalledPluginRegistry(pluginsRoot),
    catch: () =>
      new UpdatePermissionError({
        message: `${refusal} cannot read the installed plugin registry at ${registryPath}.`,
        remediation: repairRegistry,
      }),
  });
  const blockers = inspection.failures.map(({ wholeRegistry, pluginId, metadataPath }) =>
    wholeRegistry === true
      ? `Cannot read the installed plugin registry at ${metadataPath}.`
      : `Cannot read the registry entry for ${pluginId} at ${metadataPath}.`,
  );
  const remedies = inspection.failures.length === 0 ? [] : [repairRegistry];
  for (const [name, entry] of Object.entries(inspection.registry)) {
    const decoded = yield* Effect.result(
      Effect.tryPromise({ try: () => validatePluginManifest(entry.path), catch: (cause) => cause }),
    );
    if (Result.isFailure(decoded)) {
      blockers.push(`Cannot read the plugin manifest for ${name} at ${join(entry.path, "package.json")}.`);
    } else {
      const { manifest } = decoded.success;
      if (manifest.bundled === true || supportsCore(manifest.requires, targetCoreVersion)) continue;
      const range = manifest.requires?.["@lando/core"];
      blockers.push(
        range === undefined
          ? `${name} does not declare a required @lando/core range.`
          : `${name} requires @lando/core ${range}.`,
      );
    }
    if (/^(@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/iu.test(name)) {
      const command = entry.source === "linked" ? "meta:plugin:unlink" : "plugin:remove";
      remedies.push(`Run \`lando ${command} ${name}\`.`);
    } else {
      remedies.push(repairRegistry);
    }
  }
  if (blockers.length === 0) return;
  return yield* new UpdatePermissionError({
    message: [refusal, ...blockers.map((blocker) => `- ${blocker}`)].join("\n"),
    remediation: [...new Set(remedies), "Then retry, or choose a compatible Lando release."].join(" "),
  });
});

export const guardCoreReplacement = <A, E, R>(pluginsRoot: string, body: Effect.Effect<A, E, R>) =>
  withPluginMutationLock(pluginsRoot, "meta:update", body).pipe(
    mapFailures((error) =>
      error instanceof PluginOperationError
        ? new UpdatePermissionError({ message: error.message, remediation: error.remediation })
        : error,
    ),
  );
