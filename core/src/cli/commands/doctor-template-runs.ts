import { readTemplateRunInventory } from "@lando/engine/template-run/journal";
import { Effect } from "effect";
import { passCheckNamed, warnCheck } from "./doctor-check-builders";
import type { DoctorFinding } from "./doctor-contract";

const preserveJournal = {
  kind: "manual",
  description:
    "Keep the journal and its snapshot files. If you need to create another project now, use a different empty directory.",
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

    const cleanupPending = entry.phase === "completed" || entry.phase === "aborted";
    checks.push(
      warnCheck({
        name: cleanupPending ? "template-run-cleanup-pending" : "template-run",
        subject: redact(entry.destination),
        recovery: "manual",
        context: {
          phase: entry.phase,
          journalPath: redact(entry.path),
          completedSteps: String(entry.completedSteps),
          totalSteps: String(entry.totalSteps),
        },
        solutions: [preserveJournal],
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

  return checks.length === 0 ? [passCheckNamed({ name: "template-runs", context: {} })] : checks;
});
