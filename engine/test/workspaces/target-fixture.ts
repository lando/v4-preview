import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GitWorktreePin } from "@lando/git/worktree-pin";
import { resolveLandoRoots } from "@lando/paths";
import { layerAt } from "@lando/state-store";
import { Effect, Layer, type Scope } from "effect";
import type {
  CompletedStep,
  StepCommand,
  StopEvidence,
  WorkspaceCapabilityError,
  WorkspaceGitCapability,
  WorkspaceLifecycleCapability,
  WorkspaceOrigin,
  WorkspaceTargetCapabilities,
} from "../../src/workspaces/capabilities.ts";
import { type WorkspaceIntent, intentDigest } from "../../src/workspaces/intent.ts";
import {
  type TargetWorkspace,
  type WorkspaceStep,
  workspaceInstallationId,
} from "../../src/workspaces/state.ts";
import { makeWorkspaceTarget } from "../../src/workspaces/target.ts";

const GiB = 1024 ** 3;
export const commit = "a".repeat(40);
export const worktreePin = (root: string, inode = "1"): GitWorktreePin => {
  const gitDir = join(root, ".git");
  const identity = { inode, birthtime: "1" };
  return {
    root,
    gitDir,
    commonDir: gitDir,
    rootIdentity: identity,
    gitDirIdentity: identity,
    commonDirIdentity: identity,
  };
};
export const fixture = (
  settings: {
    readonly before?: (
      command: StepCommand<WorkspaceStep>,
    ) => Effect.Effect<void, WorkspaceCapabilityError, Scope.Scope>;
    readonly after?: (
      command: StepCommand<WorkspaceStep>,
    ) => Effect.Effect<void, WorkspaceCapabilityError, Scope.Scope>;
    readonly guards?: WorkspaceLifecycleCapability["guardRemoval"];
    readonly observe?: (
      workspace: TargetWorkspace,
    ) => ReturnType<WorkspaceLifecycleCapability["observe"]> | undefined;
    readonly missing?: boolean;
    readonly availableMemoryBytes?: number;
    readonly detectedCpus?: number;
    readonly detectedMemoryBytes?: number;
    readonly missingCommit?: string;
    readonly probeSource?: WorkspaceGitCapability["probeSource"];
    readonly quarantine?: WorkspaceGitCapability["quarantine"];
    readonly head?: WorkspaceGitCapability["head"];
    readonly resolveAgent?: WorkspaceTargetCapabilities["resolveAgent"];
    readonly resolveMaintenanceStop?: WorkspaceLifecycleCapability["resolveMaintenanceStop"];
    readonly evidence?: (
      command: StepCommand<WorkspaceStep>,
    ) => ReturnType<WorkspaceLifecycleCapability["evidence"]> | undefined;
    readonly uncertainEvidenceFor?: WorkspaceStep | ((step: WorkspaceStep) => boolean);
    readonly stoppedDrained?: boolean;
  } = {},
) =>
  Effect.gen(function* () {
    const root = yield* Effect.acquireRelease(
      Effect.promise(() => mkdtemp(join(tmpdir(), "lando-workspace-target-"))),
      (root) => Effect.promise(() => rm(root, { recursive: true, force: true })),
    );
    const roots = resolveLandoRoots({ userDataRoot: root });
    const storeContext = yield* Layer.build(layerAt(roots));
    const repository = worktreePin(join(root, "repo"));
    const running = new Set<string>();
    const effects = new Map<string, CompletedStep>();
    const checkouts = new Set<string>();
    const deleted = new Set<string>();
    const perform = (command: StepCommand<WorkspaceStep>) =>
      Effect.gen(function* () {
        if (settings.before) yield* settings.before(command);
        if (effects.has(command.entry.token))
          return yield* Effect.die(new Error("The same external step was performed twice."));
        const id = command.workspace.id;
        const step = command.entry.step;
        let completed: CompletedStep;
        switch (step) {
          case "checkout":
            if (checkouts.has(id)) return yield* Effect.die(new Error("The checkout already exists."));
            checkouts.add(id);
            completed = { step, checkout: worktreePin(join(root, `tree-${id}`)) };
            break;
          case "activate":
            running.add(id);
            completed = {
              step,
              activation: {
                trust: "none-required",
                services: ["app"],
                limits: { provider: "test", applied: true },
                routes: ["https://user:token@demo.test/?token=unseen"],
              },
            };
            break;
          case "stop":
            running.delete(id);
            completed = { step };
            break;
          case "destroy":
            deleted.add(id);
            completed = { step };
            break;
          case "prune":
            checkouts.delete(id);
            completed = { step };
            break;
        }
        effects.set(command.entry.token, completed);
        if (settings.after) yield* settings.after(command);
        return completed;
      });
    const recorded = (command: StepCommand<WorkspaceStep>): Effect.Effect<StopEvidence> =>
      Effect.sync(() => {
        const { step, token } = command.entry;
        const uncertain = settings.uncertainEvidenceFor;
        if (typeof uncertain === "function" ? uncertain(step) : step === uncertain) {
          return { outcome: "unknown" } as const;
        }
        const completed = effects.get(token);
        return completed === undefined
          ? ({ outcome: "not-applied" } as const)
          : ({ outcome: "complete", completed } as const);
      });
    const evidence: WorkspaceLifecycleCapability["evidence"] = (command) =>
      settings.evidence?.(command) ?? recorded(command);
    const lifecycle: WorkspaceLifecycleCapability = {
      perform,
      evidence,
      resolveMaintenanceStop: settings.resolveMaintenanceStop ?? recorded,
      observe: (item) =>
        settings.observe?.(item) ??
        Effect.sync(() =>
          running.has(item.id)
            ? { runtime: "running" }
            : checkouts.has(item.id)
              ? { runtime: "stopped", drained: settings.stoppedDrained ?? true }
              : { runtime: "absent", drained: true },
        ),
      guardRemoval:
        settings.guards ?? (() => Effect.succeed({ _tag: "Inspected", inspectionDigest: "b".repeat(64) })),
      authorizeStart: () => Effect.void,
      authorizeUse: () => Effect.succeed({ check: Effect.succeed(true) }),
    };
    const git: WorkspaceGitCapability = {
      repository: () => Effect.succeed(repository),
      probeSource:
        settings.probeSource ??
        ((_, oid) =>
          Effect.sync(() =>
            oid === settings.missingCommit ? { objects: "missing", have: [commit] } : { objects: "present" },
          )),
      quarantine: settings.quarantine ?? ((input) => Effect.succeed({ path: input.transfer.stage })),
      head: settings.head ?? (() => Effect.succeed(commit)),
    };
    const capabilities: WorkspaceTargetCapabilities = {
      ...(settings.missing ? {} : { lifecycle, git }),
      ...(settings.resolveAgent === undefined ? {} : { resolveAgent: settings.resolveAgent }),
      sampleHeadroom: Effect.sync(() => ({
        availableMemoryBytes: settings.availableMemoryBytes ?? 12 * GiB,
        detectedCpus: settings.detectedCpus ?? 8,
        detectedMemoryBytes: settings.detectedMemoryBytes ?? 32 * GiB,
      })),
    };
    const target = yield* makeWorkspaceTarget(capabilities).pipe(Effect.provide(storeContext));
    const installationId = yield* workspaceInstallationId.pipe(Effect.provide(storeContext));
    const origin: WorkspaceOrigin = { origin: "native", surface: "cli", repositoryRoot: repository.root };
    const scope = { installationId, projectId: "project" };
    const machine = { alias: "local", installationId };
    const create = (id: string): Extract<WorkspaceIntent, { method: "create" }> => ({
      requestId: `create-${id}`,
      workspaceId: id,
      name: id,
      method: "create",
      generation: 0,
      scope,
      machine,
      commit,
      noTransfer: true,
      maxTransferBytes: 32 * 1024 ** 2,
    });
    const run = (intent: WorkspaceIntent, provenance: WorkspaceOrigin = origin) =>
      target.mutate({ origin: provenance, intent, digest: intentDigest(intent) });
    return {
      target,
      root,
      scope,
      origin,
      machine,
      create,
      run,
      repository,
      running,
      checkouts,
      deleted,
      storeContext,
    };
  });
