import { resolve } from "node:path";
import {
  type CreateWorkspaceOptions,
  type ProjectLocation,
  type WorkspaceListResult,
  WorkspaceListResultSchema,
  type WorkspacePowerOptions,
  openLocalWorkspaceReads,
  openLocalWorkspaces,
  whereAmI,
} from "@lando/engine/workspaces/local";
import { CommandInputValidationError } from "@lando/sdk/errors";
import {
  WorkspaceExport,
  WorkspaceFetch,
  WorkspaceReceipt,
  WorkspaceRemoveResult,
  WorkspaceStatus,
} from "@lando/sdk/schema";
import { RuntimeCwd } from "@lando/sdk/services";
import { uiDocument, uiText } from "@lando/sdk/ui";
import { Effect, Result } from "effect";
import { builtInMeta } from "../built-in-command-meta";
import {
  buildWorkspaceListDocument,
  buildWorkspaceStatusDocument,
  renderPlainWorkspaceListResult,
  renderPlainWorkspaceStatusResult,
} from "../commands/apps-workspace";
import {
  type WorkspaceMutationView,
  buildWorkspaceMutationDocument,
  formatWorkspaceMutationError,
  renderPlainWorkspaceMutationResult,
} from "../commands/apps-workspace-create";
import {
  type WorkspaceFetchView,
  buildWorkspaceFetchDocument,
  renderPlainWorkspaceFetchResult,
} from "../commands/apps-workspace-fetch";
import {
  type WorkspaceRemoveView,
  buildWorkspaceRemoveDocument,
  confirmWorkspaceRemoval,
  renderPlainWorkspaceRemoveResult,
} from "../commands/apps-workspace-remove";
import { uiDocumentResult } from "../renderer-boundary";
import type { LandoCommandSpec } from "../spec/command-spec";
import { booleanFlag, specArgsOf, specFlagsOf, stringFlag } from "../spec/input-coercion";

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

const workspaceFromInput = Effect.fnUntraced(function* (
  method: "export" | "fetch" | "status",
  input: unknown,
) {
  const workspace = stringFlag(specArgsOf(input), "workspace");
  if (workspace === undefined || workspace.trim().length === 0) {
    return yield* new CommandInputValidationError({
      target: `apps:workspace:${method}`,
      kind: "arg",
      field: "workspace",
      reason: "required",
      message: "A nonempty workspace argument is required.",
      remediation: `Run \`lando workspace:${method} <workspace>\` with a workspace name or workspace ID.`,
    });
  }
  return workspace;
});

const statusFromHere = Effect.fnUntraced(function* (
  input: unknown,
  onLocation?: (location: ProjectLocation) => void,
) {
  const workspace = yield* workspaceFromInput("status", input);
  const reads = yield* localReadsFromHere(onLocation);
  return yield* reads.status(workspace, stringFlag(specFlagsOf(input), "request"));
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

const fetchFromHere = Effect.fnUntraced(function* (
  input: unknown,
  onView?: (view: WorkspaceFetchView, note: string | undefined) => void,
) {
  const workspace = yield* workspaceFromInput("fetch", input);
  const location = yield* whereAmI(yield* RuntimeCwd);
  const view = yield* (yield* openLocalWorkspaces(location)).fetch(workspace);
  onView?.({ ...view, inProject: location.kind === "project" }, noteFor(location, "Using the project at"));
  return view.result;
});

const renderFetch = (view: WorkspaceFetchView, note?: string) =>
  uiDocumentResult(buildWorkspaceFetchDocument(view, note), () =>
    renderPlainWorkspaceFetchResult(view, note),
  );

export const workspaceFetchSpec: LandoCommandSpec<WorkspaceFetch> = {
  ...builtInMeta("apps:workspace:fetch"),
  resultSchema: WorkspaceFetch,
  run: (input) => fetchFromHere(input),
  prepareExecution: ({ input }) => {
    let render = (result: WorkspaceFetch) => renderFetch({ result });
    return Result.succeed({
      operation: fetchFromHere(input, (view, note) => {
        render = () => renderFetch(view, note);
      }),
      render: (result) => render(result),
    });
  },
  render: (result) => renderFetch({ result }),
};

const createId = "apps:workspace:create";
const MiB = 1024 ** 2;

const exportId = "apps:workspace:export";
const parseExportSize = (raw: string) => {
  const match = /^(\d+)MiB$/u.exec(raw);
  const size = Number(match?.[1]);
  return size > 0 && size <= 32 ? size * MiB : undefined;
};

export const workspaceExportOptionsFromInput = Effect.fnUntraced(function* (input: unknown) {
  const workspace = yield* workspaceFromInput("export", input);
  const flags = specFlagsOf(input);
  const output = stringFlag(flags, "output");
  if (output === undefined || output.trim() === "" || output === "-" || output.includes("\0"))
    return yield* new CommandInputValidationError({
      target: exportId,
      field: "output",
      kind: "flag",
      reason: output === undefined || output.trim() === "" ? "required" : "invalid",
      message: "--output must name a new patch file.",
      remediation: "Pass a file path such as --output ~/workspace.patch.",
    });
  const rawSize = stringFlag(flags, "max-size");
  const maxBytes = rawSize === undefined ? 8 * MiB : parseExportSize(rawSize);
  if (maxBytes === undefined)
    return yield* new CommandInputValidationError({
      target: exportId,
      field: "max-size",
      kind: "flag",
      reason: "invalid",
      message: "--max-size must be a positive whole number of MiB, up to 32MiB.",
      remediation: "Pass a size such as --max-size 8MiB.",
    });
  return { workspace, output, maxBytes };
});

export const workspaceExportSpec: LandoCommandSpec<WorkspaceExport> = {
  ...builtInMeta(exportId),
  resultSchema: WorkspaceExport,
  run: Effect.fnUntraced(function* (input: unknown) {
    const { workspace, output, maxBytes } = yield* workspaceExportOptionsFromInput(input);
    const cwd = yield* RuntimeCwd;
    const location = yield* whereAmI(cwd);
    return yield* (yield* openLocalWorkspaces(location)).export(workspace, {
      output: resolve(cwd, output),
      maxBytes,
    });
  }),
  render: ({ path, bytes, omitted }) => {
    const saved = `Saved workspace patch to ${JSON.stringify(path)} (${bytes} bytes).`;
    const skipped = omitted.map(({ path, reason }) => `Omitted ${JSON.stringify(path)} (${reason}).`);
    return uiDocumentResult(
      uiDocument({
        title: "Workspace export",
        blocks: [uiText(saved), ...skipped.map((line) => uiText(line))],
      }),
      () => [saved, ...skipped].join("\n"),
    );
  },
};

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

const powerOptionsFromInput = Effect.fnUntraced(function* (
  method: "remove" | "start" | "stop",
  input: unknown,
): Effect.fn.Return<WorkspacePowerOptions, CommandInputValidationError> {
  const workspace = stringFlag(specArgsOf(input), "workspace");
  const requestId = stringFlag(specFlagsOf(input), "request");
  if (requestId !== undefined) return { requestId, ...(workspace === undefined ? {} : { workspace }) };
  if (workspace !== undefined && workspace.trim() !== "") return { workspace };
  return yield* new CommandInputValidationError({
    target: `apps:workspace:${method}`,
    field: "workspace",
    kind: "arg",
    reason: "required",
    message: "A workspace name or ID is required.",
    remediation:
      "Run `lando workspace:list` to find its name or ID, then pass it as the workspace argument. To retry, supply the request ID with --request.",
  });
});

const mutationFromHere = Effect.fnUntraced(function* (
  method: "create" | "start" | "stop",
  input: unknown,
  onView?: (view: WorkspaceMutationView, note: string | undefined) => void,
) {
  const operation =
    method === "create"
      ? workspaceCreateOptionsFromInput(input).pipe(
          Effect.map((options) => (workspaces: LocalWorkspaces) => workspaces.create(options)),
        )
      : powerOptionsFromInput(method, input).pipe(
          Effect.map((options) => (workspaces: LocalWorkspaces) => workspaces[method](options)),
        );
  const run = yield* operation;
  const cwd = yield* RuntimeCwd;
  const location = yield* whereAmI(cwd);
  const workspaces = yield* openLocalWorkspaces(location);
  const result = yield* run(workspaces);
  const view = { ...result, projectRoot: location.projectRoot };
  onView?.(view, noteFor(location, method === "create" ? "Retrying in" : "Using the project at"));
  return view.receipt;
});

type LocalWorkspaces = Effect.Success<ReturnType<typeof openLocalWorkspaces>>;

const renderMutation = (view: WorkspaceMutationView, note?: string) =>
  uiDocumentResult(buildWorkspaceMutationDocument(view, note), () =>
    renderPlainWorkspaceMutationResult(view, note),
  );

const mutationSpec = (method: "create" | "start" | "stop"): LandoCommandSpec<WorkspaceReceipt> => ({
  ...builtInMeta(`apps:workspace:${method}`),
  resultSchema: WorkspaceReceipt,
  run: (input) => mutationFromHere(method, input),
  prepareExecution: ({ input }) => {
    let render = (receipt: WorkspaceReceipt) => renderMutation({ receipt });
    return Result.succeed({
      operation: mutationFromHere(method, input, (view, note) => {
        render = () => renderMutation(view, note);
      }),
      render: (result) => render(result),
    });
  },
  render: (receipt) => renderMutation({ receipt }),
  formatError: formatWorkspaceMutationError,
});

export const workspaceCreateSpec = mutationSpec("create");
export const workspaceStartSpec = mutationSpec("start");
export const workspaceStopSpec = mutationSpec("stop");

const removeFromHere = Effect.fnUntraced(function* (
  input: unknown,
  onView?: (view: WorkspaceRemoveView, note: string | undefined) => void,
) {
  const target = yield* powerOptionsFromInput("remove", input);
  const given = specFlagsOf(input);
  const flags = (["yes", "include-ignored"] as const).flatMap((flag) =>
    booleanFlag(given, flag) ? [`--${flag}` as const] : [],
  );
  const location = yield* whereAmI(yield* RuntimeCwd);
  const view = yield* (yield* openLocalWorkspaces(location)).remove({ ...target, flags }, (preview) =>
    confirmWorkspaceRemoval(input, preview),
  );
  onView?.(
    { ...view, projectRoot: location.projectRoot, inProject: location.kind === "project" },
    noteFor(location, "Using the project at"),
  );
  return view.result;
});

const renderRemove = (view: WorkspaceRemoveView, note?: string) =>
  uiDocumentResult(buildWorkspaceRemoveDocument(view, note), () =>
    renderPlainWorkspaceRemoveResult(view, note),
  );

export const workspaceRemoveSpec: LandoCommandSpec<WorkspaceRemoveResult> = {
  ...builtInMeta("apps:workspace:remove"),
  resultSchema: WorkspaceRemoveResult,
  run: (input) => removeFromHere(input),
  prepareExecution: ({ input }) => {
    let render = (result: WorkspaceRemoveResult) => renderRemove({ result });
    return Result.succeed({
      operation: removeFromHere(input, (view, note) => {
        render = () => renderRemove(view, note);
      }),
      render: (result) => render(result),
    });
  },
  render: (result) => renderRemove({ result }),
  formatError: formatWorkspaceMutationError,
};
