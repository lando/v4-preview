import type { InertGitHost } from "@lando/git/inert-git";
import { uninitializedWorkspaceContent } from "@lando/git/workspace-repository";
import type { GitWorktreePin } from "@lando/git/worktree-pin";
import { annotateWorkspaceReceipt, failureOutcomeFromCause } from "@lando/sdk/command-result";
import {
  AbsolutePath,
  type LandoCommandWarning,
  type WorkspacePlacement,
  WorkspaceReceipt,
} from "@lando/sdk/schema";
import { type Cause, Clock, Effect, Exit, Schema, type Scope } from "effect";
import type { StartExecution } from "../../operations/app-activation.ts";
import { startApp } from "../../operations/start.ts";
import { ProjectApprovalPrompt } from "../../project-approval/authorize.ts";
import { publishCommandWarnings } from "../../services/command-warnings.ts";
import { makeEngineGitHost, makeEphemeralEngineGitHost } from "../../services/git-host.ts";
import type {
  CompletedStep,
  StepCommand,
  StepEvidence,
  WorkspaceActivationError,
  WorkspaceCapabilityError,
  WorkspaceGitCapability,
  WorkspaceLifecycleCapability,
  WorkspaceTargetCapabilities,
} from "../capabilities.ts";
import { workspaceClient } from "../client.ts";
import type { ClientMutation } from "../client-request.ts";
import { clientStore } from "../client-state.ts";
import { intentDigest } from "../intent.ts";
import { hasTypedReceipt } from "../owner-failure.ts";
import { unavailable } from "../receipts.ts";
import { type WorkspaceStep, openWorkspaceTarget } from "../state.ts";
import { makeWorkspaceTarget } from "../target.ts";
import { soonestExpiryMs } from "../target-quote.ts";
import { type WorktreeStart, activateEvidence, authorizeStart, performActivate } from "./activate.ts";
import { checkoutEvidence, performCheckout } from "./checkout.ts";
import { probeSource, quarantine, repository } from "./git.ts";
import { sampleHeadroom } from "./headroom.ts";
import {
  type WorkspaceDetails,
  type WorkspaceInventory,
  workspaceDetails,
  workspaceFolderProblem,
  workspaceHead,
  workspaceObserver,
} from "./observe.ts";
import { type ProjectLocation, refuseCreateLocation, whereAmI } from "./project.ts";
import type { Removal } from "./removal-folder.ts";
import { destroyEvidence, guardRemoval, performDestroy, performPrune, pruneEvidence } from "./remove.ts";
import { checkWorkspaceDryRunSource, checkWorkspaceSource, validateWorkspaceName } from "./source-checks.ts";
import { performStop, resolveStop, stopEvidence, workspaceDrained } from "./stop.ts";
import { type WaitPollResult, isWaitableAdmissionReason, withCapacityWait } from "./wait.ts";

type Inventory = Effect.Effect<WorkspaceInventory, never, Scope.Scope>;
type LocalMutation = Extract<ClientMutation, { readonly method: "create" | "start" | "stop" }>;

const failUnavailable = <A = never>(): Effect.Effect<A, WorkspaceCapabilityError, Scope.Scope> =>
  Effect.fail(unavailable());

const start = (launch: WorktreeStart, execution?: StartExecution) =>
  startApp(
    launch.services === undefined ? {} : { services: launch.services },
    launch.target,
    undefined,
    execution,
  ).pipe(Effect.asVoid);

const activate = (command: StepCommand<"activate">) => performActivate(command, start);

type LocalServices = Effect.Services<
  | ReturnType<typeof start>
  | ReturnType<typeof activate>
  | ReturnType<typeof performCheckout>
  | ReturnType<typeof performStop>
  | ReturnType<typeof workspaceDrained>
  | ReturnType<typeof guardRemoval>
  | ReturnType<typeof performDestroy>
  | ReturnType<typeof performPrune>
  | ReturnType<typeof authorizeStart>
  | typeof sampleHeadroom
>;

const isStep = <S extends WorkspaceStep>(
  command: StepCommand<WorkspaceStep>,
  step: S,
): command is StepCommand<S> => command.entry.step === step;

const makePrepareSiblingHints = Effect.fnUntraced(function* (
  host: InertGitHost,
  inventory: Inventory,
  drained: (root: AbsolutePath) => Effect.Effect<boolean>,
): Effect.fn.Return<
  Effect.Success<NonNullable<WorkspaceLifecycleCapability["prepareSiblingHints"]>>,
  Effect.Error<NonNullable<WorkspaceLifecycleCapability["prepareSiblingHints"]>>,
  Scope.Scope
> {
  const snapshot = yield* inventory;
  if (
    snapshot.listError !== undefined ||
    snapshot.dataRootError !== undefined ||
    (snapshot.confirmedProviderIds.length === 0 && snapshot.idleProviderIds.length === 0)
  )
    return yield* unavailable();
  return workspaceObserver(host, Effect.succeed(snapshot), (root, workspace) =>
    workspace.held ? drained(root) : Effect.succeed(false),
  );
});

const readNextExpiry = (excludeId?: string) =>
  Effect.gen(function* () {
    const state = yield* (yield* openWorkspaceTarget).get;
    return soonestExpiryMs(state, yield* Clock.currentTimeMillis, excludeId);
  }).pipe(Effect.catch(() => Effect.succeed(undefined)));

export const makeLocalWorkspaceCapabilities = Effect.fnUntraced(function* (input: {
  readonly host: InertGitHost;
  readonly inventory: Inventory;
  /** Only the removal command may delete, and none of its stops runs the app's own steps. */
  readonly removal?: Removal;
}) {
  const { host, inventory, removal } = input;
  const context = yield* Effect.context<LocalServices>();
  const provide = <A, E, R extends LocalServices>(effect: Effect.Effect<A, E, R>) =>
    Effect.provide(effect, context);

  function perform(
    command: StepCommand<"activate">,
  ): Effect.Effect<CompletedStep, WorkspaceActivationError, Scope.Scope>;
  function perform(
    command: StepCommand<Exclude<WorkspaceStep, "activate">>,
  ): Effect.Effect<CompletedStep, WorkspaceCapabilityError, Scope.Scope>;
  function perform(
    command: StepCommand<WorkspaceStep>,
  ): Effect.Effect<CompletedStep, WorkspaceActivationError, Scope.Scope> {
    if (isStep(command, "checkout")) return provide(performCheckout(host, command));
    if (isStep(command, "activate")) return provide(activate(command));
    if (isStep(command, "stop")) return provide(performStop(host, command, removal === undefined));
    if (removal !== undefined && isStep(command, "destroy")) return provide(performDestroy(removal, command));
    if (removal !== undefined && isStep(command, "prune")) return provide(performPrune(removal, command));
    return failUnavailable();
  }

  const evidence = (
    command: StepCommand<WorkspaceStep>,
  ): Effect.Effect<StepEvidence, WorkspaceCapabilityError, Scope.Scope> => {
    if (isStep(command, "checkout")) return provide(checkoutEvidence(host, command));
    if (isStep(command, "activate")) return provide(activateEvidence(command));
    if (isStep(command, "stop")) return provide(stopEvidence(host, command));
    if (removal !== undefined && isStep(command, "destroy"))
      return provide(destroyEvidence(removal, command));
    if (removal !== undefined && isStep(command, "prune")) return provide(pruneEvidence(removal, command));
    return Effect.succeed({ outcome: "unknown" });
  };

  const git: WorkspaceGitCapability = {
    repository: (root) => provide(repository(host, root)),
    probeSource: (pin, commit) => provide(probeSource(host, pin, commit)),
    quarantine: () => Effect.fail(quarantine()),
    head: workspaceHead(host),
  };

  const lifecycle: WorkspaceLifecycleCapability = {
    perform,
    evidence,
    resolveMaintenanceStop: (command) => provide(resolveStop(host, command)),
    authorizeStart: (workspace) => provide(authorizeStart(workspace)),
    observe: workspaceObserver(host, inventory, (root) => provide(workspaceDrained(root))),
    prepareSiblingHints: makePrepareSiblingHints(host, inventory, (root) => provide(workspaceDrained(root))),
    guardRemoval: (command) =>
      removal === undefined ? failUnavailable() : provide(guardRemoval(removal, command)),
    authorizeUse: () => failUnavailable(),
  };

  return {
    git,
    lifecycle,
    sampleHeadroom: Effect.provide(sampleHeadroom, context),
  } satisfies WorkspaceTargetCapabilities;
});

export type CreateWorkspaceOptions =
  | {
      readonly requestId?: never;
      readonly name: string;
      readonly ref?: string;
      readonly cpus?: number;
      readonly memoryBytes?: number;
      readonly ttlMs?: number;
      readonly waitMs?: number;
      readonly dryRun?: boolean;
    }
  | { readonly requestId: string; readonly name?: string };

export type DryRunCreateWorkspaceOptions = {
  readonly name: string;
  readonly ref?: string;
  readonly cpus?: number;
  readonly memoryBytes?: number;
  readonly ttlMs?: number;
};

export type WorkspaceStartOptions =
  | {
      readonly workspace: string;
      readonly requestId?: never;
      readonly ttlMs?: number;
      readonly waitMs?: number;
    }
  | { readonly requestId: string; readonly workspace?: string };

export type WorkspacePowerOptions =
  | { readonly workspace: string; readonly requestId?: never }
  | { readonly requestId: string; readonly workspace?: string };

type QuoteServices = Effect.Services<typeof sampleHeadroom | ReturnType<typeof workspaceDrained>>;

const makeLocalQuoteCapabilities = Effect.fnUntraced(function* (input: {
  readonly host: InertGitHost;
  readonly inventory: Inventory;
}) {
  const { host, inventory } = input;
  const context = yield* Effect.context<QuoteServices>();
  const provide = <A, E, R extends QuoteServices>(effect: Effect.Effect<A, E, R>) =>
    Effect.provide(effect, context);
  const git: WorkspaceGitCapability = {
    repository: (root) => repository(host, root),
    probeSource: (pin, commit) => probeSource(host, pin, commit),
    quarantine: () => Effect.fail(quarantine()),
    head: workspaceHead(host),
  };
  const lifecycle: WorkspaceLifecycleCapability = {
    perform: () => failUnavailable(),
    evidence: () => failUnavailable(),
    resolveMaintenanceStop: () => failUnavailable(),
    authorizeStart: () => failUnavailable(),
    observe: workspaceObserver(host, inventory, (root) => provide(workspaceDrained(root))),
    prepareSiblingHints: makePrepareSiblingHints(host, inventory, (root) => provide(workspaceDrained(root))),
    guardRemoval: () => failUnavailable(),
    authorizeUse: () => failUnavailable(),
  };
  return {
    git,
    lifecycle,
    sampleHeadroom: provide(sampleHeadroom),
  } satisfies WorkspaceTargetCapabilities;
});

const withWorkspaceCheckout = Effect.fnUntraced(function* (receipt: WorkspaceReceipt) {
  const workspace = receipt.workspace;
  if (workspace === undefined) return { receipt, checkout: undefined as GitWorktreePin | undefined };
  const state = yield* (yield* openWorkspaceTarget).get;
  const checkout = state?.workspaces.find((item) => item.id === receipt.workspaceId)?.checkout;
  return {
    receipt:
      checkout === undefined
        ? receipt
        : { ...receipt, workspace: { ...workspace, directory: checkout.root } },
    checkout,
  };
});

export const attachFailureDirectory = Effect.fnUntraced(function* <E>(
  cause: Cause.Cause<E>,
  host?: InertGitHost,
) {
  const { workspaceReceipt, error } = failureOutcomeFromCause(cause);
  const typed = hasTypedReceipt(error) ? error.context.receipt : undefined;
  const original = workspaceReceipt ?? (Schema.is(WorkspaceReceipt)(typed) ? typed : undefined);
  if (original === undefined) return yield* Effect.failCause(cause);
  const enriched = yield* Effect.exit(withWorkspaceCheckout(original));
  if (
    host !== undefined &&
    Exit.isSuccess(enriched) &&
    original.method === "create" &&
    original.completed?.includes("checkout") === true &&
    enriched.value.checkout !== undefined
  ) {
    const { checkout, receipt } = enriched.value;
    const workspace = receipt.workspace;
    if (workspace !== undefined) {
      const content = yield* uninitializedWorkspaceContent(host, checkout).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (content !== undefined && (content.submodules.length > 0 || content.lfsFiles.length > 0)) {
        yield* publishCommandWarnings(uninitializedWarnings(workspace.name, checkout.root, content)).pipe(
          Effect.ignore,
        );
      }
    }
  }
  return yield* Effect.failCause(
    Exit.isSuccess(enriched) && enriched.value.receipt !== original
      ? annotateWorkspaceReceipt(cause, enriched.value.receipt)
      : cause,
  );
});

const previewPaths = (paths: readonly string[]) => {
  const shown = paths.slice(0, 3).join(", ");
  return paths.length > 3 ? `${shown} and ${paths.length - 3} more` : shown;
};

const uninitializedWarnings = (
  workspaceName: string,
  directory: string,
  content: { readonly submodules: readonly string[]; readonly lfsFiles: readonly string[] },
): readonly LandoCommandWarning[] => {
  const warnings: LandoCommandWarning[] = [];
  if (content.submodules.length > 0) {
    warnings.push({
      code: "LANDO_WORKSPACE_UNINITIALIZED_SUBMODULES",
      message: `Workspace ${workspaceName} has ${content.submodules.length === 1 ? "an unpopulated Git submodule" : `${content.submodules.length} unpopulated Git submodules`}: ${previewPaths(content.submodules)}.`,
      remediation: `Run \`git submodule update --init --recursive\` in ${directory}.`,
      context: { workspace: workspaceName, count: String(content.submodules.length) },
    });
  }
  if (content.lfsFiles.length > 0) {
    warnings.push({
      code: "LANDO_WORKSPACE_LFS_POINTERS",
      message: `Workspace ${workspaceName} has ${content.lfsFiles.length === 1 ? "an unexpanded Git LFS pointer" : `${content.lfsFiles.length} unexpanded Git LFS pointers`}: ${previewPaths(content.lfsFiles)}.`,
      remediation: `Run \`git lfs pull\` in ${directory}.`,
      context: { workspace: workspaceName, count: String(content.lfsFiles.length) },
    });
  }
  return warnings;
};

const finishMutation = Effect.fnUntraced(function* (
  receipt: WorkspaceReceipt,
  inventory: Inventory,
  host: InertGitHost,
) {
  const { receipt: withDirectory, checkout } = yield* withWorkspaceCheckout(receipt).pipe(
    Effect.orElseSucceed(() => ({ receipt, checkout: undefined })),
  );
  const workspace = withDirectory.workspace;
  if (workspace?.directory === undefined || receipt.method === "stop") return { receipt: withDirectory };
  const details = yield* workspaceDetails(yield* inventory, workspace.directory);
  const uninitialized =
    receipt.method === "create" && checkout !== undefined
      ? yield* uninitializedWorkspaceContent(host, checkout).pipe(Effect.orElseSucceed(() => undefined))
      : undefined;
  const hasUninitialized =
    uninitialized !== undefined && (uninitialized.submodules.length > 0 || uninitialized.lfsFiles.length > 0);
  if (hasUninitialized) {
    yield* publishCommandWarnings(uninitializedWarnings(workspace.name, workspace.directory, uninitialized));
  }
  const finalDetails: WorkspaceDetails = {
    ...details,
    ...(hasUninitialized ? { uninitialized } : {}),
  };
  return {
    receipt: {
      ...withDirectory,
      workspace: {
        ...workspace,
        ...(details.routes === undefined ? {} : { routes: details.routes }),
      },
    },
    details: finalDetails,
  };
});

const mutateWorkspace = Effect.fnUntraced(function* (input: {
  readonly projectRoot: string;
  readonly host: InertGitHost;
  readonly inventory: Inventory;
  readonly mutation: LocalMutation;
}) {
  const { projectRoot, host, inventory, mutation } = input;
  const client = yield* workspaceClient(projectRoot);
  const compose = makeLocalWorkspaceCapabilities({ host, inventory });
  const capabilities = yield* "requestId" in mutation
    ? compose.pipe(Effect.provideService(ProjectApprovalPrompt, { allowed: false }))
    : compose;
  const target = yield* makeWorkspaceTarget(capabilities);
  const origin = { origin: "native", surface: "cli", repositoryRoot: projectRoot } as const;
  if (!("requestId" in mutation) && (mutation.method === "start" || mutation.method === "stop")) {
    // Status learns the admitted generation even when the previous client died before receiving it.
    const { workspace } = yield* client.status(mutation.workspace, (query) =>
      target.status({ origin, ...query }),
    );
    if (workspace?.directory !== undefined) {
      const problem = yield* workspaceFolderProblem(
        yield* (yield* openWorkspaceTarget).get,
        workspace,
        mutation.method,
      );
      if (problem) return yield* problem;
    }
  }
  const receipt = yield* client
    .mutate(mutation, (intent, _binding, metadata) =>
      target.mutate({ origin, intent, digest: intentDigest(intent), resume: metadata.resume }),
    )
    .pipe(Effect.catchCause((cause) => attachFailureDirectory(cause, host)));
  return yield* finishMutation(receipt, inventory, host);
});

const quoteLocalCreate = Effect.fnUntraced(function* (input: {
  readonly projectRoot: string;
  readonly host: InertGitHost;
  readonly inventory: Inventory;
  readonly name: string;
  readonly commit: string;
  readonly cpus?: number;
  readonly memoryBytes?: number;
  readonly ttlMs?: number;
}) {
  const { projectRoot, host, inventory, name, commit, cpus, memoryBytes, ttlMs } = input;
  const targetState = yield* (yield* openWorkspaceTarget).get;
  const clientProject = yield* (yield* clientStore(projectRoot)).read;
  const installationId = targetState?.installationId ?? crypto.randomUUID();
  const projectId = clientProject?.projectId ?? `project_${crypto.randomUUID()}`;
  const capabilities = yield* makeLocalQuoteCapabilities({ host, inventory });
  const target = yield* makeWorkspaceTarget(capabilities);
  const origin = { origin: "native", surface: "cli", repositoryRoot: projectRoot } as const;
  const intent = {
    method: "create" as const,
    requestId: `req_${crypto.randomUUID()}`,
    workspaceId: `ws_${crypto.randomUUID()}`,
    scope: { installationId, projectId },
    machine: { alias: "local", installationId },
    name,
    generation: 0 as const,
    commit,
    noTransfer: true,
    maxTransferBytes: 32 * 1024 ** 2,
    ...(cpus === undefined ? {} : { cpus }),
    ...(memoryBytes === undefined ? {} : { memoryBytes }),
    ...(ttlMs === undefined ? {} : { ttlMs }),
  };
  const quoted = yield* target.quote({ origin, intent });
  const first = quoted.candidates[0];
  if (first === undefined) return quoted;
  const nameInClient = clientProject?.workspaces.some(({ info }) => info.name === name) === true;
  if ((first.verdict === "fits" || first.verdict === "fits-after-reconcile") && nameInClient) {
    return {
      mode: quoted.mode,
      candidates: [{ ...first, verdict: "refused" as const, reason: "name-in-use" }],
    } satisfies WorkspacePlacement;
  }
  return first.verdict === "fits" || first.verdict === "fits-after-reconcile"
    ? ({ ...quoted, chosen: first.machine } satisfies WorkspacePlacement)
    : quoted;
});

/**
 * Checks local placement, budget, and headroom for a new workspace without writing to `userDataRoot`
 * or reading any project configuration.
 */
export const dryRunCreateWorkspace = (
  cwd: string,
  options: DryRunCreateWorkspaceOptions,
  inventory: Inventory,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* makeEphemeralEngineGitHost();
      const location = yield* whereAmI(cwd, { host });
      yield* validateWorkspaceName(options.name);
      if (location.kind !== "project")
        return yield* refuseCreateLocation(host, location, { ...options, dryRun: true });
      const { commit } = yield* checkWorkspaceDryRunSource({
        host,
        root: AbsolutePath.make(location.projectRoot),
        ...(options.ref === undefined ? {} : { ref: options.ref }),
      });
      return yield* quoteLocalCreate({
        projectRoot: location.projectRoot,
        host,
        inventory,
        name: options.name,
        commit,
        ...(options.cpus === undefined ? {} : { cpus: options.cpus }),
        ...(options.memoryBytes === undefined ? {} : { memoryBytes: options.memoryBytes }),
        ...(options.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }),
      });
    }),
  );

export const createWorkspace = (
  location: ProjectLocation,
  options: CreateWorkspaceOptions,
  inventory: Inventory,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { projectRoot } = location;
      const host = yield* makeEngineGitHost();
      if (options.requestId !== undefined) {
        return yield* mutateWorkspace({
          projectRoot,
          host,
          inventory,
          mutation: { method: "create", ...options },
        });
      }
      yield* validateWorkspaceName(options.name);
      if (location.kind !== "project") return yield* refuseCreateLocation(host, location, options);
      const { name, waitMs, ...inputs } = options;
      const { commit } = yield* checkWorkspaceSource({
        host,
        root: AbsolutePath.make(projectRoot),
        ...(inputs.ref === undefined ? {} : { ref: inputs.ref }),
      });
      const mutation: Extract<LocalMutation, { readonly method: "create" }> = {
        method: "create",
        name,
        commit,
        noTransfer: true,
        maxTransferBytes: 32 * 1024 ** 2,
        ...(inputs.cpus === undefined ? {} : { cpus: inputs.cpus }),
        ...(inputs.memoryBytes === undefined ? {} : { memoryBytes: inputs.memoryBytes }),
        ...(inputs.ttlMs === undefined ? {} : { ttlMs: inputs.ttlMs }),
      };
      const pollReady = Effect.scoped(
        Effect.gen(function* () {
          const result = yield* Effect.result(
            quoteLocalCreate({
              projectRoot,
              host,
              inventory,
              name,
              commit,
              ...(inputs.cpus === undefined ? {} : { cpus: inputs.cpus }),
              ...(inputs.memoryBytes === undefined ? {} : { memoryBytes: inputs.memoryBytes }),
              ...(inputs.ttlMs === undefined ? {} : { ttlMs: inputs.ttlMs }),
            }),
          );
          if (result._tag === "Failure") return { ready: true } satisfies WaitPollResult;
          const candidate = result.success.candidates[0];
          if (candidate?.verdict === "refused" && isWaitableAdmissionReason(candidate.reason)) {
            const nextExpiryMs = yield* readNextExpiry();
            return {
              ready: false,
              reason: candidate.reason,
              ...(nextExpiryMs === undefined ? {} : { nextExpiryMs }),
            } satisfies WaitPollResult;
          }
          return { ready: true } satisfies WaitPollResult;
        }),
      );
      return yield* withCapacityWait({
        ...(waitMs === undefined ? {} : { waitMs }),
        attempt: mutateWorkspace({ projectRoot, host, inventory, mutation }),
        pollReady,
        readNextExpiry: readNextExpiry(),
      });
    }),
  );

export const changeWorkspacePower = (
  projectRoot: string,
  mutation: Exclude<LocalMutation, { readonly method: "create" }> & { readonly waitMs?: number },
  inventory: Inventory,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* makeEngineGitHost();
      const { waitMs, ...baseMutation } = mutation;
      if (
        waitMs === undefined ||
        waitMs <= 0 ||
        baseMutation.method !== "start" ||
        "requestId" in baseMutation
      ) {
        return yield* mutateWorkspace({ projectRoot, host, inventory, mutation: baseMutation });
      }
      const client = yield* workspaceClient(projectRoot);
      const { workspaceId } = (yield* client.lookup(baseMutation.workspace)).info;
      const pollReady = Effect.scoped(
        Effect.gen(function* () {
          const capabilities = yield* makeLocalQuoteCapabilities({ host, inventory });
          const target = yield* makeWorkspaceTarget(capabilities);
          return yield* target.quoteStart(workspaceId);
        }),
      ).pipe(Effect.catch(() => Effect.succeed({ ready: true } satisfies WaitPollResult)));
      return yield* withCapacityWait({
        waitMs,
        attempt: mutateWorkspace({ projectRoot, host, inventory, mutation: baseMutation }),
        pollReady,
        readNextExpiry: readNextExpiry(workspaceId),
      });
    }),
  );
