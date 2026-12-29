import { resettableDatabaseMount } from "@lando/container-runtime/data-version-diagnostic";
import { SqlRecoveryUnavailableError, VolumeNotFoundError } from "@lando/sdk/errors";
import { type AppPlanBase, ServiceName, type VolumeRef, clonedServiceParent } from "@lando/sdk/schema";
import { Effect } from "effect";

import { type SqlFamily, familyFromServiceType } from "./families.ts";
import { type SqlPlan, type SqlPlanService, sqlPlanDataId } from "./views.ts";

export const volumeRefForMount = (plan: SqlPlan, store: string): VolumeRef => {
  const scope = plan.stores?.find((entry) => entry.name === store)?.scope;
  return {
    app: sqlPlanDataId(plan),
    store,
    ...(scope === undefined ? {} : { scope }),
  };
};

const destinations = {
  mysql: "/var/lib/mysql",
  mariadb: "/var/lib/mysql",
  postgres: "/var/lib/postgresql/data",
  mongodb: "/data/db",
  mssql: "/var/opt/mssql",
} as const satisfies Readonly<Record<SqlFamily, string>>;

export const databaseMount = (service: SqlPlanService) => {
  const family = service.family ?? service.connection?.family ?? familyFromServiceType(service.type);
  const destination = family === undefined ? undefined : destinations[family];
  const matches = service.storage.filter(
    (mount) => destination !== undefined && mount.target === destination,
  );
  const mount = matches[0];
  return matches.length === 1 && mount?.target !== undefined
    ? { store: mount.store, target: mount.target }
    : undefined;
};

export const requireDatabaseMount = (
  service: SqlPlanService,
  app: string,
): Effect.Effect<{ readonly store: string; readonly target: string }, VolumeNotFoundError> => {
  const mount = databaseMount(service);
  return mount !== undefined
    ? Effect.succeed(mount)
    : Effect.fail(
        new VolumeNotFoundError({
          message: `Service ${service.name} has no unambiguous database volume.`,
          store: service.name,
          app,
          remediation: "Provide exactly one persistent mount at the database family's data destination.",
        }),
      );
};

const dumpInstead = (service: string): string =>
  `With the database running (\`lando start\`), import a dump with \`lando db:import <dump> --service ${service}\` instead. To make one from the current data, run \`lando db:export <dump> --service ${service}\`.`;

/** A snapshot restore replaces the whole volume, so nothing else in the plan may keep files there. */
export const requireExclusiveRestoreVolume = (
  plan: SqlPlan,
  service: SqlPlanService,
  mount: { readonly store: string; readonly target: string },
): Effect.Effect<void, SqlRecoveryUnavailableError> => {
  const subpathMount = service.mounts.find(
    (entry) =>
      entry.type === "volume" &&
      entry.store === mount.store &&
      entry.target === mount.target &&
      entry.subpath !== undefined &&
      entry.subpath.length > 0,
  );
  if (subpathMount !== undefined && subpathMount.type === "volume" && subpathMount.subpath !== undefined) {
    return Effect.fail(
      new SqlRecoveryUnavailableError({
        message: `Lando can't restore ${service.name} from a snapshot: its database is only part of volume ${mount.store}.`,
        service: service.name,
        reason: `A snapshot restore replaces the whole volume, not just subpath ${subpathMount.subpath}.`,
        remediation: dumpInstead(service.name),
      }),
    );
  }
  const otherServices = new Set<string>();
  let selfExtraMount = false;
  for (const candidate of Object.values(plan.services)) {
    // A generated companion, such as a schedule sidecar, inherits its parent's mounts.
    if (clonedServiceParent(candidate) === service.name) continue;
    const mountsStore = (target: string | undefined) =>
      candidate.name === service.name ? target !== mount.target : true;
    const refs = [
      ...candidate.mounts
        .filter((entry) => entry.type === "volume" && entry.store === mount.store)
        .map((entry) => entry.target),
      ...candidate.storage.filter((entry) => entry.store === mount.store).map((entry) => entry.target),
    ];
    if (refs.some(mountsStore)) {
      if (candidate.name === service.name) selfExtraMount = true;
      else otherServices.add(candidate.name);
    }
  }
  if (otherServices.size > 0) {
    const names = [...otherServices].sort().join(", ");
    return Effect.fail(
      new SqlRecoveryUnavailableError({
        message: `Lando can't restore ${service.name} from a snapshot: ${names} also uses volume ${mount.store}.`,
        service: service.name,
        reason: `A snapshot restore replaces the whole volume, including the files of ${names}.`,
        remediation: dumpInstead(service.name),
      }),
    );
  }
  if (selfExtraMount) {
    return Effect.fail(
      new SqlRecoveryUnavailableError({
        message: `Lando can't restore ${service.name} from a snapshot: it mounts volume ${mount.store} at more than one path.`,
        service: service.name,
        reason: "A snapshot restore replaces the whole volume, including the files at the other path.",
        remediation: dumpInstead(service.name),
      }),
    );
  }
  return Effect.void;
};

export const failedSeedResetTarget = (input: {
  readonly applied: AppPlanBase;
  readonly appliedSql: SqlPlan;
  readonly desired: AppPlanBase;
  readonly service: string;
  readonly store: string;
}): Effect.Effect<string | undefined> => {
  const { applied, appliedSql, desired, service, store } = input;
  const name = ServiceName.make(service);
  const sql = appliedSql.services[service];
  const previous = applied.services[name];
  const next = desired.services[name];
  if (
    sql === undefined ||
    previous === undefined ||
    next === undefined ||
    desired.provider !== applied.provider ||
    next.connection?.family !== previous.connection?.family
  )
    return Effect.succeed(undefined);
  return requireDatabaseMount(sql, appliedSql.id).pipe(
    Effect.map((mount) =>
      mount.store === store &&
      resettableDatabaseMount(applied, previous, mount.target)?.store === store &&
      resettableDatabaseMount(desired, next, mount.target)?.store === store
        ? mount.target
        : undefined,
    ),
    Effect.catch(() => Effect.succeed(undefined)),
  );
};
