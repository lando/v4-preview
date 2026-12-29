import { isAbsolute } from "node:path";
import { prepareConfirmedRecovery, recoveryInventory } from "@lando/data-mover/recovery-catalog";
import { isPathWithin } from "@lando/paths";
import { type AbsolutePath, type AppRef, ProviderId } from "@lando/sdk/schema";
import { FileSystem, PathsService, RuntimeProviderRegistry, StateStore } from "@lando/sdk/services";
import { Effect, Option } from "effect";
import { runtimeOnline } from "../providers/runtime-observation.ts";
import { canonicalMissingAppRoot } from "./app-mutation-lock.ts";
import { readTeardownSeed } from "./landofile-events.ts";
import type { MissingAppRoot, MissingRootScan, UnreadableRootRecord } from "./missing-app-root-schema.ts";

const canonicalOwner = (root: AbsolutePath) =>
  canonicalMissingAppRoot(root).pipe(
    Effect.map((canonical) => isAbsolute(root) && canonical === root),
    Effect.catch(() => Effect.succeed(false)),
  );

export const readRootRecovery = Effect.fnUntraced(function* (only?: AbsolutePath) {
  const paths = yield* PathsService;
  const store = yield* Effect.serviceOption(StateStore);
  if (Option.isNone(store)) return { records: [], unreadable: [] };
  const inventory = yield* recoveryInventory({ paths, stateStore: store.value }, only);
  const unreadable: UnreadableRootRecord[] = inventory.unreadable.map(({ path, error }) => ({
    kind: "recovery",
    path,
    message:
      error.operation === "unattributed-archives"
        ? "Snapshot archives have no record naming the app folder. Lando kept them."
        : error.message,
    remediation:
      error.operation === "unattributed-archives"
        ? "Recover the original snapshot records before trying to clean up these backups."
        : error.remediation,
  }));
  const records = [];
  for (const { root, directory, approval, manifests, retirements, snapshots, apps } of inventory.records) {
    if (root === paths.globalAppRoot || isPathWithin(paths.scratchDir, root)) continue;
    const checkpoints = [...manifests, ...retirements];
    if (
      [...apps].some((app) => app === "global") ||
      snapshots.some((info) => info.store.scope === "global") ||
      checkpoints.some((entry) => entry.members.some(({ handle }) => handle.store.scope === "global")) ||
      !(yield* canonicalOwner(root))
    ) {
      unreadable.push({
        kind: "recovery",
        path: directory,
        message: "The recovery records do not identify a canonical user app in this installation.",
        remediation: "Check the original app path and Lando data root. Unverified backups are kept.",
      });
      continue;
    }
    const pendingRemovals = new Set(retirements.map(({ id }) => id));
    const recovery: MissingAppRoot["recovery"] = {
      checkpoints: manifests.map(({ id }) => id).filter((id) => !pendingRemovals.has(id)),
      pendingRemovals: [...pendingRemovals],
      snapshots: snapshots.map(({ id, store, native, sizeBytes }) => ({
        id,
        store: store.store,
        sizeBytes,
        ...(native === undefined ? {} : { provider: native.provider }),
      })),
      approval,
      approveCommand: `lando apps:gc --prune --approve ${approval}`,
    };
    records.push({ root, apps, recovery });
  }
  return { records, unreadable };
});

/** Reuse the general teardown scan. Backup-only cleanup observes just the recording engines, never starts them. */
export const recoveryRuntimeBlocker = Effect.fnUntraced(function* (
  recovery: MissingAppRoot["recovery"],
  scans?: readonly MissingRootScan[],
) {
  if (!recovery) return;
  const registry = yield* RuntimeProviderRegistry;
  for (const id of new Set(recovery.snapshots.map(({ provider }) => provider))) {
    if (id === undefined) continue;
    const scan = scans?.find((scan) => scan.providerId === id);
    const ready =
      scans === undefined
        ? yield* runtimeOnline(yield* registry.select(ProviderId.make(id)))
        : scan?.complete;
    if (ready) continue;
    const action =
      scan?.remediation ??
      (id === "lando"
        ? "Start or reconnect the recording engine (`lando setup` if `lando` is your selected provider)."
        : "Start or reconnect the recording engine.");
    return {
      outcome: "retained" as const,
      reason: `Lando could not verify the snapshots on ${id}. Backup cleanup does not start runtimes. ${action} Run \`lando apps:gc\` to review the backups again.`,
    };
  }
});

export const prepareRootRecovery = Effect.fnUntraced(function* (root: AbsolutePath, approval: string) {
  // Scoped recovery never requests an owner purge, and can bypass app teardown entirely.
  yield* readTeardownSeed(root);
  const fs = yield* FileSystem;
  const stillMissing = Effect.gen(function* () {
    return (yield* canonicalOwner(root)) && !(yield* fs.exists(root));
  }).pipe(Effect.catch(() => Effect.succeed(false)));
  const { apps, remove } = yield* prepareConfirmedRecovery(root, approval, stillMissing);
  return { refs: [...apps].map((id): AppRef => ({ kind: "user", id, root })), remove };
});

export type RootRecovery = Effect.Success<ReturnType<typeof prepareRootRecovery>>;
