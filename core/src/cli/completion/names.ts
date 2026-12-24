import { BUILT_IN_COMMAND_META_BY_ID } from "../built-in-command-meta";
import { HELP_TOPICS, helpTopicSummary, pluginTopicRows } from "../cold-help";
import { type CommandCatalog, type CommandCatalogEntry, commandDescriptorNotice } from "../command-catalog";
import { COMMAND_TOPICS } from "../command-topics";
import { BUNDLED_PLUGIN_MANIFESTS } from "../generated/bundled-command-descriptors";
import { resolveInvocationHead } from "../invocation-parse";
import type { CompletionCandidate } from "./protocol";

const TOPIC_PREFIX = "lando help ";
const topicDescriptions: Readonly<Record<string, { readonly description: string }>> = COMMAND_TOPICS;

const isOffered = (entry: CommandCatalogEntry): boolean =>
  !entry.hidden &&
  entry.unavailable === undefined &&
  (entry.source !== "tooling" || entry.availability._tag === "Ready");

const isCurrentSpelling = (entry: CommandCatalogEntry, token: string): boolean => {
  if (token.startsWith("-")) return false;
  const descriptor = entry.plugin?.descriptor ?? BUILT_IN_COMMAND_META_BY_ID[entry.id];
  return (
    descriptor === undefined ||
    entry.source === "tooling" ||
    (descriptor.deprecated === undefined && commandDescriptorNotice(descriptor, token) === undefined)
  );
};

/** The spellings completion may offer for a command, the one help leads with first. */
const offeredSpellings = (entry: CommandCatalogEntry): readonly string[] =>
  isOffered(entry)
    ? [...new Set([entry.primary, ...entry.extras, ...entry.tokens])].filter(
        (token) => entry.tokens.includes(token) && isCurrentSpelling(entry, token),
      )
    : [];

const byValue = (left: CompletionCandidate, right: CompletionCandidate): number =>
  left.value < right.value ? -1 : left.value > right.value ? 1 : 0;

const isShort = (token: string): boolean => !token.includes(":");

export const commandNameCandidates = (
  catalog: CommandCatalog,
  current: string,
): readonly CompletionCandidate[] => {
  const commands = [
    ...catalog.entries.map((entry) => ({ spellings: offeredSpellings(entry), description: entry.summary })),
    { spellings: ["help"], description: "Show help for Lando or a command." },
  ].map(({ spellings, description }) => ({
    spellings,
    matches: spellings.filter((token) => token.startsWith(current)),
    description,
  }));
  const matches = commands.flatMap((command) => command.matches);
  // Colon spellings would bury the short names, so they wait for a word that asks for them: one with a
  // colon, one that names a whole namespace such as `app`, or one that starts no short name.
  const wantsColons =
    current !== "" && (!matches.some(isShort) || matches.some((token) => token.startsWith(`${current}:`)));
  return commands
    .flatMap(({ spellings, matches, description }) => {
      if (wantsColons) return matches.map((value) => ({ value, description }));
      const names = spellings.some(isShort) ? matches.filter(isShort) : matches.slice(0, 1);
      return (current === "" ? names.slice(0, 1) : names).map((value) => ({ value, description }));
    })
    .toSorted(byValue);
};

export const helpTargetCandidates = (
  catalog: CommandCatalog,
  current: string,
): readonly CompletionCandidate[] => {
  const pluginTopics = pluginTopicRows(
    catalog.entries.flatMap((entry) =>
      entry.plugin === undefined
        ? []
        : [{ id: entry.id, pluginName: entry.plugin.pluginName, hidden: entry.hidden }],
    ),
    BUNDLED_PLUGIN_MANIFESTS,
  );
  return [
    ...HELP_TOPICS.map((topic) => ({ value: topic, description: helpTopicSummary(topic) })),
    ...pluginTopics.map(({ token, summary }) => ({
      value: token.slice(TOPIC_PREFIX.length),
      description: summary,
    })),
    ...commandNameCandidates(catalog, current).filter(({ value }) => value !== "help"),
  ];
};

/**
 * The next word of a command spelled as separate words, such as `start` after `scratch`. Dispatch's
 * own head reader decides which spellings join, so only words that reach the command are offered.
 */
export const nextNameWordCandidates = (
  catalog: CommandCatalog,
  before: readonly string[],
  current: string,
): readonly CompletionCandidate[] =>
  catalog.entries.flatMap((entry) => {
    if (entry.source !== "built-in") return [];
    return offeredSpellings(entry).flatMap((token) => {
      const parts = token.split(":");
      return parts.flatMap((next, index): CompletionCandidate[] => {
        if (index === 0 || !next.startsWith(current)) return [];
        const argv = [...before, ...parts.slice(index)];
        const head = resolveInvocationHead(argv);
        const words = head.commandWordIndices.map((position) => argv[position]);
        if (
          words.join(":") !== token ||
          head.commandWordIndices.at(-1) !== argv.length - 1 ||
          head.commandId === undefined ||
          catalog.resolve(head.commandId)?.id !== entry.id
        )
          return [];
        const isLast = index === parts.length - 1;
        const description = isLast
          ? entry.summary
          : topicDescriptions[parts.slice(0, index + 1).join(":")]?.description;
        return [{ value: next, ...(description === undefined ? {} : { description }) }];
      });
    });
  });
