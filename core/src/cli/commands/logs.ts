/** `lando logs` result rendering. */
import type { LogsAppResult } from "@lando/engine/operations/logs";
import { labeledOutputLine } from "@lando/renderer/output";

export interface RenderLogsOptions {
  /** The lines are saved build output, so an empty result says that instead. */
  readonly buildOutput?: boolean;
  /** Show each line's timestamp when it has one. */
  readonly timestamps?: boolean;
}

export const renderLogsAppResult = (result: LogsAppResult, options: RenderLogsOptions = {}): string => {
  if (result.lines === undefined) return "";
  if (result.lines.length === 0) {
    if (options.buildOutput === true) {
      return `${result.app} has no recorded build output.`;
    }
    return `${result.app} (no log lines)`;
  }
  return result.lines
    .map((line) =>
      labeledOutputLine(
        { _tag: line.stream, service: line.service, source: line.source },
        line.line,
        options.timestamps === true ? line.timestamp : undefined,
      ),
    )
    .join("\n");
};
