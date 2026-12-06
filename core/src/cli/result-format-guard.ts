import { RendererSelectionError } from "@lando/sdk/errors";
import type { CliInvocationContext } from "../runtime/invocation-context";
import { activeResultFormat } from "./compiled-runtime";
import { refusalOutputMode } from "./failure-output";
import {
  type ResultFormatCapability,
  commandResultFormats,
  supportsResultFormat,
  unsupportedResultFormatError,
} from "./format-flags";
import { renderPreCommandFailure } from "./spec/command-boundary";

/**
 * Refuses a `--format` value the resolved command does not implement, naming
 * the formats it does. Must run before any surface that can succeed for the
 * requested command — notably `--json` key listing — or an unsupported format
 * still exits 0. Returns true when the run was refused and the caller must stop.
 */
export const rejectUnsupportedResultFormat = async (
  commandId: string,
  command: ResultFormatCapability | undefined,
  options: {
    readonly payloadStdout?: boolean;
    readonly context?: CliInvocationContext;
    /** Ownership guidance appended after the allowed-value remediation. */
    readonly remediationSuffix?: string;
  } = {},
): Promise<boolean> => {
  if (supportsResultFormat(command, activeResultFormat())) return false;
  const refusal = unsupportedResultFormatError({
    commandId,
    value: activeResultFormat(),
    supported: commandResultFormats(command),
  });
  await renderPreCommandFailure({
    ...(options.context === undefined ? {} : { context: options.context }),
    commandId,
    error:
      options.remediationSuffix === undefined
        ? refusal
        : new RendererSelectionError({
            message: refusal.message,
            value: refusal.value,
            source: refusal.source,
            remediation: `${refusal.remediation} ${options.remediationSuffix}`,
          }),
    ...refusalOutputMode(),
    ...(options.payloadStdout === true ? { payloadStdout: true } : {}),
    usage: true,
  });
  return true;
};
