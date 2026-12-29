import { causeRemediation } from "@lando/sdk/command-result";
import { AppCheckpointRestoreError } from "@lando/sdk/errors";
import type { AppCheckpointInfo } from "@lando/sdk/schema";

export type RestorePhase = "preparing" | "publishing" | "resuming";

type RestoreProgress = {
  readonly checkpointId: string;
  readonly recovery: AppCheckpointInfo | undefined;
  readonly phase: RestorePhase;
};

export const undoCommand = (recovery: AppCheckpointInfo) => `lando app:checkpoint:restore ${recovery.id}`;

export const checkpointRestoreFailure = (
  { checkpointId, recovery, phase }: RestoreProgress,
  cause: unknown,
) => {
  const context = {
    checkpointId,
    ...(recovery === undefined ? {} : { recoveryCheckpointId: recovery.id }),
    cause,
  };
  switch (phase) {
    case "preparing":
      return new AppCheckpointRestoreError({
        ...context,
        reason: "restore-preparation",
        message: `Checkpoint ${checkpointId} could not be prepared for restore.`,
        remediation: causeRemediation(cause) ?? "Fix the reported failure and retry the checkpoint restore.",
      });
    case "publishing":
      return new AppCheckpointRestoreError({
        ...context,
        reason: "restore-incomplete",
        message: `Checkpoint ${checkpointId} was not fully restored. Suspended services were left stopped.`,
        remediation:
          recovery === undefined
            ? "Recover the affected stores before starting services. No recovery checkpoint was requested."
            : `Run \`${undoCommand(recovery)}\` before starting the affected services.`,
      });
    case "resuming":
      return new AppCheckpointRestoreError({
        ...context,
        reason: "resume-failed",
        message: `Checkpoint ${checkpointId} was restored, but not every service resumed and became ready.`,
        remediation: "Run `lando start` to resume the affected services.",
      });
    default:
      return phase satisfies never;
  }
};
