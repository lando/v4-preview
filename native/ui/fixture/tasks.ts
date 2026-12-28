// Run from the disposable SDK stage. The plugin resolves packages
// relative to its own files, so stage the actual renderer sources here too.
import { copyFileSync, mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { DateTime } from "effect";
import { renderPlainLine } from "@lando/sdk/renderer";
import type { LandoEvent } from "@lando/sdk/services";

const root = process.argv[2];
if (!root) throw new Error("Expected a checkout path");
const stage = mkdtempSync(join(import.meta.dir, "tasks-"));
const renderer = join(stage, "node_modules/@lando/renderer");
mkdirSync(join(renderer, "src"), { recursive: true });
for (const path of ["package.json", "src/palette.ts"]) {
  copyFileSync(join(root, "renderer", path), join(renderer, path));
}
for (const name of [
  "line-narration", "task-tree-quiet", "task-tree-tail", "task-tree-render",
  "task-tree-style", "task-tree-frame", "task-detail-ring", "terminal-width",
]) {
  copyFileSync(join(root, "plugins/renderer-lando/src", name + ".ts"), join(stage, name + ".ts"));
}
const { LineNarration } = await import(join(stage, "line-narration.ts"));
const { QuietTreeLedger } = await import(join(stage, "task-tree-quiet.ts"));
const { TaskTreeViewModel } = await import(join(stage, "task-tree-tail.ts"));
const { renderTreeFrame } = await import(join(stage, "task-tree-render.ts"));

export function observe(events: LandoEvent[]) {
  const plain: string[] = [];
  const frames: string[][] = [];
  const wrapped: string[][][] = [];
  let delta = "";
  const narration = new LineNarration(new QuietTreeLedger(), renderPlainLine, (line: string) => {
    delta += line + "\n";
  });
  const model = new TaskTreeViewModel({ color: false });
  for (const event of events) {
    delta = "";
    narration.consume(event, 0);
    plain.push(delta);
    model.apply(event);
    // Omit the color argument to suppress even monochrome typography.
    frames.push(renderTreeFrame(model.renderState()));
    wrapped.push([10, 16, 32].map(terminalColumns => renderTreeFrame({ ...model.renderState(), terminalColumns })));
  }
  return { plain, frames, wrapped };
}

const timestamp = DateTime.makeUnsafe(0);
const web = { id: "web", label: "Web" };
const db = { id: "db", label: "DB" };
const tree = { timestamp, _tag: "task.tree.start", parentId: "p", label: "Build", children: [web, db] } as const;
const startWeb = { timestamp, _tag: "task.start", taskId: web.id, label: web.label } as const;
const close = { timestamp, _tag: "task.tree.complete", parentId: "p" } as const;

const scenarios: LandoEvent[][] = [
  [
    tree, startWeb,
    { timestamp, _tag: "task.detail", taskId: web.id, stream: "stdout", line: "50%" },
    { timestamp, _tag: "task.complete", taskId: web.id, summary: "Ready", durationMs: 1250 },
    { timestamp, _tag: "task.start", taskId: db.id, label: db.label },
    { timestamp, _tag: "task.fail", taskId: db.id, summary: "Offline", exitCode: 2, durationMs: 40, remediation: "Retry" },
    { ...close, succeeded: 1, failed: 1, outcome: "failure", durationMs: 1300 },
  ],
  [
    tree, startWeb,
    { ...close, succeeded: 0, failed: 0, outcome: "interrupted", durationMs: 100 },
  ],
  [
    { ...tree, children: [web] }, startWeb,
    { timestamp, _tag: "task.complete", taskId: web.id, disposition: "cached", durationMs: 2 },
    { ...close, succeeded: 1, failed: 0, durationMs: 5 },
  ],
];
if (import.meta.main) console.log(JSON.stringify(scenarios.map(observe)));
