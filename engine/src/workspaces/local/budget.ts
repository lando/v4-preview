import { WorkspaceAdmissionError } from "@lando/sdk/errors";
import { WorkspaceHeadroom } from "@lando/sdk/schema";
import { StateStore } from "@lando/sdk/services";
import { Clock, Effect, Schema } from "effect";
import type { Headroom } from "../capabilities.ts";
import { budgetFor, claimed, effectiveAvailableMemory, exceedsBudget } from "../capacity.ts";
import { failureError } from "../receipts.ts";
import {
  type TargetState,
  type TargetWorkspace,
  WorkspaceResources,
  initialTargetState,
  openWorkspaceTarget,
} from "../state.ts";
import { type TargetLocks, makeTargetLocks } from "../target-locks.ts";
import { sampleHeadroom } from "./headroom.ts";

const BudgetResources = Schema.Struct({
  cpus: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
    description: "CPU units.",
  }),
  memoryBytes: Schema.Natural.annotate({
    description: "Memory in bytes.",
  }),
});

export const WorkspaceBudgetResultSchema = Schema.Struct({
  budget: Schema.optionalKey(BudgetResources).annotate({
    description:
      "Effective CPU and memory budget for local workspaces. Absent when no budget is configured and host detection cannot determine one.",
  }),
  source: Schema.Literals(["configured", "default", "unknown"]).annotate({
    description:
      "Whether the budget was explicitly configured, derived from detected host resources, or could not be determined.",
  }),
  claimed: BudgetResources.annotate({
    description:
      "Resources that local workspaces reserve from the budget. Reserving them limits no container.",
  }),
  expiredClaimed: Schema.optionalKey(BudgetResources).annotate({
    description:
      "Portion of the reserved resources held by expired workspaces that will be reclaimed on the next create or start.",
  }),
  overcommitted: Schema.Boolean.annotate({
    description: "Whether current claims exceed the effective budget.",
  }),
  headroom: WorkspaceHeadroom.annotate({
    description: "Observed host resources and effective available memory.",
  }),
}).annotate({ description: "Local workspace CPU and memory budget, claims, and host headroom." });
export type WorkspaceBudgetResult = typeof WorkspaceBudgetResultSchema.Type;

export type WorkspaceBudgetOptions = {
  readonly cpus?: number;
  readonly memoryBytes?: number;
  readonly reset?: boolean;
};

const detectedDefaultCpus = (sample: Headroom): number | undefined =>
  sample.detectedCpus !== undefined && Number.isSafeInteger(sample.detectedCpus) && sample.detectedCpus >= 1
    ? sample.detectedCpus
    : undefined;

const detectedDefaultMemoryBytes = (sample: Headroom): number | undefined =>
  sample.detectedMemoryBytes !== undefined &&
  Number.isSafeInteger(sample.detectedMemoryBytes) &&
  sample.detectedMemoryBytes >= 512 * 1024 ** 2
    ? Math.floor(sample.detectedMemoryBytes / 2)
    : undefined;

const headroomView = (state: TargetState | null, sample: Headroom): WorkspaceHeadroom => {
  const effective = effectiveAvailableMemory(state?.workspaces ?? [], sample);
  return {
    ...(sample.availableMemoryBytes === undefined
      ? {}
      : { availableMemoryBytes: sample.availableMemoryBytes }),
    ...(effective === undefined ? {} : { effectiveAvailableMemoryBytes: effective }),
    ...(sample.detectedMemoryBytes === undefined ? {} : { detectedMemoryBytes: sample.detectedMemoryBytes }),
    ...(sample.detectedCpus === undefined ? {} : { detectedCpus: sample.detectedCpus }),
    ...(sample.loadAverage1m === undefined ? {} : { loadAverage1m: sample.loadAverage1m }),
  };
};

const reclaimableExpiredClaims = Effect.fnUntraced(function* (
  workspaces: readonly TargetWorkspace[],
  locks: TargetLocks,
  now: number,
) {
  const candidates = workspaces.filter(
    (workspace) =>
      workspace.held &&
      workspace.state === "running" &&
      workspace.expiryStop === undefined &&
      workspace.expiresAtMs !== undefined &&
      workspace.expiresAtMs <= now,
  );
  if (candidates.length === 0) return { cpus: 0, memoryBytes: 0 };
  const reclaimable: TargetWorkspace[] = [];
  for (const workspace of candidates) {
    const busy = yield* Effect.gen(function* () {
      const uses = yield* locks.transients.counts(workspace.id);
      if (Object.values(uses).some((count) => typeof count === "number" && count > 0)) return true;
      return yield* locks.reconciliationContended(workspace.id);
    }).pipe(Effect.catch(() => Effect.succeed(true)));
    if (!busy) reclaimable.push(workspace);
  }
  return claimed(reclaimable);
});

const projectBudget = Effect.fnUntraced(function* (
  state: TargetState | null,
  sample: Headroom,
  locks: TargetLocks,
  now: number,
): Effect.fn.Return<WorkspaceBudgetResult> {
  const workspaces = state?.workspaces ?? [];
  const budget = budgetFor(state, sample);
  const source = state?.budget !== undefined ? "configured" : budget !== undefined ? "default" : "unknown";
  const expired = yield* reclaimableExpiredClaims(workspaces, locks, now);
  return {
    ...(budget === undefined ? {} : { budget }),
    source,
    claimed: claimed(workspaces),
    ...(expired.cpus > 0 || expired.memoryBytes > 0 ? { expiredClaimed: expired } : {}),
    overcommitted: budget !== undefined && exceedsBudget(workspaces, budget),
    headroom: headroomView(state, sample),
  };
});

export const localWorkspaceBudget = Effect.fn("Workspaces.budget")(function* (
  options: WorkspaceBudgetOptions = {},
) {
  const sample = yield* sampleHeadroom;
  const now = yield* Clock.currentTimeMillis;
  const store = yield* StateStore;
  const bucket = yield* openWorkspaceTarget;
  const locks = makeTargetLocks(store, bucket.path);
  if (options.reset !== true && options.cpus === undefined && options.memoryBytes === undefined) {
    return yield* projectBudget(yield* bucket.get, sample, locks, now);
  }
  if (options.reset === true) {
    const existing = yield* bucket.get;
    if (existing === null) return yield* projectBudget(null, sample, locks, now);
  }
  return yield* bucket.mutate((current) =>
    Effect.gen(function* () {
      if (options.reset === true) {
        if (current === null || current.budget === undefined) {
          return { _tag: "Keep" as const, result: yield* projectBudget(current, sample, locks, now) };
        }
        const { budget: _cleared, ...rest } = current;
        return { _tag: "Set" as const, value: rest, result: yield* projectBudget(rest, sample, locks, now) };
      }
      const cpus = options.cpus ?? current?.budget?.cpus ?? detectedDefaultCpus(sample);
      const memoryBytes =
        options.memoryBytes ?? current?.budget?.memoryBytes ?? detectedDefaultMemoryBytes(sample);
      if (cpus === undefined || memoryBytes === undefined) {
        const missing = [
          ...(cpus === undefined ? ["--cpus <n>"] : []),
          ...(memoryBytes === undefined ? ["--memory <size>"] : []),
        ].join(" and ");
        return yield* new WorkspaceAdmissionError({
          reason: "budget-unknown",
          message: "Host resources could not be detected to fill in the omitted workspace budget limit.",
          remediation: `Pass ${missing} with \`lando workspace:budget\` to set an explicit budget.`,
        });
      }
      const nextBudget = { cpus, memoryBytes };
      if (!Schema.is(WorkspaceResources)(nextBudget)) {
        return yield* failureError({ tag: "request", reason: "invalid-state" });
      }
      const unchanged =
        current !== null &&
        current.budget?.cpus === nextBudget.cpus &&
        current.budget.memoryBytes === nextBudget.memoryBytes;
      const nextState: TargetState = { ...(current ?? initialTargetState()), budget: nextBudget };
      const result = yield* projectBudget(nextState, sample, locks, now);
      return unchanged
        ? { _tag: "Keep" as const, result }
        : { _tag: "Set" as const, value: nextState, result };
    }),
  );
});
