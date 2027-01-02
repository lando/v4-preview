import { join } from "node:path";
import { GitRepositoryError } from "@lando/git/repository-error";
import { inspectWorkspaceFolder } from "@lando/git/workspace-repository";
import { recheckGitWorktreePin } from "@lando/git/worktree-pin";
import { presentLandofileLayers } from "@lando/landofile/layers";
import { isProviderError } from "@lando/redaction/provider-error";
import { mapFailures } from "@lando/sdk/command-result";
import {
  type AppResolveError,
  AppWorktreeError,
  HostApprovalRequiredError,
  LandoCommandError,
  NoProviderInstalledError,
  WorkspaceNotStartedError,
  WorkspaceSourceError,
} from "@lando/sdk/errors";
import { AbsolutePath, type AppPlan } from "@lando/sdk/schema";
import {
  type AppPlannerError,
  FileSystem,
  type ProviderError,
  type ProviderSelectionError,
  RuntimeProviderRegistry,
  StateStore,
  type UserLandofileError,
} from "@lando/sdk/services";
import { Effect, Option } from "effect";
import { withTargetPlan } from "../../landofile/app-resolution.ts";
import type { StartExecution } from "../../operations/app-activation.ts";
import { withAppMutationLock } from "../../operations/app-mutation-lock.ts";
import { PinnedAppRoot } from "../../operations/app-root-identity.ts";
import {
  planWorktreeStart,
  resolveWorktreeStart,
  selectWorktreeStart,
} from "../../operations/worktree-profile.ts";
import { inWorktreeTarget, pinWorktreeTarget } from "../../operations/worktree-repository.ts";
import { WORKTREE_ISOLATION_PLAN_KEY, decodeWorktreeIsolation } from "../../planner/worktree-isolation.ts";
import {
  ProjectApprovalPrompt,
  ProjectApprovalRootPin,
  confirmProjectHostApproval,
  declinedApprovalMessage,
  declinedApprovalRemediation,
} from "../../project-approval/authorize.ts";
import { planExposureGrants } from "../../project-approval/exposure.ts";
import { makeHostApprovalStore } from "../../project-approval/store.ts";
import { admitProjectTypeScript } from "../../project-approval/typescript.ts";
import { prepareProvider } from "../../providers/prepared.ts";
import { hostProxyEligibleServices } from "../../subsystems/host-proxy/worker-service-plan.ts";
import type {
  CompletedStep,
  StepCommand,
  StepEvidence,
  WorkspaceActivationError,
  WorkspaceCapabilityError,
} from "../capabilities.ts";
import { isolationSlug } from "../folder.ts";
import { localApprovalMessage } from "../guidance.ts";
import type { TargetWorkspace } from "../state.ts";
import { remediationOr } from "./errors.ts";
import { appPluginsError } from "./git.ts";
import { applyWorkspaceResourceCeiling, providerSupportsResourceCeilings } from "./resource-ceilings.ts";

export type WorktreeStart = NonNullable<Effect.Success<ReturnType<typeof resolveWorktreeStart>>>;

export type WorkspaceStartApp<R = never> = (
  launch: WorktreeStart,
  execution?: StartExecution,
) => Effect.Effect<void, WorkspaceActivationError, R>;

const rewriteApproval = (
  error: HostApprovalRequiredError,
  root: AbsolutePath,
  name: string,
): HostApprovalRequiredError => {
  if (error.appRoot !== String(root)) return error;
  const declined =
    error.message === declinedApprovalMessage && error.remediation === declinedApprovalRemediation;
  const review = error.remediation.includes("app:trust");
  const retry = `Run \`lando workspace:start ${name}\` in a terminal.`;
  const correction = error.remediation
    .replace(/, then run the command again\.$/u, ".")
    .replace(/^Run the command again\b[^.]*\.$/u, "");
  return new HostApprovalRequiredError({
    appRoot: error.appRoot,
    items: error.items,
    message: review || declined ? localApprovalMessage : error.message,
    remediation: review || declined || correction === "" ? retry : `${correction} ${retry}`,
  });
};

const noServices = (name: string) => ({
  message: "This app has no services that start without a profile.",
  remediation: `Add a service without \`profiles\` to the workspace's Landofile, then run \`lando workspace:start ${name}\` again.`,
});

/** A worktree error's own advice is about worktrees and `--profile`, which a workspace doesn't have. */
const worktreeFailure = ({ reason, message }: AppWorktreeError, name: string) => {
  const retry = `then run \`lando workspace:start ${name}\` again.`;
  switch (reason) {
    case "no-active-services":
      return noServices(name);
    case "inactive-dependency":
      return {
        message,
        remediation: `A workspace starts only services without \`profiles\`. In the workspace's Landofile, remove \`profiles\` from the service it depends on, or remove the dependency, ${retry}`,
      };
    default:
      return { message, remediation: `Fix the reported problem in the workspace folder, ${retry}` };
  }
};

type AuthorizeFailure =
  | AppWorktreeError
  | GitRepositoryError
  | WorkspaceSourceError
  | HostApprovalRequiredError
  | LandoCommandError
  | AppResolveError
  | AppPlannerError
  | ProviderError
  | ProviderSelectionError
  | UserLandofileError;

const authorizeFailure = (
  error: AuthorizeFailure,
  root: AbsolutePath,
  workspace: TargetWorkspace,
): WorkspaceCapabilityError => {
  if (error instanceof HostApprovalRequiredError) return rewriteApproval(error, root, workspace.name);
  if (
    error instanceof GitRepositoryError ||
    error instanceof WorkspaceSourceError ||
    error instanceof NoProviderInstalledError ||
    isProviderError(error)
  )
    return error;
  if (error instanceof AppWorktreeError)
    return new WorkspaceNotStartedError({
      reason: "start-failed",
      ...worktreeFailure(error, workspace.name),
    });
  return new WorkspaceNotStartedError({
    reason: "start-failed",
    message: error.message,
    remediation: remediationOr(
      error,
      `Fix the reported problem, then run \`lando workspace:start ${workspace.name}\` again.`,
    ),
  });
};

/** From here on `--trust-project` answers for this folder too, in a command that carries it. */
const trustRoot = Effect.fnUntraced(function* (root: AbsolutePath) {
  (yield* ProjectApprovalPrompt)?.trustedRoots?.add(String(root));
});

/** Ask about the folder's TypeScript layers, which nothing may read before. */
export const admitTypeScriptLayers = Effect.fnUntraced(function* (root: AbsolutePath) {
  yield* trustRoot(root);
  const layers = yield* presentLandofileLayers(String(root));
  const files = layers.filter(({ filePath }) => filePath.endsWith(".ts")).map(({ filePath }) => filePath);
  yield* admitProjectTypeScript(String(root), files, confirmProjectHostApproval);
});

const requireWorkspaceFolder = Effect.fnUntraced(function* (workspace: TargetWorkspace) {
  const checkout = workspace.checkout;
  if (checkout === undefined)
    return yield* Effect.die(new Error("Workspace activation requires a checkout."));
  yield* recheckGitWorktreePin(checkout);
  const files = yield* FileSystem;
  const plugins = join(checkout.root, ".lando", "plugins");
  const present = yield* files.lstat(plugins).pipe(
    Effect.as(true),
    Effect.catchTag("FileNotFoundError", () => Effect.succeed(false)),
    Effect.catch((error) =>
      Effect.fail(
        new GitRepositoryError({
          reason: "git-failed",
          message: `Lando could not check .lando in the workspace folder: ${error.message}`,
          remediation: `Fix the reported problem with .lando in the workspace folder, then run \`lando workspace:start ${workspace.name}\` again.`,
        }),
      ),
    ),
  );
  if (present)
    return yield* appPluginsError(
      "The workspace folder contains .lando/plugins, which a workspace does not allow.",
    );
  return AbsolutePath.make(checkout.root);
});

const workspacePlanRefusal = (plan: AppPlan, workspace: TargetWorkspace) => {
  const slug = isolationSlug(workspace.name, workspace.id);
  const markerRemediation = `Undo the change to .lando.local.yml in the workspace folder, then run \`lando workspace:start ${workspace.name}\` again.`;
  const { isolation } = decodeWorktreeIsolation(plan.extensions[WORKTREE_ISOLATION_PLAN_KEY]);
  if (isolation === undefined || isolation.workspace !== workspace.id || isolation.slug !== slug)
    return new LandoCommandError({
      message: "The workspace's .lando.local.yml no longer belongs to this workspace.",
      remediation: markerRemediation,
    });
  if (!plan.name.endsWith(`-${slug}`))
    return new LandoCommandError({
      message: "The workspace's Landofile gives the app another name.",
      remediation: `In the workspace folder, undo any change to \`name\` in .lando.local.yml and remove \`name\` from .lando.user.yml or .lando.user.ts, then run \`lando workspace:start ${workspace.name}\` again.`,
    });
  if (hostProxyEligibleServices(plan).length > 0)
    return new LandoCommandError({
      message:
        "The workspace's containers would get access to lando on the host, which a workspace does not allow.",
      remediation: markerRemediation,
    });
  return undefined;
};

/**
 * The plan a workspace starts from, refused when the workspace must not run it. An approval question can
 * stay open for any time, so the folder is checked again after the caller's question and after the plan's.
 */
const planWorkspace = Effect.fnUntraced(function* (
  root: AbsolutePath,
  workspace: TargetWorkspace,
  mode: "start" | "check",
) {
  yield* requireWorkspaceFolder(workspace);
  const launch = yield* resolveWorktreeStart(root, [], mode);
  yield* requireWorkspaceFolder(workspace);
  if (launch === undefined) return yield* new LandoCommandError(noServices(workspace.name));
  const refusal = workspacePlanRefusal(launch.target.plan, workspace);
  if (refusal !== undefined) return yield* refusal;
  return launch;
});

const activationFailure = (
  error: WorkspaceActivationError | AppWorktreeError,
  root: AbsolutePath,
  workspace: TargetWorkspace,
): WorkspaceActivationError => {
  if (error instanceof HostApprovalRequiredError) return rewriteApproval(error, root, workspace.name);
  return error instanceof AppWorktreeError
    ? new LandoCommandError(worktreeFailure(error, workspace.name))
    : error;
};

/** What let the app that just started use the host. */
const activatedTrust = Effect.fnUntraced(function* (root: AbsolutePath, plan: AppPlan) {
  const store = yield* makeHostApprovalStore(yield* StateStore);
  const grants = yield* planExposureGrants(plan).pipe(Effect.orElseSucceed(() => []));
  if ((yield* store.missing(String(root), grants)).length > 0) return "inherited";
  return (yield* store.listRoots).includes(String(root)) ? "workspace-approved" : "none-required";
});

export const activateEvidence = Effect.fnUntraced(
  function* ({ workspace }: StepCommand<"activate">) {
    const unknown = { outcome: "unknown" } as const;
    const checkout = workspace.checkout;
    if (checkout === undefined) return unknown;
    const { root } = checkout;
    return yield* withAppMutationLock(
      { kind: "user", id: root, root },
      Effect.gen(function* (): Effect.fn.Return<StepEvidence, GitRepositoryError> {
        const pinned = yield* Effect.serviceOption(PinnedAppRoot);
        if (Option.isNone(pinned) || pinned.value.canonicalRoot !== root) return unknown;
        const checked = yield* recheckGitWorktreePin(checkout);
        return (yield* inspectWorkspaceFolder(checked, workspace.id)) === "present"
          ? { outcome: "incomplete", step: "activate" }
          : unknown;
      }),
    );
  },
  Effect.orElseSucceed(() => ({ outcome: "unknown" }) as const),
);

export const performActivate = Effect.fnUntraced(function* <R>(
  command: StepCommand<"activate">,
  start: WorkspaceStartApp<R>,
) {
  const { workspace } = command;
  const root = yield* requireWorkspaceFolder(workspace);
  const projectRoot = AbsolutePath.make(workspace.repository.root);
  const steps = Effect.gen(function* () {
    yield* admitTypeScriptLayers(root);
    yield* requireWorkspaceFolder(workspace);
    const selection = yield* selectWorktreeStart(root, [], "start");
    yield* requireWorkspaceFolder(workspace);
    if (Object.keys(selection.selected.services).length === 0)
      return yield* new LandoCommandError(noServices(workspace.name));
    const previewRefusal = workspacePlanRefusal(selection.preview.plan, workspace);
    if (previewRefusal !== undefined) return yield* previewRefusal;

    // Launch any idle runtime before observing live cgroup support and planning for create.
    const registry = yield* RuntimeProviderRegistry;
    const initialProvider = yield* registry.select(selection.preview.plan);
    yield* prepareProvider(initialProvider);
    const liveProvider = yield* registry.select(selection.preview.plan.provider);

    const planned = yield* planWorktreeStart(selection);
    yield* requireWorkspaceFolder(workspace);
    if (planned === undefined) return yield* new LandoCommandError(noServices(workspace.name));
    const refusal = workspacePlanRefusal(planned.target.plan, workspace);
    if (refusal !== undefined) return yield* refusal;

    const finalProvider =
      planned.target.plan.provider === selection.preview.plan.provider
        ? liveProvider
        : yield* Effect.gen(function* () {
            const switched = yield* registry.select(planned.target.plan.provider);
            yield* prepareProvider(switched);
            return yield* registry.select(planned.target.plan.provider);
          });
    const enforced = providerSupportsResourceCeilings(finalProvider.capabilities);
    const ceiling = { cpus: workspace.claim.cpus, memoryBytes: workspace.claim.memoryBytes };
    const launch = enforced
      ? {
          ...planned,
          target: withTargetPlan(planned.target, applyWorkspaceResourceCeiling(planned.target.plan, ceiling)),
        }
      : planned;
    yield* start(
      launch,
      enforced ? { transformPlan: (plan) => applyWorkspaceResourceCeiling(plan, ceiling) } : undefined,
    );
    const trust = yield* activatedTrust(root, launch.target.plan);
    const services =
      launch.services ?? Object.values(launch.target.plan.services).map(({ name }) => String(name));
    return {
      step: "activate",
      activation: enforced
        ? {
            enforcement: "per-container",
            trust,
            services,
          }
        : {
            enforcement: "advisory",
            enforcementReason: "provider-unsupported",
            trust,
            services,
          },
    } satisfies CompletedStep;
  });
  return yield* pinWorktreeTarget(projectRoot, root).pipe(
    Effect.flatMap((target) =>
      inWorktreeTarget(target, steps).pipe(Effect.provideService(ProjectApprovalRootPin, undefined)),
    ),
    mapFailures((error) => activationFailure(error, root, workspace)),
  );
});

export const authorizeStart = Effect.fnUntraced(function* (workspace: TargetWorkspace) {
  const root = yield* requireWorkspaceFolder(workspace);
  const projectRoot = AbsolutePath.make(workspace.repository.root);
  const running = workspace.state === "running";
  const check = Effect.gen(function* () {
    const plan = planWorkspace(root, workspace, "check");
    if (!running)
      return yield* plan.pipe(
        Effect.provideService(ProjectApprovalPrompt, { allowed: false }),
        Effect.asVoid,
      );
    // Undoing an edited override is no help while the running containers already have the access it gave them.
    const applied = yield* (yield* RuntimeProviderRegistry).resolveAppliedPlan(root, undefined, "exact");
    if (applied !== undefined && hostProxyEligibleServices(applied).length > 0)
      return yield* new LandoCommandError({
        message:
          "The running workspace's containers have access to lando on the host, which a workspace does not allow.",
        remediation: `Run \`lando workspace:stop ${workspace.name}\`, then \`lando workspace:start ${workspace.name}\`.`,
      });
    yield* admitTypeScriptLayers(root);
    return yield* plan.pipe(Effect.asVoid);
  });
  return yield* pinWorktreeTarget(projectRoot, root).pipe(
    Effect.flatMap((target) =>
      inWorktreeTarget(target, check).pipe(Effect.provideService(ProjectApprovalRootPin, undefined)),
    ),
    mapFailures((error) => authorizeFailure(error, root, workspace)),
  );
});
