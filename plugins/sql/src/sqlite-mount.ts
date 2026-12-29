import { serviceProjectUserMapping } from "@lando/container-runtime/project-user-realization";
import { sqliteContainerPath, sqliteMountAt } from "@lando/data-mover/sqlite-mount";
import { SqlRecoveryUnavailableError } from "@lando/sdk/errors";
import { type AppPlanBase, isRootContainerUser } from "@lando/sdk/schema";

import type { SqlFileTarget } from "./target.ts";
import type { SqlPlanService } from "./views.ts";

export { sqliteContainerPath };

export type SqliteCoveringMount =
  | { readonly kind: "bind"; readonly source: string; readonly target: string; readonly readOnly: boolean }
  | {
      readonly kind: "volume";
      readonly target: string;
      readonly readOnly: boolean;
      readonly subpath?: string;
    };

export const coveringSqliteMount = (
  service: SqlPlanService,
  filePath: string,
): SqliteCoveringMount | { readonly kind: "tmpfs"; readonly target: string } | undefined => {
  const match = sqliteMountAt(service, filePath);
  if (match === undefined) return undefined;
  if (match.type === "tmpfs") return { kind: "tmpfs", target: match.target };
  if (match.type === "bind") {
    return { kind: "bind", source: match.source, target: match.target, readOnly: match.readOnly };
  }
  return {
    kind: "volume",
    target: match.target,
    readOnly: match.readOnly,
    ...(match.subpath === undefined ? {} : { subpath: match.subpath }),
  };
};

export const requireSqliteCoveringMount = (
  service: SqlPlanService,
  target: SqlFileTarget,
  mutation = false,
): SqliteCoveringMount | SqlRecoveryUnavailableError => {
  const filePath = sqliteContainerPath(service, target);
  if (filePath === undefined) {
    return new SqlRecoveryUnavailableError({
      message: `Service ${target.name} has no app mount covering SQLite path ${target.path}.`,
      service: target.name,
      reason: "The SQLite file is relative to the service app mount, and this service has no app mount.",
      remediation: "Set an app mount on the service, or move sqlite.path onto a service that mounts the app.",
    });
  }
  const covering = coveringSqliteMount(service, filePath);
  if (covering === undefined) {
    return new SqlRecoveryUnavailableError({
      message: `No planned mount covers SQLite file ${filePath} on ${target.name}.`,
      service: target.name,
      reason: "The helper can only see bind or named-volume mounts from the applied plan.",
      remediation: "Rebuild the app so the SQLite path is on the app mount or an exclude volume, then retry.",
    });
  }
  if (covering.kind === "tmpfs") {
    return new SqlRecoveryUnavailableError({
      message: `SQLite file ${filePath} is on a tmpfs mount at ${covering.target}.`,
      service: target.name,
      reason: "A memory-backed mount cannot hold a durable SQLite database.",
      remediation: "Move sqlite.path off the tmpfs mount, then retry.",
    });
  }
  // Podman's VolumesFrom drops a volume subpath and its inspect output does not
  // report one, so the plan is the only reliable place to refuse it.
  if (covering.kind === "volume" && covering.subpath !== undefined) {
    return new SqlRecoveryUnavailableError({
      message: `SQLite file ${filePath} is on a volume subpath mounted at ${covering.target}.`,
      service: target.name,
      reason:
        "The SQLite helper borrows the service's mounts, and borrowed mounts cannot preserve a volume subpath.",
      remediation: "Mount the volume without a subpath, or move sqlite.path onto the app mount, then retry.",
    });
  }
  if (mutation && covering.readOnly) {
    return new SqlRecoveryUnavailableError({
      message: `SQLite file ${filePath} is on a read-only mount at ${covering.target}.`,
      service: target.name,
      reason: "Import, reset, and restore need a writable covering mount.",
      remediation: "Mount the SQLite path read-write, then retry.",
    });
  }
  return covering;
};

/** Names and bare uids can resolve differently in the helper and service images. */
export const sqliteHelperUser = (ownership: string): string | undefined => {
  const user = ownership.trim();
  if (!/^\d+:\d+$/u.test(user)) return undefined;
  const [uid, gid] = user.split(":").map(Number);
  return Number.isSafeInteger(uid) && Number.isSafeInteger(gid) ? user : undefined;
};

export const sqliteHelperIdentity = (
  inspection: string,
  target: SqlFileTarget,
  services: AppPlanBase["services"] | undefined,
  checkpoint: boolean,
) => {
  const existed = !inspection.startsWith("missing\n");
  const owner = sqliteHelperUser(existed ? inspection : inspection.slice("missing\n".length));
  if (owner === undefined)
    return new SqlRecoveryUnavailableError({
      message: `Cannot establish SQLite ownership for ${target.name}.`,
      service: target.name,
      reason: "The helper returned invalid numeric uid:gid.",
      remediation: "Check the database path and permissions, then retry.",
    });
  if (existed) return { existed, user: owner };

  const service = Object.values(services ?? {}).find((service) => service.name === target.name);
  if (service?.projectUser !== undefined) {
    const { uid, gid } = service.projectUser;
    const usernsMode =
      serviceProjectUserMapping(service) === "userns-keep-id" ? `keep-id:uid=${uid},gid=${gid}` : undefined;
    return { existed, user: `${uid}:${gid}`, usernsMode };
  }
  if (!checkpoint) return { existed, user: owner };
  const writer =
    service?.processUser.source === "user" ? sqliteHelperUser(service.processUser.user) : undefined;
  if (writer === undefined)
    return new SqlRecoveryUnavailableError({
      message: `Cannot identify the SQLite writer for ${target.path} on ${target.name}.`,
      service: target.name,
      reason: "A file created as the directory owner with mode 0600 may be unreadable by the service.",
      remediation: `Set \`projectUser\` or set \`user\` to the service account's numeric UID:GID for ${target.name} in the Landofile. Run \`lando start\`, then retry the checkpoint restore.`,
    });
  return { existed, user: isRootContainerUser(writer) ? owner : writer };
};
