import type { RuntimeProviderShape } from "@lando/sdk/services";
import { Effect, Stream } from "effect";
import { mysqlAdminProofSql } from "../../src/operations/database-convergence/mysql-admin-proof.ts";
import {
  type ClientReply,
  coldShellProbe,
  readStdin,
  replyStream,
  sqlStatements,
  unquote,
} from "./database-fake-support.ts";

type Account = { password: string; comment?: string; grants: string[] };

/** A MySQL or MariaDB server after its image entrypoint created the app login and database. */
export const coldMysqlServer = (family: "mysql" | "mariadb") => ({
  family,
  accounts: new Map<string, Account>([
    ["root@localhost", { password: "RootPassword1!", grants: ["*.*"] }],
    ["root@%", { password: "RootPassword1!", grants: ["*.*"] }],
    ["app_user@%", { password: "FixturePassword1!", grants: ["`appdb`.*"] }],
  ]),
  schemas: new Set(["appdb"]),
  writes: [] as string[],
  sessions: [] as string[],
});
type MysqlServer = ReturnType<typeof coldMysqlServer>;

const deniedLogin = (user: string, host: string) =>
  `ERROR 1045 (28000): Access denied for user '${user}'@'${host}' (using password: YES)\n`;

const statement = (server: MysqlServer, account: string, sql: string): string[] | "unsupported" => {
  const marker = sql.match(/^SELECT 'lando', '([a-z-]+)'$/u)?.[1];
  if (marker !== undefined) return [`lando\t${marker}`];
  if (sql.startsWith("SET SESSION sql_mode")) return [];
  if (sql === "SELECT CURRENT_USER()") return [account];
  if (
    sql === "SELECT 1 FROM mysql.user LIMIT 1" ||
    sql === "SELECT 1 FROM information_schema.SCHEMATA LIMIT 1"
  )
    return ["1"];
  if (sql.startsWith("SELECT User, Host, plugin FROM mysql.user WHERE (User = 'app_user' AND Host = '%')"))
    return ["app_user@%", "root@%", "root@localhost"]
      .filter((name) => server.accounts.has(name))
      .map((name) => `${name.replace("@", "\t")}\tcaching_sha2_password`);
  if (sql === "SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = 'appdb'")
    return server.schemas.has("appdb") ? ["appdb"] : [];
  if (sql === "SELECT @@partial_revokes") return server.family === "mysql" ? ["0"] : "unsupported";
  if (sql === "SHOW GRANTS FOR `app_user`@`%`")
    return [
      "GRANT USAGE ON *.* TO `app_user`@`%`",
      ...(server.accounts.get("app_user@%")?.grants ?? []).map(
        (scope) => `GRANT ALL PRIVILEGES ON ${scope} TO \`app_user\`@\`%\``,
      ),
    ];
  if (sql === "SELECT COUNT(*) FROM mysql.user WHERE User = 'lando_admin'")
    return [server.accounts.has("lando_admin@localhost") ? "1" : "0"];
  const managed = server.accounts.get("lando_admin@localhost");
  if (sql === mysqlAdminProofSql.replace(/\s+/gu, " ").replace(/;$/u, ""))
    return [account === "lando_admin@localhost" && managed?.comment === "lando:db-admin:v1" ? "1" : "0"];
  if (sql === "SHOW GRANTS FOR CURRENT_USER")
    return account === "lando_admin@localhost"
      ? ["GRANT ALL PRIVILEGES ON *.* TO `lando_admin`@`localhost` WITH GRANT OPTION"]
      : [];
  const created = sql.match(
    /^CREATE USER 'lando_admin'@'localhost' IDENTIFIED BY '((?:[^']|'')*)'(?: COMMENT '(lando:db-admin:v1)')?$/u,
  );
  const granted = sql.match(/^GRANT ALL PRIVILEGES ON (\S+) TO `app_user`@`%`$/u)?.[1];
  if (created !== null) {
    server.accounts.set("lando_admin@localhost", {
      password: unquote(created[1] ?? ""),
      ...(created[2] === undefined ? {} : { comment: created[2] }),
      grants: [],
    });
  } else if (granted !== undefined) {
    server.accounts.get("app_user@%")?.grants.push(granted);
  } else if (!/^GRANT (?:ALL PRIVILEGES|SYSTEM_USER) ON \*\.\* TO 'lando_admin'@'localhost'/u.test(sql)) {
    throw new TypeError(`Unhandled MySQL statement: ${sql}`);
  }
  server.writes.push(sql);
  return [];
};

const client = (server: MysqlServer, argv: readonly string[], env: Readonly<Record<string, string>>) => {
  const user = argv[argv.indexOf("-u") + 1] ?? "";
  const host = argv.includes("--protocol=SOCKET") ? "localhost" : (argv[argv.indexOf("-h") + 1] ?? "");
  const account = [`${user}@${host === "localhost" ? "localhost" : "%"}`, `${user}@%`].find((name) =>
    server.accounts.has(name),
  );
  server.sessions.push(`${user}@${host}`);
  return account !== undefined && server.accounts.get(account)?.password === env.MYSQL_PWD
    ? account
    : undefined;
};

const serve = (
  server: MysqlServer,
  argv: readonly string[],
  env: Readonly<Record<string, string>>,
  input: string,
) => {
  if (argv[0] === "sh" && argv[1] === "-ec")
    return coldShellProbe(server.sessions, argv, { stdout: "10.89.0.2\n" });
  const account = client(server, argv, env);
  if (account === undefined)
    return { stderr: deniedLogin(argv[argv.indexOf("-u") + 1] ?? "", "localhost"), exitCode: 1 };
  const rows: string[] = [];
  for (const [line, sql] of sqlStatements(input).entries()) {
    const result = statement(server, account, sql);
    if (result === "unsupported") {
      return {
        stdout: rows.map((row) => `${row}\n`).join(""),
        stderr: `ERROR 1193 (HY000) at line ${line + 1}: Unknown system variable 'partial_revokes'\n`,
        exitCode: 1,
      };
    }
    rows.push(...result);
  }
  return { stdout: rows.map((row) => `${row}\n`).join("") } satisfies ClientReply;
};

export const mysqlExec =
  (server: MysqlServer): RuntimeProviderShape["execStream"] =>
  (_target, options) =>
    Stream.unwrap(
      Effect.promise(async () =>
        replyStream(serve(server, options.command, options.env ?? {}, await readStdin(options))),
      ),
    );
