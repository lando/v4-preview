import { Schema } from "effect";

// ==== Placement and claims
// A quote describes capacity. Only admission fixes the workspace's claim.

export const identifier = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u));
export const machine = identifier.annotate({ description: "Machine alias, or local for this installation." });
const nonnegative = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0));

const machineDenialCodes = [
  "unsupported-version",
  "not-offered",
  "stale-offer",
  "revoked",
  "not-permitted",
  "unknown-workspace",
] as const;
export const workspaceMachineDenial = Schema.Literals(machineDenialCodes);

export const WorkspaceHeadroom = Schema.Struct({
  availableMemoryBytes: Schema.optionalKey(Schema.Natural).annotate({
    description: "Available memory reported by the host, in bytes.",
  }),
  effectiveAvailableMemoryBytes: Schema.optionalKey(Schema.Natural).annotate({
    description: "Available bytes after reserving memory for pending starts, never below zero.",
  }),
  detectedMemoryBytes: Schema.optionalKey(Schema.Natural).annotate({
    description: "Total physical memory detected on the host, in bytes.",
  }),
  detectedCpus: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
    description: "Number of logical CPUs detected on the host.",
  }),
  loadAverage1m: Schema.optionalKey(nonnegative).annotate({ description: "One-minute host load average." }),
}).annotate({ description: "Host measurements at quote or admission time, omitting unknown readings." });
export type WorkspaceHeadroom = typeof WorkspaceHeadroom.Type;

const claimResources = {
  cpus: Schema.Finite.check(Schema.isGreaterThan(0), Schema.isMultipleOf(0.001)).annotate({
    description: "CPU units reserved for this workspace, to three decimal places.",
  }),
  memoryBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(256 * 1024 * 1024)).annotate({
    description: "Memory reserved for this workspace, in bytes (at least 256 MiB).",
  }),
};

export const WorkspaceClaim = Schema.Union([
  Schema.Struct({
    ...claimResources,
    enforcement: Schema.Literals(["pending", "per-container"]).annotate({
      description: "Whether the provider check is pending or each container has a ceiling.",
    }),
    enforcementReason: Schema.optionalKey(Schema.Never).annotate({
      description: "Only advisory claims carry an enforcement reason.",
    }),
  }),
  Schema.Struct({
    ...claimResources,
    enforcement: Schema.Literal("advisory").annotate({ description: "Budget accounting only." }),
    enforcementReason: Schema.Literals(["provider-unsupported", "not-applied"]).annotate({
      description:
        "provider-unsupported: the provider cannot enforce container ceilings. not-applied: Lando applies no ceiling yet.",
    }),
  }),
]).annotate({ description: "Resources reserved at first admission and how the provider enforces them." });
export type WorkspaceClaim = typeof WorkspaceClaim.Type;

const resources = Schema.Struct({
  cpus: nonnegative.annotate({ description: "CPU units." }),
  memoryBytes: Schema.Natural.annotate({ description: "Memory in bytes." }),
});
const isMachineDenial = Schema.is(workspaceMachineDenial);
const candidate = {
  machine,
  reason: Schema.NonEmptyString.check(
    Schema.makeFilter((reason) => !isMachineDenial(reason), {
      expected: "a reason other than a target denial code",
      toJsonSchema: () => ({ not: { enum: [...machineDenialCodes] } }),
    }),
  ).annotate({ description: "Why the machine received this verdict." }),
};
const capacity = {
  budget: resources.annotate({ description: "Installation-wide workspace budget." }),
  claimed: resources.annotate({ description: "Resources already reserved." }),
  reclaimable: resources.annotate({ description: "Resources reconciliation could release." }),
  requested: Schema.Struct(claimResources).annotate({ description: "Claim with target defaults applied." }),
  headroom: Schema.optionalKey(WorkspaceHeadroom),
};
const deniedCapacity = Schema.optionalKey(Schema.Never).annotate({
  description: "A target denial does not disclose capacity figures.",
});
const placementCandidate = Schema.Union([
  Schema.Struct({
    ...candidate,
    verdict: Schema.Literals(["fits", "fits-after-reconcile", "refused"]).annotate({
      description: "Whether the request fits now, would fit after reconciliation, or cannot fit.",
    }),
    ...capacity,
  }),
  Schema.Struct({
    machine,
    verdict: Schema.Literal("refused").annotate({ description: "The machine answered but could not quote." }),
    reason: Schema.Literal("budget-unknown").annotate({
      description: "The machine could not determine its budget or the defaulted request.",
    }),
    budget: Schema.optionalKey(capacity.budget),
    claimed: Schema.optionalKey(capacity.claimed),
    reclaimable: Schema.optionalKey(capacity.reclaimable),
    requested: Schema.optionalKey(capacity.requested),
    headroom: capacity.headroom,
  }),
  Schema.Struct({
    machine,
    verdict: Schema.Literal("refused").annotate({ description: "The target denied the request." }),
    reason: workspaceMachineDenial.annotate({ description: "The denial code reported by the target." }),
    budget: deniedCapacity,
    claimed: deniedCapacity,
    reclaimable: deniedCapacity,
    requested: deniedCapacity,
    headroom: deniedCapacity,
  }),
  Schema.Struct({
    ...candidate,
    verdict: Schema.Literal("unreachable").annotate({ description: "The machine did not answer." }),
  }),
]);

export const WorkspacePlacement = Schema.Struct({
  mode: Schema.Literals(["local", "named", "auto"]).annotate({
    description: "Whether to use this installation, a named machine, or the first machine that fits.",
  }),
  chosen: Schema.optionalKey(identifier).annotate({ description: "Selected machine alias, if any." }),
  candidates: Schema.Array(placementCandidate).annotate({
    description: "Machines in consideration order, with known capacity figures for those that quoted.",
  }),
}).annotate({ description: "Where a workspace could run and why a machine was selected or refused." });
export type WorkspacePlacement = typeof WorkspacePlacement.Type;
