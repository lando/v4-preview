import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type MysqlFamily,
  type MysqlFamilyTool,
  mysqlFamilyToolArgv,
  mysqlFamilyToolNames,
  mysqlFamilyToolShellWord,
} from "@lando/sdk/database-creds";

const hostShell = Bun.which("sh");
const posix = process.platform !== "win32" && hostShell !== null;

// A stub prints its own name, each argument, MYSQL_PWD, and stdin, using shell builtins only,
// because the private bin directory is the entire PATH.
const STUB = `#!/bin/sh
printf 'tool:%s\\n' "\${0##*/}"
for arg do printf 'arg:[%s]\\n' "$arg"; done
printf 'pwd:%s\\n' "$MYSQL_PWD"
while IFS= read -r line; do printf 'stdin:%s\\n' "$line"; done
`;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A bin directory holding exactly the named stubs, used as the whole PATH. */
const binWith = (...names: string[]): string => {
  const bin = mkdtempSync(join(tmpdir(), "lando-mysql-tools-"));
  roots.push(bin);
  for (const name of names) {
    const path = join(bin, name);
    writeFileSync(path, STUB);
    chmodSync(path, 0o755);
  }
  return bin;
};

const runOnHost = (
  argv: ReadonlyArray<string>,
  options: { readonly bin: string; readonly stdin?: string; readonly password?: string },
) => {
  if (hostShell === null) throw new Error("host sh is required");
  const [program, ...rest] = argv;
  // The generated argv names `sh`; the private PATH holds no shell, so run the host's.
  const command = program === "sh" ? [hostShell, ...rest] : [join(options.bin, program ?? ""), ...rest];
  const result = Bun.spawnSync(command, {
    env: { PATH: options.bin, ...(options.password === undefined ? {} : { MYSQL_PWD: options.password }) },
    stdin: options.stdin === undefined ? "ignore" : Buffer.from(options.stdin),
  });
  return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
};

describe("MySQL-family tool names", () => {
  test.each([
    ["mysql", "server", ["mysqld"]],
    ["mysql", "client", ["mysql"]],
    ["mysql", "admin", ["mysqladmin"]],
    ["mysql", "dump", ["mysqldump"]],
    ["mariadb", "server", ["mariadbd", "mysqld"]],
    ["mariadb", "client", ["mariadb", "mysql"]],
    ["mariadb", "admin", ["mariadb-admin", "mysqladmin"]],
    ["mariadb", "dump", ["mariadb-dump", "mysqldump"]],
  ] as const)("%s %s prefers %j", (family: MysqlFamily, tool: MysqlFamilyTool, names) => {
    expect(mysqlFamilyToolNames(family, tool)).toEqual(names);
  });

  test("a MySQL tool runs directly with no shell", () => {
    expect(mysqlFamilyToolArgv("mysql", "dump", ["-u", "lando"])).toEqual(["mysqldump", "-u", "lando"]);
    expect(mysqlFamilyToolShellWord("mysql", "admin")).toBe("mysqladmin");
  });
});

describe.skipIf(!posix)("MariaDB tool resolution inside the container", () => {
  test("uses the MySQL name when the image ships only that", () => {
    const bin = binWith("mysqldump");
    const result = runOnHost(mysqlFamilyToolArgv("mariadb", "dump", ["appdb"]), { bin });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toStartWith("tool:mysqldump\narg:[appdb]\n");
  });

  test("prefers the MariaDB name when the image ships both", () => {
    const bin = binWith("mysqldump", "mariadb-dump");
    const result = runOnHost(mysqlFamilyToolArgv("mariadb", "dump", ["appdb"]), { bin });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toStartWith("tool:mariadb-dump\n");
  });

  test("fails as a missing command when the image ships neither", () => {
    const bin = binWith();
    const result = runOnHost(mysqlFamilyToolArgv("mariadb", "client", ["-e", "SELECT 1"]), { bin });
    expect(result.exitCode).toBe(127);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("mariadb");
  });

  test("passes arguments, the password, and stdin through unchanged", () => {
    const bin = binWith("mysql");
    const args = ["two words", `it's "quoted"`, "$HOME and $(id)", "", "-e", "SELECT `x`;"];
    const result = runOnHost(mysqlFamilyToolArgv("mariadb", "client", args), {
      bin,
      password: "p@ss $word",
      stdin: "CREATE TABLE t (a INT);\nSELECT 1;\n",
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(
      [
        "tool:mysql",
        ...args.map((arg) => `arg:[${arg}]`),
        "pwd:p@ss $word",
        "stdin:CREATE TABLE t (a INT);",
        "stdin:SELECT 1;",
        "",
      ].join("\n"),
    );
  });

  test.each([
    [["mariadbd", "mysqld"], "mariadbd"],
    [["mysqld"], "mysqld"],
    [[], "mariadbd"],
  ])("the shell word expands to a bare name with %j on PATH, also under sh -e", (present, expected) => {
    const bin = binWith(...present);
    const word = mysqlFamilyToolShellWord("mariadb", "server");
    for (const flags of ["-c", "-ec"]) {
      const result = runOnHost(["sh", flags, `daemon=${word}\nprintf '%s' "$daemon"`], { bin });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(expected);
    }
  });
});
