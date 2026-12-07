/**
 * Prefer Bun 1.4 `Bun.isStandaloneExecutable` when present. Returns
 * `undefined` when the property is missing so callers can fall back to
 * `$bunfs` / `argv[1]` matching.
 */
export const readStandaloneExecutable = (bun?: {
  readonly isStandaloneExecutable?: unknown;
}): boolean | undefined => {
  const candidate = bun ?? Bun;
  if (candidate === null || typeof candidate !== "object") return undefined;
  if (!("isStandaloneExecutable" in candidate)) return undefined;
  return typeof candidate.isStandaloneExecutable === "boolean" ? candidate.isStandaloneExecutable : undefined;
};

/**
 * Build the argv prefix that re-invokes the Lando CLI.
 *
 * Compiled / standalone binaries use `[execPath]` only. Source mode uses
 * `[execPath, argv[1]]`. When `standalone` is omitted, the Bun 1.4
 * `isStandaloneExecutable` property decides; if that property is missing,
 * `$bunfs` in `argv[1]` remains a defensive fallback. Compiled detection
 * does not require `$bunfs` once the API exists.
 *
 * Do not set `BUN_BE_BUN` here — this re-entry wants normal Lando dispatch,
 * not bun-self-runner mode.
 */
export interface LandoInvocationPrefixOptions {
  /**
   * When provided (including `undefined`), skip reading `Bun.isStandaloneExecutable`.
   * Pass `undefined` to exercise the `$bunfs` fallback.
   */
  readonly standalone?: boolean | undefined;
}

export const landoInvocationPrefix = (
  execPath: string,
  argv: ReadonlyArray<string>,
  options?: LandoInvocationPrefixOptions,
): ReadonlyArray<string> => {
  const standalone =
    options !== undefined && "standalone" in options ? options.standalone : readStandaloneExecutable();
  if (standalone === true) return [execPath];
  const entry = argv[1];
  if (entry === undefined || entry === "") return [execPath];
  if (standalone !== false && entry.includes("$bunfs")) return [execPath];
  return [execPath, entry];
};
