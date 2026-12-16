import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import type { StateStoreShape, StateWrite } from "@lando/sdk/services";
import { defineTransitions, planTransition } from "@lando/sdk/transitions";
import { Effect, Schema } from "effect";

export const HOST_APPROVAL_VERSION = 1;

const CoveredDigest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));
const Approval = Schema.Struct({
  canonicalRoot: Schema.String,
  scope: Schema.String,
  digest: CoveredDigest,
});

export const HostApprovals = Schema.Array(Approval);
type Approval = typeof Approval.Type;

export const hostApprovalTransitions = defineTransitions<"absent" | "current" | "present">()({
  approve: { from: ["absent", "present"], to: "current", settledIn: ["current"] },
  revoke: { from: ["current", "present"], to: "absent", settledIn: ["absent"] },
});

/** Hash the covered values from one snapshot, including selected dependency and resolved input identities. */
export const coveredContentDigest = (domain: string, content: unknown): string =>
  sha256Hex(canonicalJson(["lando-project-host-approval", HOST_APPROVAL_VERSION, domain, content]));

export const makeHostApprovalStore = Effect.fnUntraced(function* (store: StateStoreShape) {
  const bucket = yield* store.open({
    root: "userConf",
    key: "host-approvals.json",
    version: HOST_APPROVAL_VERSION,
    schema: HostApprovals,
    mode: 0o600,
    lock: "advisory",
  });
  const change = (canonicalRoot: string, write: Approval | "revoke") =>
    bucket.mutate((previous): Effect.Effect<StateWrite<readonly Approval[], void>> => {
      const entries = previous ?? [];
      const matches = (entry: Approval) =>
        entry.canonicalRoot === canonicalRoot && (write === "revoke" || entry.scope === write.scope);
      const record = entries.find(matches);
      const state =
        record === undefined
          ? "absent"
          : write !== "revoke" && record.digest === write.digest
            ? "current"
            : "present";
      const plan = planTransition(
        hostApprovalTransitions,
        write === "revoke" ? "revoke" : "approve",
        state,
        () => {
          const others = entries.filter((entry) => !matches(entry));
          return write === "revoke" ? others : [...others, write];
        },
      );
      switch (plan._tag) {
        case "Keep":
          return Effect.succeed({ _tag: "Keep", result: undefined });
        case "Write":
          return Effect.succeed(
            plan.value === null || plan.value.length === 0
              ? { _tag: "Remove", result: undefined }
              : { _tag: "Set", value: plan.value, result: undefined },
          );
        case "Illegal":
          return Effect.die(plan.verdict);
      }
    });
  return {
    has: ({ canonicalRoot, scope, digest }: Approval) =>
      bucket.get.pipe(
        Effect.map(
          (entries) =>
            entries?.some(
              (entry) =>
                entry.canonicalRoot === canonicalRoot && entry.scope === scope && entry.digest === digest,
            ) ?? false,
        ),
      ),
    approve: (approval: Approval) => change(approval.canonicalRoot, approval),
    revoke: (canonicalRoot: string) => change(canonicalRoot, "revoke"),
  };
});
