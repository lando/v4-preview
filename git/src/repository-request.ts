import type { ProcessSpawnOptions } from "@lando/sdk/services";

/**
 * Git hooks export these variables for their own repository. Clear them when
 * targeting a different directory. Keep Git config itself, including CI's
 * `safe.directory` and the user's global excludes and credential settings.
 */
export const gitRepositorySelectors = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
  "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
  "GIT_GRAFT_FILE",
  "GIT_SHALLOW_FILE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_REPLACE_REF_BASE",
  "GIT_PREFIX",
] as const;

/**
 * Local metadata queries never run hooks or a file monitor, or fetch missing objects.
 * Don't use this for content comparisons (which can run filters) or for commands
 * that enter submodules (whose Git processes don't inherit these `-c` settings).
 */
export const gitRepositoryRequest = (
  root: string,
  args: readonly string[],
  options: { readonly timeoutMs: number; readonly stdin?: string },
): ProcessSpawnOptions => ({
  cmd: "git",
  args: [
    "--no-pager",
    "--no-optional-locks",
    "-c",
    "core.fsmonitor=", // Older Git treats `false` as a program name.
    "-c",
    "core.hooksPath=/dev/null",
    ...args,
  ],
  cwd: root,
  capture: true,
  unsetEnv: gitRepositorySelectors,
  env: {
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: ":", // Overrides per-protocol config and survives Windows dropping empty values.
    GIT_PAGER: "cat",
  },
  ...options,
});
