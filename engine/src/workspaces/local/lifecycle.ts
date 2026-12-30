import type { InertGitHost } from "@lando/git/inert-git";
import { annotateWorkspaceReceipt, failureOutcomeFromCause } from "@lando/sdk/command-result";
import { AbsolutePath, WorkspaceReceipt } from "@lando/sdk/schema";
import { type Cause, Effect, Exit, Schema, type Scope } from "effect";
import type { HostInventory } from "../../operations/host-inventory.ts";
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
import { workspaceDetails, workspaceHead, workspaceObserver } from "./observe.ts";
import { type ProjectLocation, refuseCreateLocation } from "./project.ts";
import { checkWorkspaceSource, validateWorkspaceName } from "./source-checks.ts";

type Inventory = Effect.Effect<HostInventory, never, Scope.Scope>;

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
  | ReturnType<typeof authorizeStart>
  | typeof sampleHeadroom
>;

const isStep = <S extends WorkspaceStep>(
  command: StepCommand<WorkspaceStep>,
  step: S,
): command is StepCommand<S> => command.entry.step === step;

const makeLocalWorkspaceCapabilities = Effect.fnUntraced(function* (input: {
  readonly host: InertGitHost;
  readonly inventory: Inventory;
}) {
  const { host, inventory } = input;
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
    return failUnavailable();
  }

  const evidence = (
    command: StepCommand<WorkspaceStep>,
  ): Effect.Effect<StepEvidence, WorkspaceCapabilityError, Scope.Scope> =>
    isStep(command, "checkout")
      ? provide(checkoutEvidence(host, command))
      : Effect.succeed({ outcome: "unknown" } as const);

  const git: WorkspaceGitCapability = {
    repository: (root) => provide(repository(host, root)),
    probeSource: (pin, commit) => provide(probeSource(host, pin, commit)),
    quarantine: () => Effect.fail(quarantine()),
    head: workspaceHead(host),
  };

  const lifecycle: WorkspaceLifecycleCapability = {
    perform,
    evidence,
    resolveMaintenanceStop: () => Effect.succeed({ outcome: "unknown" } as const),
    authorizeStart: (workspace) => provide(authorizeStart(workspace)),
    observe: workspaceObserver(host, inventory),
    guardRemoval: () => failUnavailable(),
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

const withWorkspaceDirectory = Effect.fnUntraced(function* (receipt: WorkspaceReceipt) {
  const workspace = receipt.workspace;
  if (workspace === undefined) return receipt;
  const state = yield* (yield* openWorkspaceTarget).get;
  const directory = state?.workspaces.find((item) => item.id === receipt.workspaceId)?.checkout?.root;
  return directory === undefined ? receipt : { ...receipt, workspace: { ...workspace, directory } };
});

const attachFailureDirectory = Effect.fnUntraced(function* <E>(cause: Cause.Cause<E>) {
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

const finishCreate = Effect.fnUntraced(function* (receipt: WorkspaceReceipt, inventory: Inventory) {
  const withDirectory = yield* withWorkspaceDirectory(receipt).pipe(Effect.orElseSucceed(() => receipt));
  const workspace = withDirectory.workspace;
  if (workspace?.directory === undefined) return { receipt: withDirectory };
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

export const createWorkspace = (
  location: ProjectLocation,
  options: CreateWorkspaceOptions,
  inventory: Inventory,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { projectRoot } = location;
      const host = yield* makeEngineGitHost();
      let mutation: ClientMutation;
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
      const client = yield* workspaceClient(projectRoot);
      const compose = makeLocalWorkspaceCapabilities({ host, inventory });
      const capabilities = yield* options.requestId === undefined
        ? compose
        : compose.pipe(Effect.provideService(ProjectApprovalPrompt, { allowed: false }));
      const target = yield* makeWorkspaceTarget(capabilities);
      const origin = { origin: "native", surface: "cli", repositoryRoot: projectRoot } as const;
      const receipt = yield* client
        .mutate(mutation, (intent, _binding, metadata) =>
          target.mutate({ origin, intent, digest: intentDigest(intent), resume: metadata.resume }),
        )
        .pipe(Effect.catchCause(attachFailureDirectory));
      return yield* finishCreate(receipt, inventory);
    }),
  );
