import { Effect } from "effect";
import { acquirePluginSourceMetadata } from "../plugin-source-metadata";
import { TemplateSourceError } from "./files";
import { type TemplateFile, inspectTemplate } from "./git-source";

const invalid = () =>
  new TemplateSourceError({
    kind: "plugin-template",
    message: "The plugin template is unavailable or ambiguous.",
    remediation: "Use plugin:<plugin>/<template> to select an installed contribution.",
  });

export const listPluginTemplateMetadata = Effect.fnUntraced(function* () {
  const { plugins } = yield* acquirePluginSourceMetadata();
  return plugins.flatMap((plugin) =>
    (plugin.manifest.contributes?.templates ?? []).map((entry) => ({ plugin, entry })),
  );
});

export const acquirePluginTemplate = Effect.fn("Template.acquirePlugin")(function* (ref: string) {
  const explicit = ref.startsWith("plugin:");
  const match = /^plugin:((?:@[a-z0-9_.-]+\/)?[a-z0-9_.-]+)\/([a-z0-9][a-z0-9-]*)$/u.exec(ref);
  if (explicit && !match) return yield* invalid();
  const candidates = (yield* listPluginTemplateMetadata()).filter(
    ({ plugin, entry }) => entry.id === (match?.[2] ?? ref) && (!match || plugin.manifest.name === match[1]),
  );
  const candidate = candidates[0];
  if (candidate === undefined && !explicit) return undefined;
  if (candidate === undefined || candidates.length !== 1 || candidate.plugin.packageRoot === undefined)
    return yield* invalid();
  const root = candidate.plugin.packageRoot.canonical;
  const { manifest } = candidate.plugin;
  const { template, inventory } = yield* inspectTemplate(root, candidate.entry.path);
  const files: readonly TemplateFile[] = inventory;
  return {
    template,
    inventory: files,
    root,
    source: {
      kind: "plugin" as const,
      name: String(manifest.name),
      id: candidate.entry.id,
      revision: manifest.version,
    },
  };
});
