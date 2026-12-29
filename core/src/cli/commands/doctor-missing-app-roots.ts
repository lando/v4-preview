import { scanMissingAppRoots } from "@lando/engine/operations/missing-app-roots";
import { scanOrphanedDataRoots } from "@lando/engine/operations/orphaned-data-roots";
import { inspectReclaimableRuntimeStorage } from "@lando/engine/operations/reclaimable-storage";
import { FileSystem, RuntimeProviderRegistry } from "@lando/sdk/services";
import { Effect, Option, Result } from "effect";
import { warnCheck } from "./doctor-check-builders";
import type { DoctorFinding } from "./doctor-contract";

export const missingAppRootsDoctor = Effect.fnUntraced(function* (redact: (text: string) => string) {
  const registry = yield* Effect.serviceOption(RuntimeProviderRegistry);
  const fs = yield* Effect.serviceOption(FileSystem);
  if (Option.isNone(registry) || Option.isNone(fs)) return [];
  const inventory = yield* scanMissingAppRoots().pipe(
    Effect.provideService(RuntimeProviderRegistry, registry.value),
    Effect.provideService(FileSystem, fs.value),
    Effect.result,
  );
  if (Result.isFailure(inventory)) {
    const message = inventory.failure.message;
    const check: DoctorFinding = warnCheck({
      name: "missing-app-root-scan",
      recovery: "manual",
      context: { error: redact(message) },
      solutions: [
        {
          kind: "manual",
          description: redact(
            `Lando could not read app state to look for app folders that no longer exist: ${message} Fix that problem, then rerun lando doctor.`,
          ),
        },
      ],
    });
    return [check];
  }
  const scanChecks: DoctorFinding[] = inventory.success.scans
    .filter((scan) => scan.errorTag !== undefined)
    .map((scan) =>
      warnCheck({
        name: "missing-app-root-scan",
        recovery: "manual",
        subject: redact(scan.providerId),
        context: { error: redact(scan.message) },
        solutions: [
          {
            kind: "manual",
            description: redact(
              `Lando could not read app state to look for app folders that no longer exist: ${scan.message} Fix that problem, then rerun lando doctor.`,
            ),
          },
        ],
      }),
    );
  // A root found only through its command cache needs no attention; `apps:gc` still lists and prunes it.
  const candidates = inventory.success.candidates.filter(
    (root) =>
      root.providers.length > 0 || root.workerState || root.dataIdentity || root.recovery !== undefined,
  );
  const copiesRemovable = candidates.every((root) => root.fileSyncCopiesRemovable);
  const command = `lando apps:gc --prune${copiesRemovable ? " --volumes" : ""}${candidates.some((root) => root.cacheVolumes.length > 0) ? " --purge-caches" : ""}`;
  const orphanScan = yield* scanOrphanedDataRoots(inventory.success.scans).pipe(
    Effect.provideService(RuntimeProviderRegistry, registry.value),
  );
  const reclaimableScan = yield* inspectReclaimableRuntimeStorage(inventory.success.scans).pipe(
    Effect.provideService(RuntimeProviderRegistry, registry.value),
  );
  const orphanChecks: DoctorFinding[] = [
    ...orphanScan.rows.map(
      (row): DoctorFinding =>
        warnCheck({
          name: "orphaned-data-root",
          recovery: "manual",
          subject: redact(row.dataRoot),
          context: {
            provider: redact(row.provider),
            endpoint: redact(row.engine.endpoint),
            containers: row.containers.map((container) => redact(container.name)),
            networks: row.networks.map((network) => redact(network.name)),
          },
          solutions: [
            {
              kind: "manual",
              command: redact(row.approveCommand),
              description: redact(
                "Containers and networks left by a Lando data root that no longer exists. Review them with lando apps:gc; this command removes only this root's leftovers and keeps named volumes.",
              ),
            },
          ],
        }),
    ),
    ...orphanScan.scans
      .filter((scan) => scan.status === "failed")
      .map((scan): DoctorFinding => {
        const message = scan.message ?? "the orphan scan failed";
        return warnCheck({
          name: "orphaned-data-root-scan",
          recovery: "manual",
          subject: redact(scan.provider),
          context: { error: redact(message) },
          solutions: [
            {
              kind: "manual",
              description: redact(
                `Lando could not scan ${scan.provider} for orphaned data roots: ${message} Fix that problem, then rerun lando doctor.`,
              ),
            },
          ],
        });
      }),
  ];
  const reclaimableChecks: DoctorFinding[] = reclaimableScan.rows
    .filter((row) => row.counts.anonymousVolume > 0 || row.counts.danglingImage > 0)
    .map((row) => {
      const anonymous = row.counts.anonymousVolume;
      const images = row.counts.danglingImage;
      const parts = [
        anonymous > 0 ? `${anonymous} dangling anonymous volume${anonymous === 1 ? "" : "s"}` : undefined,
        images > 0 ? `${images} untagged image${images === 1 ? "" : "s"}` : undefined,
      ].filter((part): part is string => part !== undefined);
      const reportOnly =
        row.reportOnlyVolumes.length === 0
          ? ""
          : ` Named volumes without Lando's owner label are reported only and kept: ${row.reportOnlyVolumes.join(", ")}.`;
      const message = row.message === undefined ? "" : ` ${row.message}.`;
      return warnCheck({
        name: "reclaimable-runtime-storage",
        recovery: "manual",
        subject: redact(row.provider),
        context: {
          provider: redact(row.provider),
          endpoint: redact(row.engine.endpoint),
          anonymousVolumes: String(anonymous),
          danglingImages: String(images),
          ...(row.reportOnlyVolumes.length === 0
            ? {}
            : { reportOnlyVolumes: row.reportOnlyVolumes.map(redact) }),
          ...(row.message === undefined ? {} : { message: redact(row.message) }),
        },
        solutions: [
          {
            kind: "manual",
            command: redact("lando apps:gc"),
            description: redact(
              `Lando's private managed runtime holds ${parts.join(" and ")} that it can reclaim. Run lando apps:gc to review the items and get an approval command, then run lando apps:gc --prune --approve <token> to remove them.${reportOnly}${message}`,
            ),
          },
        ],
      });
    });

  return [
    ...scanChecks,
    ...candidates.map((record): DoctorFinding => {
      const backups = record.recovery;
      const reviewOnly =
        backups !== undefined && record.providers.length === 0 && !record.workerState && !record.dataIdentity;
      const runtimeGuidance = record.runtimeObserved
        ? ""
        : " Its runtime was not observed, so containers and volumes may be missing from this list.";
      const cleanup = copiesRemovable
        ? "Otherwise, this command cleans up all missing app roots and deletes their data volumes, including file-sync copies of app files; drop --volumes to keep data and those copies."
        : `${record.fileSyncCopiesRemovable ? "Another missing app root has file-sync copies Lando cannot remove yet." : "Lando cannot remove this provider's file-sync copies of a deleted app yet. The copies are kept."} Run lando apps:gc --prune without --volumes to remove everything else while keeping data volumes, file-sync copies and their ownership journals; caches are kept unless --purge-caches is set.`;
      const guidance = reviewOnly
        ? "Lando kept backups for this folder. Review them with lando apps:gc. You can leave them in place for recovery."
        : `${cleanup}${runtimeGuidance}${backups === undefined ? "" : " This command keeps checkpoints and snapshots. Review them separately with lando apps:gc."}`;
      const description = `The app folder no longer exists. If you moved the app, move it back to that path and keep using it. ${guidance}`;
      return warnCheck({
        name: "missing-app-root",
        subject: redact(record.root),
        recovery: "manual",
        context: Object.fromEntries(
          Object.entries({
            appRoot: record.root,
            apps: record.apps,
            providers: record.providers,
            appliedState: String(record.appliedState),
            runtimeObserved: String(record.runtimeObserved),
            containers: record.services,
            dataVolumes: record.dataVolumes,
            cacheVolumes: record.cacheVolumes,
            attempts: record.journals.map((journal) => journal.attemptId),
            phases: record.journals.map((journal) => journal.phase),
            engines: record.journals.map((journal) => journal.engineId),
            sessions: record.journals.flatMap((journal) => journal.sessions.map((session) => session.name)),
            targets: record.journals.flatMap((journal) => journal.targets.map((target) => target.volumeName)),
            ownershipMembers: record.ownershipMembers,
            workerState: record.workerState ? "yes" : "",
            appCaches: record.appCaches ? "yes" : "",
            dataIdentity: record.dataIdentity ? "yes" : "",
            checkpoints: backups?.checkpoints ?? [],
            pendingRemovals: backups?.pendingRemovals ?? [],
            snapshots: backups?.snapshots.map(({ id }) => id) ?? [],
          })
            .filter(([, value]) => (typeof value === "string" ? value !== "" : value.length > 0))
            .map(([key, value]) => [key, typeof value === "string" ? redact(value) : value.map(redact)]),
        ),
        solutions: [
          {
            kind: "manual",
            description: redact(description),
            command: redact(reviewOnly ? "lando apps:gc" : command),
          },
        ],
      });
    }),
    ...orphanChecks,
    ...reclaimableChecks,
  ];
});
