import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, readdir, rename, rmdir } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { PLUGIN_STATE_DIR_NAME, isPathWithin } from "@lando/paths";
import { StateStoreError, isErrnoCode } from "@lando/sdk/errors";
import type { PluginStateStore } from "@lando/sdk/plugins";
import { AbsolutePath, PluginStateLockOptions } from "@lando/sdk/schema";
import type { LandoPaths, StateStoreShape } from "@lando/sdk/services";
import { Effect, Result, Schema, Scope } from "effect";

import { ADVISORY_LOCK_SUFFIX, acquireAdvisoryLockAt } from "./lock.ts";
import { StatePathEscape, realpathOrDeepestExisting } from "./path-resolution.ts";
import { resolveStatePath } from "./paths.ts";
import type { PrivateFileAccess } from "./private-file-access.ts";
import { PluginStateWriter, type StateWriterOptions } from "./writer.ts";

export type { PluginStateBucketSpec, PluginStateStore } from "@lando/sdk/plugins";

const RESERVED_PLUGIN_STATE_NAMES = new Set([
  ".lando-plugin-mutation",
  ".lando-plugin-mutation.lck",
  ".lando-plugin-mutation.lock",
  "bun.lock",
  "bun.lockb",
  "node_modules",
  "package-lock.json",
  "package.json",
  "registry.json",
]);
const PLUGIN_STATE_SEGMENT = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9_-])?$/u;
const MAX_PLUGIN_STATE_ID_LENGTH = 214;
const PACKAGE_MARKER_NAMES = new Set(["package.json", "plugin.yaml", "plugin.yml", "node_modules"]);
const KNOWN_JSON_STATE_NAMESPACES = new Set([
  "applied-plans",
  "resource-ownership",
  "sessions",
  "route-reloads",
  "windows-published-containers",
  "windows-sync-helpers",
]);
const KNOWN_STATE_FILES = new Set(["applied-plans.json", "runtime-shutdown.json", "machine-network.json"]);
const MAX_LEGACY_INSPECT_ENTRIES = 500;
const MAX_LEGACY_INSPECT_DEPTH = 4;
const MAX_JSON_PROBE_BYTES = 1024 * 1024;

const stateRootPathOf = (root: unknown): string | undefined => {
  if (typeof root !== "object" || root === null || !("path" in root)) return undefined;
  const path = root.path;
  return typeof path === "string" ? path : undefined;
};

const isDotSegment = (segment: string | undefined): boolean => segment === "." || segment === "..";
const hasNulByte = (segment: string | undefined): boolean => segment?.includes("\0") === true;

/** Whether `pluginId` identifies one isolated subtree beneath `plugin-state/`, never an ancestor or reserved entry. */
export const isSafePluginStateId = (pluginId: string): boolean => {
  if (pluginId.length === 0 || pluginId.length > MAX_PLUGIN_STATE_ID_LENGTH) return false;
  if (pluginId.startsWith("@")) {
    const slash = pluginId.indexOf("/");
    if (slash <= 1 || pluginId.indexOf("/", slash + 1) !== -1) return false;
    return (
      PLUGIN_STATE_SEGMENT.test(pluginId.slice(1, slash)) &&
      PLUGIN_STATE_SEGMENT.test(pluginId.slice(slash + 1))
    );
  }
  return PLUGIN_STATE_SEGMENT.test(pluginId) && !RESERVED_PLUGIN_STATE_NAMES.has(pluginId.toLowerCase());
};

/**
 * Resolve one plugin's durable-state root beneath `<userDataRoot>/plugin-state/`.
 * Rejects empty, dot-segment, traversal, reserved, and bare-scope plugin ids so
 * no plugin can share an ancestor with another plugin or escape into core state.
 */
export const resolvePluginStateRoot = (
  paths: Pick<LandoPaths, "roots" | "pluginStateDir">,
  pluginId: string,
): Result.Result<AbsolutePath, StateStoreError> => {
  const stateRoot = resolve(paths.roots.userDataRoot, PLUGIN_STATE_DIR_NAME);
  const candidate = resolve(paths.pluginStateDir(pluginId));
  if (!isSafePluginStateId(pluginId) || !isPathWithin(stateRoot, candidate) || candidate === stateRoot) {
    return Result.fail(
      new StateStoreError({
        reason: "path",
        operation: "plugin-state-root",
        path: stateRoot,
        message: `Plugin id ${JSON.stringify(pluginId)} cannot be mapped to an isolated plugin state directory.`,
        remediation: "Use a valid unscoped or @scope/name plugin package id without path traversal.",
      }),
    );
  }
  return Result.succeed(AbsolutePath.make(candidate));
};

const isLandoStateFile = async (
  filePath: string,
  name: string,
  depth: number,
  parentLower: string | undefined,
  expectedStats: { readonly dev: number; readonly ino: number },
): Promise<boolean> => {
  const lower = name.toLowerCase();
  if (
    lower.endsWith(ADVISORY_LOCK_SUFFIX) ||
    lower.endsWith(".lock") ||
    /\.corrupt-\d+$/u.test(lower) ||
    /\.tmp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(lower)
  ) {
    return true;
  }
  if (depth === 0 && KNOWN_STATE_FILES.has(lower)) {
    return true;
  }
  if (depth === 1 && parentLower === "host-proxy" && /^machine-known-hosts-[0-9a-f]+$/u.test(lower)) {
    return true;
  }
  if (
    depth === 1 &&
    parentLower !== undefined &&
    KNOWN_JSON_STATE_NAMESPACES.has(parentLower) &&
    lower.endsWith(".json")
  ) {
    return true;
  }
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const stats = await handle.stat();
    if (
      !stats.isFile() ||
      stats.dev !== expectedStats.dev ||
      stats.ino !== expectedStats.ino ||
      stats.size === 0 ||
      stats.size > MAX_JSON_PROBE_BYTES
    ) {
      return false;
    }
    const postStats = await lstat(filePath);
    if (
      postStats.isSymbolicLink() ||
      !postStats.isFile() ||
      postStats.dev !== stats.dev ||
      postStats.ino !== stats.ino
    ) {
      return false;
    }
    const buffer = Buffer.alloc(stats.size);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead === 0) return false;
    // Binary LSB1 StateStore envelope.
    if (
      bytesRead >= 4 &&
      buffer[0] === 0x4c &&
      buffer[1] === 0x53 &&
      buffer[2] === 0x42 &&
      buffer[3] === 0x31
    ) {
      return true;
    }
    const parsed: unknown = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8"));
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      "version" in parsed &&
      typeof parsed.version === "number" &&
      Number.isInteger(parsed.version) &&
      parsed.version >= 1 &&
      "data" in parsed
    );
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
};

const isRegisteredPlugin = async (pluginsDir: string, pluginId: string): Promise<boolean | "corrupt"> => {
  try {
    const raw = await readFile(join(pluginsDir, "registry.json"), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return "corrupt";
    return Object.hasOwn(parsed, pluginId);
  } catch (cause) {
    if (isErrnoCode(cause, "ENOENT")) return false;
    return "corrupt";
  }
};

/**
 * Return true strictly when `legacyDir` (`<userDataRoot>/plugins/<pluginId>`)
 * is a real non-symlink directory containing only legacy Lando StateStore state
 * and never an installed plugin package, linked checkout, or unrelated files.
 */
export const isLegacyPluginStateOnlyDir = async (
  legacyDir: string,
  pluginsDir: string,
  pluginId: string,
): Promise<boolean> => {
  if (!isSafePluginStateId(pluginId)) return false;
  if (pluginId.startsWith("@")) {
    const scopeStats = await lstat(dirname(legacyDir)).catch(() => undefined);
    if (scopeStats === undefined || !scopeStats.isDirectory() || scopeStats.isSymbolicLink()) return false;
  }
  const rootStats = await lstat(legacyDir).catch(() => undefined);
  if (rootStats === undefined || !rootStats.isDirectory() || rootStats.isSymbolicLink()) return false;

  const registered = await isRegisteredPlugin(pluginsDir, pluginId);
  if (registered !== false) return false;

  let seenEntries = 0;
  let foundStateFile = false;
  const inspectDir = async (
    dir: string,
    depth: number,
    parentLower: string | undefined,
  ): Promise<boolean> => {
    if (depth > MAX_LEGACY_INSPECT_DEPTH) return false;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => undefined);
    if (entries === undefined) return false;
    for (const entry of entries) {
      seenEntries += 1;
      if (seenEntries > MAX_LEGACY_INSPECT_ENTRIES) return false;
      const lower = entry.name.toLowerCase();
      if (PACKAGE_MARKER_NAMES.has(lower) || entry.isSymbolicLink()) return false;
      const fullPath = join(dir, entry.name);
      // Classify via lstat rather than Dirent flags so Windows directory junctions and
      // file reparse points are detected as links and never descended into or followed.
      const entryStats = await lstat(fullPath).catch(() => undefined);
      if (entryStats === undefined || entryStats.isSymbolicLink()) return false;
      if (entryStats.isDirectory()) {
        if (!(await inspectDir(fullPath, depth + 1, lower))) return false;
      } else if (entryStats.isFile()) {
        if (!(await isLandoStateFile(fullPath, entry.name, depth, parentLower, entryStats))) return false;
        foundStateFile = true;
      } else {
        return false;
      }
    }
    return true;
  };

  const valid = await inspectDir(legacyDir, 0, undefined);
  return valid && foundStateFile;
};

const ensureSafeMigrationParent = async (
  userDataRoot: string,
  realDataRoot: string,
  pluginId: string,
): Promise<void> => {
  const segments = [PLUGIN_STATE_DIR_NAME];
  if (pluginId.startsWith("@")) {
    segments.push(pluginId.slice(0, pluginId.indexOf("/")));
  }
  let current = userDataRoot;
  for (const segment of segments) {
    current = join(current, segment);
    let stats = await lstat(current).catch((cause: unknown) => {
      if (isErrnoCode(cause, "ENOENT")) return undefined;
      throw cause;
    });
    if (stats === undefined) {
      await mkdir(current, { mode: 0o755 }).catch((cause: unknown) => {
        if (!isErrnoCode(cause, "EEXIST")) throw cause;
      });
      stats = await lstat(current);
    }
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
      throw new StatePathEscape(current, "Plugin state parent directory must not be a symlink.");
    }
  }
  const realParent = await realpathOrDeepestExisting(current);
  if (realParent === realDataRoot || !isPathWithin(realDataRoot, realParent)) {
    throw new StatePathEscape(current, "Plugin state parent resolves outside the user data root.");
  }
};

/**
 * Atomically migrate a pre-upgrade legacy state-only directory from
 * `<userDataRoot>/plugins/<pluginId>` to `<userDataRoot>/plugin-state/<pluginId>`
 * when the new state directory does not exist yet. Never follows symlinks or
 * moves installed plugins or unrelated files.
 */
export const migrateLegacyPluginState = async (
  paths: Pick<LandoPaths, "roots" | "pluginsDir" | "pluginStateDir">,
  pluginId: string,
): Promise<"migrated" | "none" | "conflict"> => {
  const resolved = resolvePluginStateRoot(paths, pluginId);
  if (Result.isFailure(resolved)) return "none";
  const targetDir = String(resolved.success);
  const existingTarget = await lstat(targetDir).catch((cause: unknown) =>
    isErrnoCode(cause, "ENOENT") ? undefined : "error",
  );
  if (existingTarget !== undefined) return "none";

  const legacyDir = resolve(paths.pluginsDir, pluginId);
  if (!isPathWithin(resolve(paths.pluginsDir), legacyDir) || legacyDir === resolve(paths.pluginsDir)) {
    return "none";
  }
  const legacyStats = await lstat(legacyDir).catch((cause: unknown) =>
    isErrnoCode(cause, "ENOENT") ? undefined : "error",
  );
  if (legacyStats === undefined) return "none";
  if (legacyStats === "error" || legacyStats.isSymbolicLink() || !legacyStats.isDirectory()) {
    return "conflict";
  }
  if (!(await isLegacyPluginStateOnlyDir(legacyDir, paths.pluginsDir, pluginId))) {
    return "conflict";
  }

  const userDataRoot = resolve(paths.roots.userDataRoot);
  const realDataRoot = await realpathOrDeepestExisting(userDataRoot);
  const realLegacy = await realpathOrDeepestExisting(legacyDir);
  if (
    realLegacy === realDataRoot ||
    !isPathWithin(realDataRoot, realLegacy) ||
    !isPathWithin(realDataRoot, dirname(realLegacy))
  ) {
    throw new StatePathEscape(legacyDir, "Legacy plugin state resolves outside the user data root.");
  }
  await ensureSafeMigrationParent(userDataRoot, realDataRoot, pluginId);
  const targetStatsAfterParent = await lstat(targetDir).catch((cause: unknown) =>
    isErrnoCode(cause, "ENOENT") ? undefined : "error",
  );
  if (targetStatsAfterParent !== undefined) return "none";

  try {
    await rename(legacyDir, targetDir);
  } catch (cause) {
    if (isErrnoCode(cause, "ENOENT") || isErrnoCode(cause, "EEXIST") || isErrnoCode(cause, "ENOTEMPTY")) {
      return "none";
    }
    if (isErrnoCode(cause, "EPERM") || isErrnoCode(cause, "EACCES")) {
      const targetNowExists = await lstat(targetDir).then(
        () => true,
        () => false,
      );
      if (targetNowExists) return "none";
    }
    throw cause;
  }
  if (pluginId.startsWith("@")) {
    await rmdir(dirname(legacyDir)).catch(() => undefined);
  }
  return "migrated";
};

/**
 * Migrate a pre-upgrade legacy state-only directory when only `pluginsRoot` is
 * known (plugin link/install operations). Only migrates standard `.../plugins`
 * roots so custom `--plugins-root` paths never invent a sibling state directory.
 */
export const migrateLegacyPluginStateAtPluginsRoot = async (
  pluginsRoot: string,
  pluginId: string,
): Promise<"migrated" | "none" | "conflict"> => {
  const resolvedPluginsRoot = resolve(pluginsRoot);
  if (basename(resolvedPluginsRoot) !== "plugins") return "none";
  const userDataRoot = dirname(resolvedPluginsRoot);
  return migrateLegacyPluginState(
    {
      roots: {
        userDataRoot,
        userConfRoot: userDataRoot,
        userCacheRoot: userDataRoot,
        systemPluginRoot: userDataRoot,
      },
      pluginsDir: resolvedPluginsRoot,
      pluginStateDir: (id: string) => resolve(userDataRoot, PLUGIN_STATE_DIR_NAME, id),
    },
    pluginId,
  );
};

const verifyExistingPluginStateContainment = async (
  paths: Pick<LandoPaths, "roots" | "pluginStateDir">,
  pluginId: string,
): Promise<void> => {
  const userDataRoot = resolve(paths.roots.userDataRoot);
  const realDataRoot = await realpathOrDeepestExisting(userDataRoot);
  const segments = [PLUGIN_STATE_DIR_NAME, ...(pluginId.startsWith("@") ? pluginId.split("/") : [pluginId])];
  let current = userDataRoot;
  for (const segment of segments) {
    current = join(current, segment);
    const stats = await lstat(current).catch((cause: unknown) => {
      if (isErrnoCode(cause, "ENOENT")) return undefined;
      throw cause;
    });
    if (stats === undefined) break;
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new StatePathEscape(
        current,
        "Plugin state directory path must be a real directory, not a symlink.",
      );
    }
  }
  const realTarget = await realpathOrDeepestExisting(resolve(paths.pluginStateDir(pluginId)));
  if (realTarget === realDataRoot || !isPathWithin(realDataRoot, realTarget)) {
    throw new StatePathEscape(
      resolve(paths.pluginStateDir(pluginId)),
      "Plugin state directory resolves outside the user data root.",
    );
  }
};

/**
 * Verify a plugin's durable-state root. Only write access migrates its legacy directory.
 */
export const preparePluginStateRoot = (
  paths: Pick<LandoPaths, "roots" | "pluginsDir" | "pluginStateDir">,
  pluginId: string,
  access: "read" | "write" = "write",
): Effect.Effect<AbsolutePath, StateStoreError> =>
  Effect.fromResult(resolvePluginStateRoot(paths, pluginId)).pipe(
    Effect.tap(() =>
      Effect.tryPromise({
        try: async () => {
          await verifyExistingPluginStateContainment(paths, pluginId);
          if (access === "write") await migrateLegacyPluginState(paths, pluginId);
        },
        catch: (cause) =>
          new StateStoreError({
            reason: cause instanceof StatePathEscape ? "path" : "io",
            operation: access === "read" ? "read-plugin-state-root" : "migrate-legacy-plugin-state",
            path: cause instanceof StatePathEscape ? cause.path : resolve(paths.pluginsDir, pluginId),
            cause,
            message:
              cause instanceof StatePathEscape && cause.detail !== undefined
                ? cause.detail
                : access === "read"
                  ? `Failed to read plugin state for ${pluginId}.`
                  : `Failed to migrate legacy plugin state for ${pluginId}.`,
            remediation:
              cause instanceof StatePathEscape
                ? `Replace any symlink under ${resolve(paths.roots.userDataRoot, PLUGIN_STATE_DIR_NAME)} or ${paths.pluginsDir} with a real directory, then retry.`
                : `Check permissions on ${resolve(paths.pluginsDir, pluginId)} and ${paths.pluginStateDir(pluginId)}, then retry.`,
          }),
      }),
    ),
  );

export const makePluginStateStore = (
  store: StateStoreShape,
  pluginStateRoot: AbsolutePath,
  privateFileAccess: PrivateFileAccess,
  options: StateWriterOptions = {},
): PluginStateStore => {
  const invalidFilePath = (operation: string, path: string, cause?: unknown) =>
    new StateStoreError({
      reason: "path",
      operation,
      path,
      ...(cause === undefined ? {} : { cause }),
      remediation: "Use a file key and namespace inside the plugin's durable-state subtree.",
    });

  const resolvePluginFile = (file: string, operation: string) =>
    Effect.tryPromise({
      try: async () => {
        const [root, target] = await Promise.all([
          realpathOrDeepestExisting(pluginStateRoot),
          realpathOrDeepestExisting(file),
        ]);
        // Checking the parent also keeps a sibling sentinel beneath the root.
        if (target === root || !isPathWithin(root, target) || !isPathWithin(root, dirname(target)))
          throw new StatePathEscape(target);
        return target;
      },
      catch: (cause) => invalidFilePath(operation, file, cause),
    });

  const open: PluginStateStore["open"] = (spec) => {
    if ("root" in spec && stateRootPathOf(spec.root) !== pluginStateRoot) {
      return Effect.fail(
        new StateStoreError({
          reason: "path",
          operation: "open",
          path: pluginStateRoot,
          remediation: "Plugins are confined to their host-assigned durable-state subtree.",
        }),
      );
    }
    if (
      spec.key === "" ||
      isDotSegment(spec.key) ||
      isDotSegment(spec.namespace) ||
      hasNulByte(spec.key) ||
      hasNulByte(spec.namespace)
    ) {
      return Effect.fail(invalidFilePath("open", pluginStateRoot));
    }
    const bucket = store
      .open({ ...spec, root: { path: pluginStateRoot } })
      .pipe(Effect.tap(({ path }) => resolvePluginFile(path, "open")));
    return options.writer === undefined
      ? bucket
      : Effect.provideService(bucket, PluginStateWriter, options.writer);
  };

  const withLock: PluginStateStore["withLock"] = (key, body, options) => {
    if (key === "" || isDotSegment(key) || hasNulByte(key))
      return Effect.fail(invalidFilePath("withLock", pluginStateRoot));
    if (options !== undefined && !Schema.is(PluginStateLockOptions)(options)) {
      return Effect.fail(
        new StateStoreError({
          reason: "lock",
          lockFailure: "invalid",
          operation: "withLock",
          path: pluginStateRoot,
          remediation:
            "Use a finite plugin lock wait from 0 to 600000 milliseconds and, if setting a mode, use exclusive or shared.",
        }),
      );
    }

    return resolveStatePath({ path: pluginStateRoot }, "locks", key, "plugin-lock", undefined, "lock").pipe(
      Effect.flatMap(({ file }) => resolvePluginFile(file, "plugin-lock")),
      Effect.flatMap((file) =>
        Effect.scopedWith((scope) =>
          // Lock the checked target's sentinel without resolving the target a second time.
          acquireAdvisoryLockAt(`${file}${ADVISORY_LOCK_SUFFIX}`, "plugin-lock", {
            privateFileAccess,
            ...(options?.mode === undefined ? {} : { mode: options.mode }),
            ...(options?.wait === undefined ? {} : { wait: options.wait }),
            ...(options?.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
            ...(options?.resource === undefined ? {} : { resource: options.resource }),
          }).pipe(Effect.provideService(Scope.Scope, scope), Effect.andThen(body)),
        ),
      ),
    );
  };

  return { open, withLock };
};
