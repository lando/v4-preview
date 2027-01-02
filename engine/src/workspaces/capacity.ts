import { unscopedFailureReason } from "@lando/sdk/command-result";
import type { WorkspaceClaim } from "@lando/sdk/schema";
import { Cause, Effect } from "effect";
import type { Headroom, LimitEvidence, WorkspaceTargetCapabilities } from "./capabilities.ts";
import type { WorkspaceIntent } from "./intent.ts";
import type { TargetFailure, TargetState, TargetWorkspace, WorkspaceResources } from "./state.ts";

export const budgetFor = (state: TargetState | null, sample: Headroom): WorkspaceResources | undefined => {
  if (state?.budget) return state.budget;
  const { detectedCpus, detectedMemoryBytes } = sample;
  if (
    detectedCpus === undefined ||
    detectedMemoryBytes === undefined ||
    !Number.isSafeInteger(detectedCpus) ||
    !Number.isSafeInteger(detectedMemoryBytes) ||
    detectedCpus < 1 ||
    detectedMemoryBytes < 512 * 1024 ** 2
  )
    return undefined;
  return {
    cpus: detectedCpus,
    memoryBytes: Math.floor(detectedMemoryBytes / 2),
  };
};

const milliCpus = (cpus: number) => {
  const [whole = "0", fraction = ""] = cpus.toString().split(".");
  return BigInt(whole) * 1000n + BigInt(fraction.padEnd(3, "0"));
};

const accounted = (workspaces: readonly TargetWorkspace[]) =>
  workspaces.reduce(
    (sum, item) =>
      item.held
        ? {
            milliCpus: sum.milliCpus + milliCpus(item.claim.cpus),
            memoryBytes: sum.memoryBytes + item.claim.memoryBytes,
          }
        : sum,
    { milliCpus: 0n, memoryBytes: 0 },
  );

export const claimed = (workspaces: readonly TargetWorkspace[]): WorkspaceResources => {
  const sum = accounted(workspaces);
  return { cpus: Number(sum.milliCpus) / 1000, memoryBytes: sum.memoryBytes };
};

export const exceedsBudget = (
  workspaces: readonly TargetWorkspace[],
  budget: WorkspaceResources,
  incoming?: WorkspaceResources,
): boolean => {
  const sum = accounted(workspaces);
  return (
    sum.milliCpus + milliCpus(incoming?.cpus ?? 0) > milliCpus(budget.cpus) ||
    sum.memoryBytes + (incoming?.memoryBytes ?? 0) > budget.memoryBytes
  );
};

export const capacityWarnings = (state: TargetState, sample: Headroom): readonly string[] => {
  const budget = budgetFor(state, sample);
  return budget !== undefined && exceedsBudget(state.workspaces, budget) ? ["overcommitted"] : [];
};

export const effectiveAvailableMemory = (workspaces: readonly TargetWorkspace[], sample: Headroom) => {
  const available = sample.availableMemoryBytes;
  if (available === undefined || !Number.isFinite(available)) return undefined;
  const pending = claimed(
    workspaces.filter(
      (item) => item.state === "creating" || item.state === "starting" || item.state === "partial",
    ),
  ).memoryBytes;
  return Math.max(0, available - pending);
};

export const capacity = (
  state: TargetState,
  sample: Headroom,
  claim: WorkspaceResources | undefined,
  self?: string,
): TargetFailure | undefined => {
  const budget = budgetFor(state, sample);
  if (budget === undefined || claim === undefined) return { tag: "admission", reason: "budget-unknown" };
  const others = state.workspaces.filter((item) => item.id !== self);
  if (exceedsBudget(others, budget, claim)) {
    return { tag: "admission", reason: "over-budget" };
  }
  const effective = effectiveAvailableMemory(others, sample);
  if (effective !== undefined && effective < claim.memoryBytes) {
    return { tag: "admission", reason: "host-pressure" };
  }
  return undefined;
};

export const sampleForAdmission = (
  sample: WorkspaceTargetCapabilities["sampleHeadroom"],
  claimRequired: boolean,
) => {
  if (sample === undefined) return Effect.succeed({});
  if (claimRequired) return sample;
  return sample.pipe(
    Effect.catchCause((cause) => {
      const reason = unscopedFailureReason(cause);
      // A sample for warnings alone cannot enforce capacity, but is still subject to real failures.
      if (
        reason !== undefined &&
        Cause.isFailReason(reason) &&
        reason.error._tag === "WorkspaceAdmissionError" &&
        (reason.error.reason === "budget-unknown" ||
          reason.error.reason === "over-budget" ||
          reason.error.reason === "host-pressure")
      )
        return Effect.succeed({});
      return Effect.failCause(cause);
    }),
  );
};

/** What limits each container, or would if the provider could. An earlier version made the whole reservation the limit. */
export const effectiveLimits = ({
  cpus,
  memoryBytes,
  limits,
  enforcement,
}: WorkspaceClaim): WorkspaceClaim["limits"] =>
  limits ?? (enforcement === "per-container" ? { cpus, memoryBytes } : undefined);

/** Only what the person asked for is a limit. A default claim is an estimate for the budget. */
export const requestedLimits = ({
  cpus,
  memoryBytes,
}: Pick<Extract<WorkspaceIntent, { method: "create" }>, "cpus" | "memoryBytes">): WorkspaceClaim["limits"] =>
  cpus === undefined && memoryBytes === undefined
    ? undefined
    : {
        ...(cpus === undefined ? {} : { cpus }),
        ...(memoryBytes === undefined ? {} : { memoryBytes }),
      };

export const requestedClaim = (
  state: TargetState,
  intent: WorkspaceIntent,
  sample: Headroom,
): Extract<WorkspaceClaim, { readonly enforcement: "pending" }> | undefined => {
  if (intent.method !== "create") return undefined;
  const budget = budgetFor(state, sample);
  if (budget === undefined) return undefined;
  const limits = requestedLimits(intent);
  return {
    cpus: intent.cpus ?? Math.min(2, budget.cpus),
    memoryBytes: intent.memoryBytes ?? Math.min(4 * 1024 ** 3, budget.memoryBytes),
    ...(limits === undefined ? {} : { limits }),
    enforcement: "pending",
  };
};

/** The claim of an app that runs. With limits it needs evidence of whether the provider applies them. */
export const settledClaim = (
  claim: WorkspaceClaim,
  evidence: LimitEvidence | undefined,
): Exclude<WorkspaceClaim, { readonly enforcement: "pending" }> | undefined => {
  const reserved = { cpus: claim.cpus, memoryBytes: claim.memoryBytes };
  const limits = effectiveLimits(claim);
  if (limits === undefined) return { ...reserved, enforcement: "advisory", enforcementReason: "not-applied" };
  if (evidence === undefined) return undefined;
  return evidence.applied
    ? { ...reserved, limits, enforcement: "per-container" }
    : {
        ...reserved,
        limits,
        enforcement: "advisory",
        enforcementReason: "provider-unsupported",
        provider: evidence.provider,
      };
};
