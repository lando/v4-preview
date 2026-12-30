import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveLandoRoots } from "@lando/paths";
import { layerAt } from "@lando/state-store";
import { Effect, Layer, type Scope } from "effect";
import type {
  CompletedStep,
  StepCommand,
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
    readonly missingCommit?: string;
    readonly probeSource?: WorkspaceGitCapability["probeSource"];
    readonly quarantine?: WorkspaceGitCapability["quarantine"];
    readonly head?: WorkspaceGitCapability["head"];
    readonly resolveAgent?: WorkspaceTargetCapabilities["resolveAgent"];
    readonly resolveMaintenanceStop?: WorkspaceLifecycleCapability["resolveMaintenanceStop"];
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
    const repository = {
      root: join(root, "repo"),
      commonDir: join(root, "repo", ".git"),
      directoryIdentity: "main",
    };
    const running = new Set<string>();
    const effects = new Map<string, CompletedStep>();
    const worktrees = new Set<string>();
    const deleted = new Set<string>();
    const imported = new Set<string>();
    const perform = (command: StepCommand<WorkspaceStep>) =>
      Effect.gen(function* () {
        if (settings.before) yield* settings.before(command);
        if (effects.has(command.entry.token))
          return yield* Effect.die(new Error("The same external step was performed twice."));
        const id = command.workspace.id;
        const step = command.entry.step;
        let completed: CompletedStep;
        switch (step) {
          case "worktree":
            if (worktrees.has(id)) return yield* Effect.die(new Error("Worktree already exists."));
            worktrees.add(id);
            completed = {
              step,
              worktree: {
                root: join(root, `tree-${id}`),
                gitDir: join(repository.commonDir, "worktrees", id),
                registrationIdentity: id,
                directoryIdentity: id,
                branch: `lando/workspace/${command.workspace.name}-${id.replace(/^ws_/u, "").slice(0, 8).toLowerCase()}`,
              },
            };
            break;
          case "activate":
            running.add(id);
            completed = {
              step,
              activation: {
                enforcement: "per-container",
                trust: "none-required",
                services: ["app"],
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
            worktrees.delete(id);
            completed = { step };
            break;
          case "import":
            imported.add(command.workspace.commit);
            completed = { step };
            break;
          case "clear-staging":
            completed = { step };
            break;
        }
        effects.set(command.entry.token, completed);
        if (settings.after) yield* settings.after(command);
        return completed;
      });
    const evidence = (command: StepCommand<WorkspaceStep>) =>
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
    const lifecycle: WorkspaceLifecycleCapability = {
      perform,
      evidence,
      resolveMaintenanceStop: settings.resolveMaintenanceStop ?? evidence,
      observe: (item) =>
        settings.observe?.(item) ??
        Effect.sync(() =>
          running.has(item.id)
            ? { runtime: "running" }
            : worktrees.has(item.id)
              ? { runtime: "stopped", drained: settings.stoppedDrained ?? true }
              : { runtime: "absent", drained: true },
        ),
      guardRemoval:
        settings.guards ?? (() => Effect.succeed({ _tag: "Inspected", inspectionDigest: "b".repeat(64) })),
      authorizeStart: () => Effect.void,
      authorizeUse: () => Effect.succeed({ check: Effect.succeed(true) }),
    };
    const git: WorkspaceGitCapability = {
      perform,
      evidence,
      repository: () => Effect.succeed(repository),
      probeSource:
        settings.probeSource ??
        ((_, oid) =>
          Effect.sync(() =>
            oid === settings.missingCommit && !imported.has(oid)
              ? { objects: "missing", have: [commit] }
              : { objects: "present" },
          )),
      quarantine: settings.quarantine ?? ((input) => Effect.succeed({ path: input.transfer.stage })),
      head: settings.head ?? (() => Effect.succeed(commit)),
    };
    const capabilities: WorkspaceTargetCapabilities = {
      ...(settings.missing ? {} : { lifecycle, git }),
      ...(settings.resolveAgent === undefined ? {} : { resolveAgent: settings.resolveAgent }),
      sampleHeadroom: Effect.sync(() => ({
        availableMemoryBytes: settings.availableMemoryBytes ?? 12 * GiB,
        detectedCpus: 8,
        detectedMemoryBytes: 32 * GiB,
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
      worktrees,
      deleted,
      storeContext,
    };
  });
