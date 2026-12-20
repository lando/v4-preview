import { join } from "node:path";
import { readTemplateRunInventory } from "@lando/engine/template-run/journal";
import { listTemplateConsents } from "@lando/engine/templates/consent-receipts";
import { PathsService } from "@lando/sdk/services";
import { Effect, Result } from "effect";
import { passCheckNamed, warnCheck } from "./doctor-check-builders";
import type { DoctorFinding } from "./doctor-contract";

const preserveJournal = {
  kind: "manual",
  description:
    "Keep the journal and its snapshot files. If you need to create another project now, use a different empty directory.",
} as const;

const inspectCheckpoint = {
  kind: "manual",
  description:
    "Doctor reads the checkpoint record in the journal. Use lando create --inspect-checkpoint <destination> to verify the saved initial checkpoint.",
} as const;

export const templateRunsDoctor = Effect.fnUntraced(function* (redact: (text: string) => string) {
  const inventory = yield* readTemplateRunInventory();
  const checks: DoctorFinding[] = [];
  if (inventory.unreadableRoot !== null)
    checks.push(
      warnCheck({
        name: "template-run-inventory",
        recovery: "manual",
        context: { path: redact(inventory.unreadableRoot) },
        solutions: [
          {
            kind: "manual",
            description:
              "Lando could not inspect its template run directory. Check that it is a readable local directory, then rerun lando doctor --section template-runs.",
          },
        ],
      }),
    );

  for (const entry of inventory.entries) {
    if (entry.kind === "unreadable") {
      const path = redact(entry.path);
      checks.push(
        warnCheck({
          name: "template-run-journal",
          subject: path,
          recovery: "manual",
          context: { journalPath: path, reason: entry.reason },
          solutions: [preserveJournal],
        }),
      );
      continue;
    }

    const context = {
      phase: entry.phase,
      journalPath: redact(entry.path),
      completedSteps: String(entry.completedSteps),
      totalSteps: String(entry.totalSteps),
      initialCheckpoint: entry.hasInitialCheckpoint ? "recorded" : "absent",
      ...(entry.recordedNotRestoredPaths !== undefined
        ? { recordedNotRestoredPaths: String(entry.recordedNotRestoredPaths) }
        : {}),
    };
    if (entry.publicationHeld) {
      checks.push(
        warnCheck({
          name: "template-run-publication-held",
          subject: redact(entry.destination),
          recovery: "manual",
          context,
          solutions: [
            {
              kind: "manual",
              description:
                "This publication is held for safety. Keep the destination, staging data and journal together.",
            },
            ...(entry.hasInitialCheckpoint ? [inspectCheckpoint] : []),
          ],
        }),
      );
      continue;
    }
    const cleanupPending = entry.phase === "completed" || entry.phase === "aborted";
    checks.push(
      warnCheck({
        name:
          entry.phase === "captured" || entry.phase === "export-completed"
            ? "template-run-export-checkpoint"
            : cleanupPending
              ? "template-run-cleanup-pending"
              : "template-run",
        subject: redact(entry.destination),
        recovery: "manual",
        context: {
          ...context,
          ...(entry.exportEligible
            ? { exportEligibility: "approved", exportWriter: inventory.exportWriter }
            : {}),
        },
        solutions: [preserveJournal, ...(entry.hasInitialCheckpoint ? [inspectCheckpoint] : [])],
      }),
    );
  }

  if (inventory.truncated)
    checks.push(
      warnCheck({
        name: "template-run-inventory",
        recovery: "manual",
        context: { limit: String(inventory.limit) },
        solutions: [
          {
            kind: "manual",
            description: `Lando inspected the first ${inventory.limit} candidate directories. More may contain template journals.`,
          },
        ],
      }),
    );

  const consents = yield* listTemplateConsents().pipe(Effect.result);
  if (Result.isFailure(consents)) {
    const error = consents.failure;
    const path = redact(
      error.path ?? join((yield* PathsService).roots.userConfRoot, "template-consents.json"),
    );
    checks.push(
      warnCheck({
        name: "template-consents",
        recovery: "manual",
        context: {
          path,
          reason: error.reason,
          ...(error.storedVersion === undefined ? {} : { storedVersion: String(error.storedVersion) }),
          ...(error.supportedVersion === undefined
            ? {}
            : { supportedVersion: String(error.supportedVersion) }),
          ...(error.writtenBy === undefined ? {} : { writtenBy: redact(error.writtenBy) }),
        },
        solutions: [{ kind: "manual", description: redact(error.remediation) }],
      }),
    );
  }

  return checks.length === 0 ? [passCheckNamed({ name: "template-runs", context: {} })] : checks;
});
