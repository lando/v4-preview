import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import type { StateStoreShape, StateWrite } from "@lando/sdk/services";
import { defineTransitions, planTransition } from "@lando/sdk/transitions";
import { Context, Effect, Schema } from "effect";
import { ScratchForkApproval, forkCovers } from "./scratch-fork.ts";

export const HOST_APPROVAL_VERSION = 1;

const CoveredDigest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));
const Approval = Schema.Struct({
  canonicalRoot: Schema.String,
  scope: Schema.String,
  digest: CoveredDigest,
});

export const HostApprovals = Schema.Array(Approval);
type Approval = typeof Approval.Type;
export const PendingProjectApprovals = Context.Reference<
  | {
      readonly entries: Approval[];
      readonly checks: Effect.Effect<void, import("@lando/sdk/errors").HostApprovalRequiredError>[];
    }
  | undefined
>("@lando/engine/PendingProjectApprovals", { defaultValue: () => undefined });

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
  const change = <E = never>(
    canonicalRoot: string,
    write: Approval | "revoke",
    verify: Effect.Effect<void, E> = Effect.void,
  ) =>
    bucket.mutate((previous): Effect.Effect<StateWrite<readonly Approval[], boolean>, E> => {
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
          return Effect.as(verify, { _tag: "Keep", result: false });
        case "Write":
          return Effect.as(
            verify,
            plan.value === null || plan.value.length === 0
              ? { _tag: "Remove", result: true }
              : { _tag: "Set", value: plan.value, result: true },
          );
        case "Illegal":
          return Effect.die(plan.verdict);
      }
    });
  const same = (a: Approval, b: Approval) =>
    a.canonicalRoot === b.canonicalRoot && a.scope === b.scope && a.digest === b.digest;
  const commit = <E = never>(approvals: readonly Approval[], verify: Effect.Effect<void, E> = Effect.void) =>
    bucket.mutate(
      (previous): Effect.Effect<StateWrite<readonly Approval[], readonly Approval[]>, E> =>
        Effect.map(verify, (): StateWrite<readonly Approval[], readonly Approval[]> => {
          const written = approvals.filter((approval) => !previous?.some((entry) => same(entry, approval)));
          if (written.length === 0) return { _tag: "Keep", result: written };
          const entries = (previous ?? []).filter(
            (entry) =>
              !written.some(
                (approval) =>
                  entry.canonicalRoot === approval.canonicalRoot && entry.scope === approval.scope,
              ),
          );
          return { _tag: "Set", value: [...entries, ...written], result: written };
        }),
    );
  const forkAnswers = (canonicalRoot: string) =>
    Effect.map(ScratchForkApproval, (fork) =>
      fork !== undefined && forkCovers(fork, canonicalRoot) ? fork.answered : undefined,
    );
  const answerKey = ({ canonicalRoot, scope, digest }: Approval) =>
    JSON.stringify([canonicalRoot, scope, digest]);
  return {
    has: Effect.fnUntraced(function* ({ canonicalRoot, scope, digest }: Approval) {
      const approval = { canonicalRoot, scope, digest };
      if ((yield* forkAnswers(canonicalRoot))?.has(answerKey(approval))) return true;
      const pending = yield* PendingProjectApprovals;
      if (pending?.entries.some((entry) => same(entry, approval))) return true;
      return (yield* bucket.get)?.some((entry) => same(entry, approval)) ?? false;
    }),
    /** Whether the approval was written now. An answer for a scratch fork never is. */
    approve: Effect.fnUntraced(function* <E = never>(approval: Approval, verify?: Effect.Effect<void, E>) {
      const answered = yield* forkAnswers(approval.canonicalRoot);
      if (answered !== undefined) {
        if (verify !== undefined) yield* verify;
        answered.add(answerKey(approval));
        return false;
      }
      const pending = yield* PendingProjectApprovals;
      if (pending === undefined) return yield* change(approval.canonicalRoot, approval, verify);
      const prior = pending.entries.findIndex(
        (entry) => entry.canonicalRoot === approval.canonicalRoot && entry.scope === approval.scope,
      );
      if (prior < 0) pending.entries.push(approval);
      else pending.entries[prior] = approval;
      return false;
    }),
    commit,
    revoke: <E = never>(canonicalRoot: string, verify?: Effect.Effect<void, E>) =>
      change(canonicalRoot, "revoke", verify),
  };
});
