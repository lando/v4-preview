import { WorkspaceInfo } from "@lando/sdk/schema";
import { Schema } from "effect";
import type { ClientProject, ClientRequest } from "./client-state.ts";

export const pending = ({ delivery }: ClientRequest) => delivery === "unknown" || delivery === "unfinished";

const RequestMarker = Schema.Struct({
  requestId: Schema.String,
  method: Schema.Literals(["create", "start", "stop", "remove"]),
});
type RequestMarker = typeof RequestMarker.Type;
export const RecordedWorkspaceSchema = Schema.Struct({
  ...WorkspaceInfo.fields,
  pending: Schema.optionalKey(Schema.Never),
  pendingRequests: Schema.Array(RequestMarker),
});
export type RecordedWorkspace = typeof RecordedWorkspaceSchema.Type;

export const WorkspaceListResultSchema = Schema.Struct({
  workspaces: Schema.Array(RecordedWorkspaceSchema),
});
export type WorkspaceListResult = typeof WorkspaceListResultSchema.Type;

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
