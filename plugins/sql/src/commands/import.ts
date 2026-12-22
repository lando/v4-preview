import type { ExecutableCommandSpec } from "@lando/sdk/plugins";

import { dbCommandRedactionTokens, dbInputFromCommand, runDbCommand } from "../run.ts";
import { type DbCommandResult, DbCommandResult as DbCommandResultSchema } from "../schemas.ts";
import { render } from "./recovery-hint.ts";

export const spec = {
  id: "db:import",
  destructive: true,
  namespace: "db",
  bootstrap: "app",
  streamingMode: "live",
  flags: {
    service: { type: "string", description: "Target database service." },
    yes: { type: "boolean", default: false, description: "Skip confirmation prompts." },
  },
  args: {
    file: { type: "string", required: true, description: "Dump file to import.", stdio: "stdin" },
  },
  resultSchema: DbCommandResultSchema,
  redactionTokens: dbCommandRedactionTokens,
  run: (input) => runDbCommand(dbInputFromCommand("import", input)),
  render,
} as const satisfies ExecutableCommandSpec<DbCommandResult>;
