import { lstat, readdir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { validatePluginManifest } from "@lando/engine/operations/plugin-install";
import { assertInsidePluginsRoot } from "@lando/engine/operations/plugin-link";
import { isPathWithin } from "@lando/paths";
import { PluginManifestError, PluginPackageOperationError } from "@lando/sdk/errors";
import type { PluginManifest } from "@lando/sdk/schema";
import type { SourceSession, SourceStore } from "@lando/source-acquisition";
import type { parseGitLocator } from "@lando/source-acquisition/locator";
import { Effect } from "effect";
import { valid } from "semver";

export type PluginGitLocator = NonNullable<ReturnType<typeof parseGitLocator>>;

export const resolveGitUpdate = Effect.fnUntraced(function* (
  sources: SourceStore,
  locator: PluginGitLocator,
  pluginsRoot: string,
  currentCommit: string,
  manifest: PluginManifest | undefined,
) {
  if (locator.ref?.toLowerCase() === currentCommit && manifest !== undefined)
    return { commit: currentCommit, manifest };
  return yield* sources.session.pipe(
    Effect.flatMap((session) => acquireGitPlugin(session, locator, pluginsRoot)),
    Effect.map(({ commit, manifest }) => ({ commit, manifest })),
    Effect.catch(() => Effect.succeed(undefined)),
    Effect.scoped,
  );
});

// A symlink safe in a checkout may point outside the package after a subdirectory
// is copied. Never copy links to the install tree or read a linked package.json.
const checkTree = async (root: string): Promise<void> => {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory()) await checkTree(join(root, entry.name));
    else if (!entry.isFile())
      throw new Error("Git plugin packages must contain only regular files and directories.");
  }
};

/** Inspect only data while the source lease is held. No module loads or lifecycle scripts. */
export const acquireGitPlugin = Effect.fn("PluginAdd.acquireGit")(function* (
  session: SourceSession,
  locator: PluginGitLocator,
  pluginsRoot: string,
  pinnedCommit?: string,
) {
  const ref = pinnedCommit ?? locator.ref;
  const snapshot = yield* session.acquireGit(
    { url: locator.url, ...(ref === undefined ? {} : { ref }) },
    { repair: true },
  );
  return yield* Effect.tryPromise({
    try: async () => {
      const root = await realpath(snapshot.root);
      const packageDir = resolve(root, locator.subdir ?? ".");
      if (
        !isPathWithin(root, packageDir) ||
        !isPathWithin(root, await realpath(packageDir)) ||
        !(await lstat(packageDir)).isDirectory()
      )
        throw new Error("Invalid Git plugin subdirectory.");
      await checkTree(packageDir);
      const { manifest } = await validatePluginManifest(packageDir);
      if (
        !/^(@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/iu.test(manifest.name) ||
        valid(manifest.version) === null ||
        manifest.bundled === true
      ) {
        throw new PluginManifestError({
          message: "Invalid Git plugin identity.",
          issues: [
            { path: [], message: "Expected an external plugin with a package name and semantic version." },
          ],
          remediation: "Check the plugin name, version and bundled flag in package.json.",
        });
      }
      assertInsidePluginsRoot(pluginsRoot, resolve(pluginsRoot, manifest.name), manifest.name);
      return { packageDir, manifest, commit: snapshot.pin.commit };
    },
    catch: (cause) =>
      cause instanceof PluginManifestError
        ? cause
        : new PluginPackageOperationError({
            message: "Could not read the Git plugin package.",
            commandId: "meta:plugin:add",
            packageSpec: locator.url,
            cwd: pluginsRoot,
            operation: "extract",
            remediation:
              "Select a directory inside the repository with a package.json and no symbolic links.",
          }),
  });
});
