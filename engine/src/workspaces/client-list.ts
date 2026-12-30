import type { WorkspaceInfo } from "@lando/sdk/schema";
import type { ClientProject, ClientRequest } from "./client-state.ts";

export const pending = ({ delivery }: ClientRequest) => delivery === "unknown" || delivery === "unfinished";

type RequestMarker = NonNullable<WorkspaceInfo["pending"]>;
type RecordedWorkspace = Omit<WorkspaceInfo, "pending"> & {
  readonly pendingRequests: readonly RequestMarker[];
};

export const recordedList = (project: ClientProject | undefined): readonly RecordedWorkspace[] => {
  if (!project) return [];
  const byWorkspace = new Map<string, RequestMarker[]>();
  for (const request of project.requests) {
    if (!pending(request)) continue;
    const { workspaceId, requestId, method } = request.intent;
    const marker = { requestId, method };
    const group = byWorkspace.get(workspaceId);
    if (group) group.push(marker);
    else byWorkspace.set(workspaceId, [marker]);
  }
  return project.workspaces.map(({ info: { pending: _pending, ...info } }) => ({
    ...info,
    pendingRequests: byWorkspace.get(info.workspaceId) ?? [],
  }));
};
