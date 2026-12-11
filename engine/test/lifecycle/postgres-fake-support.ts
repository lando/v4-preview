import type { RuntimeProviderShape } from "@lando/sdk/services";
import { Effect, Stream } from "effect";
import {
  postgresAdminAdoptionBlockedSql,
  postgresManagedAdminProofSql,
} from "../../src/operations/database-convergence/postgres-admin-policy.ts";
import { type ClientReply, coldShellProbe, readStdin, replyStream } from "./database-fake-support.ts";

const SOCKET = "/var/run/postgresql";
type Role = { readonly password?: string; readonly superuser: boolean; readonly comment?: string };

/**
 * A PostgreSQL server after its image entrypoint created the superuser app role and database.
 * The socket and loopback trust every role; the container address requires a password.
 */
export const coldPostgresServer = () => ({
  roles: new Map<string, Role>([["app_user", { password: "FixturePassword1!", superuser: true }]]),
  databases: new Set(["postgres", "appdb"]),
  writes: [] as string[],
  sessions: [] as string[],
});
type PostgresServer = ReturnType<typeof coldPostgresServer>;

const ADOPT_LANDO_ADMIN =
  "BEGIN; CREATE ROLE lando_admin LOGIN SUPERUSER PASSWORD NULL; COMMENT ON ROLE lando_admin IS 'lando:db-admin:v1'; COMMIT;";

const login = (server: PostgresServer, argv: readonly string[], env: Readonly<Record<string, string>>) => {
  const user = argv[argv.indexOf("-U") + 1] ?? "";
  const host = argv[argv.indexOf("-h") + 1] ?? "";
  server.sessions.push(`${user}@${host}`);
  const role = server.roles.get(user);
  const target = host === SOCKET ? `on socket "${SOCKET}/.s.PGSQL.5432"` : `at "${host}", port 5432`;
  if (role === undefined)
    return {
      refusal: `psql: error: connection to server ${target} failed: FATAL:  role "${user}" does not exist\n`,
    };
  const trusted = host === SOCKET || host === "127.0.0.1";
  if (!trusted && (role.password === undefined || role.password !== env.PGPASSWORD))
    return {
      refusal: `psql: error: connection to server ${target} failed: FATAL:  password authentication failed for user "${user}"\n`,
    };
  return { user };
};

const normalized = (sql: string) => sql.replace(/\s+/gu, " ").trim();

const query = (server: PostgresServer, user: string, sql: string, vars: ReadonlyMap<string, string>) => {
  const bool = (value: boolean) => (value ? "true" : "false");
  const managed = server.roles.get("lando_admin");
  if (sql === "SELECT rolsuper FROM pg_roles WHERE rolname = current_user")
    return server.roles.get(user)?.superuser ? "t" : "f";
  if (sql === "SELECT 1") return "1";
  if (sql === normalized(`SELECT ${postgresManagedAdminProofSql}`))
    return user === "lando_admin" && managed?.comment === "lando:db-admin:v1" ? "t" : "f";
  if (sql === normalized(`SELECT ${postgresAdminAdoptionBlockedSql}`))
    return managed === undefined ? "f" : "t";
  if (sql.startsWith("SELECT EXISTS(SELECT 1 FROM pg_roles WHERE rolname = :'u')::text,")) {
    const columns = [
      bool(server.roles.has(vars.get("u") ?? "")),
      bool(server.databases.has(vars.get("db") ?? "")),
      ...(sql.includes(normalized(postgresAdminAdoptionBlockedSql)) ? [bool(managed !== undefined)] : []),
    ];
    return columns.join("\t");
  }
  if (sql === ADOPT_LANDO_ADMIN) {
    server.roles.set("lando_admin", { superuser: true, comment: "lando:db-admin:v1" });
    server.writes.push(sql);
    return "";
  }
  throw new TypeError(`Unhandled PostgreSQL query: ${sql}`);
};

const serve = (
  server: PostgresServer,
  argv: readonly string[],
  env: Readonly<Record<string, string>>,
  input: string,
): ClientReply => {
  if (argv[0] === "sh") return coldShellProbe(server.sessions, argv, { stdout: "10.89.0.2\n" });
  const session = login(server, argv, env);
  if ("refusal" in session) return { stderr: session.refusal, exitCode: 2 };
  const vars = new Map<string, string>();
  for (const [index, flag] of argv.entries()) {
    const [name, value] = flag === "-v" ? (argv[index + 1] ?? "").split(/=(.*)/su) : [];
    if (name !== undefined && value !== undefined && name !== "ON_ERROR_STOP") vars.set(name, value);
  }
  const sql = argv.includes("-c") ? (argv[argv.indexOf("-c") + 1] ?? "") : input.replace(/;\s*$/u, "");
  const row = query(server, session.user, normalized(sql), vars);
  return { stdout: row === "" ? "" : `${row}\n` };
};

export const postgresExec =
  (server: PostgresServer): RuntimeProviderShape["execStream"] =>
  (_target, options) =>
    Stream.unwrap(
      Effect.promise(async () =>
        replyStream(serve(server, options.command, options.env ?? {}, await readStdin(options))),
      ),
    );
