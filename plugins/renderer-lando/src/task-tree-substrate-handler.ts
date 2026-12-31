import type { RendererNarrationIO } from "@lando/sdk/renderer";
import type { LandoEvent } from "@lando/sdk/services";

import { isRenderableTaskTreeEvent, renderLandoLine } from "./format.ts";
import { TaskTreeCollection } from "./task-tree-collection.ts";
import type { QuietTreeLedger } from "./task-tree-quiet.ts";

export interface LiveRegionHandle {
  setFooter(lines: ReadonlyArray<string>): void;
  clearFooter(): void;
  commitScrollback(text: string): void;
  rememberScrollback(text: string): void;
  suspendOutput?(chunk: string | Uint8Array, write: () => void): void | Promise<void>;
  requestLive(): void;
  dropLive(): void;
  enterFullTail(): void | Promise<void>;
  exitFullTail(): Promise<void>;
  dispose(): Promise<void>;
}

export const makeTaskTreeSubstrateHandler = (
  io: RendererNarrationIO,
  controller: LiveRegionHandle,
  { color, ledger }: { readonly color: boolean; readonly ledger: QuietTreeLedger },
) => {
  let terminalColumns = io.terminalColumns;
  let terminalRows = io.terminalRows;
  const output = {
    render: (): void => controller.setFooter(viewModel.frameLines()),
    requestLive: (): void => controller.requestLive(),
    dropLive: (): void => controller.dropLive(),
  };
  const viewModel = new TaskTreeCollection(
    {
      color,
      getTerminalColumns: () => terminalColumns,
      getTerminalRows: () => terminalRows,
    },
    output,
  );
  const renderFooter = output.render;
  const consume = async (event: LandoEvent): Promise<void> => {
    const note = ledger.observe(event);
    if (isRenderableTaskTreeEvent(event)) {
      const expandedTaskId = viewModel.expandedTaskId;
      const result = viewModel.consume(event);
      if (expandedTaskId !== undefined && viewModel.expandedTaskId === undefined) {
        await controller.exitFullTail();
      }
      if (note.kind === "closed" && note.presentation === "hidden" && viewModel.retire(note.parentId)) {
        // Erase the rows instead of releasing them into scrollback.
        if (viewModel.frameLines().length === 0) controller.clearFooter();
        else renderFooter();
        return;
      }
      if (result.completedLines.length > 0) {
        if (event._tag === "task.tree.complete" && viewModel.frameLines().length > 0) {
          controller.commitScrollback(`${result.completedLines.join("\n")}\n`);
        } else {
          controller.setFooter(result.completedLines);
          controller.setFooter([]);
          if (event._tag === "task.tree.start") renderFooter();
        }
        return;
      }
      renderFooter();
      return;
    }
    const line = renderLandoLine(event, true, terminalColumns, color);
    if (line === null) return;
    // The open trees are this notice's context, so they stay in the frame.
    ledger.noteNotice();
    controller.commitScrollback(line.endsWith("\n") ? line : `${line}\n`);
  };
  const resize = (width: number, height: number): void => {
    // A 0x0 resize means the PTY is not sized yet; keep the last known size
    // rather than wrapping every character onto its own line.
    if (width > 0) terminalColumns = width;
    if (height > 0) terminalRows = height;
    renderFooter();
  };
  const openSession = (commandId: string): void => {
    viewModel.openSession(commandId);
  };
  const closeSession = (): ReadonlyArray<string> => viewModel.closeSession();
  return {
    viewModel,
    consume,
    resize,
    renderFooter,
    openSession,
    closeSession,
    dispose: async () => {
      const expanded = viewModel.expandedTaskId !== undefined;
      const lines = viewModel.takeExpandedCompletion();
      viewModel.dispose();
      if (lines.length === 0) return;
      if (expanded) await controller.exitFullTail();
      controller.setFooter(lines);
      controller.setFooter([]);
    },
  };
};
