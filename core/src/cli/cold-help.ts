import type { CommandAliasPolicy } from "@lando/engine/commands/alias-policy";
import type { Spelling } from "@lando/engine/commands/ownership";
import { CORE_VERSION } from "@lando/engine/version";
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
import {
  helpColorMode,
  shouldStyleHelp,
  bold as wrapBold,
  cyan as wrapCyan,
  dim as wrapDim,
} from "./help-style";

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
  "meta:plugin:new",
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

export type ColdHelpStyle = {
  readonly style?: boolean;
  readonly thisAppRows?: ReadonlyArray<ThisAppHelpRow>;
  readonly aliasPolicy?: CommandAliasPolicy;
  readonly pluginRows?: ReadonlyArray<ThisAppHelpRow>;
  readonly pluginNotice?: string;
  readonly pluginTopics?: readonly { readonly token: string; readonly summary: string }[];
};

type StyleFns = {
  readonly bold: (text: string) => string;
  readonly cyan: (text: string) => string;
  readonly dim: (text: string) => string;
};

const passthrough = (text: string): string => text;

const resolveStyle = (options?: ColdHelpStyle): StyleFns => {
  const styled =
    options?.style ??
    shouldStyleHelp({
      isTTY: process.stdout.isTTY === true,
      colorMode: helpColorMode(process.env),
      rendererMode: undefined,
    });
  return styled
    ? { bold: wrapBold, cyan: wrapCyan, dim: wrapDim }
    : { bold: passthrough, cyan: passthrough, dim: passthrough };
};

/** The name column, one wider than the longest name, so a summary starts at least two spaces after it. */
const padWidth = (names: readonly string[]): number => Math.max(14, ...names.map((name) => name.length + 1));

const formatExtras = (extras: ReadonlyArray<string>, style: StyleFns): string =>
  extras.length === 0 ? "" : ` ${style.dim(`(${extras.join(", ")})`)}`;

const formatRow = (row: ThisAppHelpRow, width: number, style: StyleFns): string =>
  `  ${style.cyan(row.primary.padEnd(width))} ${row.summary}${formatExtras(row.extras, style)}`;

const formatSection = (rows: readonly ThisAppHelpRow[], style: StyleFns): readonly string[] => {
  const width = padWidth(rows.map((row) => row.primary));
  return rows.map((row) => formatRow(row, width, style));
};

const titleLine = (style: StyleFns): string =>
  style.bold(`Lando  ${CORE_VERSION}  ${process.platform}-${process.arch}`);

const usageBlock = (usage: string, style: StyleFns): readonly string[] => [
  style.bold("USAGE"),
  `  ${style.cyan(usage)}`,
];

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

export const renderColdRootHelp = (
  _activeAliases?: ReadonlyArray<readonly [string, string]>,
  options?: ColdHelpStyle,
): string => {
  const style = resolveStyle(options);
  const rows = moreRows(options?.pluginTopics);
  const moreWidth = padWidth(rows.map((row) => row.token));
  const moreLines = rows.map((row) => {
    const token = `  ${style.cyan(row.token.padEnd(moreWidth))}`;
    return row.summary.length === 0 ? token : `${token} ${row.summary}`;
  });
  const thisAppRows = options?.thisAppRows ?? [];
  const thisAppBlock =
    thisAppRows.length === 0
      ? []
      : ["", style.bold("THIS APP"), ...formatSection(thisAppRows.map(thisAppDisplayRow), style)];
  return [
    titleLine(style),
    "",
    ...usageBlock("lando <command> [flags]", style),
    "",
    style.bold("COMMON"),
    ...formatSection(commonRows(options?.aliasPolicy), style),
    ...thisAppBlock,
    "",
    style.bold("MORE"),
    ...moreLines,
  ].join("\n");
};

const topicPageLines = (
  topic: string,
  description: string,
  rows: readonly ThisAppHelpRow[],
  style: StyleFns,
): string[] => [
  titleLine(style),
  "",
  ...usageBlock(`lando help ${topic}`, style),
  "",
  style.bold(topic.toUpperCase()),
  description,
  ...formatSection(rows.toSorted(byPrimary), style),
];

export const renderPluginTopicHelp = (
  topic: string,
  description: string,
  rows: readonly ThisAppHelpRow[],
  options?: ColdHelpStyle,
): string => topicPageLines(topic, description, rows, resolveStyle(options)).join("\n");

export const renderColdTopicHelp = (topic: string, options?: ColdHelpStyle): string => {
  if (!isHelpTopic(topic)) return "";
  const style = resolveStyle(options);
  const rows = topicRows(topic, options?.aliasPolicy);
  const lines = topicPageLines(topic, topics[topic]?.description ?? "", rows, style);
  if (topic === "plugin") {
    lines.push("", style.bold("AUTHORING"), ...formatSection(authoringRows(options?.aliasPolicy), style));
  }
  return lines.join("\n");
};

export const renderColdAllHelp = (options?: ColdHelpStyle): string => {
  const style = resolveStyle(options);
  const rows = [...visibleHelpRows(options?.aliasPolicy), ...(options?.pluginRows ?? [])].toSorted(byPrimary);
  const thisAppRows = options?.thisAppRows ?? [];
  return [
    titleLine(style),
    "",
    ...usageBlock("lando help --all", style),
    "",
    style.bold("ALL"),
    ...formatSection(rows, style),
    ...(thisAppRows.length === 0
      ? []
      : ["", style.bold("THIS APP"), ...formatSection(thisAppRows.map(thisAppDisplayRow), style)]),
    ...(options?.pluginNotice === undefined ? [] : [options.pluginNotice]),
  ].join("\n");
};

export const renderColdRecipesList = (): string => renderRecipeCatalog(getRecipeCatalog());
