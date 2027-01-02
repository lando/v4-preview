import { isAbsolute, resolve, win32 } from "node:path";
import { isPlainRecord } from "@lando/sdk/landofile";
import {
  AppId,
  AppliedAppPlan,
  type MountPlan,
  PortablePath,
  duplicateMountTarget,
  orderMounts,
} from "@lando/sdk/schema";
import { Option, Predicate, Schema } from "effect";
import { migrateAppliedInit } from "./applied-init-migrate.ts";
import { migrateAppliedNames } from "./applied-names-migrate.ts";
import { visitAppliedNetworkVocabulary } from "./applied-network-vocabulary.ts";
import { projectHistoricalAppliedPlan } from "./applied-primary-migrate.ts";
import { PROJECT_USER_MAPPING_EXTENSION_KEY } from "./project-user-realization.ts";

/**
 * Durable applied-plan frame version: v9 added keepAlive intent; v10 RouteText descriptors; v12
 * planned listen ports; v13 route fact members on RouteText parts; v14 optional data-version contracts.
 * v15 adds publicPort and scheme members on RouteText parts; v16 adds optional service dotenv.
 * v17 replaces per-service primary flags with one optional plan-level service name.
 * v18 adds inline mounts: read-only files whose content the plan carries.
 * v19 adds optional parked services.
 * v20 adds an optional bind syncOwner (a generated job's bind realized by another service's sync volume)
 * and the generated-job file-sync policy reason.
 * v21 adds optional fresh-volume root initialization intent on volume mounts.
 * v22 adds the required resolved main-process identity `ServicePlan.processUser`.
 * v23 adds optional `ServicePlan.documentRoot`.
 * v24 adds the `innodb-dictionary-header` union member on `ServiceDataVersionRecord`.
 * v25 adds optional `ServicePlan.keyValueEndpoint`.
 * v26 adds optional `ServicePlan.secretFiles` and `ServicePlan.buildSecrets`: where each secret goes and
 * what it is read from.
 * v27 adds the scratch-app file-sync policy reason.
 * v28 adds optional `imageVersion` and `imageId` on `ServiceDataVersion.series`, the image a service was
 * applied with, and lets `series.upgrade` be a migration. Older records leave the image unknown.
 * v29 fences storage-backed Podman identities from older readers that could fall back to the endpoint.
 * Older plans retain their original engine identity (or its absence).
 * v30 adds optional plan-level `pages`; older records name none.
 */
export const APPLIED_STATE_VERSION = 30;

const APP_MOUNT_KEY = "app-mount";

const optionalStringArray = (value: unknown): readonly string[] | undefined | null => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) return null;
  return value;
};

/** v1 kept service `tmpfs:` as a Compose runtime knob: strings `target[:options]` or long objects. */
const legacyComposeTmpfs = (entry: unknown): MountPlan | null => {
  let target: unknown;
  let tokens: string[];
  if (typeof entry === "string") {
    const separator = entry.indexOf(":");
    target = separator === -1 ? entry : entry.slice(0, separator);
    tokens =
      separator === -1
        ? []
        : entry
            .slice(separator + 1)
            .split(",")
            .filter((token) => token.length > 0);
  } else if (Predicate.isObject(entry)) {
    const { size, mode, read_only: readOnly } = entry;
    if (size !== undefined && typeof size !== "string" && typeof size !== "number") return null;
    if (mode !== undefined && (typeof mode !== "number" || !Number.isSafeInteger(mode))) return null;
    if (readOnly !== undefined && typeof readOnly !== "boolean") return null;
    target = entry.target;
    tokens = [
      ...(readOnly === true ? ["ro"] : []),
      ...(size === undefined ? [] : [`size=${size}`]),
      ...(mode === undefined ? [] : [`mode=${mode.toString(8)}`]),
    ];
  } else {
    return null;
  }
  if (typeof target !== "string" || (tokens.includes("ro") && tokens.includes("rw"))) return null;
  const options = tokens.filter((token) => token !== "ro" && token !== "rw").join(",");
  return {
    type: "tmpfs",
    target: PortablePath.make(target),
    readOnly: tokens.includes("ro"),
    ...(options.length === 0 ? {} : { options }),
  };
};

/**
 * Convert one v1 service (`appMount` + `mounts` + `storage`) into the v2 one-list
 * shape. Returns null when any entry cannot be represented without guessing.
 */
interface V1Project {
  readonly root: string;
  readonly configs: Readonly<Record<string, unknown>>;
}

/** v1 rendered Compose config grants from extensions; v2 carries them as read-only binds. */
const legacyConfigGrant = (grant: unknown, project: V1Project): MountPlan | null => {
  if (!Predicate.isObject(grant) || typeof grant.source !== "string" || grant.source.length === 0)
    return null;
  const definition = project.configs[grant.source];
  const file = Predicate.isObject(definition) ? definition.file : undefined;
  if (typeof file !== "string" || file.length === 0) return null;
  const target = grant.target === undefined ? `/${grant.source}` : grant.target;
  if (typeof target !== "string" || target.length === 0) return null;
  const mode = grant.mode;
  const fileMode = typeof mode === "string" && /^[0-7]+$/u.test(mode) ? Number.parseInt(mode, 8) : mode;
  if (fileMode !== undefined && (typeof fileMode !== "number" || !Number.isInteger(fileMode))) return null;
  const windowsRoot = /^[A-Za-z]:[\\/]/u.test(project.root) || project.root.startsWith("\\\\");
  const source =
    isAbsolute(file) || win32.isAbsolute(file)
      ? file
      : windowsRoot
        ? win32.resolve(project.root, file)
        : resolve(project.root, file);
  return {
    type: "bind",
    source,
    target: PortablePath.make(target),
    readOnly: true,
    createHostPath: false,
    realization: "passthrough",
    ...(fileMode === undefined ? {} : { fileMode }),
  };
};

const migrateV1Service = (service: unknown, project: V1Project): Record<string, unknown> | null => {
  if (!Predicate.isObject(service)) return null;
  const { appMount, mounts: legacyMounts, storage, ...rest } = service;
  const converted: MountPlan[] = [];

  if (appMount !== undefined) {
    if (!Predicate.isObject(appMount)) return null;
    const { source, target, readOnly, realization, excludes, includes } = appMount;
    if (typeof source !== "string" || typeof target !== "string" || typeof readOnly !== "boolean") {
      return null;
    }
    if (realization !== "passthrough" && realization !== "accelerated") return null;
    const excludeList = optionalStringArray(excludes);
    const includeList = optionalStringArray(includes);
    if (excludeList === null || includeList === null) return null;
    converted.push({
      type: "bind",
      source,
      target: PortablePath.make(target),
      readOnly,
      realization,
      role: "app",
      ...(excludeList === undefined ? {} : { excludes: [...excludeList] }),
      ...(includeList === undefined ? {} : { includes: [...includeList] }),
      ...(realization === "accelerated" ? { mountKey: APP_MOUNT_KEY } : {}),
    });
  }

  if (legacyMounts !== undefined) {
    if (!Array.isArray(legacyMounts)) return null;
    for (const mount of legacyMounts) {
      if (!Predicate.isObject(mount)) return null;
      const { type, target, readOnly } = mount;
      if (typeof target !== "string" || typeof readOnly !== "boolean") return null;
      const portableTarget = PortablePath.make(target);

      if (type === "bind") {
        const { source, realization, createHostPath } = mount;
        if (typeof source !== "string") return null;
        if (realization !== "passthrough" && realization !== "accelerated") return null;
        // Accelerated non-app binds used index-derived mountKeys; never invent one.
        if (realization === "accelerated") return null;
        if (createHostPath !== undefined && typeof createHostPath !== "boolean") return null;
        const excludes = optionalStringArray(mount.excludes);
        const includes = optionalStringArray(mount.includes);
        if (excludes === null || includes === null) return null;
        converted.push({
          type: "bind",
          source,
          target: portableTarget,
          readOnly,
          realization,
          ...(createHostPath === undefined ? {} : { createHostPath }),
          ...(excludes === undefined ? {} : { excludes }),
          ...(includes === undefined ? {} : { includes }),
        });
      } else if (type === "volume") {
        // Raw v1 volume mounts named the store in `source`.
        const { source, subpath } = mount;
        if (typeof source !== "string") return null;
        if (subpath !== undefined && typeof subpath !== "string") return null;
        converted.push({
          type: "volume",
          store: source,
          target: portableTarget,
          readOnly,
          ...(typeof subpath === "string" ? { subpath } : {}),
        });
      } else if (type === "tmpfs") {
        const { options } = mount;
        if (options !== undefined && typeof options !== "string") return null;
        converted.push({
          type: "tmpfs",
          target: portableTarget,
          readOnly,
          ...(typeof options === "string" ? { options } : {}),
        });
      } else {
        return null;
      }
    }
  }

  if (storage !== undefined) {
    if (!Array.isArray(storage)) return null;
    for (const entry of storage) {
      if (!Predicate.isObject(entry)) return null;
      const { store, target, readOnly, subpath } = entry;
      if (typeof store !== "string" || typeof target !== "string" || typeof readOnly !== "boolean") {
        return null;
      }
      if (subpath !== undefined && typeof subpath !== "string") return null;
      converted.push({
        type: "volume",
        store,
        target: PortablePath.make(target),
        readOnly,
        ...(typeof subpath === "string" ? { subpath } : {}),
      });
    }
  }

  let extensions = rest.extensions;
  if (
    Predicate.isObject(extensions) &&
    Predicate.isObject(extensions.compose) &&
    "tmpfs" in extensions.compose
  ) {
    const { tmpfs, ...compose } = extensions.compose;
    if (!Array.isArray(tmpfs)) return null;
    for (const entry of tmpfs) {
      const mount = legacyComposeTmpfs(entry);
      if (mount === null) return null;
      converted.push(mount);
    }
    extensions = { ...extensions, compose };
  }
  if (
    Predicate.isObject(extensions) &&
    Predicate.isObject(extensions.compose) &&
    "configs" in extensions.compose
  ) {
    const grants = extensions.compose.configs;
    if (!Array.isArray(grants)) return null;
    for (const grant of grants) {
      const mount = legacyConfigGrant(grant, project);
      if (mount === null) return null;
      converted.push(mount);
    }
  }

  if (duplicateMountTarget(converted) !== undefined) return null;
  return { ...rest, ...(extensions === undefined ? {} : { extensions }), mounts: orderMounts(converted) };
};

const migrateV1PlanRaw = (raw: unknown): unknown | null => {
  if (!Predicate.isObject(raw)) return null;
  const { services, ...rest } = raw;
  if (!Predicate.isObject(services) || typeof rest.root !== "string") return null;
  const compose = Predicate.isObject(rest.extensions) ? rest.extensions.compose : undefined;
  const configs = Predicate.isObject(compose) && Predicate.isObject(compose.configs) ? compose.configs : {};
  const project: V1Project = { root: rest.root, configs };
  const nextServices: Record<string, unknown> = {};
  for (const [name, service] of Object.entries(services)) {
    const migrated = migrateV1Service(service, project);
    if (migrated === null) return null;
    nextServices[name] = migrated;
  }
  return { ...rest, services: nextServices };
};

const isMigratableVersion = (version: number): boolean =>
  Number.isInteger(version) && version >= 1 && version < APPLIED_STATE_VERSION;
const isAppId = Schema.is(Schema.toEncoded(AppId));
const decodePlan = Schema.decodeUnknownOption(AppliedAppPlan);

// Preserve the old create decision rather than applying today's planner precedence.
const legacyProcessUser = (service: Record<string, unknown>): unknown => {
  const projectUser = service.projectUser;
  const extensions = service.extensions;
  if (
    isPlainRecord(extensions) &&
    extensions[PROJECT_USER_MAPPING_EXTENSION_KEY] === "image-renumber" &&
    isPlainRecord(projectUser) &&
    typeof projectUser.name === "string" &&
    /^[0-9]+$/u.test(projectUser.name) &&
    typeof projectUser.uid === "number" &&
    typeof projectUser.gid === "number"
  )
    return { source: "project-user", user: `${projectUser.uid}:${projectUser.gid}` };
  const user = service.user;
  return typeof user === "string" && user.length > 0 ? { source: "user", user } : { source: "image" };
};

const projectLegacyProcessUsers = (raw: unknown): unknown => {
  if (!isPlainRecord(raw)) return raw;
  const services = raw.services;
  if (!isPlainRecord(services)) return raw;
  let changed = false;
  const next = Object.fromEntries(
    Object.entries(services).map(([name, service]) => {
      if (!isPlainRecord(service) || service.processUser !== undefined) return [name, service];
      changed = true;
      return [name, { ...service, processUser: legacyProcessUser(service) }];
    }),
  );
  return changed ? { ...raw, services: next } : raw;
};

/**
 * State-store `onVersionMismatch` migrator for a single applied `AppPlanBase`.
 * Receives the raw frame payload and stamped version; returns a decoded plan or
 * null when the shape cannot be converted (bucket treats null as absent).
 */
export const migrateAppliedPlanWithCoordinate = (
  raw: unknown,
  fromVersion: number,
): AppliedAppPlan | string => {
  if (!isMigratableVersion(fromVersion)) return "version";
  // v4 records predate the exclusive SQLite branch, v5 records predate the optional service
  // pullPolicy, and v6 records predate the optional project-user plan fields. v8 predates keepAlive
  // intent, v8 and v9 predate RouteText environment values, v11 predates the optional
  // plannedPort, v12 predates the optional RouteText part member, and v13 predates optional
  // service dataVersion. v14 predates the publicPort and scheme members, v15 predates the optional
  // service dotenv, v17 predates inline mounts, v18 predates parked services, and v19 predates bind
  // sync owners and the generated-job reason. These additions need no rewrite.
  // No v5 record holds a Compose pull_policy knob, because no provider ever declared it.
  const initialized =
    fromVersion >= 3 ? raw : migrateAppliedInit(fromVersion === 1 ? migrateV1PlanRaw(raw) : raw);
  const transformed = fromVersion >= 4 ? initialized : migrateAppliedNames(initialized);
  const migrated = visitAppliedNetworkVocabulary(transformed, fromVersion < 8);
  if (typeof migrated === "string") return migrated;
  // v17 frames already name their primary at plan level and were written without events.
  const projected = fromVersion < 17 ? projectHistoricalAppliedPlan(migrated) : migrated;
  const withProcessUser = fromVersion < 22 ? projectLegacyProcessUsers(projected) : projected;
  return Option.getOrElse(decodePlan(withProcessUser), () => "plan");
};

export const migrateAppliedPlan = (raw: unknown, fromVersion: number): AppliedAppPlan | null => {
  const result = migrateAppliedPlanWithCoordinate(raw, fromVersion);
  return typeof result === "string" ? null : result;
};

/**
 * Record-layout migration is atomic: losing any app would erase its ownership claim.
 */
export const migrateAppliedPlansRecordWithCoordinate = (
  raw: unknown,
  fromVersion: number,
): Readonly<Record<string, AppliedAppPlan>> | string => {
  if (!isMigratableVersion(fromVersion)) return "version";
  if (!isPlainRecord(raw)) return "apps";
  const next: [string, AppliedAppPlan][] = [];
  for (const [index, [id, plan]] of Object.entries(raw).entries()) {
    if (!isAppId(id)) return `apps[${index}].id`;
    const migrated = migrateAppliedPlanWithCoordinate(plan, fromVersion);
    if (typeof migrated === "string") return `apps[${index}].${migrated}`;
    if (id !== migrated.id) return `apps[${index}].id`;
    next.push([id, migrated]);
  }
  return Object.fromEntries(next);
};
