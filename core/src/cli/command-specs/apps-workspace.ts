import { resolve } from "node:path";
import {
  type CreateWorkspaceOptions,
  type ProjectLocation,
  type WorkspaceBudgetOptions,
  type WorkspaceBudgetResult,
  WorkspaceBudgetResultSchema,
  type WorkspaceListResult,
  WorkspaceListResultSchema,
  type WorkspacePowerOptions,
  type WorkspaceStartOptions,
  dryRunLocalCreateWorkspace,
  localWorkspaceBudget,
  openLocalWorkspaceReads,
  openLocalWorkspaces,
  whereAmI,
} from "@lando/engine/workspaces/local";
import { CommandInputValidationError } from "@lando/sdk/errors";
import {
  WorkspaceExport,
  WorkspaceFetch,
  WorkspacePlacement,
  WorkspaceReceipt,
  WorkspaceRemoveResult,
  WorkspaceStatus,
} from "@lando/sdk/schema";
import { RuntimeCwd } from "@lando/sdk/services";
import { uiDocument, uiText } from "@lando/sdk/ui";
import { Effect, Result, Schema } from "effect";
import { builtInMeta } from "../built-in-command-meta";
import {
  buildWorkspaceListDocument,
  buildWorkspaceStatusDocument,
  renderPlainWorkspaceListResult,
  renderPlainWorkspaceStatusResult,
} from "../commands/apps-workspace";
import {
  buildWorkspaceBudgetDocument,
  renderPlainWorkspaceBudgetResult,
} from "../commands/apps-workspace-budget";
import {
  type WorkspaceMutationView,
  buildWorkspaceMutationDocument,
  buildWorkspacePlacementDocument,
  formatWorkspaceMutationError,
  renderPlainWorkspaceMutationResult,
  renderPlainWorkspacePlacementResult,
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

const budgetId = "apps:workspace:budget";
const createId = "apps:workspace:create";
const MiB = 1024 ** 2;
const MAX_TTL_MS = 8_000_000_000_000;
const MAX_WAIT_MS = 10 * 60 * 1_000;
const DURATION_UNIT_MS = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

const parseWorkspaceDuration = (
  raw: string,
  options: { readonly allowZero: boolean; readonly maxMs: number },
): number | undefined => {
  if (options.allowZero && raw === "0") return 0;
  const match = /^(\d+)(s|m|h|d)$/u.exec(raw);
  if (match === null) return undefined;
  const unit = match[2] as keyof typeof DURATION_UNIT_MS;
  const ms = Number(match[1]) * DURATION_UNIT_MS[unit];
  if (!Number.isSafeInteger(ms) || ms > options.maxMs) return undefined;
  if (!options.allowZero && ms <= 0) return undefined;
  return ms;
};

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

const MAX_WORKSPACE_CPUS = Math.floor(Number.MAX_SAFE_INTEGER / 1e9);

const parseWorkspaceCpus = (raw: string): number | undefined => {
  if (!/^\d+(?:\.\d{1,3})?$/u.test(raw)) return undefined;
  const value = Number(raw);
  // Container engines refuse a limit below 1 ms of CPU time per 100 ms.
  return value >= 0.01 && value <= MAX_WORKSPACE_CPUS ? value : undefined;
};

const parseWorkspaceMemory = (raw: string): number | undefined => {
  const match = /^(\d+)(MiB|GiB)$/u.exec(raw);
  if (match === null) return undefined;
  const bytes = Number(match[1]) * MiB * (match[2] === "GiB" ? 1024 : 1);
  return Number.isSafeInteger(bytes) && bytes >= 256 * MiB ? bytes : undefined;
};

const flagConflict = (target: string, field: "ref" | "cpus" | "memory" | "ttl" | "wait" | "dry-run") =>
  new CommandInputValidationError({
    target,
    field,
    kind: "flag",
    reason: "conflict",
    message: `--${field} cannot be combined with --request.`,
    remediation: `Remove --${field}. A retry with --request uses the stored request unchanged.`,
  });

const invalidCpus = (target: string, raw: string) =>
  new CommandInputValidationError({
    target,
    field: "cpus",
    kind: "flag",
    reason: "invalid",
    message: `--cpus must be a decimal of at least 0.01 with at most three places, not ${JSON.stringify(raw)}.`,
    remediation: "Pass --cpus with a value such as 1 or 0.5.",
  });

const invalidMemory = (target: string, raw: string) =>
  new CommandInputValidationError({
    target,
    field: "memory",
    kind: "flag",
    reason: "invalid",
    message: `--memory must be a positive whole number of MiB or GiB, at least 256MiB, not ${JSON.stringify(raw)}.`,
    remediation: "Pass --memory with a value such as 512MiB or 4GiB.",
  });

const invalidTtl = (target: string, raw: string) =>
  new CommandInputValidationError({
    target,
    field: "ttl",
    kind: "flag",
    reason: "invalid",
    message: `--ttl must be a positive duration using s, m, h, or d, not ${JSON.stringify(raw)}.`,
    remediation: "Pass --ttl with a value such as 30m, 2h, or 1d.",
  });

const invalidWait = (target: string, raw: string) =>
  new CommandInputValidationError({
    target,
    field: "wait",
    kind: "flag",
    reason: "invalid",
    message: `--wait must be 0 or a duration using s, m, h, or d, at most 10m, not ${JSON.stringify(raw)}.`,
    remediation: "Pass --wait with a value such as 0, 30s, or 5m.",
  });

export const workspaceBudgetOptionsFromInput = Effect.fnUntraced(function* (
  input: unknown,
): Effect.fn.Return<WorkspaceBudgetOptions, CommandInputValidationError> {
  const flags = specFlagsOf(input);
  const reset = booleanFlag(flags, "reset");
  const rawCpus = stringFlag(flags, "cpus");
  const rawMemory = stringFlag(flags, "memory");
  if (reset && (rawCpus !== undefined || rawMemory !== undefined)) {
    return yield* new CommandInputValidationError({
      target: budgetId,
      field: rawCpus !== undefined ? "cpus" : "memory",
      kind: "flag",
      reason: "conflict",
      message: "--reset cannot be combined with --cpus or --memory.",
      remediation: "Run `lando workspace:budget --reset` alone to return to detected host defaults.",
    });
  }
  const cpus = rawCpus === undefined ? undefined : parseWorkspaceCpus(rawCpus);
  if (rawCpus !== undefined && cpus === undefined) return yield* invalidCpus(budgetId, rawCpus);
  const memoryBytes = rawMemory === undefined ? undefined : parseWorkspaceMemory(rawMemory);
  if (rawMemory !== undefined && memoryBytes === undefined) return yield* invalidMemory(budgetId, rawMemory);
  return {
    ...(reset ? { reset: true } : {}),
    ...(cpus === undefined ? {} : { cpus }),
    ...(memoryBytes === undefined ? {} : { memoryBytes }),
  };
});

export const workspaceBudgetSpec: LandoCommandSpec<WorkspaceBudgetResult> = {
  ...builtInMeta(budgetId),
  resultSchema: WorkspaceBudgetResultSchema,
  run: Effect.fnUntraced(function* (input: unknown) {
    const options = yield* workspaceBudgetOptionsFromInput(input);
    return yield* localWorkspaceBudget(options);
  }),
  render: (result) =>
    uiDocumentResult(buildWorkspaceBudgetDocument(result), () => renderPlainWorkspaceBudgetResult(result)),
};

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
  const rawTtl = stringFlag(flags, "ttl");
  const rawWait = stringFlag(flags, "wait");
  const dryRun = booleanFlag(flags, "dry-run");
  if (requestId !== undefined) {
    if (ref !== undefined) return yield* flagConflict(createId, "ref");
    if (rawCpus !== undefined) return yield* flagConflict(createId, "cpus");
    if (rawMemory !== undefined) return yield* flagConflict(createId, "memory");
    if (rawTtl !== undefined) return yield* flagConflict(createId, "ttl");
    if (rawWait !== undefined) return yield* flagConflict(createId, "wait");
    if (dryRun) return yield* flagConflict(createId, "dry-run");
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
  if (rawCpus !== undefined && cpus === undefined) return yield* invalidCpus(createId, rawCpus);
  const memoryBytes = rawMemory === undefined ? undefined : parseWorkspaceMemory(rawMemory);
  if (rawMemory !== undefined && memoryBytes === undefined) return yield* invalidMemory(createId, rawMemory);
  const ttlMs =
    rawTtl === undefined
      ? undefined
      : parseWorkspaceDuration(rawTtl, { allowZero: false, maxMs: MAX_TTL_MS });
  if (rawTtl !== undefined && ttlMs === undefined) return yield* invalidTtl(createId, rawTtl);
  const waitMs =
    rawWait === undefined
      ? undefined
      : parseWorkspaceDuration(rawWait, { allowZero: true, maxMs: MAX_WAIT_MS });
  if (rawWait !== undefined && waitMs === undefined) return yield* invalidWait(createId, rawWait);
  if (dryRun && rawWait !== undefined) {
    return yield* new CommandInputValidationError({
      target: createId,
      field: "wait",
      kind: "flag",
      reason: "conflict",
      message: "--wait cannot be combined with --dry-run.",
      remediation:
        "Remove --wait to preview placement immediately, or remove --dry-run to wait for capacity.",
    });
  }
  return {
    name,
    ...(ref === undefined ? {} : { ref }),
    ...(cpus === undefined ? {} : { cpus }),
    ...(memoryBytes === undefined ? {} : { memoryBytes }),
    ...(ttlMs === undefined ? {} : { ttlMs }),
    ...(waitMs === undefined ? {} : { waitMs }),
    ...(dryRun ? { dryRun: true } : {}),
  };
});

export const workspaceStartOptionsFromInput = Effect.fnUntraced(function* (
  input: unknown,
): Effect.fn.Return<WorkspaceStartOptions, CommandInputValidationError> {
  const startId = "apps:workspace:start";
  const workspace = stringFlag(specArgsOf(input), "workspace");
  const flags = specFlagsOf(input);
  const requestId = stringFlag(flags, "request");
  const rawTtl = stringFlag(flags, "ttl");
  const rawWait = stringFlag(flags, "wait");
  if (requestId !== undefined) {
    if (rawTtl !== undefined) return yield* flagConflict(startId, "ttl");
    if (rawWait !== undefined) return yield* flagConflict(startId, "wait");
    return { requestId, ...(workspace === undefined ? {} : { workspace }) };
  }
  if (workspace === undefined || workspace.trim() === "") {
    return yield* new CommandInputValidationError({
      target: startId,
      field: "workspace",
      kind: "arg",
      reason: "required",
      message: "A workspace name or ID is required.",
      remediation:
        "Run `lando workspace:list` to find its name or ID, then pass it as the workspace argument. To retry, supply the request ID with --request.",
    });
  }
  const ttlMs =
    rawTtl === undefined
      ? undefined
      : parseWorkspaceDuration(rawTtl, { allowZero: false, maxMs: MAX_TTL_MS });
  if (rawTtl !== undefined && ttlMs === undefined) return yield* invalidTtl(startId, rawTtl);
  const waitMs =
    rawWait === undefined
      ? undefined
      : parseWorkspaceDuration(rawWait, { allowZero: true, maxMs: MAX_WAIT_MS });
  if (rawWait !== undefined && waitMs === undefined) return yield* invalidWait(startId, rawWait);
  return {
    workspace,
    ...(ttlMs === undefined ? {} : { ttlMs }),
    ...(waitMs === undefined ? {} : { waitMs }),
  };
});

const powerOptionsFromInput = Effect.fnUntraced(function* (
  method: "remove" | "stop",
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

const createFromHere = Effect.fnUntraced(function* (
  input: unknown,
  onView?: (view: WorkspaceMutationView, note: string | undefined) => void,
) {
  const options = yield* workspaceCreateOptionsFromInput(input);
  const cwd = yield* RuntimeCwd;
  if (options.requestId === undefined && options.dryRun === true) {
    const { dryRun: _dryRun, ...dryRunOptions } = options;
    return yield* dryRunLocalCreateWorkspace(cwd, dryRunOptions);
  }
  const location = yield* whereAmI(cwd);
  const workspaces = yield* openLocalWorkspaces(location);
  const result = yield* workspaces.create(options);
  const view = { ...result, projectRoot: location.projectRoot };
  onView?.(view, noteFor(location, "Retrying in"));
  return view.receipt;
});

const mutationFromHere = Effect.fnUntraced(function* (
  method: "start" | "stop",
  input: unknown,
  onView?: (view: WorkspaceMutationView, note: string | undefined) => void,
) {
  const operation =
    method === "start"
      ? workspaceStartOptionsFromInput(input).pipe(
          Effect.map((options) => (workspaces: LocalWorkspaces) => workspaces.start(options)),
        )
      : powerOptionsFromInput(method, input).pipe(
          Effect.map((options) => (workspaces: LocalWorkspaces) => workspaces.stop(options)),
        );
  const run = yield* operation;
  const cwd = yield* RuntimeCwd;
  const location = yield* whereAmI(cwd);
  const workspaces = yield* openLocalWorkspaces(location);
  const result = yield* run(workspaces);
  const view = { ...result, projectRoot: location.projectRoot };
  onView?.(view, noteFor(location, "Using the project at"));
  return view.receipt;
});

type LocalWorkspaces = Effect.Success<ReturnType<typeof openLocalWorkspaces>>;

const renderMutation = (view: WorkspaceMutationView, note?: string) =>
  uiDocumentResult(buildWorkspaceMutationDocument(view, note), () =>
    renderPlainWorkspaceMutationResult(view, note),
  );

const renderPlacement = (placement: WorkspacePlacement) =>
  uiDocumentResult(buildWorkspacePlacementDocument(placement), () =>
    renderPlainWorkspacePlacementResult(placement),
  );

const isPlacement = Schema.is(WorkspacePlacement);

export const workspaceCreateSpec: LandoCommandSpec<WorkspacePlacement | WorkspaceReceipt> = {
  ...builtInMeta(createId),
  resultSchema: Schema.Union([WorkspacePlacement, WorkspaceReceipt]),
  run: (input) => createFromHere(input),
  prepareExecution: ({ input }) => {
    let render = (result: WorkspacePlacement | WorkspaceReceipt) =>
      isPlacement(result) ? renderPlacement(result) : renderMutation({ receipt: result });
    return Result.succeed({
      operation: createFromHere(input, (view, note) => {
        render = (result) => (isPlacement(result) ? renderPlacement(result) : renderMutation(view, note));
      }),
      render: (result) => render(result),
    });
  },
  render: (result) => (isPlacement(result) ? renderPlacement(result) : renderMutation({ receipt: result })),
  formatError: formatWorkspaceMutationError,
};

const mutationSpec = (method: "start" | "stop"): LandoCommandSpec<WorkspaceReceipt> => ({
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
