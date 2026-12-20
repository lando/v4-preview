/**
 * Live-provider admission for test processes.
 *
 * The test preload removes these variables unless `LANDO_TEST_LIVE=1` is set,
 * so a unit test cannot inherit a developer's live provider socket or live CLI
 * opt-ins. `LANDO_TEST_USE_REAL_ROOTS` is not part of this set: it controls
 * root allocation only and keeps its existing meaning in the preload.
 */
export const LIVE_TEST_ADMISSION_ENV = "LANDO_TEST_LIVE";

export const LIVE_TEST_ENVIRONMENT = [
  "LANDO_GUIDE_E2E",
  "LANDO_SCENARIO_E2E_BINARY",
  "LANDO_TEST_PODMAN_SOCKET",
  "LANDO_TEST_DOCKER_SOCKET",
  "LANDO_TEST_WINDOWS_DOCKER_SOCKET",
] as const;

export type LiveTestEnvironmentName = (typeof LIVE_TEST_ENVIRONMENT)[number];

export interface ScrubbedLiveEnvironment {
  readonly env: Record<string, string | undefined>;
  readonly removed: readonly LiveTestEnvironmentName[];
}

/** Returns a copy without live-provider opt-ins and the names that were present. */
export const scrubLiveEnvironment = (
  env: Readonly<Record<string, string | undefined>>,
): ScrubbedLiveEnvironment => {
  const removed = LIVE_TEST_ENVIRONMENT.filter((name) => env[name] !== undefined);
  const withheld = new Set<string>(LIVE_TEST_ENVIRONMENT);
  return {
    env: Object.fromEntries(Object.entries(env).filter(([name]) => !withheld.has(name))),
    removed,
  };
};

/** Explicitly admits or withholds live-provider variables for one child environment. */
export const withLiveTestAdmission = (
  env: Readonly<Record<string, string | undefined>>,
  admitted: boolean,
): Record<string, string | undefined> => ({
  ...env,
  [LIVE_TEST_ADMISSION_ENV]: admitted ? "1" : undefined,
});
