// Refresh inert default metadata after repository codegen. No host or user plugins.
import { BUILT_IN_COMMAND_META } from "../core/src/cli/built-in-command-meta";
import { commandHelpPage } from "../core/src/cli/cli-help";
import { HELP_TOPICS, allHelpPage, rootHelpPage, topicHelpPage } from "../core/src/cli/cold-help";
import { buildCommandCatalog, commandView } from "../core/src/cli/command-catalog";
import { BUNDLED_COMMAND_DESCRIPTORS } from "../core/src/cli/generated/bundled-command-descriptors";
import type { HelpPage } from "../core/src/cli/help-page";

const bundled = BUNDLED_COMMAND_DESCRIPTORS.map((descriptor) => ({
  ...descriptor,
  descriptor,
  inputs: async () => descriptor,
}));
const { entries, namespace } = buildCommandCatalog(bundled, commandView(null, undefined));
const pluginRows = entries
  .filter((entry) => entry.source === "plugin" && !entry.hidden)
  .map(({ id, primary, extras, summary }) => ({ canonicalId: id, primary, extras, summary }));

function page(data: HelpPage) {
  const sections = data.sections.map(({ title, intro = "", rows }) => ({
    title,
    intro,
    rows: rows.map(({ term, summary = "", aside = "" }) => {
      if (Bun.stripANSI(term) !== term) throw Error("Unexpected escape in help term");
      return { term, summary: summary.replace(/\s*\n\s*/gu, " "), aside };
    }),
  }));
  return {
    usage: data.usage,
    sections,
    summary: data.summary ?? "",
    destructive: data.destructive ?? "",
    footer: data.footer,
  };
}

const commands = entries.map(({ id, tokens }) => [id, ...tokens.filter((t) => t !== id)]);
const pages = {
  "": page(rootHelpPage()),
  "--all": page(allHelpPage({ pluginRows })),
  ...Object.fromEntries(HELP_TOPICS.map((topic) => [topic, page(topicHelpPage(topic))])),
};
const builtins = Object.fromEntries(
  BUILT_IN_COMMAND_META.map((meta) => {
    const entry = entries.find((row) => row.id === meta.id);
    if (!entry) throw Error(meta.id);
    return [meta.id, page(commandHelpPage(meta, entry))];
  }),
);
const fixed = entries.flatMap((entry) =>
  entry.tokens.filter((token) => {
    const owner = namespace.lookup(token);
    return owner.kind === "command" && (owner.spelling === "reserved" || owner.spelling === "fixed");
  }),
);
console.log(JSON.stringify({ commands, pages, builtins, fixed }, null, 2));
