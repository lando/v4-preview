import { commandWarningOmission, fitCommandWarnings } from "@lando/sdk/command-result";
import type { CommandOutput, CommandWarning } from "@lando/sdk/schema";
import { DEFAULT_OUTPUT_BYTES } from "./output-capture";
import {
  MAX_FRAME_BYTES,
  MAX_OUTBOUND_QUEUED_BYTES,
  TOOL_NOTICE_BYTES,
  stdioTransportError,
} from "./stdio-limits";

// Count both the structured copy and its escaped spelling inside the text block.
const duplicatedJsonBytes = (value: unknown): number => {
  const text = JSON.stringify(value);
  return Buffer.byteLength(text) + Buffer.byteLength(JSON.stringify(text)) - 2;
};

interface ProjectedEnvelope {
  readonly ok: boolean;
  readonly warnings: ReadonlyArray<CommandWarning>;
  readonly output: CommandOutput;
}

export const fitEnvelope = <T extends ProjectedEnvelope>(projected: T, omitted: number) => {
  const fitted = fitCommandWarnings({ warnings: projected.warnings, omitted });
  const total = fitted.omitted + fitted.warnings.length;
  const base = {
    ...projected,
    warnings: [],
    output: { chunks: [], truncated: projected.output.truncated },
  };
  // The tool handler cannot see the request id. Replace the two bytes of the empty id with
  // the largest inbound frame, and reserve the catalog content block including its separator.
  const frame = {
    jsonrpc: "2.0",
    id: "",
    result: {
      content: [{ type: "text", text: JSON.stringify(base) }],
      structuredContent: base,
      isError: !base.ok,
    },
  };
  const available =
    MAX_OUTBOUND_QUEUED_BYTES -
    (Buffer.byteLength(JSON.stringify(frame)) + 1 - 2 + MAX_FRAME_BYTES + TOOL_NOTICE_BYTES);
  const noticeSize = (count: number) =>
    count === 0 ? 0 : duplicatedJsonBytes(commandWarningOmission(count));
  const { chunks } = projected.output;
  let start = chunks.length;
  let outputSize = 0;
  const chunkBudget = Math.min(
    DEFAULT_OUTPUT_BYTES - 2 - duplicatedJsonBytes(base.output),
    available - noticeSize(total),
  );
  while (start > 0) {
    const bytes = duplicatedJsonBytes(chunks[start - 1]) + (start < chunks.length ? 2 : 0);
    if (outputSize + bytes > chunkBudget) break;
    outputSize += bytes;
    start--;
  }
  // Only whole projected chunks move: slicing a string would create a new, unchecked JSON token.
  const output = { chunks: chunks.slice(start), truncated: projected.output.truncated || start > 0 };
  const budget = available - outputSize + (start > 0 && !projected.output.truncated ? 2 : 0);
  const prefix = [0];
  let bytes = 0;
  for (const warning of fitted.warnings) {
    bytes += duplicatedJsonBytes(warning) + (prefix.length > 1 ? 2 : 0);
    prefix.push(bytes);
  }
  const kept = prefix.findLastIndex((size, count) => {
    const missing = total - count;
    const separator = count > 0 && missing > 0 ? 2 : 0;
    return size + separator + noticeSize(missing) <= budget;
  });
  if (kept < 0) throw stdioTransportError("MCP typed result exceeds the complete response byte budget.");
  // Response fitting can introduce a notice where the original 64 KiB array needed none.
  const final =
    kept === fitted.warnings.length
      ? fitted
      : fitCommandWarnings({ warnings: fitted.warnings.slice(0, kept), omitted: total - kept });
  return {
    ...projected,
    output,
    warnings: [...final.warnings, ...(final.omitted ? [commandWarningOmission(final.omitted)] : [])],
  };
};
