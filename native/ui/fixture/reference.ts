// Test-only oracle. The compiled executable has no Bun dependency.
import { renderHelpPage } from "../../../core/src/cli/help-page";
import { resolveOutputRouting } from "../../../core/src/cli/output-routing";

import { formatPlainUiDocument } from "../../../sdk/src/ui/plain";

const page = {
  title: "Lando",
  summary: "Manage your development environment.",
  usage: "lando [command] [--color <value>]",
  sections: [
    {
      title: "COMMANDS",
      rows: [
        { term: "start", summary: "Start this app", aside: "app:start" },
        { term: "help", summary: "Show help for a command or topic" },
      ],
    },
  ],
  footer: ["Run `lando help --all` to list commands."],
};
const help = [];
for (const styled of [false, true]) {
  for (const width of [undefined, 1, 15, 25, 49, 50, 60, 80]) {
    help.push({ styled, width, text: renderHelpPage(page, { styled, width }) });
  }
}
const routes = {};
for (const rendererMode of ["lando", "plain", "json", "verbose"] as const) {
  const cases = [];
  for (const format of ["text", "table", "json", "yaml", "ndjson"] as const) {
    for (const frames of [false, true])
      for (const live of [false, true])
        for (const report of [false, true])
          for (const select of [false, true])
            cases.push(
              resolveOutputRouting(
                { rendererMode, format, frames, live, report },
                select ? { projectResultKeys: ["name"] } : {},
              ),
            );
  }
  Object.assign(routes, { [rendererMode]: cases });
}
const document = formatPlainUiDocument({
  title: "Status",
  subtitle: "demo",
  blocks: [
    { _tag: "rows", rows: [{ label: "web", fields: [{ label: "port", value: "80" }] }] },
    { _tag: "kv", items: [{ label: "id", value: "test" }] },
    {
      _tag: "table",
      columns: [{ label: "Service" }, { label: "Port", align: "right" }],
      rows: [["日本", "80"], ["👨‍👧", "9000"], ["db"]],
    },
    { _tag: "diff", entries: [{ kind: "change", path: "db", before: "1", after: "2" }] },
  ],
  sections: [
    {
      title: "Details",
      blocks: [
        { _tag: "text", text: "safe\x1b[31m" },
        { _tag: "code", content: "ls\r\npwd" },
        { _tag: "list", style: "bullet", items: ["retry"] },
        { _tag: "callout", tone: "warn", title: "Warning", body: "down", remedy: "Restart" },
      ],
    },
  ],
  nextCommands: ["info", "exec"],
  footer: "End",
});
process.stdout.write(JSON.stringify({ help, routes, document }));
