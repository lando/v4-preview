/**
 * Core names the ordered ids while the plugin owns their definitions, avoiding
 * a static plugin import. The planner resolves them through the plugin registry.
 */
export const LANDO_BASE_DEFAULT_FEATURE_IDS: ReadonlyArray<string> = [
  "lando.user-id",
  "lando.storage",
  "lando.env",
  "lando.app-mount",
  "lando.healthcheck",
  "lando.certs",
  "lando.security",
  "lando.ssh-agent",
  "lando.host-proxy",
  "lando.user",
];
