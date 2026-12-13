import { ProviderInternalError } from "@lando/sdk/errors";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { Effect, Stream } from "effect";
import { plan } from "../operations/start-progress-topology-support.ts";
import { type ClientReply, readStdin, replyStream, sqlStatements, unquote } from "./database-fake-support.ts";

export const execUnavailable = new ProviderInternalError({
  providerId: plan.provider,
  operation: "exec",
  message: "Temporary exec transport failure",
  remediation: "Retry after startup.",
});

const SA_PASSWORD = "FixturePassword1!";
const odbc = "Sqlcmd: Error: Microsoft ODBC Driver 18 for SQL Server :";
const loginFailed = (user: string) => `${odbc} Login failed for user '${user}'..\n`;

type MssqlState = {
  databaseExists: boolean;
  /** Whether this boot's error log shows recovery; the default is a server that finished booting. */
  bootRecovered?: boolean;
  /** A retained `lando_admin` that accepts logins only once `sa` has proved itself. */
  managed?: { ready: boolean; catalogReads: number };
  /** The `lando_admin` login adoption created, with the password it was created with. */
  adopted?: string;
  /** Every statement that changed the server, in order. */
  writes?: string[];
  /** The login and database of every client session, in order. */
  sessions?: string[];
  loseWriteResponse?: boolean;
  writeResponse?: ReturnType<RuntimeProviderShape["execStream"]>;
  verificationResponse?: ReturnType<RuntimeProviderShape["execStream"]>;
  recovery?: {
    remaining: number;
    creates: number;
    /** Catalog state, or the SQL Server error the login sees while the catalog says ONLINE. */
    state: "RECOVERING" | "ONLINE" | "922" | "18401";
  };
};

/** A SQL Server whose `sa` login is `FixturePassword1!` and whose catalog may lack `appdb`. */
const sqlServer = (state: MssqlState) => {
  const accepts = (user: string, password: string | undefined) => {
    if (user === "sa") return password === SA_PASSWORD;
    if (user !== "lando_admin") return false;
    if (state.managed !== undefined) return state.managed.ready;
    return state.adopted !== undefined && state.adopted === password;
  };
  const recovering = () => state.databaseExists && (state.recovery?.remaining ?? 0) > 0;
  const statement = (login: string, sql: string): string | undefined => {
    if (/^(?:SET |BEGIN TRANSACTION$|COMMIT TRANSACTION$)/u.test(sql)) return undefined;
    const literal = sql.match(/^SELECT N'(lando:[a-z]+)'$/u)?.[1];
    if (literal !== undefined) return literal;
    const proved = sql.match(/ORIGINAL_LOGIN\(\) = N'(\w+)' AND IS_SRVROLEMEMBER\(N'sysadmin'\) = 1/u)?.[1];
    if (proved !== undefined) return login === proved ? "1" : "0";
    if (sql.startsWith("SELECT CAST(is_disabled AS int) FROM sys.server_principals WHERE name = N'sa'"))
      return "0";
    if (sql.startsWith("SELECT state_desc") && sql.endsWith("WHERE name = N'appdb'")) {
      if (!state.databaseExists) return undefined;
      if (recovering() && state.recovery?.state === "RECOVERING") {
        state.recovery.remaining--;
        return "RECOVERING";
      }
      return "ONLINE";
    }
    if (sql === "SELECT ORIGINAL_LOGIN()") return login;
    if (sql === "SELECT COUNT(*) FROM sys.server_principals WHERE name = N'lando_admin'") {
      if (state.managed === undefined) return state.adopted === undefined ? "0" : "1";
      state.managed.catalogReads++;
      return "1";
    }
    if (sql.startsWith("SELECT TOP (17) name FROM sys.databases WHERE database_id > 4"))
      return state.databaseExists ? "appdb" : undefined;
    const adopted = sql.match(/^CREATE LOGIN \[lando_admin\] WITH PASSWORD = N'(.*)'$/u)?.[1];
    if (sql === "CREATE DATABASE [appdb]") {
      if (state.recovery) state.recovery.creates++;
      state.databaseExists = true;
    } else if (adopted !== undefined) {
      state.adopted = unquote(adopted);
    } else if (
      !/^(?:ALTER LOGIN \[sa\] WITH PASSWORD = |ALTER SERVER ROLE \[sysadmin\] ADD MEMBER)/u.test(sql)
    ) {
      throw new TypeError(`Unhandled SQL Server statement: ${sql}`);
    }
    state.writes?.push(sql);
    return undefined;
  };
  const sqlcmd = (
    argv: readonly string[],
    env: Readonly<Record<string, string>>,
    input: string,
  ): ClientReply => {
    const user = argv[argv.indexOf("-U") + 1] ?? "";
    const database = argv[argv.indexOf("-d") + 1];
    state.sessions?.push(`${user}@${database}`);
    if (!accepts(user, env.SQLCMDPASSWORD)) return { stderr: loginFailed(user), exitCode: 1 };
    if (database === "appdb") {
      if (!state.databaseExists)
        return {
          stderr: `${odbc} Cannot open database "appdb" requested by the login. The login failed..\n${loginFailed(user)}`,
          exitCode: 1,
        };
      if (recovering() && state.recovery !== undefined) {
        state.recovery.remaining--;
        const refusal = {
          RECOVERING: `${odbc} Cannot open database "appdb" requested by the login. The login failed..\n${loginFailed(user)}`,
          ONLINE: `${odbc} Cannot open database "appdb" requested by the login. The login failed..\n${loginFailed(user)}`,
          "922": `${odbc} Database 'appdb' is being recovered. Waiting until recovery is finished..\n`,
          "18401": `${odbc} Login failed for user '${user}'. Reason: Server is in script upgrade mode. Only administrator can connect at this time..\n`,
        }[state.recovery.state];
        return { stderr: refusal, exitCode: 1 };
      }
    }
    if (state.managed && user === "sa" && input.includes("IS_SRVROLEMEMBER")) state.managed.ready = true;
    const rows = sqlStatements(input).flatMap((sql) => statement(user, sql) ?? []);
    return { stdout: rows.map((row) => `${row}\n`).join("") };
  };
  return (argv: readonly string[], env: Readonly<Record<string, string>>, input: string): ClientReply => {
    if (argv[0] === "sh") {
      state.sessions?.push("matched-probe");
      const matched =
        accepts("lando_admin", env.ADMIN_PASSWORD) &&
        state.databaseExists &&
        !recovering() &&
        accepts("sa", env.PASSWORD);
      // An absent `lando_admin` is a real sqlcmd refusal on stderr, not an empty miss.
      return matched ? { stdout: "lando-matched\n" } : { stderr: loginFailed("lando_admin"), exitCode: 1 };
    }
    // A wrapped session is one exec: the shell runs sqlcmd and, on a refused login, reads the log.
    const wrapped = argv[0] === "/bin/sh" && argv[3] === "lando-mssql-client";
    const nonce = argv[4];
    const reply = sqlcmd(wrapped ? argv.slice(5) : argv, env, input);
    if (!wrapped || nonce === undefined) return reply;
    const stderr = reply.stderr ?? "";
    if (!stderr.includes("Login failed for user '") && !stderr.includes("Msg 18456,")) return reply;
    return { ...reply, stderr: `${stderr}${nonce}=${state.bootRecovered === false ? 0 : 1}\n` };
  };
};

export const mssqlExec = (state: MssqlState): RuntimeProviderShape["execStream"] => {
  const server = sqlServer(state);
  return (_target, options) =>
    Stream.unwrap(
      Effect.promise(async () => {
        const input = await readStdin(options);
        const env = options.env ?? {};
        if (
          state.verificationResponse !== undefined &&
          state.databaseExists &&
          env.SQLCMDPASSWORD === SA_PASSWORD &&
          input.includes("IS_SRVROLEMEMBER")
        )
          return state.verificationResponse;
        const created = input.includes("CREATE DATABASE [appdb]");
        const reply = replyStream(server(options.command, env, input));
        if (created && state.writeResponse !== undefined) return state.writeResponse;
        if (created && state.loseWriteResponse) return Stream.fail(execUnavailable);
        return reply;
      }),
    );
};
