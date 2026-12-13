/**
 * Exec umask facts shared with the in-container helper and `lando doctor`.
 *
 * The helper compensates a world-writable exec umask itself (`--umask-if-zero`),
 * so the host only needs to read and compare the values an exec reports.
 */

export const EXEC_UMASK_COMPENSATION = "0022";
/** Container-helper flag: replace an inherited umask 0000 with the given one, keep any other. */
export const EXEC_UMASK_IF_ZERO_FLAG = "--umask-if-zero";
export const WORLD_WRITABLE_UMASK = "0000";

export const EXEC_UMASK_PROBE_COMMAND = ["cat", "/proc/self/status"] as const;

const UMASK_LINE = /^Umask:\s*([0-7]{3,4})\b/mu;

export const parseProcSelfStatusUmask = (text: string): string | undefined => {
  const match = UMASK_LINE.exec(text);
  const raw = match?.[1];
  if (raw === undefined) return undefined;
  return raw.padStart(4, "0");
};

export const isWorldWritableUmask = (umask: string): boolean => umask === WORLD_WRITABLE_UMASK;
