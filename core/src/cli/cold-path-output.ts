import type { CommandAliasPolicy } from "@lando/engine/commands/alias-policy";
import { CORE_VERSION } from "@lando/engine/version";
import { getRecipeCatalog } from "../recipes/catalog";
import { renderRecipeCatalog } from "../recipes/catalog-render";
import {
  type ThisAppHelpRow,
  authoringRows,
  commonRows,
  isHelpTopic,
  topicRows,
  visibleHelpRows,
} from "./cold-help-rows";
import { COMMAND_TOPICS } from "./command-topics";
import {
  helpColorMode,
  shouldStyleHelp,
  bold as wrapBold,
  cyan as wrapCyan,
  dim as wrapDim,
} from "./help-style";
import { moreRows } from "./root-help-topics";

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

/** A task row as help prints it: a shadowed or unavailable task points at lint instead of its summary. */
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
      return availability satisfies never;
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
  const topics: Readonly<Record<string, { readonly description: string }>> = COMMAND_TOPICS;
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
