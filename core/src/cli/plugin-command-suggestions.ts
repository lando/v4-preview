import { commandTypoBudget } from "@lando/engine/commands/command-typo-budget";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import { closestKeys } from "@lando/sdk/schema";
import { isBuiltInNamespaceHead } from "./built-in-command-facts";
import { resolveBuiltInCommand, suggestCommandForSuffix } from "./built-in-command-registry";
import { isHelpTopic } from "./cold-help";
import type { CommandCatalog, CommandCatalogEntry } from "./command-catalog";
import { UNKNOWN_COMMAND_FALLBACK, type UnknownCommandGuidance } from "./unknown-command-error";

export const pluginAliasHint = (token: string, catalog: CommandCatalog | undefined): string | undefined => {
  const aliased = catalog?.resolve(token);
  return aliased?.source === "plugin" && aliased.id !== token
    ? `Run \`lando ${aliased.id}\` to run the plugin command directly.`
    : undefined;
};

export const namespaceHint = (token: string, catalog: CommandCatalog | undefined): string | undefined => {
  const head = token.split(":", 1)[0] ?? token;
  if (isHelpTopic(head)) return `Run \`lando help ${head}\` to list commands.`;
  const ids = catalog?.entries.filter((entry) => !entry.hidden).map((entry) => entry.id) ?? [];
  if (!isBuiltInNamespaceHead(head) && ids.some((id) => id.startsWith(`${head}:`)))
    return `Run \`lando help ${head}\` to list commands.`;
  const suggestion = suggestCommandForSuffix(token, ids);
  return suggestion === undefined ? undefined : `Run \`lando ${suggestion}\` instead.`;
};

const suggestable = (entry: CommandCatalogEntry | undefined): entry is CommandCatalogEntry =>
  entry !== undefined && !entry.hidden && entry.unavailable === undefined;

/**
 * Routable spellings nearest to what was typed, best first: space-separated
 * words joined into a colon id (`meta version` -> `meta:version`), else the
 * closest visible tokens, at most one per command.
 */
export const closestCommandSpellings = (
  argv: ReadonlyArray<string>,
  catalog: CommandCatalog,
): ReadonlyArray<{ readonly spelling: string; readonly entry: CommandCatalogEntry }> => {
  const token = argv[0];
  if (token === undefined || escapeDiagnosticText(token) !== token) return [];
  const words: string[] = [];
  for (const word of argv.slice(0, 4)) {
    if (word.startsWith("-") || escapeDiagnosticText(word) !== word) break;
    words.push(word);
  }
  for (let count = words.length; count >= 2; count -= 1) {
    const spelling = words.slice(0, count).join(":");
    const entry = catalog.resolve(spelling);
    if (suggestable(entry)) return [{ spelling, entry }];
  }
  const budget = commandTypoBudget(token);
  if (budget === 0) return [];
  const spellings = catalog.entries
    .filter(suggestable)
    .flatMap((entry) => entry.tokens)
    .filter((candidate) => !candidate.startsWith("-"));
  const matches: { readonly spelling: string; readonly entry: CommandCatalogEntry }[] = [];
  for (const spelling of closestKeys(token, spellings, budget, spellings.length)) {
    const entry = catalog.resolve(spelling);
    if (entry === undefined || matches.some((match) => match.entry.id === entry.id)) continue;
    matches.push({ spelling, entry });
    if (matches.length === 3) break;
  }
  return matches;
};

/**
 * Remediation for a token no command owns: a plugin alias, else the closest routable spelling, else a
 * topic hint. `unavailable` explains failed plugin discovery after whichever hint applies.
 */
export const unknownCommandGuidance = (
  argv: ReadonlyArray<string>,
  catalog: CommandCatalog,
  unavailable: string | undefined,
): UnknownCommandGuidance => {
  const token = argv[0] ?? "";
  const withUnavailable = (hint: string) => (unavailable === undefined ? hint : `${hint} ${unavailable}`);
  const alias = pluginAliasHint(token, catalog);
  if (alias !== undefined) return { remediation: alias };
  const [closest, ...others] = closestCommandSpellings(argv, catalog);
  if (closest !== undefined) {
    const { spelling, entry } = closest;
    // A colon id also names its short top-level spelling when it has one.
    const alternative =
      spelling.includes(":") && !entry.primary.includes(":") ? ` or \`lando ${entry.primary}\`` : "";
    return {
      suggestions: [spelling, ...others.map((other) => other.spelling)],
      remediation: withUnavailable(`Did you mean \`lando ${spelling}\`${alternative}?`),
    };
  }
  const hint = namespaceHint(token, catalog);
  if (hint === undefined && unavailable === undefined) return {};
  // A command whose alias is turned off, such as `recipes`, is unknown, not a name for a group.
  const topic = argv.length === 1 && isHelpTopic(token) && resolveBuiltInCommand(token) === undefined;
  return {
    ...(topic ? { topic } : {}),
    remediation: withUnavailable(hint ?? UNKNOWN_COMMAND_FALLBACK),
  };
};
