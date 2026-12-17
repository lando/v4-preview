import {
  COMMAND_SUPERVISION_EXTENSION_KEY,
  COMMAND_SUPERVISION_MODE,
  type ServiceSupervisionMode,
  commandSupervisionStopIssue,
  sameServiceCommand,
} from "@lando/container-runtime/command-supervision";
import { LandofileValidationError } from "@lando/sdk/errors";
import { type ServicePlan, validationIssue } from "@lando/sdk/schema";
import type { AppFeatureServiceDraft } from "../services/app-feature-types.ts";
import { derivedServiceSource } from "./derived-source.ts";
import type { PlannedServiceDraft } from "./service-types.ts";

interface StampCommandSupervisionInput {
  readonly appRoot: string;
  /** The composed service; its `command` and `entrypoint` are what the service will actually run. */
  readonly draft: Pick<
    AppFeatureServiceDraft,
    "name" | "base" | "init" | "command" | "entrypoint" | "provenance"
  >;
  readonly authoredCommand: PlannedServiceDraft["authoredCommand"];
  readonly extensions: ServicePlan["extensions"];
}

const commandSupervisionMode = ({
  draft,
  authoredCommand,
}: StampCommandSupervisionInput): ServiceSupervisionMode | undefined => {
  if (draft.base !== "lando" || draft.init !== true || authoredCommand === undefined) return undefined;
  const planned = draft[authoredCommand.runsAs];
  if (!authoredCommand.argv?.length || !planned?.length) return undefined;
  return sameServiceCommand(authoredCommand.argv, planned) ? COMMAND_SUPERVISION_MODE : undefined;
};

// Reject invalid stop settings during planning, before a restart can stop the service.
export const stampCommandSupervision = (
  input: StampCommandSupervisionInput,
): ServicePlan["extensions"] | LandofileValidationError => {
  const mode = commandSupervisionMode(input);
  if (mode !== undefined) {
    const issue = commandSupervisionStopIssue({ name: input.draft.name, extensions: input.extensions });
    if (issue !== undefined) {
      // A derived service inherits its stop settings, so the source owns the field to correct.
      const owner = derivedServiceSource(input.draft) ?? String(input.draft.name);
      const path = ["services", owner, issue.field];
      return new LandofileValidationError({
        file: input.appRoot,
        message: issue.message,
        remediation: issue.remediation,
        issues: [{ ...validationIssue(path, issue.message), suggestion: issue.remediation }],
      });
    }
  }
  return mode === undefined
    ? input.extensions
    : { ...input.extensions, [COMMAND_SUPERVISION_EXTENSION_KEY]: mode };
};
