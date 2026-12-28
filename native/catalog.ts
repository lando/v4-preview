// Refresh inert default metadata after repository codegen. No host or user plugins.
import { HELP_TOPICS, allHelpPage, rootHelpPage, topicHelpPage } from "../core/src/cli/cold-help";
import { buildCommandCatalog, commandView } from "../core/src/cli/command-catalog";
import { BUNDLED_COMMAND_DESCRIPTORS } from "../core/src/cli/generated/bundled-command-descriptors";
import type { HelpPage } from "../core/src/cli/help-page";

const bundled = BUNDLED_COMMAND_DESCRIPTORS.map((descriptor) => ({
  ...descriptor,
  descriptor,
  inputs: async () => descriptor,
}));
const { entries } = buildCommandCatalog(bundled, commandView(null, undefined));
const pluginRows = entries
  .filter((entry) => entry.source === "plugin" && !entry.hidden)
  .map(({ id, primary, extras, summary }) => ({ canonicalId: id, primary, extras, summary }));

function page(data: HelpPage) {
  const sections = data.sections.map(({ title, intro = "", rows }) => ({
    title,
    intro,
    rows: rows.map(({ term, summary = "", aside = "" }) => {
      if (!/^[ -~]+$/.test(term)) throw Error("Non-ASCII term needs display-width handling");
      return { term, summary: summary.replace(/\s*\n\s*/gu, " "), aside };
    }),
  }));
  return { usage: data.usage, sections };
}

const commands = entries.map(({ id, tokens }) => [id, ...tokens.filter((t) => t !== id)]);
const pages = {
  "": page(rootHelpPage()),
  "--all": page(allHelpPage({ pluginRows })),
  ...Object.fromEntries(HELP_TOPICS.map((topic) => [topic, page(topicHelpPage(topic))])),
};
console.log(JSON.stringify({ commands, pages }, null, 2));
