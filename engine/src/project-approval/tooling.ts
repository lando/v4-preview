import type { HostApprovalRequiredError } from "@lando/sdk/errors";
import { StateStore } from "@lando/sdk/services";
import { Context, Effect, Layer } from "effect";
import { type DecideProjectApproval, missingProjectApproval } from "./authorize.ts";
import { type ToolingGrantInput, requireHostCodeGrants, toolingGrant } from "./host-code.ts";
import { reportApprovals } from "./masking.ts";

interface ProjectToolingRequest extends ToolingGrantInput {
  readonly appRoot: string;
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
  return grant === undefined
    ? Effect.void
    : Effect.flatMap(reportApprovals, (report) =>
        Effect.fail(missingProjectApproval(input.appRoot, report(grant.items))),
      );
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
