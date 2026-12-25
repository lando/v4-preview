/**
 * Source roots of every first-party workspace package, grouped by the coverage
 * tier a boundary rule needs. Adding a workspace package MUST extend these
 * lists; `core/test/scripts/boundary/workspace-roots.test.ts` fails when a
 * package in the root `workspaces.packages` list has a `src/` tree that no tier
 * covers.
 */

/**
 * Rules policing the shared shipped-runtime tier, including bundled plugins.
 */
export const CORE_AND_PLUGIN_SOURCE_ROOTS = [
  "core/src",
  "data-mover/src",
  "engine/src",
  "git/src",
  "http-client/src",
  "landofile/src",
  "managed-file/src",
  "mcp/src",
  "paths/src",
  "redaction/src",
  "renderer/src",
  "scaffold/src",
  "source-acquisition/src",
  "state-store/src",
  "telemetry/src",
  "plugins",
] as const;

/**
 * Rules that must see every first-party package's own source tree (glob
 * form, `plugins/*\/src` expands per plugin).
 */
export const ALL_PACKAGE_SOURCE_ROOTS = [
  "container-runtime/src",
  "core/src",
  "data-mover/src",
  "docs/src",
  "engine/src",
  "git/src",
  "http-client/src",
  "landofile/src",
  "managed-file/src",
  "mcp/src",
  "paths/src",
  "redaction/src",
  "renderer/src",
  "sdk/src",
  "scaffold/src",
  "source-acquisition/src",
  "state-store/src",
  "telemetry/src",
  "plugins/*/src",
] as const;

/**
 * Plain-directory form for `check-telemetry-inventory.ts`, which predates the
 * boundary substrate and walks directories without glob expansion. Deliberately
 * omits `container-runtime/src` and `docs/src`.
 */
export const ALL_PACKAGE_WALK_ROOTS = [
  "core/src",
  "data-mover/src",
  "engine/src",
  "git/src",
  "http-client/src",
  "landofile/src",
  "managed-file/src",
  "mcp/src",
  "paths/src",
  "redaction/src",
  "renderer/src",
  "sdk/src",
  "scaffold/src",
  "source-acquisition/src",
  "state-store/src",
  "telemetry/src",
  "plugins",
] as const;

/**
 * First-party, non-plugin packages — the set a plugin package must never be
 * imported back into. This is the all-package tier without its plugin glob.
 */
export const NON_PLUGIN_SOURCE_ROOTS = [
  "container-runtime/src",
  "core/src",
  "data-mover/src",
  "docs/src",
  "engine/src",
  "git/src",
  "http-client/src",
  "landofile/src",
  "managed-file/src",
  "mcp/src",
  "paths/src",
  "redaction/src",
  "renderer/src",
  "sdk/src",
  "scaffold/src",
  "source-acquisition/src",
  "state-store/src",
  "telemetry/src",
] as const;
