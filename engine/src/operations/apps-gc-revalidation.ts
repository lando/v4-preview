import { AppResolveError } from "@lando/sdk/errors";
import { Effect } from "effect";
import { digest } from "./accelerated-start-record.ts";
import { foreignRootReason } from "./apps-gc-foreign-reason.ts";
import type { MissingAppRoot } from "./missing-app-root-schema.ts";
import { scanMissingAppRoots } from "./missing-app-roots.ts";
import { prepareRecoveryOwners } from "./missing-root-recovery.ts";

const evidenceDigest = (record: MissingAppRoot) => digest({ ...record, runtimeObserved: undefined });

type ConfirmedRoot = {
  readonly candidate: MissingAppRoot;
  readonly identity: string | undefined;
  readonly hostOnly: boolean;
};

const checkHoldings = Effect.fnUntraced(function* (
  { candidate, identity, hostOnly }: ConfirmedRoot,
  preparedRecovery?: MissingAppRoot["recovery"],
) {
  const current = yield* scanMissingAppRoots({ commandCachesOf: candidate.root });
  const failedScan = current.scans.find(
    (scan) => candidate.providers.includes(scan.providerId) && scan.errorTag !== undefined,
  );
  if (failedScan !== undefined)
    return yield* Effect.fail(
      new AppResolveError({
        reason: "mismatch",
        detail: "provider-scan",
        message: failedScan.message,
        remediation: failedScan.remediation ?? "Repair the provider scan before retrying apps:gc --prune.",
      }),
    );
  const record = current.candidates.find((row) => row.root === candidate.root);
  if (candidate.recovery?.approval !== record?.recovery?.approval)
    return {
      outcome: "retained" as const,
      reason: "Recovery records changed after confirmation; run apps:gc again.",
    };
  const scanned = (id: string) => current.scans.some((scan) => scan.providerId === id && scan.complete);
  if (record === undefined) {
    if (!hostOnly && !candidate.providers.every(scanned))
      return {
        outcome: "retained" as const,
        reason: "A recorded provider was not observed; absence of its resources cannot be verified.",
      };
    if (candidate.journals.length > 0 && current.unreadableJournals.length > 0)
      return {
        outcome: "retained" as const,
        reason:
          "An accelerated-start journal became unreadable; absence of its file-sync copies cannot be verified.",
      };
    return { outcome: "unchanged" as const, reason: "The recorded leftovers are already absent." };
  }
  if (record.foreignEngines !== undefined && record.foreignEngines.length > 0)
    return {
      outcome: "retained" as const,
      reason: foreignRootReason(record, record.foreignEngines),
    };
  if (!record.runtimeObserved)
    return {
      outcome: "retained" as const,
      reason: `Records for this root on ${record.providers.join(", ")} could not be verified: the engine did not answer or its records could not be classified. Start or reconnect that engine and rerun \`lando apps:gc --prune\`.`,
    };
  if (
    evidenceDigest(candidate) !== evidenceDigest(record) ||
    identity !== current.identities.get(candidate.root)
  )
    return {
      outcome: "retained" as const,
      reason: "Evidence changed after confirmation; run apps:gc again.",
    };
  if (preparedRecovery?.snapshots.some(({ provider }) => provider !== undefined && !scanned(provider)))
    return {
      outcome: "retained" as const,
      reason: "Could not verify all snapshot providers. Check `lando doctor` and retry `lando apps:gc`.",
    };
});

export const prepareConfirmedTeardown = Effect.fnUntraced(function* (
  confirmed: ConfirmedRoot,
  recovery: MissingAppRoot["recovery"],
) {
  // A backup-only engine may be idle on the first scan. Once ready it can reveal new app holdings.
  if (recovery?.snapshots.some(({ provider }) => provider !== undefined)) {
    const before = yield* checkHoldings(confirmed);
    if (before) return before;
    const blocker = yield* prepareRecoveryOwners(confirmed.candidate.root, recovery.approval);
    if (blocker) return blocker;
  }
  return yield* checkHoldings(confirmed, recovery);
});
