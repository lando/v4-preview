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

const claimLimits = Schema.Struct({
  // Container engines refuse a smaller CPU limit and count in billionths of a CPU.
  cpus: Schema.optionalKey(
    Schema.Finite.check(Schema.isBetween({ minimum: 0.01, maximum: 9_007_199 }), Schema.isMultipleOf(0.001)),
  ).annotate({
    description: "CPU units each container may use, from 0.01 and to three decimal places.",
  }),
  memoryBytes: Schema.optionalKey(claimResources.memoryBytes).annotate({
    description: "Memory each container may use, in bytes.",
  }),
})
  .check(Schema.isMinProperties(1))
  .annotate({ description: "The resources the create request named. Each is a limit for every container." });
/** A limit is the requested size itself, so it can't differ from what is reserved. */
const limitsMatchReservation = Schema.makeFilter(
  (claim: {
    readonly cpus: number;
    readonly memoryBytes: number;
    readonly limits?: typeof claimLimits.Type | undefined;
  }) =>
    (claim.limits?.cpus ?? claim.cpus) === claim.cpus &&
    (claim.limits?.memoryBytes ?? claim.memoryBytes) === claim.memoryBytes,
  { expected: "limits equal to the reserved resources" },
);
const noEnforcementReason = Schema.optionalKey(Schema.Never).annotate({
  description: "Only advisory claims carry an enforcement reason.",
});
const noProvider = Schema.optionalKey(Schema.Never).annotate({
  description: "Only a claim the provider can't enforce names it.",
});

const pendingClaim = Schema.Struct({
  ...claimResources,
  limits: Schema.optionalKey(claimLimits),
  enforcement: Schema.Literal("pending").annotate({ description: "The app has not started yet." }),
  enforcementReason: noEnforcementReason,
  provider: noProvider,
}).check(limitsMatchReservation);

export const WorkspaceClaim = Schema.Union([
  pendingClaim,
  Schema.Struct({
    ...claimResources,
    limits: Schema.optionalKey(claimLimits).annotate({
      description:
        "The limits of each container. Missing only on a claim that an earlier version stored, where the reserved resources are the limits.",
    }),
    enforcement: Schema.Literal("per-container").annotate({
      description: "Each container of the app runs with the limits.",
    }),
    enforcementReason: noEnforcementReason,
    provider: noProvider,
  }).check(limitsMatchReservation),
  Schema.Struct({
    ...claimResources,
    limits: Schema.optionalKey(Schema.Never).annotate({ description: "No limit was requested." }),
    enforcement: Schema.Literal("advisory").annotate({ description: "Budget accounting only." }),
    enforcementReason: Schema.Literal("not-applied").annotate({
      description: "The create request named no resources, so nothing is limited.",
    }),
    provider: noProvider,
  }),
  Schema.Struct({
    ...claimResources,
    limits: Schema.optionalKey(claimLimits),
    enforcement: Schema.Literal("advisory").annotate({ description: "Budget accounting only." }),
    enforcementReason: Schema.Literal("provider-unsupported").annotate({
      description: "The provider can't limit containers, so the requested limits are not applied.",
    }),
    provider: Schema.optionalKey(Schema.NonEmptyString).annotate({
      description: "The provider that can't apply the limits.",
    }),
  }).check(limitsMatchReservation),
]).annotate({
  description: "Resources reserved at first admission, and which of them limit each container.",
});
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
  requested: pendingClaim.annotate({
    description: "The claim that admission would store, with target defaults applied.",
  }),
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
