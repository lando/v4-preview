import { canonicalJson, sha256Hex } from "@lando/sdk/digest";
import type { HostApprovalRequiredError } from "@lando/sdk/errors";
import type { StateStoreShape, StateWrite } from "@lando/sdk/services";
import { defineTransitions, planTransition } from "@lando/sdk/transitions";
import { type Array as Arr, Context, Effect, Schema } from "effect";
import { CurrentScratchApproval, scratchCovers } from "./scratch-approval.ts";

export const HOST_APPROVAL_VERSION = 3;

/** How many approvals a project keeps, besides Git credentials and all that the last yes was given for. */
const PROJECT_LIMIT = 1000;

const CoveredDigest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));
const Approval = Schema.Struct({
  canonicalRoot: Schema.String,
  scope: Schema.String,
  digest: CoveredDigest,
});

/** A scope can hold several digests, so going back to content that was approved before asks nothing. */
export const HostApprovals = Schema.Array(Approval);
type Approval = typeof Approval.Type;

/** All that is approved together. Without one of the digests, none of it is. */
interface Covered {
  readonly scope: string;
  readonly digests: Arr.NonEmptyReadonlyArray<string>;
}

export const approvalsOf = (canonicalRoot: string, { scope, digests }: Covered): readonly Approval[] =>
  digests.map((digest) => ({ canonicalRoot, scope, digest }));

/** A cached include never asks for its credentials again, so no review and no later yes speaks for these. */
const isGitCredential = ({ scope }: Approval) => scope.startsWith("git:");

/** Every entry of a list has the scope of the list, so an approval of one says nothing about another. */
const isListEntry = ({ scope }: Covered) => /^(?:event|env-file|environment|secret-reference):/u.test(scope);

/** `links` say where the host paths of the content lead. */
export const exposureDigest = (content: unknown, links: readonly (readonly [string, string])[]): string =>
  coveredContentDigest("exposure", [content, links]);

/** The approvals that each cover `approval`: itself, and for one variable also the whole environment. */
const covering = (approval: Approval): readonly Approval[] =>
  approval.scope.startsWith("environment:")
    ? [approval, { ...approval, scope: "environment:*", digest: exposureDigest("*", []) }]
    : [approval];

/** Approvals that are saved together, once everything they came from is read. */
export interface PendingApprovals {
  readonly entries: Approval[];
  /** The project whose saved approvals these take the place of. */
  readonly replaces?: string;
  readonly checks: Effect.Effect<void, HostApprovalRequiredError>[];
}
export const PendingProjectApprovals = Context.Reference<PendingApprovals | undefined>(
  "@lando/engine/PendingProjectApprovals",
  { defaultValue: () => undefined },
);

/** What the user approved while Lando worked out which command to run. A fork takes over those of its source app. */
export const RoutedProjectApprovals = Context.Reference<PendingApprovals["entries"]>(
  "@lando/engine/RoutedProjectApprovals",
  { defaultValue: () => [] },
);

export const hostApprovalTransitions = defineTransitions<"absent" | "present">()({
  approve: { from: ["absent"], to: "present", settledIn: ["present"] },
  revoke: { from: ["present"], to: "absent", settledIn: ["absent"] },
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
    onVersionMismatch: "discard",
  });
  const same = (a: Approval, b: Approval) =>
    a.canonicalRoot === b.canonicalRoot && a.scope === b.scope && a.digest === b.digest;
  const change = <E = never>(
    operation: "approve" | "revoke",
    next: (entries: readonly Approval[]) => readonly Approval[],
    verify: Effect.Effect<void, E> = Effect.void,
  ) =>
    bucket.mutate((previous): Effect.Effect<StateWrite<readonly Approval[], void>, E> => {
      const entries = previous ?? [];
      const wanted = next(entries);
      const differs =
        wanted.length !== entries.length || !wanted.every((entry) => entries.some((old) => same(old, entry)));
      const present = (operation === "approve") !== differs;
      const plan = planTransition(hostApprovalTransitions, operation, present ? "present" : "absent", () =>
        wanted.length === 0 ? null : wanted,
      );
      switch (plan._tag) {
        case "Keep":
          return Effect.as(verify, { _tag: "Keep", result: undefined });
        case "Write":
          return Effect.as(
            verify,
            plan.value === null
              ? { _tag: "Remove", result: undefined }
              : { _tag: "Set", value: plan.value, result: undefined },
          );
        case "Illegal":
          return Effect.die(plan.verdict);
      }
    });
  const scratchAnswers = (canonicalRoot: string) =>
    Effect.map(CurrentScratchApproval, (scratch) =>
      scratch !== undefined && scratchCovers(scratch, canonicalRoot) ? scratch.answered : undefined,
    );
  const answerKey = ({ canonicalRoot, scope, digest }: Approval) =>
    JSON.stringify([canonicalRoot, scope, digest]);
  const commit = <E = never>(
    added: readonly Approval[],
    verify?: Effect.Effect<void, E>,
    replaced: readonly Approval[] = [],
    used: readonly Approval[] = [],
  ) =>
    change(
      "approve",
      (entries) => {
        const stored = new Set(entries.map(answerKey));
        const renewed = new Map(
          [...used.filter((approval) => stored.has(answerKey(approval))), ...added].map((approval) => [
            answerKey(approval),
            approval,
          ]),
        );
        const gone = new Set(replaced.map(answerKey));
        // Only a project that this yes is for has a limit now.
        const room = new Map(added.map(({ canonicalRoot }) => [canonicalRoot, PROJECT_LIMIT]));
        const take = ({ canonicalRoot }: Approval) => {
          const left = room.get(canonicalRoot);
          if (left === undefined) return true;
          room.set(canonicalRoot, left - 1);
          return left > 0;
        };
        for (const approval of renewed.values()) take(approval);
        const older = entries.filter(
          (entry) => !renewed.has(answerKey(entry)) && !gone.has(answerKey(entry)),
        );
        const kept = older.reverse().filter((entry) => isGitCredential(entry) || take(entry));
        return [...kept.reverse(), ...renewed.values()];
      },
      verify,
    );
  return {
    listRoots: Effect.map(bucket.get, (stored) =>
      [...new Set((stored ?? []).map(({ canonicalRoot }) => canonicalRoot))].sort(),
    ),
    /** What a new review of the project takes the place of. */
    replaceable: (canonicalRoot: string) =>
      Effect.map(bucket.get, (stored) =>
        (stored ?? []).filter((entry) => entry.canonicalRoot === canonicalRoot && !isGitCredential(entry)),
      ),
    /** Those that still need an approval. */
    missing: Effect.fnUntraced(function* <Grant extends Covered>(
      canonicalRoot: string,
      grants: readonly Grant[],
    ) {
      const answered = yield* scratchAnswers(canonicalRoot);
      const pending = yield* PendingProjectApprovals;
      const stored = (yield* bucket.get) ?? [];
      return grants.filter((grant) => {
        const kept: Approval[] = [];
        for (const approval of approvalsOf(canonicalRoot, grant)) {
          // A new review saves only what the project asks for now.
          const enough = pending?.replaces === canonicalRoot ? [approval] : covering(approval);
          const matches = (entry: Approval) => enough.some((other) => same(entry, other));
          if (enough.some((other) => answered?.has(answerKey(other))) || pending?.entries.some(matches))
            continue;
          const saved = stored.find(matches);
          if (saved === undefined) return true;
          kept.push(saved);
        }
        if (pending?.replaces === canonicalRoot) pending.entries.push(...kept);
        return false;
      });
    }),
    /** Those among `missing` that have an approval of something else. */
    changed: <Grant extends Covered>(canonicalRoot: string, missing: readonly Grant[]) =>
      Effect.map(bucket.get, (stored) => {
        const scopes = new Set(
          (stored ?? []).flatMap((entry) => (entry.canonicalRoot === canonicalRoot ? [entry.scope] : [])),
        );
        return new Set(missing.filter((grant) => !isListEntry(grant) && scopes.has(grant.scope)));
      }),
    /**
     * Save a yes to `grants`. `used` is all that its request needs. What was approved before is renewed, so
     * nothing in use is older than what it is used with, but not brought back if it was removed since.
     * An answer for a scratch app is only remembered.
     */
    approve: Effect.fnUntraced(function* (
      canonicalRoot: string,
      grants: readonly Covered[],
      verify: Effect.Effect<void, HostApprovalRequiredError>,
      used: readonly Covered[] = [],
    ) {
      const approvals = grants.flatMap((grant) => approvalsOf(canonicalRoot, grant));
      const answered = yield* scratchAnswers(canonicalRoot);
      const pending = yield* PendingProjectApprovals;
      if (answered !== undefined) {
        yield* verify;
        for (const approval of approvals) answered.add(answerKey(approval));
      } else if (pending !== undefined) {
        pending.entries.push(...approvals);
        pending.checks.push(verify);
      } else {
        const inUse = used.flatMap((grant) => approvalsOf(canonicalRoot, grant)).flatMap(covering);
        yield* commit(approvals, verify, [], inUse);
      }
    }),
    commit,
    revoke: <E = never>(canonicalRoot: string, verify?: Effect.Effect<void, E>) =>
      change("revoke", (entries) => entries.filter((entry) => entry.canonicalRoot !== canonicalRoot), verify),
  };
});
