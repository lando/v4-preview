import { shellArg } from "@lando/paths/shell-quote";
import { causeRemediation } from "@lando/sdk/command-result";
import { type WorkspaceUnavailableError, causeMessage } from "@lando/sdk/errors";
import type { LandoCommandWarning, WorkspaceInfo } from "@lando/sdk/schema";
import { HostEnvironment, type LandoPaths, PathsService, RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect, type Scope } from "effect";
import { observeHostInventory } from "../operations/host-inventory.ts";
import { resolveProviderInventoryRegistry } from "../operations/provider-inventory-registry.ts";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import { makeEngineGitHost } from "../services/git-host.ts";
import { resolveScopedHostEnv } from "../services/host-execution-context.ts";
import type { WorkspaceGitCapability, WorkspaceLifecycleCapability } from "./capabilities.ts";
import { workspaceClient } from "./client.ts";
import type { RecordedWorkspace } from "./client-list.ts";
import type { WorkspaceScope } from "./intent.ts";
import { type ExportWorkspaceOptions, exportWorkspace } from "./local/export.ts";
import { fetchWorkspace } from "./local/fetch.ts";
import {
  type CreateWorkspaceOptions,
  type DryRunCreateWorkspaceOptions,
  type WorkspacePowerOptions,
  type WorkspaceStartOptions,
  changeWorkspacePower,
  createWorkspace,
  dryRunCreateWorkspace,
} from "./local/lifecycle.ts";
import {
  type WorkspaceInventory,
  holderProviders,
  silentProviders,
  withRecordedOwners,
  workspaceDetails,
  workspaceFolderProblem,
  workspaceHead,
  workspaceObserver,
} from "./local/observe.ts";
import type { ProjectLocation } from "./local/project.ts";
import {
  type RemovalPreview,
  type RemoveWorkspaceOptions,
  removeWorkspace,
} from "./local/remove-workspace.ts";
import { unavailable } from "./receipts.ts";
import { activeRemovalId } from "./selectors.ts";
import { type TargetState, openWorkspaceTarget } from "./state.ts";
import { makeWorkspaceTarget } from "./target.ts";

export { effectiveLimits } from "./capacity.ts";
export { type WorkspaceListResult, WorkspaceListResultSchema } from "./client-list.ts";
export {
  type WorkspaceBudgetOptions,
  type WorkspaceBudgetResult,
  WorkspaceBudgetResultSchema,
  localWorkspaceBudget,
} from "./local/budget.ts";
export type { WorkspaceFetchDetails } from "./local/fetch.ts";
export { HostHeadroom } from "./local/headroom.ts";
export type {
  CreateWorkspaceOptions,
  DryRunCreateWorkspaceOptions,
  WorkspacePowerOptions,
  WorkspaceStartOptions,
} from "./local/lifecycle.ts";
export type { WorkspaceDetails } from "./local/observe.ts";
export { type ProjectLocation, whereAmI } from "./local/project.ts";
export type {
  RemovalPreview,
  RemoveWorkspaceOptions,
  RemovedWorkspaceDetails,
} from "./local/remove-workspace.ts";

type Inventory = Effect.Effect<WorkspaceInventory, never, Scope.Scope>;

const failUnavailable = <A>(): Effect.Effect<A, WorkspaceUnavailableError, Scope.Scope> =>
  Effect.fail(unavailable());

const emptyInventory = (listError: unknown): WorkspaceInventory => ({
  dataRoot: undefined,
  providerIds: [],
  snapshots: [],
  appliedPlans: [],
  confirmedProviderIds: [],
  idleProviderIds: [],
  newerVersionIssues: [],
  appliedStateErrors: [],
  ownershipErrors: new Map(),
  unobservedHoldingsFailures: [],
  recordedOwnershipFailures: [],
  recordedAt: () => Effect.succeed(new Set()),
  dataRootError: undefined,
  listError,
});

const inventoryEffect = Effect.fnUntraced(function* (
  commandId: string,
  retryCommand: string,
  env: Readonly<Record<string, string | undefined>>,
  paths: LandoPaths,
): Effect.fn.Return<WorkspaceInventory, never, Scope.Scope> {
  const resolved = yield* Effect.result(
    resolveProviderInventoryRegistry(
      {
        commandId,
        retryCommand,
        plugins: { policy: "discovery", discovery: { app: false } },
      },
      env,
    ),
  );
  if (resolved._tag === "Failure") return emptyInventory(resolved.failure);
  return yield* observeHostInventory({ retryCommand }).pipe(
    Effect.flatMap(withRecordedOwners),
    Effect.provideService(RuntimeProviderRegistry, resolved.success),
    Effect.provideService(PathsService, paths),
    Effect.provideService(HostEnvironment, env),
  );
});

const lifecycleCapability = (
  observe: WorkspaceLifecycleCapability["observe"],
): WorkspaceLifecycleCapability => ({
  perform: () => failUnavailable(),
  evidence: () => failUnavailable(),
  resolveMaintenanceStop: () => failUnavailable(),
  authorizeStart: () => failUnavailable(),
  observe,
  guardRemoval: () => failUnavailable(),
  authorizeUse: () => failUnavailable(),
});

const gitCapability = (host: Parameters<typeof workspaceHead>[0]): WorkspaceGitCapability => ({
  repository: () => failUnavailable(),
  probeSource: () => failUnavailable(),
  quarantine: () => failUnavailable(),
  head: workspaceHead(host),
});

const warning = (providerId: string, cause: unknown, retryCommand: string): LandoCommandWarning => {
  const remediation = causeRemediation(cause);
  return {
    code: "LANDO_PROVIDER_NOT_OBSERVED",
    message: `Provider ${providerId}: ${causeMessage(cause)}`,
    remediation:
      remediation === undefined
        ? `Run \`lando doctor\` to check the provider, then rerun \`${retryCommand}\`.`
        : remediation.includes(retryCommand)
          ? remediation
          : `${remediation} Then rerun \`${retryCommand}\`.`,
    context: { providerId },
  };
};

const unconfirmed = { message: "Lando could not confirm whether this workspace is running." } as const;

const warnUnconfirmed = Effect.fnUntraced(function* (
  rows: ReadonlyArray<Pick<WorkspaceInfo, "fresh" | "branch" | "directory">>,
  inventory: Inventory,
  retryCommand: string,
) {
  const pending = rows.filter(
    (row) => row.fresh !== true && (row.branch !== undefined || row.directory !== undefined),
  );
  if (pending.length === 0) return;

  const snapshot = yield* inventory;
  const warnings = new Map<string, LandoCommandWarning>();
  const add = (providerId: string, cause: unknown) => {
    if (!warnings.has(providerId)) warnings.set(providerId, warning(providerId, cause, retryCommand));
  };
  // A provider that has nothing of these workspaces is not why they could not be confirmed.
  const silent = new Set(
    (yield* Effect.forEach(pending, ({ directory }) =>
      directory === undefined
        ? Effect.succeed(snapshot.unobservedHoldingsFailures.map(({ providerId }) => providerId))
        : silentProviders(snapshot, directory),
    )).flat(),
  );
  for (const item of snapshot.unobservedHoldingsFailures)
    if (silent.has(item.providerId)) add(String(item.providerId), item.error);
  for (const item of snapshot.appliedStateErrors) add(String(item.providerId), item.error);
  for (const item of snapshot.newerVersionIssues) add(String(item.providerId), item.error);
  for (const [providerId, error] of snapshot.ownershipErrors) add(String(providerId), error);
  if (snapshot.listError !== undefined) add("all", snapshot.listError);
  if (snapshot.dataRootError !== undefined) add("all", snapshot.dataRootError);

  for (const row of pending) {
    const holders = row.directory === undefined ? [] : [...holderProviders(snapshot, row.directory)];
    if (holders.length === 0) {
      // Without a holder, a provider that failed above is already the reason.
      if (warnings.size === 0) add("all", unconfirmed.message);
      continue;
    }
    if (warnings.has("all") || holders.some((providerId) => warnings.has(providerId))) continue;
    add(holders[0] ?? "all", unconfirmed.message);
  }
  yield* publishCommandWarnings([...warnings.values()]);
});

const scopeKey = (scope: WorkspaceScope) =>
  JSON.stringify([scope.installationId, scope.projectId, scope.offer?.label, scope.offer?.generation]);

const describeFolder = Effect.fnUntraced(function* <A extends WorkspaceInfo>(
  state: TargetState | null,
  row: A,
) {
  const problem = yield* workspaceFolderProblem(state, row);
  return problem === undefined ? row : { ...row, reason: `${problem.message} ${problem.remediation}` };
});

const listRead = (project: string, env: Readonly<Record<string, string | undefined>>, paths: LandoPaths) =>
  Effect.scoped(
    Effect.gen(function* () {
      const client = yield* workspaceClient(project);
      const recorded = yield* client.list;
      if (recorded.length === 0) return { workspaces: [] };
      const retryCommand = "lando workspace:list";

      const scopes = new Map<string, { readonly scope: WorkspaceScope }>();
      for (const row of recorded) {
        const workspace = yield* client.lookup(row.workspaceId);
        scopes.set(scopeKey(workspace.scope), { scope: workspace.scope });
      }

      const inventory = yield* Effect.cached(
        inventoryEffect("apps:workspace:list", retryCommand, env, paths),
      );
      const host = yield* makeEngineGitHost();
      const observer = workspaceObserver(host, inventory);
      const target = yield* makeWorkspaceTarget({
        git: gitCapability(host),
        lifecycle: lifecycleCapability(observer),
      });
      const origin = { origin: "native", surface: "cli", repositoryRoot: project } as const;

      const observed = new Map<string, WorkspaceInfo>();
      for (const { scope } of scopes.values()) {
        const answer = yield* Effect.result(target.list({ origin, scope }));
        if (answer._tag === "Failure") {
          if (answer.failure._tag === "StateStoreError") return yield* Effect.fail(answer.failure);
          continue;
        }
        for (const row of answer.success) observed.set(row.workspaceId, row);
      }

      const workspaces: RecordedWorkspace[] = recorded.map((row) => {
        const targetRow = observed.get(row.workspaceId);
        if (targetRow === undefined) return row;
        const { pending: _pending, ...info } = targetRow;
        return {
          ...info,
          ...(row.headCommit === undefined ? {} : { headCommit: row.headCommit }),
          pendingRequests: row.pendingRequests,
        };
      });
      yield* warnUnconfirmed(workspaces, inventory, retryCommand);
      const state = yield* (yield* openWorkspaceTarget).get;
      return { workspaces: yield* Effect.forEach(workspaces, (row) => describeFolder(state, row)) };
    }),
  );

const statusRead = (
  project: string,
  env: Readonly<Record<string, string | undefined>>,
  paths: LandoPaths,
  selector: string,
  requestId?: string,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const client = yield* workspaceClient(project);
      const retryCommand = `lando workspace:status ${shellArg(selector)}`;
      const inventory = yield* Effect.cached(
        inventoryEffect("apps:workspace:status", retryCommand, env, paths),
      );
      const host = yield* makeEngineGitHost();
      const observer = workspaceObserver(host, inventory);
      const target = yield* makeWorkspaceTarget({
        git: gitCapability(host),
        lifecycle: lifecycleCapability(observer),
      });
      const origin = { origin: "native", surface: "cli", repositoryRoot: project } as const;
      const { workspaceId } = (yield* client.lookup(selector)).info;
      const state = yield* (yield* openWorkspaceTarget).get;
      const removalId = requestId === undefined ? activeRemovalId(state, workspaceId) : undefined;
      const removal = removalId === undefined ? undefined : yield* client.request(removalId);
      const answer = yield* client.status(
        workspaceId,
        (query) => target.status({ origin, ...query }),
        requestId ?? removal?.intent.requestId,
      );
      const root = answer.workspace?.directory;
      const routes =
        root === undefined ? undefined : (yield* workspaceDetails(yield* inventory, root)).routes;
      const result =
        routes === undefined || answer.workspace === undefined
          ? answer
          : { ...answer, workspace: { ...answer.workspace, routes } };
      yield* warnUnconfirmed(
        result.workspace === undefined ? [] : [result.workspace],
        inventory,
        retryCommand,
      );
      return result.workspace === undefined
        ? result
        : { ...result, workspace: yield* describeFolder(state, result.workspace) };
    }),
  );

export const openLocalWorkspaceReads = Effect.fn("Workspaces.openLocalReads")(function* (project: string) {
  const paths = yield* PathsService;
  const env = (yield* resolveScopedHostEnv()) ?? {};
  return {
    list: listRead(project, env, paths),
    status: (selector: string, requestId?: string) => statusRead(project, env, paths, selector, requestId),
  };
});

const fetchFromWorkspace = Effect.fnUntraced(function* (projectRoot: string, selector: string) {
  const host = yield* makeEngineGitHost();
  const target = yield* makeWorkspaceTarget({
    git: gitCapability(host),
    lifecycle: lifecycleCapability(() => failUnavailable()),
  });
  return yield* fetchWorkspace({ projectRoot, selector, host, target });
}, Effect.scoped);

export const dryRunLocalCreateWorkspace = Effect.fn("Workspaces.dryRunCreate")(function* (
  cwd: string,
  options: DryRunCreateWorkspaceOptions,
) {
  const paths = yield* PathsService;
  const env = (yield* resolveScopedHostEnv()) ?? {};
  const inventory = inventoryEffect("apps:workspace:create", "lando workspace:list", env, paths);
  return yield* dryRunCreateWorkspace(cwd, options, inventory);
});

export const openLocalWorkspaces = Effect.fn("Workspaces.openLocal")(function* (location: ProjectLocation) {
  const paths = yield* PathsService;
  const env = (yield* resolveScopedHostEnv()) ?? {};
  const inventory = (method: "create" | "start" | "stop" | "remove" | "export") =>
    inventoryEffect(`apps:workspace:${method}`, "lando workspace:list", env, paths);
  return {
    create: (options: CreateWorkspaceOptions) => createWorkspace(location, options, inventory("create")),
    start: (options: WorkspaceStartOptions) =>
      changeWorkspacePower(location.projectRoot, { method: "start", ...options }, inventory("start")),
    stop: (options: WorkspacePowerOptions) =>
      changeWorkspacePower(location.projectRoot, { method: "stop", ...options }, inventory("stop")),
    fetch: (selector: string) => fetchFromWorkspace(location.projectRoot, selector),
    export: (selector: string, options: ExportWorkspaceOptions) =>
      Effect.scoped(
        resolveProviderInventoryRegistry(
          {
            commandId: "apps:workspace:export",
            retryCommand: "lando workspace:list",
            plugins: { policy: "discovery", discovery: { app: false } },
          },
          env,
        ).pipe(
          Effect.flatMap((registry) =>
            exportWorkspace(location.projectRoot, selector, options, inventory("export")).pipe(
              Effect.provideService(RuntimeProviderRegistry, registry),
            ),
          ),
        ),
      ),
    remove: <E, R>(
      options: RemoveWorkspaceOptions,
      confirm: (preview: RemovalPreview) => Effect.Effect<readonly string[], E, R>,
    ) => removeWorkspace(location, options, inventory("remove"), confirm),
  };
});
