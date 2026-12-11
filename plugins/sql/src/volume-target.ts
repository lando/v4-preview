import { resettableDatabaseMount } from "@lando/container-runtime/data-version-diagnostic";
import { VolumeNotFoundError } from "@lando/sdk/errors";
import { type AppPlanBase, ServiceName } from "@lando/sdk/schema";
import { Effect } from "effect";

import { type SqlFamily, familyFromServiceType } from "./families.ts";
import type { SqlPlan, SqlPlanService } from "./views.ts";

const destinations = {
  mysql: "/var/lib/mysql",
  mariadb: "/var/lib/mysql",
  postgres: "/var/lib/postgresql/data",
  mongodb: "/data/db",
  mssql: "/var/opt/mssql",
} as const satisfies Readonly<Record<SqlFamily, string>>;

export const requireDatabaseMount = (
  service: SqlPlanService,
  app: string,
): Effect.Effect<{ readonly store: string; readonly target: string }, VolumeNotFoundError> => {
  const family = familyFromServiceType(service.type);
  const destination = family === undefined ? undefined : destinations[family];
  const matches = service.storage.filter(
    (mount) => destination !== undefined && mount.target === destination,
  );
  const mount = matches[0];
  return matches.length === 1 && mount?.target !== undefined
    ? Effect.succeed({ store: mount.store, target: mount.target })
    : Effect.fail(
        new VolumeNotFoundError({
          message: `Service ${service.name} has no unambiguous database volume.`,
          store: service.name,
          app,
          remediation: "Provide exactly one persistent mount at the database family's data destination.",
        }),
      );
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
