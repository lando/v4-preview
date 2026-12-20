import { lstat, mkdir, readFile, realpath, rename, rm } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isPathWithin } from "@lando/paths";
import { mapFailures } from "@lando/sdk/command-result";
import { NotImplementedError, PluginManifestError, causeMessage, isErrnoCode } from "@lando/sdk/errors";
import {
  PluginManifest,
  type PluginManifest as PluginManifestShape,
  validationIssuesFromCause,
} from "@lando/sdk/schema";
import { PluginTrustStore } from "@lando/sdk/services";
import { writeFileAtomic } from "@lando/state-store/atomic";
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
  trusted: Schema.Boolean,
  trustSource: Schema.Literals(["flag", "persistent", "prompt", "session", "untrusted"]),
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
      issues: validationIssuesFromCause(decoded.failure),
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
    const realEntry = await realpath(entryAbs).catch(() => entryAbs);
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

export const finalizePluginInstall = Effect.fn("AppOperation.finalizePluginInstall")(function* (
  options: FinalizePluginInstallOptions,
  io: typeof defaultIo = defaultIo,
): Effect.fn.Return<void, NotImplementedError> {
  const finalize = (commit: () => Promise<void>) =>
    Effect.gen(function* () {
      const git = options.entry.git;
      if (
        git !== undefined &&
        (git.commit !== options.approvedGitCommit || options.stagedPath === undefined)
      ) {
        return yield* Effect.fail(
          new NotImplementedError({
            message: "Git plugin activation requires approval for the staged commit.",
            commandId: "meta:plugin:add",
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
            new NotImplementedError({
              message: `Plugin ${options.entry.name} changed after update planning; refusing an implicit re-plan.`,
              commandId: "meta:update",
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
            new NotImplementedError({
              message: `Plugin ${options.entry.name} is no longer trusted; refusing activation.`,
              commandId: "meta:update",
              remediation: "Review plugin trust and run lando update again.",
            }),
          );
        }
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
            new NotImplementedError({
              message: `Plugin manifest revalidation failed: ${String(cause)}`,
              commandId: "meta:plugin:add",
              remediation: "Inspect the plugin lifecycle scripts and retry with an unchanged manifest.",
            }),
        });
      }
      if (options.stagedPath !== undefined) {
        const stagedPath = options.stagedPath;
        yield* Effect.tryPromise({
          try: async () => {
            if (git !== undefined) {
              // Create each component under the mutation lock. Never follow a linked
              // plugin or a scope symlink into an author's checkout.
              let parent = options.pluginsRoot;
              for (const part of options.entry.name.split("/")) {
                parent = join(parent, part);
                await mkdir(parent, { mode: 0o755 }).catch((cause: unknown) => {
                  if (!isErrnoCode(cause, "EEXIST")) throw cause;
                });
                if (!(await lstat(parent)).isDirectory()) throw new Error("Unsafe Git plugin destination.");
              }
            }
            const exists = await lstat(options.entry.path).then(
              () => true,
              (cause: unknown) => {
                if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return false;
                throw cause;
              },
            );
            if (exists) throw new Error("Published plugin version directories are immutable.");
            await rename(stagedPath, options.entry.path);
          },
          catch: (cause) =>
            new NotImplementedError({
              message: `Could not publish plugin ${options.entry.name}: ${String(cause)}`,
              commandId: "meta:plugin:add",
              remediation:
                "Keep the existing version directory intact and inspect the installed plugin state before retrying.",
            }),
        });
      }
      yield* Effect.promise(commit).pipe(
        Effect.onError(() =>
          Effect.promise(async () => {
            if (options.stagedPath !== undefined) {
              try {
                await rm(options.entry.path, { recursive: true, force: true });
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
    finalize,
    io,
  ).pipe(
    mapFailures((cause) =>
      isInstalledPluginRegistryRejection(cause)
        ? new NotImplementedError({
            message: `Plugin ${options.entry.name} is linked from a local checkout; installing would replace that link.`,
            commandId: "meta:plugin:add",
            remediation: `Run \`lando meta:plugin:unlink ${options.entry.name}\`, then retry the install.`,
          })
        : cause,
    ),
  );
});
