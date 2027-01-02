import type { WorkspaceClaim } from "@lando/sdk/schema";
import { requestedLimits } from "./capacity.ts";
import type { WorkspaceIntent } from "./intent.ts";
import { sameScope } from "./selectors.ts";
import type { RecordedInfo, TargetRequest, TargetState, TargetWorkspace } from "./state.ts";

type Create = Extract<WorkspaceIntent, { method: "create" }>;
const accepted = ({ result }: TargetRequest) => result.state !== "settled" || result.verdict !== "refused";
const sameLimits = (left: WorkspaceClaim["limits"], right: WorkspaceClaim["limits"]) =>
  left?.cpus === right?.cpus && left?.memoryBytes === right?.memoryBytes;
/**
 * A claim without limits can predate them. Once its app starts again, such a claim names the whole
 * reservation, whatever the request named.
 */
const matchesExplicitResources = (create: Create, claim: WorkspaceClaim) =>
  (create.cpus === undefined || create.cpus === claim.cpus) &&
  (create.memoryBytes === undefined || create.memoryBytes === claim.memoryBytes) &&
  (claim.limits === undefined ||
    sameLimits(claim.limits, requestedLimits(create)) ||
    sameLimits(claim.limits, { cpus: claim.cpus, memoryBytes: claim.memoryBytes }));
const belongsTo = (info: RecordedInfo, create: Create) =>
  info.workspaceId === create.workspaceId &&
  info.name === create.name &&
  info.project === create.scope.projectId &&
  info.machine === create.machine.alias &&
  info.commit === create.commit &&
  info.sandbox === create.agent;

/** Historical receipts refer to the original workspace owner, not to the latest generation or caller. */
export const consistentTargetIdentity = (
  state: TargetState,
  workspaces: ReadonlyMap<string, TargetWorkspace>,
) => {
  const origins = new Map<string, Create>();
  const finalGenerations = new Map<string, number>();
  const acceptedGenerations = new Map<string, string>();
  const keyAt = (id: string, generation: number) => `${id}:${generation}`;
  for (const request of state.requests) {
    const { intent, result } = request;
    const id = intent.workspaceId;
    if (intent.machine.installationId !== state.installationId) return false;
    if (!accepted(request)) continue;
    const generation = intent.generation + 1;
    const key = keyAt(id, generation);
    if (acceptedGenerations.has(key)) return false;
    acceptedGenerations.set(key, intent.requestId);
    if (intent.method === "create") origins.set(id, intent);
    if (intent.method === "remove" && result.state === "settled" && result.verdict === "succeeded") {
      finalGenerations.set(id, generation);
    }
  }
  for (const item of state.workspaces) {
    const create = origins.get(item.id);
    if (
      create === undefined ||
      !sameScope(create.scope, item.scope) ||
      create.name !== item.name ||
      create.machine.alias !== item.machine ||
      create.commit !== item.commit ||
      create.agent !== item.sandbox ||
      !matchesExplicitResources(create, item.claim) ||
      acceptedGenerations.get(keyAt(item.id, item.generation)) !== item.currentRequest
    ) {
      return false;
    }
  }
  const retiredGrants = new Map<string, WorkspaceClaim>();
  for (const request of state.requests) {
    const { intent, result } = request;
    const id = intent.workspaceId;
    const item = workspaces.get(id);
    const create = origins.get(id);
    const finalGeneration = item?.generation ?? finalGenerations.get(id);
    const isAccepted = accepted(request);
    if (
      isAccepted &&
      (create === undefined ||
        intent.name !== create.name ||
        finalGeneration === undefined ||
        intent.generation + 1 > finalGeneration ||
        (intent.generation > 0 && !acceptedGenerations.has(keyAt(id, intent.generation))) ||
        ((intent.method === "create" || intent.method === "start") && !sameScope(intent.scope, create.scope)))
    ) {
      return false;
    }
    const info = result.state === "settled" ? result.receipt.workspace : undefined;
    if (info === undefined) continue;
    if (
      create === undefined ||
      !belongsTo(info, create) ||
      info.generation === undefined ||
      finalGeneration === undefined ||
      info.generation > finalGeneration ||
      (info.branch !== undefined && item !== undefined && info.branch !== item.name)
    ) {
      return false;
    }
    const claim = info.claim;
    if (claim !== undefined) {
      // Even refusals can witness the original grant. Generations and enforcement can change, not its size.
      const admitted = item?.claim ?? retiredGrants.get(id);
      if (
        !matchesExplicitResources(create, claim) ||
        (admitted !== undefined &&
          (admitted.cpus !== claim.cpus ||
            admitted.memoryBytes !== claim.memoryBytes ||
            (admitted.limits !== undefined &&
              claim.limits !== undefined &&
              !sameLimits(admitted.limits, claim.limits))))
      ) {
        return false;
      }
      if (admitted === undefined) retiredGrants.set(id, claim);
    }
  }
  return true;
};
