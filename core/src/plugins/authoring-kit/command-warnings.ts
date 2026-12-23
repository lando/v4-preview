import { publishCommandWarnings } from "@lando/engine/services/command-warnings";
import type { LandoCommandWarning, PluginManifest } from "@lando/sdk/schema";
import { Context, Effect } from "effect";

export const PluginAuthoringWarningsEnabled = Context.Reference<boolean>(
  "@lando/core/PluginAuthoringWarningsEnabled",
  { defaultValue: () => true },
);

const destructiveVerb =
  /:(?:destroy|remove|uninstall|prune|gc|reset|restore|rebuild|delete|drop|clear|wipe|purge)$/u;

export const warnAboutUndeclaredDestructiveCommands = Effect.fnUntraced(function* (manifest: PluginManifest) {
  if (!(yield* PluginAuthoringWarningsEnabled)) return;
  const warnings: LandoCommandWarning[] = [];
  for (const { id, destructive } of manifest.contributes?.commands ?? []) {
    if (destructive !== undefined || !destructiveVerb.test(id)) continue;
    warnings.push({
      code: "LANDO_PLUGIN_COMMAND_DESTRUCTIVE_UNDECLARED",
      message: `Command \`${id}\` looks destructive but has no \`destructive\` key, so Lando will not ask before it runs.`,
      remediation:
        'On the command in package.json, set `"destructive": true` to ask before every run, `"destructive": "when-needed"` if it asks once it knows what it will remove, or `"destructive": false` if it deletes and overwrites nothing.',
      context: { commandId: id },
    });
  }
  yield* publishCommandWarnings(warnings);
});
