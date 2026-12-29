import { resolve } from "node:path";
import { sqliteSnapshotStore } from "@lando/data-mover/snapshot-paths";
import { sqliteFileMount } from "@lando/data-mover/sqlite-mount";
import { isPathWithin } from "@lando/paths";
import { AppCheckpointConflictError } from "@lando/sdk/errors";
import type { SnapshotParticipantTarget } from "@lando/sdk/plugins";
import {
  type AppPlanBase,
  type ServiceName,
  type VolumeMountPlan,
  canonicalSqlitePath,
  clonedServiceParent,
  landoServiceStoreName,
  planAppIdentity,
  planDataId,
} from "@lando/sdk/schema";
import { Context, Effect } from "effect";
import { loadSnapshotParticipant } from "../plugins/snapshot-participants.ts";
import { catalogDatabaseDataMount } from "./database-convergence/target.ts";

type StoreMount = Pick<VolumeMountPlan, "target" | "subpath"> & { readonly service: ServiceName };

export type CheckpointStore = {
  readonly service: ServiceName;
  readonly store: string;
  readonly holders: readonly ServiceName[];
  readonly agentState: boolean;
} & (
  | { readonly kind: "volume" | "sql"; readonly physical: string; readonly mounts: readonly StoreMount[] }
  | {
      readonly kind: "sqlite";
      readonly physical: string | undefined;
      readonly path: string;
      readonly onVolumeSubpath: boolean;
    }
);

export const checkpointHolders = (stores: readonly CheckpointStore[]) => [
  ...new Set(stores.flatMap(({ holders }) => holders)),
];

export const checkpointSqliteTargets = (
  plan: AppPlanBase,
  stores: readonly CheckpointStore[],
  volumes?: ReadonlySet<string>,
) => {
  const targets = new Map<string, SnapshotParticipantTarget>();
  for (const { kind, service, store, physical } of stores) {
    if (kind !== "sqlite") continue;
    if (volumes !== undefined && (physical === undefined || !volumes.has(physical))) continue;
    targets.set(store, { plan, service, store });
  }
  return [...targets.values()];
};

export const defaultCheckpointStores = (stores: readonly CheckpointStore[]) =>
  stores.filter(({ agentState }) => !agentState);

export const checkpointMemberStore = (
  stores: readonly CheckpointStore[],
  member: Pick<CheckpointStore, "service" | "store">,
) =>
  stores.find(
    (entry) =>
      entry.store === member.store &&
      (entry.service === member.service ||
        (entry.kind === "volume" && entry.holders.includes(member.service))),
  );

const CheckpointParticipant = Context.Reference<ReturnType<typeof loadSnapshotParticipant>>(
  "@lando/engine/CheckpointParticipant",
  { defaultValue: loadSnapshotParticipant },
);

// Inventory, writer locks and mutation must share one instance, even for a stateful loader.
export const withCheckpointParticipant = <A, E, R>(body: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Effect.cached(loadSnapshotParticipant()), (load) =>
    Effect.provideService(body, CheckpointParticipant, load),
  );

export const sqlParticipant = () => Effect.flatten(CheckpointParticipant);

// The SQL participant only admits bind-backed files on the checkout's direct app mount.
const sqliteBindHolders = (plan: AppPlanBase, service: ServiceName, path: string): readonly ServiceName[] => {
  const hostPath = resolve(planAppIdentity(plan).appRoot, path);
  return Object.values(plan.services)
    .filter(
      ({ name, mounts }) =>
        name === service ||
        mounts.some((other) => other.type === "bind" && isPathWithin(other.source, hostPath)),
    )
    .map(({ name }) => name)
    .sort();
};

export const checkpointStores = Effect.fn("AppCheckpoint.stores")(function* (plan: AppPlanBase) {
  const services = Object.values(plan.services);
  const databaseMounts = services.flatMap((service) => {
    const mount = catalogDatabaseDataMount(service);
    return mount === undefined ? [] : [{ service: service.name, store: mount.store }];
  });
  const sqlite = services.flatMap((planned) =>
    planned.sqlite === undefined || clonedServiceParent(planned) !== undefined
      ? []
      : [{ planned, path: canonicalSqlitePath(planned.sqlite.path) }],
  );
  const participants =
    databaseMounts.length > 0 || sqlite.length > 0
      ? yield* Effect.flatMap(sqlParticipant(), (participant) => participant.stores(plan))
      : [];
  const excluded = new Set(services.flatMap(({ home }) => (home?.state === "persisted" ? [home.store] : [])));
  const agentStores = new Set([
    "agent-state",
    ...services.map(({ name }) => landoServiceStoreName(planDataId(plan), name, "agent-state")),
  ]);
  const bindings = new Map<string, StoreMount[]>();
  for (const { name, kind, scope } of plan.stores)
    if (kind === "data" && scope !== "global" && !excluded.has(name)) bindings.set(name, []);
  for (const service of services)
    for (const mount of service.mounts)
      if (mount.type === "volume") bindings.get(mount.store)?.push({ ...mount, service: service.name });

  const stores: CheckpointStore[] = [];
  for (const [name, mounts] of bindings) {
    const holders = [...new Set(mounts.map(({ service }) => service))].sort();
    const binding = { physical: name, holders, mounts, agentState: agentStores.has(name) };
    const sql = participants.filter(({ kind, store }) => kind === "sql" && store === name);
    const catalog = databaseMounts.filter(({ store }) => store === name);
    const [db] = sql;
    if (sql.length > 1 || catalog.some(({ service }) => !sql.some((entry) => entry.service === service)))
      return yield* new AppCheckpointConflictError({
        reason: "unsupported-database-store",
        message: `Database store ${name} has no unambiguous snapshot participant.`,
        remediation: "Check the service's catalog database type and data mounts before retrying.",
      });
    if (db !== undefined) {
      stores.push({ ...binding, service: db.service, store: name, kind: "sql" });
      continue;
    }
    const owner = holders.find((service) => clonedServiceParent(plan.services[service] ?? {}) === undefined);
    if (owner !== undefined) stores.push({ ...binding, service: owner, store: name, kind: "volume" });
  }
  for (const { planned, path } of sqlite.sort((a, b) => a.planned.name.localeCompare(b.planned.name))) {
    const service = planned.name;
    const covering = sqliteFileMount(planned, { path });
    const physical = covering?.type === "volume" ? covering.store : undefined;
    const files = participants.filter((entry) => entry.kind === "sqlite" && entry.service === service);
    const [file] = files;
    if (files.length !== 1 || file?.store !== sqliteSnapshotStore(path) || file.backingStore !== physical)
      return yield* new AppCheckpointConflictError({
        reason: "snapshot-participant",
        message: `The snapshot participant did not identify the SQLite file and its backing store for ${service}.`,
        remediation: "Enable a participant that supports all declared SQLite files before retrying.",
      });
    const volume = stores.find((candidate) => candidate.physical === physical && candidate.kind !== "sqlite");
    if (physical !== undefined && volume === undefined) continue;
    stores.push({
      service,
      store: file.store,
      kind: "sqlite",
      physical,
      path,
      onVolumeSubpath: covering?.type === "volume" && covering.subpath !== undefined,
      holders: volume?.holders ?? sqliteBindHolders(plan, service, path),
      agentState: volume?.agentState ?? false,
    });
  }
  return stores satisfies readonly CheckpointStore[];
});
