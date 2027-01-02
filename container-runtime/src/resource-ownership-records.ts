import { lstat, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isPathWithin, makeLandoPaths } from "@lando/paths";
import { mapFailures } from "@lando/sdk/command-result";
import { isErrnoCode } from "@lando/sdk/errors";
import type { PluginStateStore } from "@lando/sdk/plugins";
import { AbsolutePath, type EngineIdentity, type ResourceOwnership } from "@lando/sdk/schema";
import { findRealpathAncestor } from "@lando/state-store/paths";
import { isSafePluginStateId, makePluginStateStore } from "@lando/state-store/plugin";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeStateStore } from "@lando/state-store/service";
import { type Context, Effect } from "effect";
import type { AdoptionReceipt, DataRootOwnershipContext } from "./data-root-ownership.ts";
import {
  makeResourceOwnershipStore,
  ownershipFailure,
  resourceOwnershipSummary,
} from "./resource-ownership.ts";
import { RESOURCE_OWNERSHIP_NAMESPACE } from "./resource-ownership-inventory.ts";

const inventoryDir = (pluginStateRoot: string) => join(pluginStateRoot, RESOURCE_OWNERSHIP_NAMESPACE);

const listRecords = (dir: string) =>
  Effect.tryPromise({
    try: () => readdir(dir),
    catch: (cause) => cause,
  }).pipe(
    Effect.catchIf(
      (cause: unknown) => isErrnoCode(cause, "ENOENT"),
      () => Effect.succeed([]),
    ),
    Effect.map((entries) => entries.filter((name) => name.endsWith(".json")).sort()),
  );

export const hasResourceOwnershipRecords = (providerId: string, pluginStateRoot: string) =>
  listRecords(inventoryDir(pluginStateRoot)).pipe(
    mapFailures((cause) => ownershipFailure(providerId, cause)),
    Effect.map((entries) => entries.length > 0),
  );

/**
 * The summary of every inventory a provider recorded, read through its ownership store. An
 * unreadable record fails the listing rather than disappearing from it.
 */
export const listResourceOwnershipRecords = Effect.fn("ResourceOwnership.listRecords")(function* (
  providerId: string,
  pluginStateRoot: string,
  state: PluginStateStore,
) {
  const records = yield* listRecords(inventoryDir(pluginStateRoot)).pipe(
    mapFailures((cause) => ownershipFailure(providerId, cause)),
  );
  const store = makeResourceOwnershipStore(providerId, state);
  const summaries: ResourceOwnership[] = [];
  for (const record of records) {
    const summary = resourceOwnershipSummary(yield* store.loadRecord(record));
    if (summary !== undefined) summaries.push(summary);
  }
  return summaries;
});

// Missing inventory is normal. A dangling link is an existing but unverifiable entry.
const resolvePurgePath = async (path: string) => {
  const found = await findRealpathAncestor(path, async (candidate) => {
    const entry = await lstat(candidate).catch((cause: unknown) => {
      if (isErrnoCode(cause, "ENOENT")) return null;
      throw cause;
    });
    return entry === null ? null : realpath(candidate);
  });
  if (found === null) throw new Error("Cannot verify purge path");
  return resolve(found.realAncestor, relative(found.ancestor, path));
};

interface PurgeStateHandle {
  readonly pluginRoot: AbsolutePath;
  readonly state: PluginStateStore;
}

const openContainedPurgeState = Effect.fnUntraced(function* (
  providerId: string,
  rootReal: string,
  pluginRoot: AbsolutePath,
  access: Context.Service.Shape<typeof PrivateFileAccessService>,
) {
  const dir = inventoryDir(pluginRoot);
  const inventoryReal = yield* Effect.tryPromise({
    try: () => resolvePurgePath(dir),
    catch: (cause) => ownershipFailure(providerId, cause),
  });
  if (!isPathWithin(rootReal, inventoryReal)) return yield* Effect.fail(ownershipFailure(providerId));
  const state = makePluginStateStore(makeStateStore({ privateFileAccess: access }), pluginRoot, access);
  return { pluginRoot, state } satisfies PurgeStateHandle;
});

const isContainedRealDirectory = async (
  pluginsDir: string,
  pluginId: string,
  rootReal: string,
): Promise<boolean> => {
  if (!isSafePluginStateId(pluginId)) return false;
  const segments = pluginId.split("/");
  const candidates = [pluginsDir];
  let current = pluginsDir;
  for (const segment of segments) {
    current = join(current, segment);
    candidates.push(current);
  }
  for (const candidate of candidates) {
    try {
      const stats = await lstat(candidate);
      if (stats.isSymbolicLink() || !stats.isDirectory()) return false;
    } catch (cause) {
      if (isErrnoCode(cause, "ENOENT") || isErrnoCode(cause, "ENOTDIR")) return false;
      throw cause;
    }
  }
  const realLegacyRoot = await realpath(current);
  return relative(rootReal, realLegacyRoot) !== "" && isPathWithin(rootReal, realLegacyRoot);
};

/**
 * Open the canonical plugin-state root plus any unmigrated pre-upgrade legacy
 * directory under `plugins/<pluginId>` read-only (ignoring symlinks and
 * anything escaping `dataRoot`) so `uninstall --purge` preflight never misses
 * legacy adoption receipts, applied plans, or claims.
 */
export const openPurgeStates = Effect.fn("ResourceOwnership.openPurgeStates")(function* (
  providerId: string,
  input: { readonly dataRoot: string; readonly pluginId: string },
) {
  const { dataRoot, pluginId } = input;
  // Reject traversal before joining can erase a directory link followed by "..".
  const segments = dataRoot.split(sep === "\\" ? /[\\/]/u : "/");
  if (!isAbsolute(dataRoot) || segments.includes(".."))
    return yield* Effect.fail(ownershipFailure(providerId));
  const paths = makeLandoPaths({
    userDataRoot: dataRoot,
    platform: sep === "\\" ? "win32" : "linux",
    sources: { user: false, env: false },
  });
  const rootReal = yield* Effect.tryPromise({
    try: () => resolvePurgePath(dataRoot),
    catch: (cause) => ownershipFailure(providerId, cause),
  });
  // Keep refusing aliases without treating native separator or drive casing differences as links.
  if (relative(dataRoot, rootReal) !== "") return yield* Effect.fail(ownershipFailure(providerId));
  const access = yield* PrivateFileAccessService;
  const states: PurgeStateHandle[] = [
    yield* openContainedPurgeState(
      providerId,
      rootReal,
      AbsolutePath.make(paths.pluginStateDir(pluginId)),
      access,
    ),
  ];
  const hasLegacy = yield* Effect.tryPromise({
    try: () => isContainedRealDirectory(paths.pluginsDir, pluginId, rootReal),
    catch: (cause) => ownershipFailure(providerId, cause),
  });
  if (hasLegacy) {
    const legacyRoot = join(paths.pluginsDir, pluginId);
    states.push(yield* openContainedPurgeState(providerId, rootReal, AbsolutePath.make(legacyRoot), access));
  }
  return states;
}, Effect.provide(PrivateFileAccessService.layer));

export const readDataRootAdoptionReceipts = Effect.fn("ResourceOwnership.readDataRootAdoptionReceipts")(
  function* (
    providerId: string,
    input: {
      readonly dataRoot: string;
      readonly pluginId: string;
      readonly identity?: EngineIdentity | undefined;
    },
  ) {
    const { dataRoot, identity } = input;
    const states = yield* openPurgeStates(providerId, input);
    const receipts: AdoptionReceipt[] = [];
    for (const { pluginRoot, state } of states) {
      const records = yield* listRecords(inventoryDir(pluginRoot)).pipe(
        mapFailures((cause) => ownershipFailure(providerId, cause)),
      );
      const store = makeResourceOwnershipStore(providerId, state);
      for (const record of records) {
        const inventory = yield* store.loadRecord(record);
        for (const group of inventory?.groups ?? []) {
          if (identity === undefined || group.engine?.fingerprint !== identity.fingerprint) continue;
          for (const batch of group.adoptions ?? []) {
            if (batch.dataRoot === dataRoot) receipts.push(...batch.receipts);
          }
        }
      }
    }
    return { dataRoot, receipts } satisfies DataRootOwnershipContext;
  },
);
