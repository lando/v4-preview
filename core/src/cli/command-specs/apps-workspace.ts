import {
  type ProjectLocation,
  type WorkspaceListResult,
  WorkspaceListResultSchema,
  openLocalWorkspaceReads,
  whereAmI,
} from "@lando/engine/workspaces/local";
import { CommandInputValidationError } from "@lando/sdk/errors";
import { WorkspaceStatus } from "@lando/sdk/schema";
import { RuntimeCwd } from "@lando/sdk/services";
import { Effect, Result } from "effect";
import { builtInMeta } from "../built-in-command-meta";
import {
  buildWorkspaceListDocument,
  buildWorkspaceStatusDocument,
  renderPlainWorkspaceListResult,
  renderPlainWorkspaceStatusResult,
} from "../commands/apps-workspace";
import { uiDocumentResult } from "../renderer-boundary";
import type { LandoCommandSpec } from "../spec/command-spec";
import { specArgsOf, specFlagsOf, stringFlag } from "../spec/input-coercion";

const noteFor = (location: ProjectLocation): string | undefined => {
  switch (location.kind) {
    case "project":
      return undefined;
    case "linked-worktree":
      return `This folder is a linked Git worktree of ${location.projectRoot}. Showing workspaces for ${location.projectRoot}.`;
    case "workspace":
      return `This folder is a workspace of ${location.projectRoot}. Showing workspaces for ${location.projectRoot}.`;
  }
};

const localReadsFromHere = Effect.fnUntraced(function* (onLocation?: (location: ProjectLocation) => void) {
  const cwd = yield* RuntimeCwd;
  const location = yield* whereAmI(cwd);
  onLocation?.(location);
  return yield* openLocalWorkspaceReads(location.projectRoot);
});

export const workspaceListSpec: LandoCommandSpec<WorkspaceListResult> = {
  ...builtInMeta("apps:workspace:list"),
  resultSchema: WorkspaceListResultSchema,
  run: () => localReadsFromHere().pipe(Effect.flatMap((reads) => reads.list)),
  prepareExecution: () => {
    let note: string | undefined;
    return Result.succeed({
      operation: localReadsFromHere((location) => {
        note = noteFor(location);
      }).pipe(Effect.flatMap((reads) => reads.list)),
      render: (result) =>
        uiDocumentResult(buildWorkspaceListDocument(result, note), () =>
          renderPlainWorkspaceListResult(result, note),
        ),
    });
  },
  render: (result) =>
    uiDocumentResult(buildWorkspaceListDocument(result), () => renderPlainWorkspaceListResult(result)),
};

const statusOptionsFromInput = Effect.fnUntraced(function* (input: unknown) {
  const workspace = stringFlag(specArgsOf(input), "workspace");
  if (workspace === undefined || workspace.trim().length === 0) {
    return yield* new CommandInputValidationError({
      target: "apps:workspace:status",
      kind: "arg",
      field: "workspace",
      reason: "required",
      message: "A nonempty workspace argument is required.",
      remediation: "Run `lando workspace:status <workspace>` with a workspace name or workspace ID.",
    });
  }
  const requestId = stringFlag(specFlagsOf(input), "request");
  return { workspace, ...(requestId === undefined ? {} : { requestId }) };
});

const statusFromHere = Effect.fnUntraced(function* (
  input: unknown,
  onLocation?: (location: ProjectLocation) => void,
) {
  const options = yield* statusOptionsFromInput(input);
  const reads = yield* localReadsFromHere(onLocation);
  return yield* reads.status(options.workspace, options.requestId);
});

export const workspaceStatusSpec: LandoCommandSpec<WorkspaceStatus> = {
  ...builtInMeta("apps:workspace:status"),
  resultSchema: WorkspaceStatus,
  run: (input: unknown) => statusFromHere(input),
  prepareExecution: ({ input }) => {
    let note: string | undefined;
    return Result.succeed({
      operation: statusFromHere(input, (location) => {
        note = noteFor(location);
      }),
      render: (result) =>
        uiDocumentResult(buildWorkspaceStatusDocument(result, note), () =>
          renderPlainWorkspaceStatusResult(result, note),
        ),
    });
  },
  render: (result) =>
    uiDocumentResult(buildWorkspaceStatusDocument(result), () => renderPlainWorkspaceStatusResult(result)),
};
