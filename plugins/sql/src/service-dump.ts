import type { DataEndpoint, Environment } from "@lando/sdk/schema";
import { Effect, Stream } from "effect";
import type { SqlConcreteExec, SqlMover } from "./actions.ts";
import type { SqlCreds } from "./creds.ts";
import type { DumpCompletionCheck } from "./dump-completeness.ts";
import { type SqlCredentialSecrets, SqlEnvironmentSession } from "./environment.ts";
import { type SqlFamily, dumpCommand, dumpCompleteness, mysqlDatabaseDefaultsCommand } from "./families.ts";
import { readMysqlDatabaseDefaults, withMysqlDatabaseDefaults } from "./mysql-dump-defaults.ts";

type ServiceDumpEndpoint = Extract<DataEndpoint, { readonly _tag: "serviceCmd" }>;

/** The same native dump for publication and direct logical copy. Nothing executes until it is read. */
export const serviceDump = (
  mover: Pick<SqlMover, "read">,
  exec: SqlConcreteExec,
  input: Pick<ServiceDumpEndpoint, "app" | "service"> & {
    readonly family: Exclude<SqlFamily, "mssql">;
    readonly creds: SqlCreds;
    readonly env: Environment;
    readonly session: SqlEnvironmentSession["Service"];
    readonly secrets: () => SqlCredentialSecrets;
    readonly retry: string;
  },
) => {
  const { app, service, family, creds, retry } = input;
  const command = dumpCommand(family, creds);
  const from = { _tag: "serviceCmd", app, service, command } satisfies ServiceDumpEndpoint;
  const body = Stream.unwrap(
    Effect.gen(function* () {
      const env = yield* input.session.resolveEnvironment(input.env);
      const secrets = input.secrets();
      if (family !== "mysql" && family !== "mariadb") return mover.read({ ...from, env, secrets });

      const query = mysqlDatabaseDefaultsCommand(family, creds);
      const defaults = yield* readMysqlDatabaseDefaults(exec(service, query, env), {
        service,
        command: query,
        secrets,
        retry,
      }).pipe(Effect.provideService(SqlEnvironmentSession, input.session));
      return withMysqlDatabaseDefaults(mover.read({ ...from, env, secrets }), defaults, {
        service,
        command,
        retry,
      });
    }),
  );
  const label = `${app}/${service}`;
  const remediation = `Check the dump client and database logs for ${label}, then retry ${retry}.`;
  const completion = {
    label,
    rule: dumpCompleteness(family),
    remediation: { empty: remediation, truncated: remediation },
  } satisfies DumpCompletionCheck;
  return { body, completion };
};

export type ServiceDump = ReturnType<typeof serviceDump>;
