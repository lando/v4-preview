import { isAbsolute } from "node:path";
import { prepareConfirmedRecovery, recoveryInventory } from "@lando/data-mover/recovery-catalog";
import { isPathWithin } from "@lando/paths";
import type { AbsolutePath, AppRef } from "@lando/sdk/schema";
import { FileSystem, PathsService, StateStore } from "@lando/sdk/services";
import { Effect, Option } from "effect";
import { canonicalMissingAppRoot } from "./app-mutation-lock.ts";
import { readTeardownSeed } from "./landofile-events.ts";
import type { MissingAppRoot, UnreadableRootRecord } from "./missing-app-root-schema.ts";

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
    const recovery: MissingAppRoot["recovery"] = {
      checkpoints: manifests.map(({ id }) => id),
      pendingRemovals: retirements.map(({ id }) => id),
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
