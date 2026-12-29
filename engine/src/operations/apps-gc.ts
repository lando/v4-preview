import { dataRootStateOf } from "@lando/container-runtime/data-root-state";
import type { DestroyAppOptions } from "@lando/sdk/app";
import { AppResolveError } from "@lando/sdk/errors";
import { BuiltImageCleanup, ProviderId } from "@lando/sdk/schema";
import { FileSystem, PathsService, RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect, Result, Schema } from "effect";
import { TeardownProvider } from "../providers/app-placement.ts";
import { prepareTeardownOwners } from "../providers/runtime-observation.ts";
import { withBuiltImageCleanupBatch } from "../services/build-image-cleanup.ts";
import { UnreadableStartJournal, sweepCompletedAcceleratedStarts } from "./accelerated-start-inventory.ts";
import { digest } from "./accelerated-start-record.ts";
import { withAppMutationLock } from "./app-mutation-lock.ts";
import { foreignRootReason } from "./apps-gc-foreign-reason.ts";
import { runMissingTeardown } from "./destroy-execute.ts";
import { removeRecoveryOnly } from "./destroy-snapshots.ts";
import { MissingAppRoot, MissingRootScan, UnreadableRootRecord } from "./missing-app-root-schema.ts";
import { scanMissingAppRoots } from "./missing-app-roots.ts";
import { prepareRecoveryOwners, prepareRootRecovery } from "./missing-root-recovery.ts";
import {
  type ObservedProviderScan,
  type OrphanOutcome,
  OrphanOutcome as OrphanOutcomeSchema,
  type OrphanResourceOutcome,
  OrphanScan as OrphanScanSchema,
  OrphanedDataRoot as OrphanedDataRootSchema,
  reclaimOrphanedRoot,
  scanOrphanedDataRoots,
} from "./orphaned-data-roots.ts";
import {
  ReclaimableStorageScan,
  RuntimeStorageOutcome as RuntimeStorageOutcomeSchema,
  RuntimeStorageRow as RuntimeStorageRowSchema,
  prepareReclaimableRuntimeStorage,
  reclaimPreparedRuntimeStorage,
  scanReclaimableRuntimeStorage,
} from "./reclaimable-storage.ts";

const RootFailure = Schema.Struct({
  _tag: Schema.String,
  message: Schema.String,
  remediation: Schema.String,
});
const RootOutcome = Schema.Struct({
  root: MissingAppRoot.fields.root,
  providers: MissingAppRoot.fields.providers,
  outcome: Schema.Literals(["destroyed", "unchanged", "failed", "retained"]),
  confirmed: Schema.Boolean,
  reason: Schema.String,
  error: Schema.optionalKey(RootFailure),
});
export const AppsGcReport = Schema.Struct({
  prune: Schema.Boolean,
  candidates: Schema.Array(MissingAppRoot),
  scans: Schema.Array(MissingRootScan),
  roots: Schema.Array(RootOutcome),
  completedJournalsRemoved: Schema.Number,
  unreadableJournals: Schema.Array(UnreadableStartJournal),
  orphanedDataRoots: Schema.Array(OrphanedDataRootSchema),
  orphanScans: Schema.Array(OrphanScanSchema),
  orphans: Schema.Array(OrphanOutcomeSchema),
  runtimeStorage: Schema.Array(RuntimeStorageRowSchema),
  runtimeStorageScans: Schema.Array(ReclaimableStorageScan),
  runtimeStorageOutcomes: Schema.Array(RuntimeStorageOutcomeSchema),
  unmatchedApprovals: Schema.Array(Schema.String),
  unreadableRecords: Schema.Array(UnreadableRootRecord).annotate({
    description: "Worker-state, data-identity or recovery records the sweep could not read or attribute.",
  }),
  unattributableRecords: Schema.Number.annotate({
    description: "Records written before roots were recorded; they name no root and are never pruned.",
  }),
  builtImages: Schema.optionalKey(BuiltImageCleanup).annotate({
    description: "Aggregate built-image cleanup across pruned app roots.",
  }),
});
export type AppsGcReport = typeof AppsGcReport.Type;

export interface AppsGcIntent {
  readonly prune?: boolean;
  readonly approved?: ReadonlyArray<string>;
  readonly orphansConfirmed?: boolean;
}

/** A root with no recorded teardown targets on an engine. */
export const isHostOnlyRoot = (root: AppsGcReport["candidates"][number]): boolean =>
  !root.appliedState &&
  root.services.length === 0 &&
  root.dataVolumes.length === 0 &&
  root.cacheVolumes.length === 0 &&
  root.journals.length === 0 &&
  root.ownershipMembers.length === 0;

export const isRecoveryOnlyRoot = (root: MissingAppRoot): boolean =>
  root.recovery !== undefined &&
  isHostOnlyRoot(root) &&
  !root.workerState &&
  !root.appCaches &&
  !root.dataIdentity;

const prepareOwners = Effect.fnUntraced(function* (providerIds: readonly string[]) {
  const registry = yield* RuntimeProviderRegistry;
  const providers = yield* Effect.forEach([...new Set(providerIds)], (id) =>
    registry.select(ProviderId.make(id)),
  );
  yield* prepareTeardownOwners(providers);
});

/**
 * Reporting never launches a runtime. Pruning launches owners whose runtime was not observed before
 * the confirmation is built, so the user confirms the holdings that teardown will actually remove.
 */
export const prepareAppsGc = Effect.fn("AppOperation.prepareAppsGc")(function* (
  options: DestroyAppOptions = {},
  intent: AppsGcIntent = {},
) {
  const scanRoots = scanMissingAppRoots().pipe(Effect.provideService(TeardownProvider, options.providerId));
  const reported = yield* scanRoots;
  const unobserved = reported.candidates
    .filter((candidate) => !candidate.runtimeObserved)
    .flatMap((candidate) => candidate.providers);
  // Each owner launches on its own: a failed launch keeps only that owner's roots unobserved, and
  // pruning those roots then fails with the launch error without blocking the others.
  const launched =
    intent.prune === true && (intent.approved === undefined || options.yes === true)
      ? yield* Effect.forEach([...new Set(unobserved)], (id) =>
          prepareOwners([id]).pipe(
            Effect.as(true),
            Effect.catch(() => Effect.succeed(false)),
          ),
        )
      : [];
  const scan = launched.some(Boolean) ? yield* scanRoots : reported;
  const orphanScan = yield* scanOrphanedDataRoots(scan.scans);
  const runtimeStorageScan = yield* scanReclaimableRuntimeStorage(scan.scans);
  const report: AppsGcReport = {
    candidates: scan.candidates,
    scans: scan.scans,
    unreadableJournals: scan.unreadableJournals,
    prune: false,
    roots: [],
    completedJournalsRemoved: 0,
    orphanedDataRoots: orphanScan.rows,
    orphanScans: orphanScan.scans,
    orphans: [],
    runtimeStorage: runtimeStorageScan.rows,
    runtimeStorageScans: runtimeStorageScan.scans,
    runtimeStorageOutcomes: [],
    unmatchedApprovals: [],
    unreadableRecords: scan.unreadableRecords,
    unattributableRecords: scan.unattributableRecords,
  };
  const observedScans: ReadonlyArray<ObservedProviderScan> = scan.scans;
  return {
    report,
    prune: withBuiltImageCleanupBatch(
      pruneAppsGc({ report, identities: scan.identities, observed: observedScans }, options, intent),
    ).pipe(Effect.map(({ result, builtImages }) => ({ ...result, builtImages }))),
  };
});

const evidenceDigest = (record: typeof MissingAppRoot.Type) =>
  digest({ ...record, runtimeObserved: undefined });

const pruneAppsGc = Effect.fn("AppOperation.pruneAppsGc")(function* (
  confirmation: {
    readonly report: AppsGcReport;
    readonly identities: ReadonlyMap<string, string>;
    readonly observed: ReadonlyArray<ObservedProviderScan>;
  },
  options: DestroyAppOptions,
  intent: AppsGcIntent,
) {
  const { report: confirmed, identities, observed } = confirmation;
  const roots: (typeof RootOutcome.Type)[] = [];
  const orphans: OrphanOutcome[] = [];
  const fs = yield* FileSystem;
  const paths = yield* PathsService;
  const registry = yield* RuntimeProviderRegistry;
  const approvedTokens = new Set<string>(
    intent.orphansConfirmed === true
      ? [
          ...confirmed.orphanedDataRoots.map((row) => row.approval),
          ...confirmed.runtimeStorage.flatMap((row) => (row.approval === undefined ? [] : [row.approval])),
        ]
      : (intent.approved ?? []),
  );
  // The batch's interactive orphan/storage confirmation never approves backups.
  const approvedBackups = new Set(
    confirmed.candidates.flatMap(({ recovery }) =>
      recovery !== undefined && intent.approved?.includes(recovery.approval) ? [recovery.approval] : [],
    ),
  );
  const unmatched = new Set<string>();
  for (const token of intent.approved ?? []) {
    if (
      !confirmed.orphanedDataRoots.some((row) => row.approval === token) &&
      !approvedBackups.has(token) &&
      !confirmed.runtimeStorage.some((row) => row.approval === token)
    )
      unmatched.add(token);
  }
  const approvedRuntimeRows = confirmed.runtimeStorage.filter(
    (row) => row.approval !== undefined && approvedTokens.has(row.approval),
  );
  const runtimePreparation = yield* prepareReclaimableRuntimeStorage({
    approved: approvedRuntimeRows,
    observed,
  });
  const pruneMissingRoots = intent.approved === undefined || options.yes === true;
  const sweep = pruneMissingRoots
    ? yield* sweepCompletedAcceleratedStarts(options.providerId)
    : { removed: 0, unreadable: [] };
  if (pruneMissingRoots || approvedBackups.size > 0)
    for (const candidate of confirmed.candidates) {
      const approved = candidate.recovery !== undefined && approvedBackups.has(candidate.recovery.approval);
      if (!pruneMissingRoots && !approved) continue;
      const recovery = approved || options.purgeSnapshots === true ? candidate.recovery : undefined;
      if (candidate.recovery && isRecoveryOnlyRoot(candidate) && recovery === undefined) {
        roots.push({
          root: candidate.root,
          providers: candidate.providers,
          confirmed: false,
          outcome: "unchanged",
          reason: `Kept recovery data. To delete only these backups, run ${candidate.recovery.approveCommand}.`,
        });
        continue;
      }
      const result = yield* withAppMutationLock(
        { id: candidate.apps[0] ?? candidate.root, root: candidate.root, kind: "user" },
        Effect.gen(function* () {
          if (yield* fs.exists(candidate.root))
            return { outcome: "retained" as const, reason: "The app folder exists again." };
          if (recovery !== undefined && (!pruneMissingRoots || isRecoveryOnlyRoot(candidate)))
            return yield* removeRecoveryOnly(candidate.root, recovery.approval);
          // Revalidate against live holdings: holdings that appear only now differ from what was confirmed.
          // A host-only candidate can still retire when its recorded provider is no longer
          // installed; anything engine-held stays blocked on that provider.
          const hostOnly = isHostOnlyRoot(candidate);
          if (!hostOnly) yield* prepareOwners(candidate.providers);
          const inventory = scanMissingAppRoots({ commandCachesOf: candidate.root });
          const matches = (record: MissingAppRoot | undefined, scan: Effect.Success<typeof inventory>) =>
            record !== undefined &&
            evidenceDigest(candidate) === evidenceDigest(record) &&
            identities.get(candidate.root) === scan.identities.get(candidate.root);
          const changed = {
            outcome: "retained" as const,
            reason: "Evidence changed after confirmation; run apps:gc again.",
          };
          // Only confirmed holdings authorize startup. A newly running engine can reveal more,
          // so the full teardown checks below must use inventory taken after that startup.
          if (recovery?.snapshots.some(({ provider }) => provider !== undefined)) {
            const before = yield* inventory;
            const record = before.candidates.find((row) => row.root === candidate.root);
            if (!record?.runtimeObserved || !matches(record, before)) return changed;
            const blocker = yield* prepareRecoveryOwners(candidate.root, recovery.approval);
            if (blocker) return blocker;
          }
          const current = yield* inventory;
          const failedScan = current.scans.find(
            (scan) => candidate.providers.includes(scan.providerId) && scan.errorTag !== undefined,
          );
          if (failedScan !== undefined)
            return yield* Effect.fail(
              new AppResolveError({
                reason: "mismatch",
                detail: "provider-scan",
                message: failedScan.message,
                remediation:
                  failedScan.remediation ?? "Repair the provider scan before retrying apps:gc --prune.",
              }),
            );
          const record = current.candidates.find((record) => record.root === candidate.root);
          if (candidate.recovery?.approval !== record?.recovery?.approval)
            return {
              outcome: "retained" as const,
              reason: "Recovery records changed after confirmation; run apps:gc again.",
            };
          if (
            record === undefined &&
            !hostOnly &&
            !candidate.providers.every((id) =>
              current.scans.some((scan) => scan.providerId === id && scan.complete),
            )
          )
            return {
              outcome: "retained" as const,
              reason: "A recorded provider was not observed; absence of its resources cannot be verified.",
            };
          if (record === undefined && candidate.journals.length > 0 && current.unreadableJournals.length > 0)
            return {
              outcome: "retained" as const,
              reason:
                "An accelerated-start journal became unreadable; absence of its file-sync copies cannot be verified.",
            };
          if (record === undefined)
            return { outcome: "unchanged" as const, reason: "The recorded leftovers are already absent." };
          if (record.foreignEngines !== undefined && record.foreignEngines.length > 0)
            return {
              outcome: "retained" as const,
              reason: foreignRootReason(record, record.foreignEngines),
            };
          // A provider that could not be observed or classified cannot prove this root is absent, and
          // its records cannot be forgotten: forgetting needs an engine that answers.
          if (!record.runtimeObserved)
            return {
              outcome: "retained" as const,
              reason: `Records for this root on ${record.providers.join(", ")} could not be verified: the engine did not answer or its records could not be classified. Start or reconnect that engine and rerun \`lando apps:gc --prune\`.`,
            };
          if (!matches(record, current)) return changed;
          if (
            recovery?.snapshots.some(
              ({ provider }) =>
                provider !== undefined &&
                !current.scans.some((scan) => scan.providerId === provider && scan.complete),
            )
          )
            return {
              outcome: "retained" as const,
              reason:
                "Could not verify all snapshot providers. Check `lando doctor` and retry `lando apps:gc`.",
            };
          // Never let destroy rediscover unconfirmed snapshots or archives, even under --purge.
          const { providerId: _filter, purgeSnapshots: _purge, ...cleanup } = options;
          const destroyed = yield* runMissingTeardown(
            candidate.root,
            { ...cleanup, yes: true },
            recovery === undefined ? undefined : yield* prepareRootRecovery(record.root, recovery.approval),
          );
          const outcome = destroyed.outcome ?? "destroyed";
          const remaining = yield* scanMissingAppRoots({ commandCachesOf: candidate.root });
          if (
            !hostOnly &&
            remaining.scans.some((scan) => candidate.providers.includes(scan.providerId) && !scan.complete)
          )
            return {
              outcome: "retained" as const,
              reason: "Cleanup ran, but a recorded provider could not be observed to confirm completion.",
            };
          const leftovers = remaining.candidates.find((record) => record.root === candidate.root);
          if (recovery !== undefined && leftovers?.recovery !== undefined)
            return {
              outcome: "retained" as const,
              reason: "Additional recovery records were not confirmed. Run apps:gc again.",
            };
          const keptIdentity = remaining.dataIdentityRoots.has(candidate.root)
            ? options.providerId !== undefined
              ? "the data-identity record because --provider limits cleanup"
              : options.volumes !== true
                ? "the data-identity record because --volumes was not set"
                : undefined
            : undefined;
          if (leftovers !== undefined) {
            const ownershipVolumes = leftovers.ownershipMembers.filter((member) =>
              member.startsWith("volume:"),
            );
            const ownershipOther = leftovers.ownershipMembers.filter(
              (member) => !member.startsWith("volume:"),
            );
            const blocked =
              leftovers.appliedState ||
              leftovers.services.length > 0 ||
              (options.volumes === true && leftovers.dataVolumes.length > 0) ||
              leftovers.journals.some(
                (journal) => options.volumes === true || journal.targets.length === 0,
              ) ||
              (options.purgeCaches === true && leftovers.cacheVolumes.length > 0) ||
              leftovers.workerState ||
              ownershipOther.length > 0 ||
              (options.volumes === true && ownershipVolumes.length > 0);
            const identityUnproven =
              leftovers.dataIdentity && options.volumes === true && options.providerId === undefined;
            if (!blocked && !identityUnproven) {
              const kept = [
                ...(leftovers.recovery === undefined
                  ? []
                  : [`recovery data (remove only these backups with ${leftovers.recovery.approveCommand})`]),
                ...(leftovers.dataVolumes.length === 0
                  ? []
                  : [`data volumes (${leftovers.dataVolumes.join(", ")}) because --volumes was not set`]),
                ...(leftovers.journals.length === 0
                  ? []
                  : ["file-sync copies and their ownership journals because --volumes was not set"]),
                ...(leftovers.cacheVolumes.length === 0
                  ? []
                  : [
                      `cache volumes (${leftovers.cacheVolumes.join(", ")}) because --purge-caches was not set`,
                    ]),
                ...(options.volumes === true || ownershipVolumes.length === 0
                  ? []
                  : [
                      `ownership records for kept volumes (${ownershipVolumes
                        .map((member) => member.slice("volume:".length))
                        .join(", ")}) because --volumes was not set`,
                    ]),
                ...(keptIdentity === undefined ? [] : [keptIdentity]),
                ...(leftovers.appCaches
                  ? ["app caches because Lando could not remove every file it keeps for this app"]
                  : []),
              ];
              return {
                outcome,
                reason: `Cleanup completed; kept ${kept.join("; ")}.`,
              };
            }
            return {
              outcome: "retained" as const,
              reason: blocked
                ? "Requested cleanup is incomplete: containers, state, or volumes selected for deletion remain."
                : "Kept the data-identity record because Lando could not verify that no provider still holds data volumes for this folder. Start or reconnect the other providers that ran this app, then retry.",
            };
          }
          return {
            outcome,
            reason:
              keptIdentity === undefined ? "Cleanup completed." : `Cleanup completed; kept ${keptIdentity}.`,
          };
        }).pipe(Effect.provideService(TeardownProvider, options.providerId)),
      ).pipe(Effect.result);
      roots.push({
        root: candidate.root,
        providers: candidate.providers,
        confirmed: true,
        ...(Result.isSuccess(result)
          ? result.success
          : {
              outcome: "failed" as const,
              reason: result.failure.message,
              error: {
                _tag: result.failure._tag,
                message: result.failure.message,
                remediation: result.failure.remediation,
              },
            }),
      });
    }
  const finalScan = yield* scanMissingAppRoots().pipe(
    Effect.provideService(TeardownProvider, options.providerId),
  );
  if (pruneMissingRoots)
    for (const record of finalScan.candidates) {
      if (confirmed.candidates.some((candidate) => candidate.root === record.root)) continue;
      roots.push({
        root: record.root,
        providers: record.providers,
        outcome: "retained",
        confirmed: false,
        reason: "Found after confirmation; not pruned.",
      });
    }
  const approvedRows = confirmed.orphanedDataRoots.filter((row) => approvedTokens.has(row.approval));
  const freshRows = approvedRows.length === 0 ? [] : (yield* scanOrphanedDataRoots(observed)).rows;
  const failedResources = (
    resources: ReadonlyArray<Pick<OrphanResourceOutcome, "kind" | "id" | "name">>,
    reason: string,
  ): ReadonlyArray<OrphanResourceOutcome> =>
    resources.map((resource) => ({
      kind: resource.kind,
      id: resource.id,
      name: resource.name,
      outcome: "failed" as const,
      reason,
    }));
  for (const row of approvedRows) {
    const freshRow = freshRows.find((candidate) => candidate.approval === row.approval);
    if (freshRow === undefined) {
      const state = yield* dataRootStateOf(row.dataRoot, paths.platform);
      orphans.push({
        dataRoot: row.dataRoot,
        provider: row.provider,
        approval: row.approval,
        outcome: "retained",
        reason:
          state === "present"
            ? "The data root exists again."
            : "Evidence changed after confirmation; run apps:gc again.",
        resources: [],
      });
      continue;
    }
    const resources = [
      ...freshRow.containers.map((container) => ({
        kind: "container" as const,
        id: container.id,
        name: container.name,
        dataRoot: freshRow.dataRoot,
      })),
      ...freshRow.networks.map((network) => ({
        kind: "network" as const,
        id: network.id,
        name: network.name,
        dataRoot: freshRow.dataRoot,
      })),
    ];
    const selected = yield* Effect.result(registry.select(freshRow.provider));
    if (Result.isFailure(selected)) {
      orphans.push({
        dataRoot: freshRow.dataRoot,
        provider: freshRow.provider,
        approval: row.approval,
        outcome: "failed",
        reason: selected.failure.message,
        resources: failedResources(resources, selected.failure.message),
      });
      continue;
    }
    const remove = selected.success.removeDataRootResource;
    if (remove === undefined) {
      const reason = `Provider ${freshRow.provider} does not expose removeDataRootResource.`;
      orphans.push({
        dataRoot: freshRow.dataRoot,
        provider: freshRow.provider,
        approval: row.approval,
        outcome: "failed",
        reason,
        resources: failedResources(resources, reason),
      });
      continue;
    }
    const reclaimed = yield* reclaimOrphanedRoot({ remove }, resources, paths.platform);
    orphans.push({
      dataRoot: freshRow.dataRoot,
      provider: freshRow.provider,
      approval: row.approval,
      outcome: reclaimed.outcome,
      reason: reclaimed.reason,
      resources: reclaimed.resources,
    });
  }
  const runtimeOutcomes = yield* reclaimPreparedRuntimeStorage(runtimePreparation);
  return {
    ...confirmed,
    prune: true,
    scans: finalScan.scans,
    roots,
    completedJournalsRemoved: sweep.removed,
    orphanedDataRoots: confirmed.orphanedDataRoots.filter((row) => !approvedTokens.has(row.approval)),
    orphans,
    runtimeStorage: confirmed.runtimeStorage.filter(
      (row) => row.approval === undefined || !approvedTokens.has(row.approval),
    ),
    runtimeStorageOutcomes: runtimeOutcomes,
    unmatchedApprovals: [...unmatched],
    unreadableRecords: [
      ...new Map(
        [...confirmed.unreadableRecords, ...finalScan.unreadableRecords].map((record) => [
          record.path,
          record,
        ]),
      ).values(),
    ],
    unattributableRecords: finalScan.unattributableRecords,
    unreadableJournals: [
      ...new Map(
        [...confirmed.unreadableJournals, ...sweep.unreadable, ...finalScan.unreadableJournals].map(
          (journal) => [journal.path, journal],
        ),
      ).values(),
    ],
  } satisfies AppsGcReport;
});
