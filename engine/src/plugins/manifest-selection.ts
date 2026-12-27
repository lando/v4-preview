import type { CommandContribution, PluginManifest } from "@lando/sdk/schema";
import type { PluginPackageRoot } from "./plugin-package-root.ts";

export type PluginManifestSource = "bundled" | "system" | "user" | "app" | "explicit";
export interface PluginManifestEntry {
  readonly manifest: PluginManifest;
  readonly source: PluginManifestSource;
  readonly packageRoot?: PluginPackageRoot;
}
export interface CommandProvenance {
  readonly pluginName: string;
  readonly source: PluginManifestSource;
}
export interface ManifestDiagnostic {
  readonly _tag: string;
  readonly message: string;
  readonly remediation: string;
  /** The owner that kept the contested id or token; built-in, tooling, and core owners have no plugin. */
  readonly winner?: {
    readonly source: PluginManifestSource | "built-in" | "tooling" | "core";
    readonly pluginName?: string;
    readonly commandId?: string;
  };
  readonly loser?: CommandProvenance & { readonly commandId?: string };
}
export const CATALOG_DIAGNOSTIC_LIMIT = 100;

// Doctor filters duplicates and covered findings after selection. Carry overflow through
// each merge since the displayed count cannot tell us whether anything was lost.
export class CatalogDiagnostics {
  readonly diagnostics: ManifestDiagnostic[] = [];
  diagnosticsTruncated = false;

  push(diagnostic: ManifestDiagnostic) {
    if (this.diagnostics.length < CATALOG_DIAGNOSTIC_LIMIT) this.diagnostics.push(diagnostic);
    else this.diagnosticsTruncated = true;
  }

  append(source: Pick<CatalogDiagnostics, "diagnostics" | "diagnosticsTruncated">) {
    for (const diagnostic of source.diagnostics) this.push(diagnostic);
    this.diagnosticsTruncated ||= source.diagnosticsTruncated;
  }
}

export interface PluginCommandEntry extends CommandProvenance {
  readonly id: string;
  readonly descriptor: CommandContribution;
  readonly plugin: PluginManifestEntry;
}
export const selectPluginManifests = <T extends PluginManifestEntry>(
  sources: readonly (readonly T[])[],
  disable: readonly string[] = [],
) => {
  const owners = new Map<string, T>();
  for (const source of sources) for (const plugin of source) owners.set(plugin.manifest.name, plugin);
  const disabled = new Set(disable);
  const plugins = [...owners.values()].filter((plugin) => !disabled.has(plugin.manifest.name));
  const commands = new Map<string, PluginCommandEntry>();
  const diagnostics = new CatalogDiagnostics();
  for (const plugin of plugins) {
    const provenance = { pluginName: plugin.manifest.name, source: plugin.source };
    for (const descriptor of plugin.manifest.contributes?.commands ?? []) {
      const winner = commands.get(descriptor.id);
      if (winner !== undefined) {
        diagnostics.push({
          _tag: "PluginDescriptorMismatchError",
          message: `Command ${descriptor.id} from ${provenance.pluginName} is shadowed by ${winner.pluginName}.`,
          remediation: "Rename the duplicate command or disable the unwanted plugin.",
          winner: { pluginName: winner.pluginName, source: winner.source, commandId: descriptor.id },
          loser: { ...provenance, commandId: descriptor.id },
        });
        continue;
      }
      commands.set(descriptor.id, { ...provenance, id: descriptor.id, descriptor, plugin });
    }
  }
  return { plugins, commands: [...commands.values()], ...diagnostics };
};
