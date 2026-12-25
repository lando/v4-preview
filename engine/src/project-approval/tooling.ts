import type { HostApprovalRequiredError } from "@lando/sdk/errors";
import type { ToolingTaskShape } from "@lando/sdk/schema";
import { StateStore } from "@lando/sdk/services";
import { Context, Effect, Layer } from "effect";
import { type DecideProjectApproval, missingProjectApproval } from "./authorize.ts";
import { type LocateHostCode, requireHostCodeGrants, toolingGrant } from "./host-code.ts";

interface ProjectToolingRequest {
  readonly appRoot: string;
  readonly task: ToolingTaskShape;
  readonly name: string;
  readonly locate: LocateHostCode;
}

type ProjectToolingApproval = (
  input: ProjectToolingRequest & { readonly force?: boolean },
) => Effect.Effect<void, HostApprovalRequiredError>;

export const requireProjectTooling = Context.Reference<ProjectToolingApproval | undefined>(
  "@lando/engine/requireProjectTooling",
  { defaultValue: () => undefined },
);

export const denyProjectTooling: ProjectToolingApproval = (input) => {
  const grant = toolingGrant(input, input.force === true);
  return grant === undefined ? Effect.void : Effect.fail(missingProjectApproval(input.appRoot, grant.items));
};

export const projectToolingApprovalLayer = (explicitRoot?: string, decide?: DecideProjectApproval) =>
  Layer.effect(
    requireProjectTooling,
    Effect.map(
      StateStore,
      (stateStore): ProjectToolingApproval =>
        (input) => {
          const grant = toolingGrant(input, input.force === true);
          return grant === undefined
            ? Effect.void
            : requireHostCodeGrants(stateStore, input.appRoot, [grant], { explicitRoot, decide });
        },
    ),
  );
