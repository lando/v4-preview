import { basename, join } from "node:path";

/** The first eight characters of a workspace id after its `ws_` prefix. */
export const id8 = (workspaceId: string) => workspaceId.replace(/^ws_/u, "").slice(0, 8).toLowerCase();

/** The isolation slug a workspace owns: `<name>-<id8>`. */
export const isolationSlug = (name: string, workspaceId: string) => `${name}-${id8(workspaceId)}`;

/** The project's ref for a workspace's `HEAD`. Its other commits go to `<ref>.<commit>`. */
export const workspaceRef = (name: string, workspaceId: string) =>
  `refs/lando/workspaces/${isolationSlug(name, workspaceId)}`;

/** The folder beside a project that holds all of its workspaces. */
export const workspacesFolder = (repositoryRoot: string) => `${repositoryRoot}.workspaces`;

export const workspaceFolder = (repositoryRoot: string, name: string, workspaceId: string) =>
  join(workspacesFolder(repositoryRoot), isolationSlug(name, workspaceId));

/**
 * Whether `root`, a physical path, ends in a name that Lando gives a workspace's folder. Judge only that
 * name, because `<project>.workspaces` may link to a folder elsewhere.
 */
export const hasWorkspaceFolderName = (root: string) => /-[0-9a-f]{8}$/u.test(basename(root));
