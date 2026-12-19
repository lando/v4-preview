import {
  COMMAND_SUPERVISION_EXTENSION_KEY,
  COMMAND_SUPERVISION_MODE,
  type ServiceSupervisionMode,
  commandSupervisionMode,
  commandSupervisionStopIssue,
  sameServiceCommand,
} from "@lando/container-runtime/command-supervision";
import { LandofileValidationError } from "@lando/sdk/errors";
import { type ServicePlan, validationIssue } from "@lando/sdk/schema";
import { Effect } from "effect";
import type { AppFeatureServiceDraft } from "../services/app-feature-types.ts";
import { derivedServiceSource } from "./derived-source.ts";
import type { PlannedServiceDraft } from "./service-types.ts";

interface StampCommandSupervisionInput {
  /** The composed service; its `command` and `entrypoint` are what the service will actually run. */
  readonly draft: Pick<
    AppFeatureServiceDraft,
    "name" | "base" | "init" | "command" | "entrypoint" | "provenance"
  >;
  readonly authoredCommand: PlannedServiceDraft["authoredCommand"];
  readonly extensions: ServicePlan["extensions"];
}

const authoredSupervisionMode = ({
  draft,
  authoredCommand,
}: StampCommandSupervisionInput): ServiceSupervisionMode | undefined => {
  if (draft.base !== "lando" || draft.init !== true || authoredCommand === undefined) return undefined;
  const planned = draft[authoredCommand.runsAs];
  if (!authoredCommand.argv?.length || !planned?.length) return undefined;
  return sameServiceCommand(authoredCommand.argv, planned) ? COMMAND_SUPERVISION_MODE : undefined;
};

export const stampCommandSupervision = (input: StampCommandSupervisionInput): ServicePlan["extensions"] => {
  const mode = authoredSupervisionMode(input);
  return mode === undefined
    ? input.extensions
    : { ...input.extensions, [COMMAND_SUPERVISION_EXTENSION_KEY]: mode };
};

/**
 * Refuses a supervised service's stop settings that the helper cannot deliver. Only a create
 * request carries them, so a caller acting on existing containers never asks for this.
 */
export const assertSupervisedStopSettings = (
  appRoot: string,
  services: Readonly<Record<string, ServicePlan>>,
): Effect.Effect<void, LandofileValidationError> =>
  Effect.forEach(
    Object.values(services),
    (service) => {
      if (commandSupervisionMode(service) === undefined) return Effect.void;
      const issue = commandSupervisionStopIssue(service);
      if (issue === undefined) return Effect.void;
      // A derived service inherits its stop settings, so the source owns the field to correct.
      const owner = derivedServiceSource(service) ?? String(service.name);
      const path = ["services", owner, issue.field];
      return Effect.fail(
        new LandofileValidationError({
          file: appRoot,
          message: issue.message,
          remediation: issue.remediation,
          issues: [{ ...validationIssue(path, issue.message), suggestion: issue.remediation }],
        }),
      );
    },
    { discard: true },
  );
