import type { DatabaseFamily } from "./families.ts";

export type MysqlFamily = Extract<DatabaseFamily, "mysql" | "mariadb">;
export type MysqlFamilyTool = "server" | "client" | "admin" | "dump";

type ToolNames = readonly [string, ...string[]];

/**
 * Binary names each family's images ship, preferred name first. Official MariaDB images before
 * 10.4 ship only the MySQL names, 10.4 through 10.11 ship both, and 11.x ships only the MariaDB
 * names, so a MariaDB invocation resolves its binary inside the container at run time.
 */
const MYSQL_FAMILY_TOOL_NAMES = {
  mysql: {
    server: ["mysqld"],
    client: ["mysql"],
    admin: ["mysqladmin"],
    dump: ["mysqldump"],
  },
  mariadb: {
    server: ["mariadbd", "mysqld"],
    client: ["mariadb", "mysql"],
    admin: ["mariadb-admin", "mysqladmin"],
    dump: ["mariadb-dump", "mysqldump"],
  },
} as const satisfies Record<MysqlFamily, Record<MysqlFamilyTool, ToolNames>>;

/** The binary names a family's images may ship for a tool, preferred name first. */
export const mysqlFamilyToolNames = (family: MysqlFamily, tool: MysqlFamilyTool): ToolNames =>
  MYSQL_FAMILY_TOOL_NAMES[family][tool];

/**
 * One POSIX `sh` word that expands to the first candidate name on `PATH`, or to the preferred
 * name when none is found, so a missing tool fails with the image's own "not found" error.
 * It uses shell builtins only and holds no caller text.
 */
export const mysqlFamilyToolShellWord = (family: MysqlFamily, tool: MysqlFamilyTool): string => {
  const [preferred, ...fallbacks] = mysqlFamilyToolNames(family, tool);
  if (fallbacks.length === 0) return preferred;
  return `"$(for tool in ${[preferred, ...fallbacks].join(" ")}; do command -v "$tool" >/dev/null 2>&1 && { printf %s "$tool"; exit 0; }; done; printf %s ${preferred})"`;
};

/**
 * argv that runs a family's tool inside its container with `args` passed through unchanged. A
 * resolving wrapper runs under the preferred name as `$0`, which tooling help shows as the program.
 */
export const mysqlFamilyToolArgv = (
  family: MysqlFamily,
  tool: MysqlFamilyTool,
  args: ReadonlyArray<string>,
): ReadonlyArray<string> => {
  const [preferred, ...fallbacks] = mysqlFamilyToolNames(family, tool);
  if (fallbacks.length === 0) return [preferred, ...args];
  return ["sh", "-c", `exec ${mysqlFamilyToolShellWord(family, tool)} "$@"`, preferred, ...args];
};
