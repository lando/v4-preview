import type { ExecutableCommandSpec } from "@lando/sdk/plugins";
import { Renderer } from "@lando/sdk/services";
import { uiVerdict } from "@lando/sdk/ui";
import { Effect } from "effect";

import { dbCommandRedactionTokens, dbInputFromCommand, runDbCommand } from "../run.ts";
import { type DbCommandResult, DbCommandResult as DbCommandResultSchema } from "../schemas.ts";

export const spec = {
  id: "db:snapshot",
  namespace: "db",
  bootstrap: "app",
  flags: {
    service: { type: "string", description: "Source database service." },
    yes: { type: "boolean", default: false, description: "Skip confirmation prompts." },
    label: { type: "string", description: "Optional snapshot label." },
    compression: {
      type: "string",
      options: ["gzip", "zstd", "none"],
      description: "Store the snapshot as an archive with this compression. Archives use zstd by default.",
    },
  },
  resultSchema: DbCommandResultSchema,
  redactionTokens: dbCommandRedactionTokens,
  run: (input) => runDbCommand(dbInputFromCommand("snapshot", input)),
  render: ({ result }) =>
    result.snapshotId === undefined
      ? Effect.void
      : Renderer.pipe(
          Effect.flatMap((renderer) =>
            renderer.output.document(
              uiVerdict({
                title: `Snapshot created · ${result.service}`,
                tone: "ok",
                kv: [
                  { label: "Snapshot", value: result.snapshotId ?? "" },
                  { label: "Service", value: result.service },
                ],
                nextSteps: ["lando db:snapshots"],
              }),
            ),
          ),
        ),
} as const satisfies ExecutableCommandSpec<DbCommandResult>;
