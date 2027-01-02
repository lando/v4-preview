import type { InertGitHost } from "@lando/git/inert-git";
import { inspectWorkspaceFolder } from "@lando/git/workspace-repository";
import type { AbsolutePath } from "@lando/sdk/schema";
import { RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect, Option } from "effect";
import { userAppRef } from "../../landofile/app-resolution.ts";
import { readJournal } from "../../operations/accelerated-start-journal.ts";
import { withAppMutationLock } from "../../operations/app-mutation-lock.ts";
import { PinnedAppRoot } from "../../operations/app-root-identity.ts";
import { acquireFileSyncEngine } from "../../operations/file-sync-acquire.ts";
import { stopAppAtRoot } from "../../operations/stop.ts";
import { inspectStopFileSync } from "../../operations/stop-internal.ts";
import { appRootExists, canonicalStopRoot } from "../../operations/stop-root.ts";
import type { CompletedStep, StepCommand, StepEvidence } from "../capabilities.ts";
import { workspaceRuntimeRoot } from "./git.ts";

export const performStop = Effect.fnUntraced(function* (
  host: InertGitHost,
  { workspace }: StepCommand<"stop">,
  /** Only `workspace:stop` runs the app's own steps. One of them could keep a removal from ever going on. */
  authoredSteps: boolean,
) {
  const root = yield* workspaceRuntimeRoot(host, workspace);
  if (root !== undefined) {
    const runEvents =
      authoredSteps &&
      workspace.checkout !== undefined &&
      (yield* inspectWorkspaceFolder(workspace.checkout, workspace.id)) === "present";
    yield* stopAppAtRoot(
      root,
      {},
      { workspaceName: workspace.name, ...(runEvents ? {} : { authoredSteps: false }) },
    );
  }
  return { step: "stop" } satisfies CompletedStep;
});

export const stopEvidence = Effect.fnUntraced(
  function* (host: InertGitHost, { workspace }: StepCommand<"stop">) {
    const unknown = { outcome: "unknown" } as const;
    const root = yield* workspaceRuntimeRoot(host, workspace);
    if (root === undefined) return { outcome: "not-applied" } as const;
    if ((yield* canonicalStopRoot(root)) !== root) return unknown;
    return yield* withAppMutationLock(
      { kind: "user", id: root, root },
      Effect.map(
        Effect.serviceOption(PinnedAppRoot),
        (pinned): StepEvidence =>
          Option.isSome(pinned) && pinned.value.canonicalRoot === root
            ? { outcome: "incomplete", step: "stop" }
            : unknown,
      ),
    );
  },
  Effect.orElseSucceed(() => ({ outcome: "unknown" }) as const),
);

/** Finishes the stop of an interrupted attempt. Holding the lock proves that nothing of that attempt still runs. */
export const resolveStop = Effect.fnUntraced(
  function* (host: InertGitHost, command: StepCommand<"stop">) {
    const root = yield* workspaceRuntimeRoot(host, command.workspace);
    const stop = performStop(host, command, false);
    const completed = yield* root === undefined
      ? stop
      : withAppMutationLock({ kind: "user", id: root, root }, stop);
    return { outcome: "complete", completed } as const;
  },
  Effect.orElseSucceed(() => ({ outcome: "unknown" }) as const),
);

/** Whether a killed `create` or `start` left file sync halfway. Only Lando's own runtime on Windows has any. */
export const startIsUnfinished = Effect.fnUntraced(function* (root: AbsolutePath) {
  const { pending } = yield* readJournal({ kind: "user", root });
  return pending !== null && pending.phase !== "completed" ? pending : undefined;
});

export const workspaceDrained = Effect.fnUntraced(
  function* (root: AbsolutePath) {
    if ((yield* canonicalStopRoot(root)) !== root) return false;
    // The start journal is keyed by root, even if nothing has been applied there yet.
    const unfinished = yield* startIsUnfinished(root);
    if (unfinished !== undefined) {
      // With the folder gone there is nothing left to sync into. Destroying the app keeps the copies.
      if (yield* appRootExists(root)) return false;
      const engine = yield* acquireFileSyncEngine(unfinished.engineId);
      const app = { kind: "user", id: unfinished.appId, root } as const;
      return (yield* engine.listSessions({ app })).length === 0;
    }

    const registry = yield* RuntimeProviderRegistry;
    const plan = yield* registry.resolveAppliedPlan(root, undefined, "exact");
    if (plan === undefined) return true;
    const app = userAppRef(plan);
    const provider = yield* registry.select(plan);
    const runtime = (yield* provider.getStatus).state;
    const { appliedFileSync, bundle } = yield* inspectStopFileSync(
      { phase: "applied", app, root, plan },
      provider,
      runtime,
    );
    if (appliedFileSync.status === "ordinary") return true;
    if (appliedFileSync.status !== "accelerated" && runtime === "idle" && bundle?.kind === "ordinary")
      return true;
    const engineId =
      appliedFileSync.status === "accelerated"
        ? appliedFileSync.engineId
        : runtime === "idle" && bundle?.kind === "accelerated"
          ? bundle.id
          : undefined;
    if (engineId === undefined) return false;
    const engine = yield* acquireFileSyncEngine(engineId);
    if (engine.id !== engineId || !(yield* engine.isAvailable)) return false;
    const sessions = yield* engine.listSessions({ app });
    if (engine.appLifecycle === undefined) return sessions.length === 0;
    const phase = yield* engine.appLifecycle.disposalPhase(app);
    switch (phase) {
      case "drained":
        return true;
      case "active":
      case "disposing":
        return false;
      case "absent":
      case "completed":
        return sessions.length === 0;
      default:
        return phase satisfies never;
    }
  },
  Effect.orElseSucceed(() => false),
);
