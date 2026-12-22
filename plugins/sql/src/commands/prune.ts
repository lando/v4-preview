import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import { Renderer } from "@lando/sdk/services";
import { type UiDocument, uiCallout, uiDiff, uiDocument } from "@lando/sdk/ui";
import { Effect } from "effect";

import { dbCommandRedactionTokens, dbInputFromCommand, runDbCommand } from "../run.ts";
import { type DbCommandResult, DbCommandResult as DbCommandResultSchema } from "../schemas.ts";
import { DEFAULT_SNAPSHOT_KEEP_LATEST } from "../snapshot-retention.ts";

const buildDbSnapshotPruneDocument = (result: DbCommandResult): UiDocument => {
  const candidates = result.pruneCandidates ?? [];
  const pruned = result.prunedSnapshotIds ?? [];
  const applied = result.retentionApplied === true;
  const ids = applied ? pruned : candidates;
  return uiDocument({
    title: applied ? `Deleted snapshots · ${result.service}` : `Retention preview · ${result.service}`,
    tone: applied ? "ok" : "info",
    blocks: [
      ...(!applied && ids.length > 0
        ? [
            uiCallout("Preview — no snapshots were deleted.", {
              tone: "warn",
              title: "Preview",
              remedy: "Rerun with `--yes` to delete.",
            }),
          ]
        : []),
      uiDiff(
        ids.map((id) => ({ kind: "remove" as const, path: id })),
        { empty: "No snapshots to prune." },
      ),
    ],
    footer: `${ids.length} ${ids.length === 1 ? "snapshot" : "snapshots"}`,
  });
};

export const spec = {
  id: "db:snapshots:prune",
  destructive: true,
  namespace: "db",
  bootstrap: "app",
  flags: {
    service: { type: "string", description: "Database service to prune." },
    "from-app": { type: "string", description: "Explicit sibling source app id." },
    "from-path": { type: "string", description: "Explicit canonical source app root." },
    "keep-latest": {
      type: "number",
      valueType: "integer",
      default: DEFAULT_SNAPSHOT_KEEP_LATEST,
      description: "Number of newest snapshots to retain in the selected bucket.",
      parse: (input) => {
        const value = Number(input);
        if (!Number.isSafeInteger(value) || value < 0) {
          throw new RangeError("--keep-latest must be a non-negative integer");
        }
        return value;
      },
    },
    recovery: {
      type: "boolean",
      default: false,
      description:
        "Select recovery snapshots, including upgrade restore points, instead of manual snapshots.",
    },
    preview: { type: "boolean", default: false, description: "Show deletions without removing snapshots." },
    yes: { type: "boolean", default: false, description: "Confirm snapshot deletion." },
  },
  resultSchema: DbCommandResultSchema,
  redactionTokens: dbCommandRedactionTokens,
  run: (input) => runDbCommand(dbInputFromCommand("prune", input)),
  render: ({ result }) =>
    Renderer.pipe(
      Effect.flatMap((renderer) => renderer.output.document(buildDbSnapshotPruneDocument(result))),
    ),
} as const satisfies ExecutableCommandSpec<DbCommandResult>;
