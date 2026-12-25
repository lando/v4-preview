import type { CommandWarning } from "../schema/machine-output.ts";

export const COMMAND_WARNING_OMITTED_CODE = "LANDO_WARNINGS_OMITTED";
export const MAX_COMMAND_WARNINGS = 100;
export const MAX_COMMAND_WARNING_BYTES = 64 * 1024;

export const commandWarningOmission = (omitted: number): CommandWarning => ({
  code: COMMAND_WARNING_OMITTED_CODE,
  message: `${omitted} further warnings were omitted to keep this result within its size limits.`,
  remediation: "Fix the reported warnings, then re-run the command to see any that remain.",
  context: { omitted: String(omitted) },
});

/**
 * The output boundary's own notice for frames its reader lost. The SDK writes it, with fixed
 * wording and a generated count, so no publisher-supplied text can reach the document unredacted.
 */
const eventFramesDropped = (dropped: number): CommandWarning => ({
  code: "LANDO_EVENT_FRAMES_DROPPED",
  message: `${dropped} events were dropped because the output reader fell behind.`,
});

interface WarningList {
  readonly warnings: ReadonlyArray<CommandWarning>;
}

export interface WarningBoundaryOptions {
  /** Publications omitted before this document was encoded. */
  readonly omitted?: number;
  /** Event frames the reader lost, reported after the fitted warnings and outside both limits. */
  readonly droppedEventFrames?: number;
}

const bytes = (warning: CommandWarning) => Buffer.byteLength(JSON.stringify(warning));

const count = (value: number | undefined): number =>
  value === undefined || !Number.isFinite(value) ? 0 : Math.max(0, Math.trunc(value));

/**
 * Fit a prefix of already-projected entries. The fitted array, including its omission notice,
 * holds at most `MAX_COMMAND_WARNINGS` entries and at most `limitBytes` of compact UTF-8 JSON,
 * measured with its brackets, its commas, and that notice. Omitting anything therefore reserves
 * one slot for the notice that counts it.
 */
export const fitCommandWarnings = ({
  warnings,
  omitted = 0,
  limitBytes = MAX_COMMAND_WARNING_BYTES,
}: WarningList & { readonly omitted?: number; readonly limitBytes?: number }): WarningList & {
  readonly omitted: number;
} => {
  const total = warnings.length + count(omitted);
  // Cumulative array size of each candidate prefix; `sizes[0]` is the empty array.
  const sizes = [2];
  let size = 2;
  for (const warning of warnings) {
    size += bytes(warning) + (sizes.length > 1 ? 1 : 0);
    if (size > limitBytes || sizes.length > MAX_COMMAND_WARNINGS) break;
    sizes.push(size);
  }
  const candidates = sizes.map((prefixSize, kept) => ({ kept, prefixSize })).reverse();
  for (const { kept, prefixSize } of candidates) {
    const omittedCount = total - kept;
    if (kept + (omittedCount > 0 ? 1 : 0) > MAX_COMMAND_WARNINGS) continue;
    const notice = omittedCount > 0 ? bytes(commandWarningOmission(omittedCount)) + (kept > 0 ? 1 : 0) : 0;
    if (prefixSize + notice <= limitBytes)
      return { warnings: warnings.slice(0, kept), omitted: omittedCount };
  }
  throw new RangeError("The warning byte budget cannot fit the warning array and its omission notice.");
};

/** Finish the projected model; no subsequent redaction may mask synthetic notice codes or counts. */
export const finishCommandWarnings = (document: WarningList, options: WarningBoundaryOptions) => {
  const { warnings, omitted } = fitCommandWarnings({
    warnings: document.warnings,
    omitted: options.omitted ?? 0,
  });
  const dropped = count(options.droppedEventFrames);
  return {
    ...document,
    warnings: [
      ...warnings,
      ...(omitted > 0 ? [commandWarningOmission(omitted)] : []),
      ...(dropped > 0 ? [eventFramesDropped(dropped)] : []),
    ],
  };
};
