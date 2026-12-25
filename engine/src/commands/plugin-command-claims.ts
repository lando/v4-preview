import type { CommandContribution, PluginManifest } from "@lando/sdk/schema";
import type { PluginCommandClaim } from "./ownership.ts";

/** Top-level tokens a manifest command descriptor declares, deduplicated, in declaration order. */
export const commandDescriptorAliases = (descriptor: CommandContribution): ReadonlyArray<string> => {
  const top = descriptor.topLevelAlias;
  const aliases =
    top === true
      ? [descriptor.id.replace(/^[^:]+:/u, "")]
      : top === false || top === undefined
        ? []
        : Array.isArray(top)
          ? top
          : [top];
  return [
    ...new Set(
      [...aliases, ...(descriptor.aliases ?? [])].map((alias) =>
        typeof alias === "string" ? alias : alias.name,
      ),
    ),
  ];
};

/** Plugin command claims from selected plugin manifests, without loading any plugin code. */
export const pluginCommandClaims = (
  manifests: ReadonlyArray<PluginManifest>,
): ReadonlyArray<PluginCommandClaim> =>
  manifests.flatMap((manifest) =>
    (manifest.contributes?.commands ?? []).map((command) => ({
      id: command.id,
      pluginName: manifest.name,
      provenance: manifest.bundled === true ? "bundled" : "external",
      aliases: commandDescriptorAliases(command),
    })),
  );
