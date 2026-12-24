import type { CommandAliasPolicy } from "@lando/engine/commands/alias-policy";
import type { Spelling } from "@lando/engine/commands/ownership";
import { displayVersion } from "@lando/engine/version";
import { getRecipeCatalog } from "../recipes/catalog";
import { renderRecipeCatalog } from "../recipes/catalog-render";
import { builtInCommandNamespace } from "./built-in-command-facts";
import {
  BUILT_IN_COMMAND_META,
  type BuiltInCommandMeta,
  resolveTopLevelAliases,
} from "./built-in-command-meta";
import { COMMAND_TOPICS } from "./command-topics";
import {
  BUNDLED_COMMAND_DESCRIPTORS,
  BUNDLED_PLUGIN_MANIFESTS,
} from "./generated/bundled-command-descriptors";
import type { HelpPage, HelpRow, HelpSection } from "./help-page";

export type TypeableName = {
  readonly primary: string;
  readonly extras: ReadonlyArray<string>;
};

/**
 * Help names for the spellings that reach a command, in display order: `custom` bindings, declared
 * aliases, a task's own name when shown, and the canonical id last. Flag spellings never print.
 */
export const commandNames = (
  canonicalId: string,
  spellings: ReadonlyArray<Spelling>,
  options: { readonly taskName: boolean },
): TypeableName => {
  const tokens = [
    ...new Set(
      spellings
        .filter(
          (spelling) =>
            spelling.token !== canonicalId &&
            !spelling.token.startsWith("-") &&
            // A colon name still routes, but help advertises a nested task by its id.
            (spelling.kind !== "name" || (options.taskName && !spelling.token.includes(":"))),
        )
        .map((spelling) => spelling.token),
    ),
    ...(spellings.some((spelling) => spelling.kind === "canonical") ? [canonicalId] : []),
  ];
  const [primary = canonicalId, ...extras] = tokens;
  return { primary, extras };
};

/** Help names for a command whose reaching aliases are already known. */
export const typeableName = (input: {
  readonly canonicalId: string;
  readonly builtInAliases: ReadonlyArray<string>;
}): TypeableName =>
  commandNames(
    input.canonicalId,
    [
      { token: input.canonicalId, kind: "canonical" },
      ...input.builtInAliases.map((token) => ({ token, kind: "alias" as const })),
    ],
    { taskName: false },
  );

/** A built-in's help names: the spellings that reach it under an effective alias policy. */
export const builtInCommandNames = (commandId: string, policy?: CommandAliasPolicy): TypeableName =>
  commandNames(commandId, builtInCommandNamespace(policy).command("built-in", commandId)?.spellings ?? [], {
    taskName: false,
  });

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

export const isUnavailableCommand = (meta: BuiltInCommandMeta): boolean => meta.unavailable !== undefined;

/** The registered namespace a built-in command is typed under through its top-level alias. */
export const aliasNamespaceOf = (meta: BuiltInCommandMeta): string | undefined => {
  const { primary } = typeableName({
    canonicalId: meta.id,
    builtInAliases: resolveTopLevelAliases(meta),
  });
  const [namespace, ...rest] = primary.split(":");
  return namespace !== undefined &&
    rest.length > 0 &&
    primary !== meta.id &&
    Object.hasOwn(COMMAND_TOPICS, namespace)
    ? namespace
    : undefined;
};

const aliasTopics = [
  ...new Set(
    BUILT_IN_COMMAND_META.filter((meta) => meta.hidden !== true && !isUnavailableCommand(meta)).flatMap(
      (meta) => aliasNamespaceOf(meta) ?? [],
    ),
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

export const helpTopicSummary = (topic: string): string =>
  isFixedHelpTopic(topic) ? fixedTopics[topic] : (topics[topic]?.description ?? "");

export const moreRows = (pluginTopics = bundledPluginTopics) =>
  [
    ...HELP_TOPICS.map((topic) => ({
      token: `lando help ${topic}`,
      summary: helpTopicSummary(topic),
    })),
    ...pluginTopics,
    { token: "lando help --all", summary: "Every command and alias" },
    { token: "lando <command> --help", summary: "" },
  ] as const;

export type ThisAppHelpAvailability = { readonly _tag: "Ready" | "Disabled" | "Unavailable" };

export type ThisAppHelpRow<A extends ThisAppHelpAvailability = ThisAppHelpAvailability> = {
  readonly canonicalId: string;
  readonly primary: string;
  readonly extras: ReadonlyArray<string>;
  readonly summary: string;
  readonly availability?: A;
  /** The command that answers this task's canonical id instead; no spelling reaches the task. */
  readonly shadowedBy?: string;
};

const HELP_TOPIC_SET: ReadonlySet<string> = new Set(HELP_TOPICS);

declare const helpTopicBrand: unique symbol;
export type HelpTopic = string & { readonly [helpTopicBrand]: true };

export const isHelpTopic = (token: string): token is HelpTopic => HELP_TOPIC_SET.has(token);

export const COMMON_COMMAND_IDS = [
  "app:start",
  "app:stop",
  "app:restart",
  "app:rebuild",
  "app:destroy",
  "app:info",
  "app:check",
  "app:logs",
  "app:exec",
  "app:ssh",
  "apps:init",
  "apps:list",
  "meta:setup",
  "meta:doctor",
] as const;

const COMMON_ID_SET: ReadonlySet<string> = new Set(COMMON_COMMAND_IDS);

const AUTHORING_ORDER = [
  "meta:plugin:test",
  "meta:plugin:build",
  "meta:plugin:link",
  "meta:plugin:unlink",
  "meta:plugin:publish",
  "meta:plugin:trust-authoring-root",
] as const;

const AUTHORING_IDS: ReadonlySet<string> = new Set(AUTHORING_ORDER);
const AUTHORING_RANK = new Map<string, number>(AUTHORING_ORDER.map((id, index) => [id, index]));

const assertNever = (value: never): never => {
  throw new Error(`Unexpected help topic: ${String(value)}`);
};

const isHidden = (entry: BuiltInCommandMeta): boolean => entry.hidden === true;
const isCommon = (entry: BuiltInCommandMeta): boolean => COMMON_ID_SET.has(entry.id);

const toRow = (entry: BuiltInCommandMeta, aliasPolicy?: CommandAliasPolicy): ThisAppHelpRow => {
  const name = builtInCommandNames(entry.id, aliasPolicy);
  return {
    canonicalId: entry.id,
    primary: name.primary,
    extras: name.extras,
    summary: entry.summary,
  };
};

const visibleEntries = (): readonly BuiltInCommandMeta[] =>
  BUILT_IN_COMMAND_META.filter((entry) => !isHidden(entry));

export const visibleHelpRows = (aliasPolicy?: CommandAliasPolicy): readonly ThisAppHelpRow[] =>
  visibleEntries().map((entry) => toRow(entry, aliasPolicy));

export const commonRows = (aliasPolicy?: CommandAliasPolicy): readonly ThisAppHelpRow[] => {
  const byId = new Map(visibleEntries().map((entry) => [entry.id, entry] as const));
  return COMMON_COMMAND_IDS.flatMap((id) => {
    const entry = byId.get(id);
    return entry === undefined ? [] : [toRow(entry, aliasPolicy)];
  });
};

const topicEntries = (topic: HelpTopic): readonly BuiltInCommandMeta[] => {
  const entries = visibleEntries().filter((entry) => !isUnavailableCommand(entry));
  if (!isFixedHelpTopic(topic)) return entries.filter((entry) => aliasNamespaceOf(entry) === topic);
  switch (topic) {
    case "app":
      return entries.filter((entry) => entry.id.startsWith("app:") && !isCommon(entry));
    case "apps":
      return entries.filter(
        (entry) => entry.id.startsWith("apps:") && entry.id !== "apps:init" && entry.id !== "apps:list",
      );
    case "meta":
      // Plugin, global, and recipe commands have their own topics.
      return entries.filter(
        (entry) =>
          entry.id.startsWith("meta:") &&
          !/^meta:(?:plugin|global|recipes):/u.test(entry.id) &&
          !isCommon(entry),
      );
    case "plugin":
      return entries.filter((entry) => entry.id.startsWith("meta:plugin:") && !AUTHORING_IDS.has(entry.id));
    case "global":
      return entries.filter((entry) => entry.id.startsWith("meta:global:"));
    case "recipes":
      return entries.filter((entry) => entry.id.startsWith("meta:recipes:"));
    case "scratch":
      return entries.filter((entry) => entry.id.startsWith("apps:scratch:"));
    default:
      return assertNever(topic);
  }
};

export const authoringRows = (aliasPolicy?: CommandAliasPolicy): readonly ThisAppHelpRow[] =>
  visibleEntries()
    .filter((entry) => AUTHORING_IDS.has(entry.id) && !isUnavailableCommand(entry))
    .map((entry) => toRow(entry, aliasPolicy))
    .toSorted((left, right) => {
      const leftRank = AUTHORING_RANK.get(left.canonicalId) ?? Number.MAX_SAFE_INTEGER;
      const rightRank = AUTHORING_RANK.get(right.canonicalId) ?? Number.MAX_SAFE_INTEGER;
      return leftRank - rightRank;
    });

export const topicRows = (topic: HelpTopic, aliasPolicy?: CommandAliasPolicy): readonly ThisAppHelpRow[] =>
  topicEntries(topic).map((entry) => toRow(entry, aliasPolicy));

type CatalogHelpOptions = {
  readonly aliasPolicy?: CommandAliasPolicy;
  readonly thisAppRows?: ReadonlyArray<ThisAppHelpRow>;
};

const helpRow = (row: ThisAppHelpRow): HelpRow => ({
  term: row.primary,
  summary: row.summary,
  ...(row.extras.length === 0 ? {} : { aside: row.extras.join(", ") }),
});

const pageTitle = (): string => `Lando  ${displayVersion()}  ${process.platform}-${process.arch}`;

const byPrimary = (left: ThisAppHelpRow, right: ThisAppHelpRow): number =>
  left.primary.localeCompare(right.primary) || left.canonicalId.localeCompare(right.canonicalId);

const thisAppDisplayRow = (row: ThisAppHelpRow): ThisAppHelpRow => {
  if (row.shadowedBy !== undefined)
    return {
      ...row,
      summary: `[shadowed by the built-in ${row.shadowedBy} command] Run lando app:config:lint.`,
    };
  const availability = row.availability;
  if (availability === undefined) return row;
  switch (availability._tag) {
    case "Ready":
    case "Disabled":
      return row;
    case "Unavailable":
      return { ...row, summary: "[unavailable] Run lando app:config:lint." };
    default:
      return availability._tag satisfies never;
  }
};

const thisAppSection = (rows: ReadonlyArray<ThisAppHelpRow> = []): readonly HelpSection[] =>
  rows.length === 0 ? [] : [{ title: "THIS APP", rows: rows.map((row) => helpRow(thisAppDisplayRow(row))) }];

export const rootHelpPage = (
  options: CatalogHelpOptions & { readonly pluginTopics?: ReturnType<typeof pluginTopicRows> } = {},
): HelpPage => ({
  title: pageTitle(),
  usage: "lando <command> [flags]",
  sections: [
    { title: "COMMON", rows: commonRows(options.aliasPolicy).map(helpRow) },
    ...thisAppSection(options.thisAppRows),
    {
      title: "MORE",
      rows: moreRows(options.pluginTopics).map(({ token, summary }) => ({ term: token, summary })),
    },
  ],
  footer: [],
});

export const pluginTopicHelpPage = (
  topic: string,
  description: string,
  rows: readonly ThisAppHelpRow[],
): HelpPage => ({
  title: pageTitle(),
  usage: `lando help ${topic}`,
  sections: [{ title: topic.toUpperCase(), intro: description, rows: rows.toSorted(byPrimary).map(helpRow) }],
  footer: [],
});

export const topicHelpPage = (topic: HelpTopic, aliasPolicy?: CommandAliasPolicy): HelpPage => {
  const page = pluginTopicHelpPage(topic, topics[topic]?.description ?? "", topicRows(topic, aliasPolicy));
  if (topic !== "plugin") return page;
  const authoring = { title: "AUTHORING", rows: authoringRows(aliasPolicy).map(helpRow) };
  return { ...page, sections: [...page.sections, authoring] };
};

export const allHelpPage = (
  options: CatalogHelpOptions & {
    readonly pluginRows?: ReadonlyArray<ThisAppHelpRow>;
    readonly pluginNotice?: string;
  } = {},
): HelpPage => ({
  title: pageTitle(),
  usage: "lando help --all",
  sections: [
    {
      title: "ALL",
      rows: [...visibleHelpRows(options.aliasPolicy), ...(options.pluginRows ?? [])]
        .toSorted(byPrimary)
        .map(helpRow),
    },
    ...thisAppSection(options.thisAppRows),
  ],
  footer: [],
  ...(options.pluginNotice === undefined ? {} : { notices: [options.pluginNotice] }),
});

export const renderColdRecipesList = (): string => renderRecipeCatalog(getRecipeCatalog());
