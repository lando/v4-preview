import { cp, lstat, mkdir, mkdtemp, readFile, rm, rmdir, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { validatePluginManifest } from "@lando/engine/operations/plugin-install";
import { assertInsidePluginsRoot } from "@lando/engine/operations/plugin-link";
import { readInstalledPluginRegistry } from "@lando/engine/plugins/installed-registry";
import { isPathWithin } from "@lando/paths";
import { mapFailures } from "@lando/sdk/command-result";
import {
  PluginManifestError,
  PluginOperationError,
  PluginPackageOperationError,
  isErrnoCode,
} from "@lando/sdk/errors";
import type { SourceAcquisitionError, SourceSession } from "@lando/source-acquisition";
import { parseNpmPackageSpec } from "@lando/source-acquisition/npm";
import { Effect, Scope } from "effect";
import type { PluginAddOptions } from "./plugin-add-options";
import { type PluginGitLocator, acquireGitPlugin } from "./plugin-git";
import { pluginPackageTreeProblem } from "./plugin-package-tree";

export const readPackagePostinstallScript = async (packageDir: string): Promise<string | undefined> => {
  const packageJson: unknown = JSON.parse(await readFile(join(packageDir, "package.json"), "utf8"));
  if (typeof packageJson !== "object" || packageJson === null || !("scripts" in packageJson))
    return undefined;
  const scripts: unknown = packageJson.scripts;
  if (typeof scripts !== "object" || scripts === null || !("postinstall" in scripts)) return undefined;
  if (typeof scripts.postinstall !== "string") return undefined;
  const trimmed = scripts.postinstall.trim();
  return trimmed === "" ? undefined : trimmed;
};

const assertNotLinked = async (pluginsRoot: string, pluginName: string): Promise<void> => {
  const registry = await readInstalledPluginRegistry(pluginsRoot);
  if (registry[pluginName]?.source === "linked") {
    throw new PluginOperationError({
      message: `Plugin ${pluginName} is linked from a local checkout; installing would replace that link.`,
      commandId: "meta:plugin:add",
      pluginName,
      reason: "linked-conflict",
      remediation: `Run \`lando meta:plugin:unlink ${pluginName}\`, then retry the install.`,
    });
  }
};

const inspectExistingPackageDir = async (
  pluginsRoot: string,
  packageDir: string,
  pluginName: string,
): Promise<"absent" | "present"> => {
  const root = resolve(pluginsRoot);
  const target = resolve(packageDir);
  const rel = relative(root, target);
  if (!isPathWithin(root, target) || rel === "" || isAbsolute(rel)) {
    throw new PluginOperationError({
      message: `Resolved plugin destination escapes ${root}.`,
      commandId: "meta:plugin:add",
      pluginName,
      reason: "unsafe-destination",
      remediation: "Check the npm package spec and registry metadata, then retry `lando plugin:add`.",
    });
  }
  let current = root;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    const stats = await lstat(current).catch((cause: unknown) => {
      if (isErrnoCode(cause, "ENOENT")) return undefined;
      throw cause;
    });
    if (stats === undefined) return "absent";
    if (!stats.isDirectory()) {
      throw new PluginOperationError({
        message: `Unsafe plugin destination ${current}: expected a real directory inside ${root}.`,
        commandId: "meta:plugin:add",
        pluginName,
        reason: "unsafe-destination",
        remediation: "Remove any symlink or non-directory inside the plugins root and retry.",
      });
    }
  }
  return "present";
};

const sourceOperation = (
  kind: SourceAcquisitionError["kind"],
  phase: "resolve" | "materialize",
): PluginPackageOperationError["operation"] => {
  switch (kind) {
    case "integrity-mismatch":
    case "integrity-missing":
      return "verify";
    case "extract-failed":
      return "extract";
    case "invalid-locator":
    case "not-found":
    case "version-not-found":
      return "resolve";
    case "checksum-mismatch":
    case "offline-miss":
    case "cache":
    case "auth":
    case "missing-executable":
    case "fetch-failed":
      return phase === "resolve" ? "resolve" : "download";
    default: {
      const exhaustive: never = kind;
      return exhaustive;
    }
  }
};

const hasControlChars = (value: string): boolean => /\p{Cc}/u.test(value);

export const acquirePluginPackage = Effect.fn("PluginAdd.acquirePackage")(function* (input: {
  readonly options: PluginAddOptions;
  readonly pluginsRoot: string;
  readonly session: SourceSession;
  readonly installScope: Scope.Scope;
  readonly git?: PluginGitLocator;
  readonly npmSpec?: ReturnType<typeof parseNpmPackageSpec>;
}) {
  const { options, pluginsRoot, session, installScope } = input;
  const failure = (
    operation: PluginPackageOperationError["operation"],
    cause: unknown,
    remediation = "Correct the reported package acquisition failure and retry plugin installation.",
    extra?: { readonly retryAfterMs?: number; readonly cause?: unknown },
  ) =>
    new PluginPackageOperationError({
      message: `Plugin package ${operation} failed for ${options.spec}.`,
      commandId: "meta:plugin:add",
      operation,
      packageSpec: options.spec,
      cwd: pluginsRoot,
      detail: cause instanceof Error ? cause.message : String(cause),
      remediation,
      ...(extra?.retryAfterMs === undefined ? {} : { retryAfterMs: extra.retryAfterMs }),
      ...(extra?.cause === undefined ? {} : { cause: extra.cause }),
    });
  const mapSource = (phase: "resolve" | "materialize") => (error: SourceAcquisitionError) =>
    failure(sourceOperation(error.kind, phase), error, error.remediation, {
      ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
      ...(error.cause === undefined ? {} : { cause: error.cause }),
    });
  const stage = Effect.fnUntraced(function* (source: string, targetDir: string) {
    const { stagingRoot, createdPluginsRoot } = yield* Effect.tryPromise({
      try: async () => {
        const existed = await stat(pluginsRoot).then(
          () => true,
          (cause: unknown) => {
            if (isErrnoCode(cause, "ENOENT")) return false;
            throw cause;
          },
        );
        if (!existed) await mkdir(pluginsRoot, { recursive: true, mode: 0o755 });
        return {
          stagingRoot: await mkdtemp(join(pluginsRoot, ".staging-")),
          createdPluginsRoot: !existed,
        };
      },
      catch: (cause) => failure("extract", cause),
    });
    yield* Scope.addFinalizer(
      installScope,
      Effect.promise(async () => {
        await rm(stagingRoot, { recursive: true, force: true }).catch((cause: unknown) => {
          process.emitWarning(`plugin-add: staging cleanup failed: ${String(cause)}`);
        });
        if (createdPluginsRoot) await rmdir(pluginsRoot).catch(() => undefined);
      }),
    );
    const packageDir = join(stagingRoot, "package");
    yield* Effect.tryPromise({
      try: () => cp(source, packageDir, { recursive: true, errorOnExist: true }),
      catch: (cause) => failure("extract", cause),
    });
    const { manifest } = yield* Effect.tryPromise({
      try: () => validatePluginManifest(packageDir),
      catch: (cause) => (cause instanceof PluginManifestError ? cause : failure("extract", cause)),
    });
    if (manifest.bundled === true) {
      return yield* Effect.fail(
        new PluginManifestError({
          message: `Plugin ${manifest.name} cannot declare bundled: true as an external plugin.`,
          pluginName: manifest.name,
          issues: [{ path: ["bundled"], message: "External plugins must not set bundled: true." }],
          remediation: "Remove `bundled: true` from the plugin manifest and retry.",
        }),
      );
    }
    return { packageDir, targetDir, stagingRoot, manifest };
  });
  if (input.git !== undefined) {
    const git = yield* acquireGitPlugin(session, input.git, pluginsRoot, options.expectedGitCommit).pipe(
      mapFailures((error) =>
        error._tag === "SourceAcquisitionError" ? mapSource("materialize")(error) : error,
      ),
    );
    // Reinstalls and different packages from one monorepo can share both version
    // and commit. Never reactivate a prior install's postinstall output.
    const target = join(pluginsRoot, git.manifest.name, `git-${git.commit}-${crypto.randomUUID()}`);
    yield* Effect.tryPromise({
      try: async () => {
        await assertNotLinked(pluginsRoot, git.manifest.name);
        await inspectExistingPackageDir(pluginsRoot, dirname(target), git.manifest.name);
      },
      catch: (cause) => (cause instanceof PluginOperationError ? cause : failure("resolve", cause)),
    });
    return {
      ...(yield* stage(git.packageDir, target)),
      git: { spec: options.spec, commit: git.commit },
      trustName: git.manifest.name,
      requestedSelector: undefined,
    };
  }
  const parsed =
    input.npmSpec ??
    (yield* Effect.try({
      try: () => parseNpmPackageSpec(options.spec),
      catch: (cause) => failure("resolve", cause),
    }));
  const pin = yield* session
    .resolveNpm({ name: parsed.name, ...(parsed.version === undefined ? {} : { selector: parsed.version }) })
    .pipe(mapFailures(mapSource("resolve")));
  if (
    pin.name !== parsed.name ||
    (options.requiredPackage !== undefined && parsed.name !== options.requiredPackage)
  )
    return yield* failure("verify", "The registry pin does not match the requested plugin package.");
  const packageDir = yield* Effect.try({
    try: () => {
      if (
        pin.name.trim() === "" ||
        isAbsolute(pin.name) ||
        pin.name.includes("\\") ||
        hasControlChars(pin.name) ||
        pin.name.split("/").some((part) => part === "" || part === "." || part === "..")
      ) {
        throw new PluginOperationError({
          message: `Resolved npm plugin name escapes the plugin root: ${pin.name}`,
          commandId: "meta:plugin:add",
          pluginName: parsed.name,
          reason: "unsafe-destination",
          remediation: `Check the npm package spec and registry metadata, then retry \`lando plugin:add ${options.spec}\`.`,
        });
      }
      if (
        pin.version === undefined ||
        pin.version.trim() === "" ||
        isAbsolute(pin.version) ||
        pin.version.includes("/") ||
        pin.version.includes("\\") ||
        pin.version === "." ||
        pin.version === ".." ||
        hasControlChars(pin.version)
      ) {
        throw new PluginOperationError({
          message: `Resolved npm plugin version is unsafe: ${pin.version}`,
          commandId: "meta:plugin:add",
          pluginName: parsed.name,
          reason: "unsafe-destination",
          remediation: `Check the npm package spec and registry metadata, then retry \`lando plugin:add ${options.spec}\`.`,
        });
      }
      try {
        assertInsidePluginsRoot(pluginsRoot, resolve(pluginsRoot, pin.name), pin.name);
      } catch (cause) {
        throw new PluginOperationError({
          message: cause instanceof Error ? cause.message : String(cause),
          commandId: "meta:plugin:add",
          pluginName: parsed.name,
          reason: "unsafe-destination",
          remediation: "Choose a plugin package name that does not use a reserved plugins root entry.",
        });
      }
      const path = resolve(pluginsRoot, pin.name, pin.version);
      if (!isPathWithin(pluginsRoot, path) || path === resolve(pluginsRoot))
        throw failure("resolve", "Resolved plugin path escapes the install root.");
      return path;
    },
    catch: (cause) =>
      cause instanceof PluginOperationError || cause instanceof PluginPackageOperationError
        ? cause
        : failure("resolve", cause),
  });
  const existingState = yield* Effect.tryPromise({
    try: async () => {
      await assertNotLinked(pluginsRoot, pin.name);
      return inspectExistingPackageDir(pluginsRoot, packageDir, pin.name);
    },
    catch: (cause) => (cause instanceof PluginOperationError ? cause : failure("resolve", cause)),
  });
  const npm = {
    git: undefined,
    trustName: parsed.name,
    requestedSelector: options.requestedSelector ?? parsed.version ?? "latest",
  };
  if (existingState === "present" && options.requiredPackage !== undefined)
    return yield* failure(
      "verify",
      "The required plugin already has an install directory.",
      "Review it with the standalone plugin commands.",
    );
  if (options.expectedActivation === undefined && existingState === "present") {
    const { manifest } = yield* Effect.tryPromise({
      try: () => validatePluginManifest(packageDir),
      catch: (cause) => (cause instanceof PluginManifestError ? cause : failure("extract", cause)),
    });
    if (manifest.bundled === true) {
      return yield* Effect.fail(
        new PluginManifestError({
          message: `Plugin ${manifest.name} cannot declare bundled: true as an external plugin.`,
          pluginName: manifest.name,
          issues: [{ path: ["bundled"], message: "External plugins must not set bundled: true." }],
          remediation: "Remove `bundled: true` from the plugin manifest and retry.",
        }),
      );
    }
    if (manifest.name !== pin.name || manifest.version !== pin.version)
      return yield* failure(
        "verify",
        `Installed plugin manifest ${manifest.name}@${manifest.version} does not match registry package ${pin.name}@${pin.version}.`,
      );
    return { ...npm, manifest, packageDir, stagingRoot: undefined, targetDir: undefined };
  }
  const snapshot = yield* session.materializeNpm(pin).pipe(mapFailures(mapSource("materialize")));
  const source = join(snapshot.root, "package");
  const problem = yield* Effect.tryPromise({
    try: () => pluginPackageTreeProblem(source),
    catch: (cause) => failure("extract", cause),
  });
  if (problem !== undefined)
    return yield* failure(
      "extract",
      problem,
      "Publish the package without symbolic links, then retry plugin installation.",
    );
  const staged = yield* stage(source, packageDir);
  if (staged.manifest.name !== pin.name || staged.manifest.version !== pin.version)
    return yield* failure(
      "verify",
      `Staged plugin manifest ${staged.manifest.name}@${staged.manifest.version} does not match registry package ${pin.name}@${pin.version}.`,
      "Check that the package's landoPlugin name and version match the npm package name and version.",
    );
  return { ...npm, ...staged };
});
