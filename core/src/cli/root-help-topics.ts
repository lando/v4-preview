import { COMMAND_TOPICS } from "./command-topics";
import {
  BUNDLED_COMMAND_DESCRIPTORS,
  BUNDLED_PLUGIN_MANIFESTS,
} from "./generated/bundled-command-descriptors";
import { COMMAND_REGISTRY_MANIFEST } from "./generated/command-registry-manifest";
import { typeableName } from "./help-names";

const fixedTopics = {
  app: "Config, remotes, share, includes",
  apps: "Poweroff and scratch apps",
  meta: "Config, setup, updates, and diagnostics",
  plugin: "Install and author plugins",
  global: "Host-level global app",
  recipes: "Bundled recipes",
  scratch: COMMAND_TOPICS.scratch.description,
} as const;

export const isFixedHelpTopic = (topic: string): topic is keyof typeof fixedTopics =>
  Object.hasOwn(fixedTopics, topic);

export type ManifestCommand =
  (typeof COMMAND_REGISTRY_MANIFEST.commands)[keyof typeof COMMAND_REGISTRY_MANIFEST.commands];

export const isDeferred = (entry: ManifestCommand): boolean =>
  "deferred" in entry.spec && entry.spec.deferred !== undefined;

/** The registered namespace a built-in command is typed under through its top-level alias. */
export const aliasNamespaceOf = (entry: ManifestCommand): string | undefined => {
  const { primary } = typeableName({
    canonicalId: entry.spec.id,
    builtInAliases: entry.aliases,
    implicitNamespaceStrip: false,
  });
  const [namespace, ...rest] = primary.split(":");
  return namespace !== undefined &&
    rest.length > 0 &&
    primary !== entry.spec.id &&
    Object.hasOwn(COMMAND_TOPICS, namespace)
    ? namespace
    : undefined;
};

const aliasTopics = [
  ...new Set(
    Object.values(COMMAND_REGISTRY_MANIFEST.commands)
      .filter((entry) => !entry.hidden && !isDeferred(entry))
      .flatMap((entry) => aliasNamespaceOf(entry) ?? []),
  ),
]
  .filter((namespace) => !isFixedHelpTopic(namespace))
  .toSorted();

export const HELP_TOPICS: readonly string[] = [...Object.keys(fixedTopics), ...aliasTopics];

export const pluginTopicRows = (
  commands: readonly { readonly id: string; readonly pluginName: string; readonly hidden?: boolean }[],
  manifests: readonly { readonly name: string; readonly description?: string }[],
): readonly { readonly token: string; readonly summary: string }[] =>
  [...new Set(commands.filter((command) => !command.hidden).map((command) => command.id.split(":")[0] ?? ""))]
    .filter((topic) => topic.length > 0 && !Object.hasOwn(COMMAND_TOPICS, topic) && topic !== "run")
    .toSorted()
    .map((topic) => {
      const owners = new Set(
        commands
          .filter((command) => !command.hidden && command.id.startsWith(`${topic}:`))
          .map((command) => command.pluginName),
      );
      const descriptions = manifests
        .filter((manifest) => owners.has(manifest.name))
        .map((manifest) => manifest.description);
      return {
        token: `lando help ${topic}`,
        summary:
          descriptions.length === 1 && descriptions[0]
            ? descriptions[0]
            : `Commands in the ${topic} plugin namespace.`,
      };
    });

const bundledPluginTopics = pluginTopicRows(BUNDLED_COMMAND_DESCRIPTORS, BUNDLED_PLUGIN_MANIFESTS);
const topics: Readonly<Record<string, { readonly description: string }>> = COMMAND_TOPICS;

export const moreRows = (pluginTopics = bundledPluginTopics) =>
  [
    ...HELP_TOPICS.map((topic) => ({
      token: `lando help ${topic}`,
      summary: isFixedHelpTopic(topic) ? fixedTopics[topic] : (topics[topic]?.description ?? ""),
    })),
    ...pluginTopics,
    { token: "lando help --all", summary: "Every command and alias" },
    { token: "lando <command> --help", summary: "" },
  ] as const;

export const MORE_ROWS = moreRows();
