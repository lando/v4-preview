import type { GitRepositoryError } from "@lando/git/repository-error";
import { publishPrivateCopy } from "@lando/managed-file/publish";
import { type StateStoreError, WorkspaceExportError } from "@lando/sdk/errors";
import { Effect } from "effect";

interface PatchOutput {
  readonly output: string;
  readonly source: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly recheck: Effect.Effect<void, GitRepositoryError | StateStoreError | WorkspaceExportError>;
}

const unsafe = () =>
  new WorkspaceExportError({
    reason: "output-unsafe",
    message: "The patch destination could not be verified or published safely.",
    remediation:
      "Choose a new file in a directory you own on a Linux filesystem that supports anonymous temporary files.",
  });

const unstable = () =>
  new WorkspaceExportError({
    reason: "unstable",
    message: "The staged patch changed before publication.",
    remediation: "Retry the export with the workspace stopped.",
  });

const exists = () =>
  new WorkspaceExportError({
    reason: "output-exists",
    message: "The patch destination already exists.",
    remediation: "Choose a different output path.",
  });

export const publishPatch = (input: PatchOutput) =>
  publishPrivateCopy(input).pipe(
    Effect.catchTag("PrivateCopyError", ({ reason }) => {
      switch (reason) {
        case "exists":
          return Effect.fail(exists());
        case "changed":
          return Effect.fail(unstable());
        case "unsafe":
          return Effect.fail(unsafe());
        case "unverified":
          return Effect.fail(
            new WorkspaceExportError({
              reason: "output-unsafe",
              message: "The patch was linked but its destination could not be verified.",
              remediation:
                "Inspect the output before retrying. Lando left the destination untouched after publication.",
            }),
          );
      }
    }),
  );
