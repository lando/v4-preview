export const LIVE_TEST_ADMISSION_ENV = "LANDO_TEST_LIVE";

// LANDO_TEST_USE_REAL_ROOTS controls root allocation independently of admission.
const LIVE_TEST_ENVIRONMENT = [
  "LANDO_GUIDE_E2E",
  "LANDO_SCENARIO_E2E_BINARY",
  "LANDO_TEST_PODMAN_SOCKET",
  "LANDO_TEST_DOCKER_SOCKET",
  "LANDO_TEST_WINDOWS_DOCKER_SOCKET",
] as const;

type ScrubbedLiveEnvironment = {
  readonly env: Record<string, string | undefined>;
  readonly removed: readonly (typeof LIVE_TEST_ENVIRONMENT)[number][];
};

export const scrubLiveEnvironment = (
  env: Readonly<Record<string, string | undefined>>,
): ScrubbedLiveEnvironment => {
  const removed = LIVE_TEST_ENVIRONMENT.filter((name) => env[name] !== undefined);
  const scrubbed = { ...env };
  for (const name of LIVE_TEST_ENVIRONMENT) delete scrubbed[name];
  return { env: scrubbed, removed };
};

export const withLiveTestAdmission = (
  env: Readonly<Record<string, string | undefined>>,
  admitted: boolean,
): Record<string, string | undefined> => ({
  ...env,
  [LIVE_TEST_ADMISSION_ENV]: admitted ? "1" : undefined,
});
