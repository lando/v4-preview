// Compare the pure prompt geometry without loading OpenTUI or reading a terminal.
import { resolve } from "node:path";

const root = process.argv[2];
if (!root) throw new Error("Expected a checkout path");
const src = resolve(root, "plugins/renderer-lando/src");
const chrome = await import(`${src}/opentui/prompt-select-chrome.ts`);
const preview = await import(`${src}/opentui/select-preview-layout.ts`);
const { truncateToWidth } = await import(`${src}/terminal-width.ts`);

const message = chrome.splitPromptMessage(
  "Choose a service to inspect\r\nUse the arrows to review the available services.\n\nPreview first.",
);
const details = "First\nSecond\nThird\nFourth\nFifth\nSixth\nSeventh\nEighth";
for (const cols of [26, 38, 70, 71, 120]) {
  const width = chrome.selectPanelWidth({ width: cols }) - 4;
  const issueRows = chrome.issueChromeRows({ issue: "Select one" }, width);
  for (const rows of [10, 16, 24]) {
    const maxLines = Math.max(0, rows - 9 - issueRows);
    const body = chrome.wrapPromptMessageBody(message.body, width, maxLines);
    const layout = preview.resolveSelectPreviewLayout({
      cols, rows, hasPreview: true, optionCount: 9, issueRows, searchRows: body.length === 0 ? 0 : body.length + 1,
    });
    const description = preview.resolveSelectDescriptionWindow(layout, "Web server", details, 3);
    for (const query of ["", "web-long-search-term"]) {
      console.log(JSON.stringify({
        title: truncateToWidth(message.title, width),
        body,
        issue_rows: issueRows,
        filter: chrome.selectFilterStatus(query, query === "" ? 9 : 1, 9, width),
        layout: {
          mode: layout.mode,
          list_rows: layout.listRows,
          preview_rows: layout.previewRows,
          list_cols: layout.listCols,
          preview_cols: layout.previewCols,
        },
        description: {
          title: description.title,
          body: description.body,
          height: description.height,
          offset: description.offset,
          page_size: description.pageSize,
          max_offset: description.maxOffset,
        },
      }));
    }
  }
}
