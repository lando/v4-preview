import { writeSync } from "node:fs";

/**
 * TEMPORARY diagnostic tracing for the Windows `set-value-file-stdin` hang
 * (PR #4295), mirroring `valueFileDebug` in core's config-value-file.ts,
 * which engine cannot import. Env-gated, synchronous fd-2 writes, stage
 * names and counts only. Lives in a leaf module so the mutation lock can
 * trace without an import cycle through the write findings. Remove with
 * the core tracing once diagnosed.
 */

// TEMPORARY: `worker` mode emits only the stages around the write mutation
// and ACL worker, so they fit inside the 4096-char CI annotation that
// truncates the scenario's captured stderr; `1` keeps full tracing. The
// exact stages are the ones the guide scenario asserts.
const WORKER_MODE_STAGES = new Set([
  "capture-settled",
  "resolve-stdin-complete",
  "stdin-released",
  "stdin-stdhandle-replaced",
  "mutation-lock-acquired",
  "write-attempt-enter",
  "write-verb-complete",
  "mutation-body-end",
  "write-complete",
  "run-app-config-exit",
  "terminal-commit-end",
]);
const debugStageAllowed = (stage: string): boolean => {
  const mode = process.env.LANDO_VALUE_FILE_DEBUG;
  if (mode === "1") return true;
  if (mode !== "worker") return false;
  return (
    WORKER_MODE_STAGES.has(stage) ||
    stage.startsWith("worker-") ||
    stage.startsWith("lock-") ||
    stage.startsWith("mutation-") ||
    stage.startsWith("stdin-release")
  );
};
export const configWriteDebug = (stage: string, detail = ""): void => {
  if (!debugStageAllowed(stage)) return;
  try {
    writeSync(
      2,
      `[lando-value-file-debug] elapsedMs=${Math.round(performance.now())} stage=${stage}${detail === "" ? "" : ` ${detail}`}\n`,
    );
  } catch {
    // A diagnostic line must never break or hang the command it observes.
  }
};
