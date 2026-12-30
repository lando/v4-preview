import {
  type CreateWorkspaceOptions,
  type ProjectLocation,
  type WorkspaceListResult,
  WorkspaceListResultSchema,
  openLocalWorkspaceReads,
  openLocalWorkspaces,
  whereAmI,
} from "@lando/engine/workspaces/local";
import { CommandInputValidationError } from "@lando/sdk/errors";
import { WorkspaceReceipt, WorkspaceStatus } from "@lando/sdk/schema";
import { RuntimeCwd } from "@lando/sdk/services";
import { Effect, Result } from "effect";
import { builtInMeta } from "../built-in-command-meta";
import {
  buildWorkspaceListDocument,
  buildWorkspaceStatusDocument,
  renderPlainWorkspaceListResult,
  renderPlainWorkspaceStatusResult,
} from "../commands/apps-workspace";
import {
  type WorkspaceCreateView,
  buildWorkspaceCreateDocument,
  formatWorkspaceCreateError,
  renderPlainWorkspaceCreateResult,
} from "../commands/apps-workspace-create";
import { uiDocumentResult } from "../renderer-boundary";
import type { LandoCommandSpec } from "../spec/command-spec";
import { specArgsOf, specFlagsOf, stringFlag } from "../spec/input-coercion";

const noteFor = (location: ProjectLocation, action = "Showing workspaces for"): string | undefined => {
  switch (location.kind) {
    case "project":
      return undefined;
    case "linked-worktree":
      return `This folder is a linked Git worktree of ${location.projectRoot}. ${action} ${location.projectRoot}.`;
    case "workspace":
      return `This folder is a workspace of ${location.projectRoot}. ${action} ${location.projectRoot}.`;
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

const createId = "apps:workspace:create";
const MiB = 1024 ** 2;

const parseWorkspaceCpus = (raw: string): number | undefined => {
  if (!/^\d+(?:\.\d{1,3})?$/u.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 && value <= Number.MAX_SAFE_INTEGER ? value : undefined;
};

const parseWorkspaceMemory = (raw: string): number | undefined => {
  const match = /^(\d+)(MiB|GiB)$/u.exec(raw);
  if (match === null) return undefined;
  const bytes = Number(match[1]) * MiB * (match[2] === "GiB" ? 1024 : 1);
  return Number.isSafeInteger(bytes) && bytes >= 256 * MiB ? bytes : undefined;
};

const flagConflict = (field: "ref" | "cpus" | "memory") =>
  new CommandInputValidationError({
    target: createId,
    field,
    kind: "flag",
    reason: "conflict",
    message: `--${field} cannot be combined with --request.`,
    remediation: `Remove --${field}. A retry with --request uses the stored request unchanged.`,
  });

export const workspaceCreateOptionsFromInput = Effect.fnUntraced(function* (
  input: unknown,
): Effect.fn.Return<CreateWorkspaceOptions, CommandInputValidationError> {
  const args = specArgsOf(input);
  const flags = specFlagsOf(input);
  const name = stringFlag(args, "name");
  const ref = stringFlag(flags, "ref");
  const requestId = stringFlag(flags, "request");
  const rawCpus = stringFlag(flags, "cpus");
  const rawMemory = stringFlag(flags, "memory");
  if (requestId !== undefined) {
    if (ref !== undefined) return yield* flagConflict("ref");
    if (rawCpus !== undefined) return yield* flagConflict("cpus");
    if (rawMemory !== undefined) return yield* flagConflict("memory");
    return {
      requestId,
      ...(name === undefined ? {} : { name }),
    };
  }
  if (name === undefined) {
    return yield* new CommandInputValidationError({
      target: createId,
      field: "name",
      kind: "arg",
      reason: "required",
      message: "A workspace name is required.",
      remediation: "Run `lando workspace:create <name>`, or pass `--request` to retry a stored request.",
    });
  }
  const cpus = rawCpus === undefined ? undefined : parseWorkspaceCpus(rawCpus);
  if (rawCpus !== undefined && cpus === undefined)
    return yield* new CommandInputValidationError({
      target: createId,
      field: "cpus",
      kind: "flag",
      reason: "invalid",
      message: `--cpus must be a positive decimal with at most three places, not ${JSON.stringify(rawCpus)}.`,
      remediation: "Pass --cpus with a value such as 1 or 0.5.",
    });
  const memoryBytes = rawMemory === undefined ? undefined : parseWorkspaceMemory(rawMemory);
  if (rawMemory !== undefined && memoryBytes === undefined)
    return yield* new CommandInputValidationError({
      target: createId,
      field: "memory",
      kind: "flag",
      reason: "invalid",
      message: `--memory must be a positive whole number of MiB or GiB, at least 256MiB, not ${JSON.stringify(rawMemory)}.`,
      remediation: "Pass --memory with a value such as 512MiB or 4GiB.",
    });
  return {
    name,
    ...(ref === undefined ? {} : { ref }),
    ...(cpus === undefined ? {} : { cpus }),
    ...(memoryBytes === undefined ? {} : { memoryBytes }),
  };
});

const createFromHere = Effect.fnUntraced(function* (
  input: unknown,
  onView?: (view: WorkspaceCreateView, note: string | undefined) => void,
) {
  const options = yield* workspaceCreateOptionsFromInput(input);
  const cwd = yield* RuntimeCwd;
  const location = yield* whereAmI(cwd);
  const workspaces = yield* openLocalWorkspaces(location);
  const created = yield* workspaces.create(options);
  const view: WorkspaceCreateView = {
    ...created,
    projectRoot: location.projectRoot,
  };
  onView?.(view, noteFor(location, "Retrying in"));
  return view.receipt;
});

export const workspaceCreateSpec: LandoCommandSpec<WorkspaceReceipt> = {
  ...builtInMeta("apps:workspace:create"),
  resultSchema: WorkspaceReceipt,
  run: (input) => createFromHere(input),
  prepareExecution: ({ input }) => {
    let note: string | undefined;
    let view: WorkspaceCreateView | undefined;
    return Result.succeed({
      operation: createFromHere(input, (created, locationNote) => {
        view = created;
        note = locationNote;
      }),
      render: (result) => {
        const rendered = view ?? { receipt: result };
        return uiDocumentResult(buildWorkspaceCreateDocument(rendered, note), () =>
          renderPlainWorkspaceCreateResult(rendered, note),
        );
      },
    });
  },
  render: (result) =>
    uiDocumentResult(buildWorkspaceCreateDocument({ receipt: result }), () =>
      renderPlainWorkspaceCreateResult({ receipt: result }),
    ),
  formatError: formatWorkspaceCreateError,
};
