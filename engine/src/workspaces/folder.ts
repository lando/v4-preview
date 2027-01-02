import { basename } from "node:path";
import { APP_SLUG_MAX_LENGTH } from "@lando/sdk/schema";

/** The first eight characters of a workspace id after its `ws_` prefix. */
export const id8 = (workspaceId: string) => workspaceId.replace(/^ws_/u, "").slice(0, 8).toLowerCase();

/** The isolation slug a workspace owns: `<name>-<id8>`. */
export const isolationSlug = (name: string, workspaceId: string) => `${name}-${id8(workspaceId)}`;

/** The project's ref for a workspace's `HEAD`. Its other commits go to `<ref>.<commit>`. */
export const workspaceRef = (name: string, workspaceId: string) =>
  `refs/lando/workspaces/${isolationSlug(name, workspaceId)}`;

/** The app's slug is `<project>-<name>-<id8>`, with at least one letter of the project's. */
export const WORKSPACE_NAME_MAX_LENGTH = APP_SLUG_MAX_LENGTH - "x--00000000".length;

export const isWorkspaceName = (name: string) =>
  name.length <= WORKSPACE_NAME_MAX_LENGTH && /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name);

/**
 * A workspace's folder is a direct sibling of its project, so `../shared` is the same folder for both,
 * also in files that Lando never reads. Everything else beside the project is the user's.
 */
export const workspaceFolder = (repositoryRoot: string, name: string, workspaceId: string) =>
  `${repositoryRoot}.${isolationSlug(name, workspaceId)}`;

/** Whether `root`, a physical path, ends in a name that Lando gives a workspace's folder. */
export const hasWorkspaceFolderName = (root: string) => {
  const name = /.\.([a-z0-9-]+)-[0-9a-f]{8}$/su.exec(basename(root))?.[1];
  return name !== undefined && isWorkspaceName(name);
};
