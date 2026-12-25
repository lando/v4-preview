export type BunCheck =
  | { readonly status: "ok" }
  | { readonly status: "warning"; readonly detail: string }
  | { readonly status: "failed"; readonly detail: string; readonly next: string };

/**
 * Judges the running Bun against the `.bun-version` pin and the root `engines.bun` floor. The floor
 * compares release numbers, because semver ranges never admit prereleases: a local `-debug` build of
 * the pin is the pin, and a canary counts as the release it precedes.
 */
export const checkBunVersion = (running: string, pin: string, floor: string): BunCheck => {
  const release = running.replace(/[-+].*$/u, "");
  if (!Bun.semver.satisfies(release, floor))
    return {
      status: "failed",
      detail: `Bun ${running} is below the floor ${floor}; install Bun ${pin}, then run bun run bootstrap again`,
      next: `curl -fsSL https://bun.sh/install | bash -s "bun-v${pin}"`,
    };
  if (running === pin || running === `${pin}-debug`) return { status: "ok" };
  return {
    status: "warning",
    detail: `Bun ${running} is not the pinned ${pin}; CI and release builds use Bun ${pin}`,
  };
};
