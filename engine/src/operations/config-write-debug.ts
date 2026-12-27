import { writeSync } from "node:fs";

/**
 * TEMPORARY diagnostic tracing for the Windows `set-value-file-stdin` hang
 * (PR #4295), mirroring `valueFileDebug` in core's config-value-file.ts,
 * which engine cannot import. Env-gated, synchronous fd-2 writes, stage
 * names and counts only. Lives in a leaf module so the mutation lock can
 * trace without an import cycle through the write findings. Remove with
 * the core tracing once diagnosed.
 */
export const configWriteDebug = (stage: string, detail = ""): void => {
  if (process.env.LANDO_VALUE_FILE_DEBUG !== "1") return;
  try {
    writeSync(
      2,
      `[lando-value-file-debug] elapsedMs=${Math.round(performance.now())} stage=${stage}${detail === "" ? "" : ` ${detail}`}\n`,
    );
  } catch {
    // A diagnostic line must never break or hang the command it observes.
  }
};
