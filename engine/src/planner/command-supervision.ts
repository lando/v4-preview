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

interface StampCommandSupervisionInput {
  readonly appRoot: string;
  /** The composed service; its `command` is what the service will actually run. */
  readonly draft: Pick<AppFeatureServiceDraft, "name" | "base" | "init" | "command">;
  /** The author's Landofile `command:`, after type normalization and launcher lowering. */
  readonly authoredCommand: ServicePlan["command"] | undefined;
  readonly extensions: ServicePlan["extensions"];
}

const commandSupervisionMode = ({
  draft,
  authoredCommand,
}: StampCommandSupervisionInput): ServiceSupervisionMode | undefined => {
  if (draft.base !== "lando" || draft.init !== true) return undefined;
  if (!authoredCommand?.length || !draft.command?.length) return undefined;
  return sameServiceCommand(authoredCommand, draft.command) ? COMMAND_SUPERVISION_MODE : undefined;
};

// Reject invalid stop settings during planning, before a restart can stop the service.
export const stampCommandSupervision = (
  input: StampCommandSupervisionInput,
): ServicePlan["extensions"] | LandofileValidationError => {
  const mode = commandSupervisionMode(input);
  if (mode !== undefined) {
    const issue = commandSupervisionStopIssue({ name: input.draft.name, extensions: input.extensions });
    if (issue !== undefined) {
      const path = ["services", String(input.draft.name), issue.field];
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
