/** What every service with the app mounted at `/app` carries, so Git trusts it whichever user runs. */
export const GIT_APP_MOUNT_TRUST = {
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "safe.directory",
  GIT_CONFIG_VALUE_0: "/app",
} as const;
