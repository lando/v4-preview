import type { InertGitHost } from "@lando/git/inert-git";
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
import { canonicalStopRoot } from "../../operations/stop-root.ts";
import type { CompletedStep, StepCommand, StepEvidence } from "../capabilities.ts";
import { workspaceRuntimeRoot } from "./git.ts";

export const performStop = Effect.fnUntraced(function* (
  host: InertGitHost,
  { workspace }: StepCommand<"stop">,
) {
  const root = yield* workspaceRuntimeRoot(host, workspace);
  if (root !== undefined) yield* stopAppAtRoot(root, {}, { workspaceName: workspace.name });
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

export const workspaceDrained = Effect.fnUntraced(
  function* (root: AbsolutePath) {
    if ((yield* canonicalStopRoot(root)) !== root) return false;
    // The start journal is keyed by root, even if nothing has been applied there yet.
    const { pending } = yield* readJournal({ kind: "user", root });
    if (pending !== null && pending.phase !== "completed") return false;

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
