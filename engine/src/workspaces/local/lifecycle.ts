import type { InertGitHost } from "@lando/git/inert-git";
import { annotateWorkspaceReceipt, failureOutcomeFromCause } from "@lando/sdk/command-result";
import { AbsolutePath, WorkspaceReceipt } from "@lando/sdk/schema";
import { type Cause, Effect, Exit, Schema, type Scope } from "effect";
import { startApp } from "../../operations/start.ts";
import { ProjectApprovalPrompt } from "../../project-approval/authorize.ts";
import { makeEngineGitHost } from "../../services/git-host.ts";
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
import { intentDigest } from "../intent.ts";
import { hasTypedReceipt } from "../owner-failure.ts";
import { unavailable } from "../receipts.ts";
import { type WorkspaceStep, openWorkspaceTarget } from "../state.ts";
import { makeWorkspaceTarget } from "../target.ts";
import { type WorktreeStart, authorizeStart, performActivate } from "./activate.ts";
import { checkoutEvidence, performCheckout } from "./checkout.ts";
import { probeSource, quarantine, repository } from "./git.ts";
import { sampleHeadroom } from "./headroom.ts";
import {
  type WorkspaceInventory,
  workspaceDetails,
  workspaceFolderProblem,
  workspaceHead,
  workspaceObserver,
} from "./observe.ts";
import { type ProjectLocation, refuseCreateLocation } from "./project.ts";
import type { Removal } from "./removal-folder.ts";
import { destroyEvidence, guardRemoval, performDestroy, performPrune, pruneEvidence } from "./remove.ts";
import { checkWorkspaceSource, validateWorkspaceName } from "./source-checks.ts";
import { performStop, resolveStop, stopEvidence, workspaceDrained } from "./stop.ts";

type Inventory = Effect.Effect<WorkspaceInventory, never, Scope.Scope>;
type LocalMutation = Extract<ClientMutation, { readonly method: "create" | "start" | "stop" }>;

const failUnavailable = <A = never>(): Effect.Effect<A, WorkspaceCapabilityError, Scope.Scope> =>
  Effect.fail(unavailable());

const start = (launch: WorktreeStart) =>
  startApp(launch.services === undefined ? {} : { services: launch.services }, launch.target).pipe(
    Effect.asVoid,
  );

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
    prepareSiblingHints: Effect.gen(function* () {
      const snapshot = yield* inventory;
      if (
        snapshot.listError !== undefined ||
        snapshot.dataRootError !== undefined ||
        (snapshot.confirmedProviderIds.length === 0 && snapshot.idleProviderIds.length === 0)
      )
        return yield* unavailable();
      return workspaceObserver(host, Effect.succeed(snapshot), (root, workspace) =>
        workspace.held ? provide(workspaceDrained(root)) : Effect.succeed(false),
      );
    }),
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
    }
  | { readonly requestId: string; readonly name?: string };

export type WorkspacePowerOptions =
  | { readonly workspace: string; readonly requestId?: never }
  | { readonly requestId: string; readonly workspace?: string };

const withWorkspaceDirectory = Effect.fnUntraced(function* (receipt: WorkspaceReceipt) {
  const workspace = receipt.workspace;
  if (workspace === undefined) return receipt;
  const state = yield* (yield* openWorkspaceTarget).get;
  const directory = state?.workspaces.find((item) => item.id === receipt.workspaceId)?.checkout?.root;
  return directory === undefined ? receipt : { ...receipt, workspace: { ...workspace, directory } };
});

export const attachFailureDirectory = Effect.fnUntraced(function* <E>(cause: Cause.Cause<E>) {
  const { workspaceReceipt, error } = failureOutcomeFromCause(cause);
  const typed = hasTypedReceipt(error) ? error.context.receipt : undefined;
  const original = workspaceReceipt ?? (Schema.is(WorkspaceReceipt)(typed) ? typed : undefined);
  if (original === undefined) return yield* Effect.failCause(cause);
  const enriched = yield* Effect.exit(withWorkspaceDirectory(original));
  return yield* Effect.failCause(
    Exit.isSuccess(enriched) && enriched.value !== original
      ? annotateWorkspaceReceipt(cause, enriched.value)
      : cause,
  );
});

const finishMutation = Effect.fnUntraced(function* (receipt: WorkspaceReceipt, inventory: Inventory) {
  const withDirectory = yield* withWorkspaceDirectory(receipt).pipe(Effect.orElseSucceed(() => receipt));
  const workspace = withDirectory.workspace;
  if (workspace?.directory === undefined || receipt.method === "stop") return { receipt: withDirectory };
  const details = yield* workspaceDetails(yield* inventory, workspace.directory);
  return {
    receipt: {
      ...withDirectory,
      workspace: {
        ...workspace,
        ...(details.routes === undefined ? {} : { routes: details.routes }),
      },
    },
    details,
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
    .pipe(Effect.catchCause(attachFailureDirectory));
  return yield* finishMutation(receipt, inventory);
});

export const createWorkspace = (
  location: ProjectLocation,
  options: CreateWorkspaceOptions,
  inventory: Inventory,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { projectRoot } = location;
      const host = yield* makeEngineGitHost();
      let mutation: Extract<LocalMutation, { readonly method: "create" }>;
      if (options.requestId === undefined) {
        yield* validateWorkspaceName(options.name);
        if (location.kind !== "project") return yield* refuseCreateLocation(host, location, options);
        const { name, ...inputs } = options;
        const { commit } = yield* checkWorkspaceSource({
          host,
          root: AbsolutePath.make(projectRoot),
          ...(inputs.ref === undefined ? {} : { ref: inputs.ref }),
        });
        mutation = {
          method: "create",
          name,
          commit,
          noTransfer: true,
          maxTransferBytes: 32 * 1024 ** 2,
          ...(inputs.cpus === undefined ? {} : { cpus: inputs.cpus }),
          ...(inputs.memoryBytes === undefined ? {} : { memoryBytes: inputs.memoryBytes }),
        };
      } else {
        mutation = { method: "create", ...options };
      }
      return yield* mutateWorkspace({ projectRoot, host, inventory, mutation });
    }),
  );

export const changeWorkspacePower = (
  projectRoot: string,
  mutation: Exclude<LocalMutation, { readonly method: "create" }>,
  inventory: Inventory,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const host = yield* makeEngineGitHost();
      return yield* mutateWorkspace({ projectRoot, host, inventory, mutation });
    }),
  );
