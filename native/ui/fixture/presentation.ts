// Independent synthetic tree in the expected dependency order.
import { join } from "node:path";
import { DateTime, Effect, Schema } from "effect";
import { observe } from "./tasks.ts";
import { encodeCommandResult, encodeStreamResultFrame, identityRedactor } from "@lando/sdk/command-result";

const src = join(process.argv[2], "plugins/renderer-lando/src/opentui");
const { resolveSelectPreviewLayout } = await import(join(src, "select-preview-layout.ts"));
const { selectFilterStatus, selectPanelWidth } = await import(join(src, "prompt-select-chrome.ts"));
const timestamp = DateTime.makeUnsafe(0);
const children = ["database", "web"].map(id => ({ id, label: id }));
const tree = observe([
  { timestamp, _tag: "task.tree.start", parentId: "p", label: "Preview", children },
  { timestamp, _tag: "task.start", taskId: "database", label: "database" },
  { timestamp, _tag: "task.detail", taskId: "database", stream: "stdout", line: "50%" },
]);

const { mode, listRows, previewRows, listCols, previewCols } = resolveSelectPreviewLayout({
  cols: 80, rows: 24, optionCount: children.length, hasPreview: true, issueRows: 0, searchRows: 0,
});
const options = {
  command: "fixture",
  outcome: { _tag: "success", value: children.map(child => child.id) },
  resultSchema: Schema.Unknown,
  redactor: identityRedactor,
} as const;
const machine = {
  json: Effect.runSync(encodeCommandResult(options)),
  yaml: Effect.runSync(encodeCommandResult({ ...options, format: "yaml" })),
  ndjson: Effect.runSync(encodeStreamResultFrame(options)),
};
const layout = { mode, list_rows: listRows, preview_rows: previewRows, list_cols: listCols, preview_cols: previewCols };
const filter = selectFilterStatus("", 2, 2, selectPanelWidth({ width: 80 }) - 4);
console.log(JSON.stringify({ tree, layout, filter, machine }));
