import { resolve } from "node:path";
import { sqliteFileMount } from "@lando/data-mover/sqlite-mount";
import { isPathWithin } from "@lando/paths";
import { AppCheckpointConflictError } from "@lando/sdk/errors";
import type { SnapshotParticipant, SnapshotParticipantTarget } from "@lando/sdk/plugins";
import {
  type AppPlanBase,
  type ServiceName,
  canonicalSqlitePath,
  clonedServiceParent,
  landoServiceStoreName,
  planAppIdentity,
  planDataId,
} from "@lando/sdk/schema";
import { Effect } from "effect";
import { bundledPluginModules } from "../composition.ts";
import { catalogDatabaseDataMount } from "./database-convergence/target.ts";

export type CheckpointStore = {
  readonly service: ServiceName;
  readonly store: string;
  readonly holders: readonly ServiceName[];
  readonly agentState: boolean;
} & (
  | { readonly kind: "volume" | "sql"; readonly physical: string }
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

const participantUnavailable = (cause?: unknown) =>
  new AppCheckpointConflictError({
    reason: "snapshot-participant",
    message: "The SQL snapshot participant is unavailable.",
    remediation: "Enable the bundled SQL plugin before capturing or restoring database stores.",
    ...(cause === undefined ? {} : { cause }),
  });

export const sqlParticipant: () => Effect.Effect<SnapshotParticipant, AppCheckpointConflictError> = Effect.fn(
  "AppCheckpoint.sqlParticipant",
)(function* () {
  const load = bundledPluginModules().find(
    ({ snapshotParticipant }) => snapshotParticipant !== undefined,
  )?.snapshotParticipant;
  if (load === undefined) return yield* participantUnavailable();
  return yield* Effect.tryPromise({ try: load, catch: participantUnavailable });
});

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
  const participants =
    databaseMounts.length > 0 || services.some(({ sqlite }) => sqlite !== undefined)
      ? yield* Effect.flatMap(sqlParticipant(), (participant) => participant.stores(plan))
      : [];
  const excluded = new Set(services.flatMap(({ home }) => (home?.state === "persisted" ? [home.store] : [])));
  const agentStores = new Set([
    "agent-state",
    ...services.map(({ name }) => landoServiceStoreName(planDataId(plan), name, "agent-state")),
  ]);
  const bindings = new Map<string, Set<ServiceName>>();
  for (const { name, kind, scope } of plan.stores)
    if (kind === "data" && scope !== "global" && !excluded.has(name)) bindings.set(name, new Set());
  for (const service of services)
    for (const mount of service.mounts)
      if (mount.type === "volume") bindings.get(mount.store)?.add(service.name);

  const stores: CheckpointStore[] = [];
  for (const [name, mountedBy] of bindings) {
    const holders = [...mountedBy].sort();
    const binding = { physical: name, holders, agentState: agentStores.has(name) };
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
  for (const entry of participants) {
    if (entry.kind !== "sqlite") continue;
    const { backingStore: physical, service, store } = entry;
    const planned = plan.services[service];
    const volume = stores.find((candidate) => candidate.physical === physical && candidate.kind !== "sqlite");
    if (planned?.sqlite === undefined || (physical !== undefined && volume === undefined)) continue;
    const path = canonicalSqlitePath(planned.sqlite.path);
    const covering = physical === undefined ? undefined : sqliteFileMount(planned, { path });
    stores.push({
      service,
      store,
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
