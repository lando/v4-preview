import { isPodmanStorageIdentity, readCurrentEngine } from "@lando/sdk/engine-placement";
import { AppCheckpointConflictError } from "@lando/sdk/errors";
import { type AppCheckpointInfo, type AppliedAppPlan, planAppIdentity, planDataId } from "@lando/sdk/schema";
import { Effect } from "effect";
import type { CheckpointTarget } from "./checkpoint-context.ts";
import { type CheckpointStore, checkpointMemberStore, defaultCheckpointStores } from "./checkpoint-stores.ts";

type Selection = {
  readonly services?: readonly string[];
  readonly stores?: readonly string[];
};

export type CreateAppCheckpointOptions = Selection & {
  readonly label?: string;
  readonly note?: string;
  readonly allowAgentState?: boolean;
};

const noSelection = (message: string) =>
  new AppCheckpointConflictError({
    reason: "store-selection",
    message,
    remediation: "Select eligible stateful stores and use their exact service or store names.",
  });

// A covering bind makes a service a possible writer, not an owner of every SQLite file under it.
const selectableBy = (store: CheckpointStore, service: string) =>
  store.service === service ||
  (store.physical !== undefined && store.holders.some((holder) => holder === service));

const assertSafeSelection = Effect.fnUntraced(function* (
  selected: readonly CheckpointStore[],
  candidates: readonly CheckpointStore[],
  operation: "capture" | "restore",
) {
  // A SQLite writer lock stays on the old inode when a volume restore replaces the file.
  // Check the entire applied inventory, even if only the volume was requested or saved.
  const files = candidates.filter((candidate) => candidate.kind === "sqlite");
  const seen = new Set<string>();
  for (const entry of selected) {
    if (entry.kind === "sqlite") {
      if (seen.has(entry.store))
        return yield* noSelection(`SQLite store ${entry.store} is declared by multiple selected services.`);
      seen.add(entry.store);
      continue;
    }
    const sqlite = files.find((file) => file.physical === entry.physical);
    if (sqlite === undefined) continue;
    const others = candidates.filter((other) => other !== sqlite && other.store === sqlite.store);
    const service = others.length > 0 ? ` --service ${sqlite.service}` : "";
    const fileAdvice = sqlite.onVolumeSubpath
      ? `The SQLite helper cannot borrow a volume subpath. Put ${sqlite.path} on a mount without a subpath.`
      : others.some((other) => selectableBy(other, sqlite.service))
        ? `Resolve the conflicting declarations for ${sqlite.path} on ${sqlite.service} before saving it separately.`
        : `To save only ${sqlite.path}, run \`lando checkpoint:create --store ${sqlite.store}${service}\`. This excludes other files on the volume.`;
    const restoreAdvice =
      operation === "restore"
        ? " If the checkpoint includes unrelated services, restore only those with `--service`."
        : "";
    return yield* new AppCheckpointConflictError({
      reason: "overlapping-stores",
      message: `Cannot ${operation} the whole volume ${entry.store}: replacing the SQLite database ${sqlite.path} (store ${sqlite.store}) would bypass its writer lock.`,
      remediation: `${fileAdvice} Keep unrelated data on a separate volume from ${entry.store}.${restoreAdvice}`,
    });
  }
});

export const selectCheckpointStores = Effect.fnUntraced(function* (
  candidates: readonly CheckpointStore[],
  input: CreateAppCheckpointOptions,
) {
  const services = input.services ?? [];
  const stores = input.stores ?? [];
  const requested = candidates.filter(
    (entry) =>
      (services.length === 0 || services.some((service) => selectableBy(entry, service))) &&
      (stores.length === 0 || stores.includes(entry.store)),
  );
  const selected =
    input.allowAgentState === true && (services.length > 0 || stores.length > 0)
      ? requested
      : defaultCheckpointStores(requested);
  const unmatchedService = services.find(
    (service) => !selected.some((entry) => selectableBy(entry, service)),
  );
  const unmatchedStore = stores.find((store) => !selected.some((entry) => entry.store === store));
  if (unmatchedService !== undefined)
    return yield* noSelection(`Service ${unmatchedService} has no eligible store in the selection.`);
  if (unmatchedStore !== undefined)
    return yield* noSelection(`Store ${unmatchedStore} is not eligible in the selection.`);
  if (selected.length === 0) return yield* noSelection("This app has no eligible stores to checkpoint.");
  yield* assertSafeSelection(selected, candidates, "capture");
  return selected;
});

type Member = AppCheckpointInfo["members"][number];

export const selectCheckpointRestore = Effect.fnUntraced(function* (
  checkpoint: AppCheckpointInfo,
  candidates: readonly CheckpointStore[],
  services: readonly string[],
) {
  const selected: { readonly member: Member; readonly store: CheckpointStore }[] = [];
  for (const member of checkpoint.members) {
    const store = checkpointMemberStore(candidates, member);
    if (
      services.length > 0 &&
      !services.includes(member.service) &&
      (store === undefined || !services.some((service) => selectableBy(store, service)))
    )
      continue;
    if (store === undefined)
      return yield* noSelection(`Checkpoint store ${member.store} no longer belongs to ${member.service}.`);
    if (selected.some((entry) => entry.store === store))
      return yield* noSelection(`Checkpoint store ${member.store} appears more than once.`);
    selected.push({ member, store });
  }
  const unmatched = services.find((service) => !selected.some(({ store }) => selectableBy(store, service)));
  if (unmatched !== undefined) return yield* noSelection(`Checkpoint has no store for service ${unmatched}.`);
  if (selected.length === 0) return yield* noSelection("No checkpoint members were selected for restore.");
  yield* assertSafeSelection(
    selected.map(({ store }) => store),
    candidates,
    "restore",
  );
  return selected;
});

// Compare raw targets, never their redacted display names. The same SQLite path and volume
// can name a different file if the app mount or the covering volume moves.
export const checkpointRestoreIdentity = (plan: AppliedAppPlan, stores: readonly CheckpointStore[]) => {
  const { appRoot, dataRoot } = planAppIdentity(plan);
  return JSON.stringify({
    app: plan.id,
    appRoot,
    dataRoot,
    data: planDataId(plan),
    provider: plan.provider,
    engine: plan.engineIdentity?.fingerprint,
    stores: stores.map((store) => ({
      ...store,
      scope: plan.stores.find(({ name }) => name === store.physical)?.scope,
      mounts: store.holders.map((holder) =>
        plan.services[holder]?.mounts.flatMap((mount) => {
          if (mount.type === "volume" && mount.store === store.physical)
            return [[mount.type, mount.target, mount.subpath]];
          if (
            store.kind === "sqlite" &&
            holder === store.service &&
            mount.type === "bind" &&
            mount.role === "app"
          )
            return [[mount.type, mount.target, mount.source]];
          return [];
        }),
      ),
    })),
  });
};

export const requireApprovedRestore = Effect.fnUntraced(function* (
  approved: string,
  checkpointId: string,
  { plan, provider }: CheckpointTarget,
  stores: readonly CheckpointStore[],
) {
  if (provider.id !== plan.provider || approved !== checkpointRestoreIdentity(plan, stores))
    return yield* new AppCheckpointConflictError({
      checkpointId,
      reason: "selection-changed",
      message: "The restore target changed while you were confirming it. Nothing was restored.",
      remediation: "Run the restore again to review the current stores and services.",
    });
  // A replacement at the same address can reconcile, but cannot inherit approval for the recorded engine.
  const recorded = plan.engineIdentity;
  const current = yield* readCurrentEngine(provider);
  const requiresMarker = provider.readEngineIdentity !== undefined || isPodmanStorageIdentity(recorded);
  if (
    (requiresMarker && (recorded === undefined || !isPodmanStorageIdentity(recorded))) ||
    (recorded !== undefined &&
      (requiresMarker || current !== undefined) &&
      recorded.fingerprint !== current?.fingerprint)
  )
    return yield* new AppCheckpointConflictError({
      checkpointId,
      reason: "engine-mismatch",
      message:
        "The connected engine's fingerprint differs from the one recorded for this app. Nothing was restored.",
      remediation:
        "Reconnect to the original engine. If you intended to replace it, verify the new engine and run `lando start` in this app. Then review the restore again.",
    });
});
