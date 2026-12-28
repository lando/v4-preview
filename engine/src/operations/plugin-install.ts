import { lstat, mkdir, readFile, realpath, rename, rm, rmdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { PLUGIN_STATE_DIR_NAME, isPathWithin } from "@lando/paths";
import { mapFailures } from "@lando/sdk/command-result";
import { PluginManifestError, PluginOperationError, causeMessage, isErrnoCode } from "@lando/sdk/errors";
import {
  PluginManifest,
  type PluginManifest as PluginManifestShape,
  validationIssuesFromCause,
} from "@lando/sdk/schema";
import { PluginTrustStore } from "@lando/sdk/services";
import { writeFileAtomic } from "@lando/state-store/atomic";
import { migrateLegacyPluginStateAtPluginsRoot } from "@lando/state-store/plugin";
import { Effect, Result, Schema } from "effect";

import { invalidateAppToolingCaches } from "../cache/command-index-writer";
import {
  type InstalledPluginRegistryEntry,
  isInstalledPluginRegistryRejection,
  mutateInstalledPluginRegistry,
  readInstalledPluginRegistry,
} from "../plugins/installed-registry";

export const PluginAddResultSchema = Schema.Struct({
  pluginName: Schema.String,
  pluginVersion: Schema.String,
  trustName: Schema.String,
  pluginsRoot: Schema.String,
  entry: Schema.String,
  trustSource: Schema.Literals(["flag", "persistent", "prompt"]),
  trustScope: Schema.Literals(["persistent", "install-only"]),
  gitCommit: Schema.optionalKey(Schema.String),
});
export type PluginAddResult = typeof PluginAddResultSchema.Type;

const decodePackageJson = (content: string, packageDir: string): PluginManifestShape => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (cause) {
    throw new PluginManifestError({
      message: `package.json in ${packageDir} is not valid JSON.`,
      issues: [{ path: [], message: causeMessage(cause) }],
      remediation: `Fix the JSON syntax in ${join(packageDir, "package.json")} and retry.`,
    });
  }
  const candidate = (parsed as { landoPlugin?: unknown })?.landoPlugin ?? parsed;
  const decoded = Schema.decodeUnknownResult(PluginManifest)(candidate, { onExcessProperty: "error" });
  if (Result.isFailure(decoded)) {
    const nameField = (parsed as { name?: unknown })?.name;
    const name = typeof nameField === "string" ? nameField : undefined;
    throw new PluginManifestError({
      message: `Plugin manifest validation failed${name === undefined ? "" : ` for ${name}`}.`,
      ...(name === undefined ? {} : { pluginName: name }),
      issues: validationIssuesFromCause(decoded.failure, { renamedKeys: "none" }),
      remediation: `Correct the reported manifest fields in ${join(packageDir, "package.json")} and retry.`,
    });
  }
  return decoded.success;
};

const verifyContainment = async (manifest: PluginManifestShape, packageDir: string): Promise<string> => {
  const entryRel = manifest.entry ?? "index.js";
  const entryAbs = resolve(packageDir, entryRel);
  const rel = relative(packageDir, entryAbs);
  if (!isPathWithin(packageDir, entryAbs) || resolve(packageDir, rel) !== entryAbs) {
    throw new PluginManifestError({
      message: `Plugin ${manifest.name} declares an entry path that escapes its package directory.`,
      pluginName: manifest.name,
      issues: [{ path: [], message: `entry ${entryRel} resolves outside ${packageDir}` }],
      remediation: "Set the manifest entry to a file inside the plugin package directory.",
    });
  }
  try {
    const realRoot = await realpath(packageDir);
    const realEntry = await realpath(entryAbs).catch(() => join(realRoot, rel));
    if (!isPathWithin(realRoot, realEntry)) {
      throw new PluginManifestError({
        message: `Plugin ${manifest.name} entry resolves through symlink outside its package directory.`,
        pluginName: manifest.name,
        issues: [{ path: [], message: `realpath of entry escapes ${realRoot}` }],
        remediation: "Replace the entry symlink with a file inside the plugin package directory.",
      });
    }
  } catch (cause) {
    if (cause instanceof PluginManifestError) throw cause;
  }
  return entryAbs;
};

export const validatePluginManifest = async (
  packageDir: string,
): Promise<{ readonly manifest: PluginManifestShape; readonly entry: string }> => {
  const content = await readFile(join(packageDir, "package.json"), "utf8");
  const manifest = decodePackageJson(content, packageDir);
  const entry = await verifyContainment(manifest, packageDir);
  return { manifest, entry };
};

export interface FinalizePluginInstallOptions {
  readonly pluginsRoot: string;
  readonly entry: InstalledPluginRegistryEntry;
  readonly cacheRoot: string;
  readonly expectedActivation?: InstalledPluginRegistryEntry;
  readonly expectedRegistry?: Readonly<Record<string, InstalledPluginRegistryEntry>>;
  readonly expectedManifest?: PluginManifestShape;
  readonly stagedPath?: string;
  readonly approvedGitCommit?: string;
}

const defaultIo = { writeFileAtomic };

/** Activate the package and return the path it replaced, observed under the registry lock. */
export const finalizePluginInstall = Effect.fn("AppOperation.finalizePluginInstall")(function* (
  options: FinalizePluginInstallOptions,
  io: typeof defaultIo = defaultIo,
): Effect.fn.Return<string | undefined, PluginOperationError> {
  const commandId = options.expectedActivation !== undefined ? "meta:update" : "meta:plugin:add";
  const finalize = (commit: () => Promise<void>) =>
    Effect.gen(function* () {
      const git = options.entry.git;
      if (
        git !== undefined &&
        (git.commit !== options.approvedGitCommit || options.stagedPath === undefined)
      ) {
        return yield* Effect.fail(
          new PluginOperationError({
            message: "Git plugin activation requires approval for the staged commit.",
            commandId,
            pluginName: options.entry.name,
            reason: "git-approval-required",
            remediation: "Review this commit and approve this installation explicitly.",
          }),
        );
      }
      if (options.expectedActivation !== undefined) {
        const registry = yield* Effect.promise(() => readInstalledPluginRegistry(options.pluginsRoot));
        const current = registry[options.entry.name];
        const expected = options.expectedActivation;
        if (
          (options.expectedRegistry !== undefined &&
            !isDeepStrictEqual(registry, options.expectedRegistry)) ||
          !isDeepStrictEqual(current, expected) ||
          git?.spec !== expected.git?.spec
        ) {
          return yield* Effect.fail(
            new PluginOperationError({
              message: `Plugin ${options.entry.name} changed after update planning; refusing an implicit re-plan.`,
              commandId: "meta:update",
              pluginName: options.entry.name,
              reason: "update-stale",
              remediation: "Run lando update again against the current installed plugin state.",
            }),
          );
        }
      }
      if (options.expectedActivation !== undefined && git === undefined) {
        const trustStore = yield* Effect.serviceOption(PluginTrustStore);
        const trusted =
          trustStore._tag === "Some"
            ? yield* trustStore.value
                .isPluginTrusted(options.entry.name)
                .pipe(Effect.orElseSucceed(() => false))
            : false;
        if (!trusted) {
          return yield* Effect.fail(
            new PluginOperationError({
              message: `Plugin ${options.entry.name} is no longer trusted; refusing activation.`,
              commandId: "meta:update",
              pluginName: options.entry.name,
              reason: "trust-revoked",
              remediation: "Review plugin trust and run lando update again.",
            }),
          );
        }
      }
      const createdParents: string[] = [];
      let migratedLegacyRestore: { readonly from: string; readonly to: string } | undefined;
      const removeCreatedParents = async () => {
        for (const dir of [...createdParents].reverse()) {
          await rmdir(dir).catch(() => undefined);
        }
      };
      const restoreMigratedLegacy = async () => {
        if (migratedLegacyRestore === undefined) return;
        const { from, to } = migratedLegacyRestore;
        migratedLegacyRestore = undefined;
        await mkdir(dirname(to), { recursive: true, mode: 0o755 }).catch(() => undefined);
        await rename(from, to).catch(() => undefined);
        if (options.entry.name.startsWith("@")) {
          await rmdir(dirname(from)).catch(() => undefined);
        }
      };
      // Verify target containment and component-by-component directory safety under the
      // mutation lock for both newly published staged trees and reactivated existing dirs.
      const root = resolve(options.pluginsRoot);
      const target = resolve(options.entry.path);
      const targetRel = relative(root, target);
      if (!isPathWithin(root, target) || targetRel === "" || isAbsolute(targetRel)) {
        return yield* Effect.fail(
          new PluginOperationError({
            message: `Could not publish plugin ${options.entry.name}: destination escapes ${root}.`,
            commandId,
            pluginName: options.entry.name,
            reason: "unsafe-destination",
            remediation:
              "Keep the existing version directory intact and inspect the installed plugin state before retrying.",
          }),
        );
      }
      if (options.stagedPath === undefined) {
        yield* Effect.tryPromise({
          try: async () => {
            let current = root;
            for (const part of targetRel.split(sep)) {
              current = join(current, part);
              const stats = await lstat(current).catch((cause: unknown) => {
                if (isErrnoCode(cause, "ENOENT")) return undefined;
                throw cause;
              });
              if (stats === undefined || !stats.isDirectory()) {
                throw new PluginOperationError({
                  message: `Could not activate plugin ${options.entry.name}: unsafe destination ${current}.`,
                  commandId,
                  pluginName: options.entry.name,
                  reason: "unsafe-destination",
                  remediation: "Remove any symlink or non-directory inside the plugins root and retry.",
                });
              }
            }
          },
          catch: (cause) =>
            cause instanceof PluginOperationError
              ? cause
              : new PluginOperationError({
                  message: `Could not verify plugin ${options.entry.name}: ${causeMessage(cause)}`,
                  commandId,
                  pluginName: options.entry.name,
                  reason: "io",
                  remediation:
                    "Keep the existing version directory intact and inspect the installed plugin state before retrying.",
                }),
        });
      }
      if (options.expectedManifest !== undefined) {
        yield* Effect.tryPromise({
          try: async () => {
            const { manifest } = await validatePluginManifest(options.stagedPath ?? options.entry.path);
            if (!isDeepStrictEqual(manifest, options.expectedManifest)) {
              throw new PluginManifestError({
                message: `Plugin ${options.entry.name} manifest changed during installation.`,
                pluginName: options.entry.name,
                issues: [{ path: [], message: "The published manifest must match the validated manifest." }],
                remediation: "Inspect lifecycle scripts and retry with an unchanged manifest.",
              });
            }
          },
          catch: (cause) =>
            new PluginOperationError({
              message: `Plugin manifest revalidation failed: ${String(cause)}`,
              commandId,
              pluginName: options.entry.name,
              reason: "manifest-changed",
              remediation: "Inspect the plugin lifecycle scripts and retry with an unchanged manifest.",
            }),
        });
      }
      if (options.stagedPath !== undefined) {
        const stagedPath = options.stagedPath;
        yield* Effect.tryPromise({
          try: async () => {
            const parentRel = relative(root, dirname(target));
            try {
              const legacyDir = resolve(root, options.entry.name);
              // Inspect every existing parent component with lstat before probing `target`
              // or migrating legacy state so a symlinked or non-directory parent always fails
              // with `unsafe-destination`.
              let existingParent = root;
              let allParentsExist = true;
              if (parentRel !== "") {
                for (const part of parentRel.split(sep)) {
                  existingParent = join(existingParent, part);
                  const parentStats = await lstat(existingParent).catch((cause: unknown) => {
                    if (isErrnoCode(cause, "ENOENT")) return undefined;
                    throw cause;
                  });
                  if (parentStats === undefined) {
                    allParentsExist = false;
                    break;
                  }
                  if (!parentStats.isDirectory()) {
                    throw new PluginOperationError({
                      message: `Could not publish plugin ${options.entry.name}: unsafe destination ${existingParent}.`,
                      commandId,
                      pluginName: options.entry.name,
                      reason: "unsafe-destination",
                      remediation: "Remove any symlink or non-directory inside the plugins root and retry.",
                    });
                  }
                }
              }
              if (allParentsExist && target !== legacyDir) {
                const existingTarget = await lstat(target).then(
                  () => true,
                  (cause: unknown) => {
                    if (isErrnoCode(cause, "ENOENT")) return false;
                    throw cause;
                  },
                );
                if (existingTarget) {
                  throw new PluginOperationError({
                    message: `Could not publish plugin ${options.entry.name}: published plugin version directories are immutable.`,
                    commandId,
                    pluginName: options.entry.name,
                    reason: "version-exists",
                    remediation:
                      "Keep the existing version directory intact or remove the plugin before reinstalling.",
                  });
                }
              }
              if (basename(root) === "plugins") {
                const migrated = await migrateLegacyPluginStateAtPluginsRoot(root, options.entry.name);
                if (migrated === "migrated") {
                  migratedLegacyRestore = {
                    from: resolve(dirname(root), PLUGIN_STATE_DIR_NAME, options.entry.name),
                    to: legacyDir,
                  };
                }
              }
              if (parentRel !== "") {
                // Create each component under the mutation lock. Never follow a linked
                // plugin or a scope symlink into an author's checkout.
                let parent = root;
                for (const part of parentRel.split(sep)) {
                  parent = join(parent, part);
                  let created = false;
                  await mkdir(parent, { mode: 0o755 }).then(
                    () => {
                      created = true;
                    },
                    (cause: unknown) => {
                      if (!isErrnoCode(cause, "EEXIST")) throw cause;
                    },
                  );
                  if (created) createdParents.push(parent);
                  if (!(await lstat(parent)).isDirectory()) {
                    throw new PluginOperationError({
                      message: `Could not publish plugin ${options.entry.name}: unsafe destination ${parent}.`,
                      commandId,
                      pluginName: options.entry.name,
                      reason: "unsafe-destination",
                      remediation: "Remove any symlink or non-directory inside the plugins root and retry.",
                    });
                  }
                }
              }
              const exists = await lstat(target).then(
                () => true,
                (cause: unknown) => {
                  if (isErrnoCode(cause, "ENOENT")) return false;
                  throw cause;
                },
              );
              if (exists) {
                throw new PluginOperationError({
                  message: `Could not publish plugin ${options.entry.name}: published plugin version directories are immutable.`,
                  commandId,
                  pluginName: options.entry.name,
                  reason: "version-exists",
                  remediation:
                    "Keep the existing version directory intact or remove the plugin before reinstalling.",
                });
              }
              await rename(stagedPath, target);
            } catch (cause) {
              await removeCreatedParents();
              await restoreMigratedLegacy();
              throw cause;
            }
          },
          catch: (cause) =>
            cause instanceof PluginOperationError
              ? cause
              : new PluginOperationError({
                  message: `Could not publish plugin ${options.entry.name}: ${String(cause)}`,
                  commandId,
                  pluginName: options.entry.name,
                  reason: "io",
                  remediation:
                    "Keep the existing version directory intact and inspect the installed plugin state before retrying.",
                }),
        });
      }
      yield* Effect.tryPromise({
        try: commit,
        catch: (cause) =>
          new PluginOperationError({
            message: `Could not record plugin ${options.entry.name}: ${causeMessage(cause)}`,
            commandId,
            pluginName: options.entry.name,
            reason: "io",
            remediation: "Inspect the plugins directory permissions and registry.json, then retry.",
          }),
      }).pipe(
        Effect.onError(() =>
          Effect.promise(async () => {
            if (options.stagedPath !== undefined) {
              try {
                await rm(options.entry.path, { recursive: true, force: true });
                await removeCreatedParents();
                await restoreMigratedLegacy();
              } catch (cause) {
                process.emitWarning(`plugin-install: package rollback failed: ${String(cause)}`);
              }
            }
          }),
        ),
      );
    }).pipe(Effect.andThen(invalidateAppToolingCaches({ cacheRoot: options.cacheRoot })));
  return yield* mutateInstalledPluginRegistry(
    { pluginsRoot: options.pluginsRoot, mutation: { operation: "install", entry: options.entry } },
    (commit, previous) => finalize(commit).pipe(Effect.as(previous?.path)),
    io,
  ).pipe(
    mapFailures((cause) =>
      isInstalledPluginRegistryRejection(cause)
        ? new PluginOperationError({
            message: `Plugin ${options.entry.name} is linked from a local checkout; installing would replace that link.`,
            commandId,
            pluginName: options.entry.name,
            reason: "linked-conflict",
            remediation: `Run \`lando meta:plugin:unlink ${options.entry.name}\`, then retry the install.`,
          })
        : cause,
    ),
  );
});
