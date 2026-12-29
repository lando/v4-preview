import type { MountPlan, SqliteTargetConfig } from "@lando/sdk/schema";

type Mount = { readonly type: MountPlan["type"]; readonly target: string; readonly role?: "app" };
type Service<M extends Mount> = { readonly mounts: readonly M[] };

export const sqliteContainerPath = (
  service: Service<Mount>,
  target: SqliteTargetConfig,
): string | undefined => {
  const app = service.mounts.find((mount) => mount.type === "bind" && mount.role === "app");
  if (app === undefined) return undefined;
  const root = app.target.endsWith("/") ? app.target.slice(0, -1) : app.target;
  return `${root}/${target.path}`;
};

const posixCovers = (target: string, filePath: string): boolean => {
  const normalized = target === "/" ? "/" : target.endsWith("/") ? target.slice(0, -1) : target;
  return normalized === "/"
    ? filePath.startsWith("/")
    : filePath === normalized || filePath.startsWith(`${normalized}/`);
};

const targetDepth = (target: string): number =>
  target.split("/").filter((segment) => segment.length > 0).length;

/** Checkpoint inventory and the SQLite helper must agree on the exact mount, not just the volume. */
export const sqliteMountAt = <M extends Mount>(service: Service<M>, filePath: string): M | undefined => {
  let match: M | undefined;
  for (const mount of service.mounts) {
    // The SQL service projection omits inline files from the mounts it can borrow.
    if (mount.type === "inline" || !posixCovers(mount.target, filePath)) continue;
    if (match === undefined || targetDepth(mount.target) >= targetDepth(match.target)) match = mount;
  }
  return match;
};

export const sqliteFileMount = <M extends Mount>(service: Service<M>, target: SqliteTargetConfig) => {
  const path = sqliteContainerPath(service, target);
  return path === undefined ? undefined : sqliteMountAt(service, path);
};
