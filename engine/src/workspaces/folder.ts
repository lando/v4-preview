import { join } from "node:path";

/** The first eight characters of a workspace id after its `ws_` prefix. */
export const id8 = (workspaceId: string) => workspaceId.replace(/^ws_/u, "").slice(0, 8).toLowerCase();

/** The isolation slug a workspace owns: `<name>-<id8>`. */
export const isolationSlug = (name: string, workspaceId: string) => `${name}-${id8(workspaceId)}`;

/** The folder beside a project that holds all of its workspaces. */
export const workspacesFolder = (repositoryRoot: string) => `${repositoryRoot}.workspaces`;

export const workspaceFolder = (repositoryRoot: string, name: string, workspaceId: string) =>
  join(workspacesFolder(repositoryRoot), isolationSlug(name, workspaceId));
