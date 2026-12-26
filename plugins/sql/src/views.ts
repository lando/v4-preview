import {
  AbsolutePath,
  AppId,
  AppPlan,
  type AppPlanBase,
  DatabaseConnection,
  Environment,
  ServiceCreds,
  ServiceDataVersion,
  type ServicePlan,
  planAppIdentity,
  planDataId,
} from "@lando/sdk/schema";
import { Predicate, Schema } from "effect";
import type { SqlCreds } from "./creds.ts";
import type { SqlFamily } from "./families.ts";

export type SqlLandofileService = {
  readonly type?: string;
  readonly image?: string;
  /** The service's image comes from its own Dockerfile. */
  readonly buildsImage?: true;
  readonly creds?: Partial<SqlCreds>;
  readonly environment?: Readonly<Record<string, string>>;
  readonly sqlite?: { readonly path: string };
};

export type SqlLandofile = {
  readonly name?: string;
  readonly services?: Readonly<Record<string, SqlLandofileService | undefined>>;
};

export type SqlPlanMount =
  | {
      readonly type: "bind";
      readonly source: string;
      readonly target: string;
      readonly readOnly: boolean;
      readonly role?: "app";
      readonly realization?: "passthrough" | "accelerated";
      readonly mountKey?: string;
      readonly fileMode?: number;
    }
  | {
      readonly type: "volume";
      readonly store: string;
      readonly target: string;
      readonly readOnly: boolean;
      readonly subpath?: string;
    }
  | { readonly type: "tmpfs"; readonly target: string };

export type SqlPlanService = {
  readonly name: string;
  readonly type: string;
  readonly family?: SqlFamily;
  readonly image?: string;
  readonly environment: Environment;
  readonly connection?: DatabaseConnection;
  readonly dataVersion?: ServiceDataVersion;
  readonly sqlite?: { readonly path: string };
  readonly user?: string;
  readonly mounts: ReadonlyArray<SqlPlanMount>;
  readonly extensions: Readonly<Record<string, unknown>>;
  readonly nonSqlCreds?: NonNullable<ServicePlan["nonSqlCreds"]>;
  readonly storage: ReadonlyArray<{ readonly store: string; readonly target?: string }>;
  readonly provenance?: ServicePlan["provenance"];
};

export type SqlPlanStore = {
  readonly name: string;
  readonly scope: "app" | "service" | "global";
};

export type SqlPlan = {
  readonly id: string;
  readonly name: string;
  readonly root: string;
  readonly identity?: {
    readonly appRoot: string;
    readonly ownerKey: string;
    readonly repoGroupKey?: string;
    readonly dataName?: string;
  };
  readonly stores?: ReadonlyArray<SqlPlanStore>;
  readonly committedLiteralDigests?: NonNullable<AppPlan["committedLiteralDigests"]>;
  readonly extensions?: AppPlan["extensions"];
  readonly events?: NonNullable<AppPlan["events"]>;
  readonly services: Readonly<Record<string, SqlPlanService>>;
};

export const sqlPlanIdentity = (plan: SqlPlan) =>
  planAppIdentity({
    root: AbsolutePath.make(plan.root),
    ...(plan.identity === undefined
      ? {}
      : { identity: { ...plan.identity, appRoot: AbsolutePath.make(plan.identity.appRoot) } }),
  });

export const sqlPlanDataId = (plan: SqlPlan) =>
  planDataId({
    id: AppId.make(plan.id),
    root: AbsolutePath.make(plan.root),
    identity: sqlPlanIdentity(plan),
  });

const objectOrArray = Predicate.or(Predicate.isObject, (value: unknown): value is Record<string, unknown> =>
  Array.isArray(value),
);

const asString = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

const authoredCreds = (value: Record<string, unknown>): Partial<SqlCreds> | undefined => {
  const user = asString(value.user);
  const password = asString(value.password);
  const database = asString(value.database);
  const rootPassword = asString(value.rootPassword);
  const creds: Partial<SqlCreds> = {
    ...(user === undefined ? {} : { user }),
    ...(password === undefined ? {} : { password }),
    ...(database === undefined ? {} : { database }),
    ...(rootPassword === undefined ? {} : { rootPassword }),
  };
  return Object.keys(creds).length === 0 ? undefined : creds;
};

export const toSqlLandofile = (value: unknown): SqlLandofile => {
  if (!objectOrArray(value)) return {};
  const services = objectOrArray(value.services) ? value.services : {};
  const name = asString(value.name);
  const mapped: Record<string, SqlLandofileService> = {};
  for (const [serviceName, service] of Object.entries(services)) {
    if (!objectOrArray(service)) continue;
    const type = asString(service.type);
    const image = asString(service.image);
    const creds = objectOrArray(service.creds) ? authoredCreds(service.creds) : undefined;
    const environment = objectOrArray(service.environment)
      ? Object.fromEntries(
          Object.entries(service.environment).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        )
      : undefined;
    const sqlitePath = objectOrArray(service.sqlite) ? asString(service.sqlite.path) : undefined;
    mapped[serviceName] = {
      ...(type === undefined ? {} : { type }),
      ...(image === undefined ? {} : { image }),
      ...(objectOrArray(service.build) && "context" in service.build ? { buildsImage: true as const } : {}),
      ...(creds === undefined ? {} : { creds }),
      ...(environment === undefined ? {} : { environment }),
      ...(sqlitePath === undefined ? {} : { sqlite: { path: sqlitePath } }),
    };
  }
  return {
    ...(name === undefined ? {} : { name }),
    services: mapped,
  };
};

export const toSqlPlan = (value: unknown): SqlPlan => {
  const record = objectOrArray(value) ? value : {};
  const identityRecord = objectOrArray(record.identity) ? record.identity : undefined;
  const identityAppRoot = identityRecord === undefined ? undefined : asString(identityRecord.appRoot);
  const identityOwnerKey = identityRecord === undefined ? undefined : asString(identityRecord.ownerKey);
  const identityRepoGroupKey =
    identityRecord === undefined ? undefined : asString(identityRecord.repoGroupKey);
  const identityDataName = identityRecord === undefined ? undefined : asString(identityRecord.dataName);
  const identity =
    identityAppRoot === undefined || identityOwnerKey === undefined
      ? undefined
      : {
          appRoot: identityAppRoot,
          ownerKey: identityOwnerKey,
          ...(identityRepoGroupKey === undefined ? {} : { repoGroupKey: identityRepoGroupKey }),
          ...(identityDataName === undefined ? {} : { dataName: identityDataName }),
        };
  const services = objectOrArray(record.services) ? record.services : {};
  const mapped: Record<string, SqlPlanService> = {};
  for (const [name, service] of Object.entries(services)) {
    if (!objectOrArray(service)) continue;
    const environment = Schema.decodeUnknownSync(Environment)(
      Object.fromEntries(Object.entries(objectOrArray(service.environment) ? service.environment : {})),
    );
    // Volume entries live on ServicePlan.mounts; keep a narrow storage projection for SQL.
    const plannedMounts = Array.isArray(service.mounts) ? service.mounts : [];
    const storage = plannedMounts.flatMap((entry) => {
      if (!objectOrArray(entry) || entry.type !== "volume" || typeof entry.store !== "string") return [];
      const target = asString(entry.target);
      return [{ store: entry.store, ...(target === undefined ? {} : { target }) }];
    });
    const sqlitePath = objectOrArray(service.sqlite) ? asString(service.sqlite.path) : undefined;
    const mounts: SqlPlanMount[] = plannedMounts.flatMap((entry): SqlPlanMount[] => {
      if (!objectOrArray(entry) || typeof entry.type !== "string" || typeof entry.target !== "string")
        return [];
      if (entry.type === "bind" && typeof entry.source === "string") {
        return [
          {
            type: "bind",
            source: entry.source,
            target: entry.target,
            readOnly: entry.readOnly === true,
            ...(entry.role === "app" ? { role: "app" as const } : {}),
            ...(entry.realization === "passthrough" || entry.realization === "accelerated"
              ? { realization: entry.realization }
              : {}),
            ...(typeof entry.mountKey === "string" ? { mountKey: entry.mountKey } : {}),
            ...(typeof entry.fileMode === "number" ? { fileMode: entry.fileMode } : {}),
          },
        ];
      }
      if (entry.type === "volume" && typeof entry.store === "string") {
        return [
          {
            type: "volume",
            store: entry.store,
            target: entry.target,
            readOnly: entry.readOnly === true,
            ...(typeof entry.subpath === "string" ? { subpath: entry.subpath } : {}),
          },
        ];
      }
      if (entry.type === "tmpfs") return [{ type: "tmpfs", target: entry.target }];
      return [];
    });
    const extensions = objectOrArray(service.extensions) ? service.extensions : {};
    const artifact = objectOrArray(service.artifact) ? service.artifact : undefined;
    const image = artifact?.kind === "ref" ? asString(artifact.ref) : undefined;
    mapped[name] = {
      name: asString(service.name) ?? name,
      type: asString(service.type) ?? name,
      ...(image === undefined ? {} : { image }),
      environment,
      ...(service.connection === undefined
        ? {}
        : { connection: Schema.decodeUnknownSync(DatabaseConnection)(service.connection) }),
      ...(service.dataVersion === undefined
        ? {}
        : { dataVersion: Schema.decodeUnknownSync(ServiceDataVersion)(service.dataVersion) }),
      ...(sqlitePath === undefined ? {} : { sqlite: { path: sqlitePath } }),
      ...(typeof service.user === "string" ? { user: service.user } : {}),
      mounts,
      extensions,
      ...(service.nonSqlCreds === undefined
        ? {}
        : { nonSqlCreds: Schema.decodeUnknownSync(ServiceCreds)(service.nonSqlCreds) }),
      storage,
      ...(objectOrArray(service.provenance) ? { provenance: service.provenance } : {}),
    };
  }
  const committedLiteralDigests =
    record.committedLiteralDigests === undefined
      ? undefined
      : Schema.decodeUnknownSync(AppPlan.fields.committedLiteralDigests)(record.committedLiteralDigests);
  const rawStores = Array.isArray(record.stores) ? record.stores : [];
  const stores: SqlPlanStore[] = rawStores.flatMap((entry): SqlPlanStore[] => {
    if (!objectOrArray(entry) || typeof entry.name !== "string") return [];
    if (entry.scope !== "app" && entry.scope !== "service" && entry.scope !== "global") return [];
    return [{ name: entry.name, scope: entry.scope }];
  });
  const appPlan = Schema.is(AppPlan)(value) ? value : undefined;
  return {
    id: asString(record.id) ?? "app",
    name: asString(record.name) ?? "app",
    root: asString(record.root) ?? "/",
    ...(identity === undefined ? {} : { identity }),
    ...(stores.length === 0 ? {} : { stores }),
    ...(committedLiteralDigests === undefined ? {} : { committedLiteralDigests }),
    ...(objectOrArray(record.extensions) ? { extensions: record.extensions } : {}),
    ...(appPlan?.events === undefined ? {} : { events: appPlan.events }),
    services: mapped,
  };
};

/**
 * Address-only projection of a desired plan when no applied plan exists.
 * Exposes service name, family, data id, and store, never applied credentials or series.
 */
export const toSqlAddressPlan = (desired: AppPlanBase): SqlPlan => {
  const full = toSqlPlan(desired);
  const services: Record<string, SqlPlanService> = {};
  for (const [name, service] of Object.entries(full.services)) {
    const family = service.connection?.family;
    services[name] = {
      name: service.name,
      type: service.type,
      ...(family === undefined ? {} : { family }),
      environment: {},
      ...(service.sqlite === undefined ? {} : { sqlite: service.sqlite }),
      mounts: service.mounts,
      extensions: service.extensions,
      storage: service.storage,
      ...(service.provenance === undefined ? {} : { provenance: service.provenance }),
    };
  }
  return {
    id: full.id,
    name: full.name,
    root: full.root,
    ...(full.identity === undefined ? {} : { identity: full.identity }),
    ...(full.stores === undefined ? {} : { stores: full.stores }),
    services,
  };
};
