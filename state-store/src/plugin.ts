import { dirname, resolve } from "node:path";
import { isPathWithin } from "@lando/paths";
import { StateStoreError } from "@lando/sdk/errors";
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

const stateRootPathOf = (root: unknown): string | undefined => {
  if (typeof root !== "object" || root === null || !("path" in root)) return undefined;
  const path = root.path;
  return typeof path === "string" ? path : undefined;
};

const isDotSegment = (segment: string | undefined): boolean => segment === "." || segment === "..";
const hasNulByte = (segment: string | undefined): boolean => segment?.includes("\0") === true;

/** Whether `pluginId` identifies one isolated subtree beneath `pluginsDir`, never an ancestor or reserved entry. */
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
 * Resolve one plugin's durable-state root beneath `paths.pluginsDir`.
 * Rejects empty, dot-segment, traversal, reserved, and bare-scope plugin ids so
 * no plugin can share an ancestor with another plugin or escape into core state.
 */
export const resolvePluginStateRoot = (
  paths: Pick<LandoPaths, "pluginsDir" | "pluginStateDir">,
  pluginId: string,
): Result.Result<AbsolutePath, StateStoreError> => {
  const pluginsRoot = resolve(paths.pluginsDir);
  const candidate = resolve(paths.pluginStateDir(pluginId));
  if (!isSafePluginStateId(pluginId) || !isPathWithin(pluginsRoot, candidate) || candidate === pluginsRoot) {
    return Result.fail(
      new StateStoreError({
        reason: "path",
        operation: "plugin-state-root",
        path: pluginsRoot,
        message: `Plugin id ${JSON.stringify(pluginId)} cannot be mapped to an isolated plugin state directory.`,
        remediation: "Use a valid unscoped or @scope/name plugin package id without path traversal.",
      }),
    );
  }
  return Result.succeed(AbsolutePath.make(candidate));
};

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
