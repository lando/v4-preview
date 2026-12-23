import { describe, expect, test } from "bun:test";
import { classifyDatabaseClientResult, mysqlFamilyToolArgv } from "@lando/sdk/database-creds";
import { SqlCredentialApplyError } from "@lando/sdk/errors";
import { ServiceName } from "@lando/sdk/schema";
import { Effect, Exit } from "effect";

import { matchedBatch } from "../../src/operations/database-convergence/matched-probe.ts";
import { mysqlFamily } from "../../src/operations/database-convergence/mysql-family.ts";
import { mysqlTestSchemaGrants } from "../../src/operations/database-convergence/mysql-test-grants.ts";
import type {
  AdapterContext,
  AdminCredential,
  ClientRequest,
  ClientResult,
  CredentialStep,
} from "../../src/operations/database-convergence/types.ts";
import { observedDelta } from "./database-convergence-support.ts";

const SECRET = "app-s3cret-value";
const ROOT_SECRET = "root-s3cret-value";
const OLD_ROOT = "old-root-s3cret";
const CANARY = "leak-canary-ZZ9";

const failure = (message: string, exitCode?: number) =>
  new SqlCredentialApplyError({
    service: "database",
    family: "mysql",
    phase: "preflight",
    mutation: "none",
    completed: [],
    message,
    ...(exitCode === undefined ? {} : { exitCode }),
    remediation:
      "Check the database client, authentication policy, and administrator privileges before retrying.",
  });

type Handler = (request: ClientRequest) => ClientResult;

const result = (
  family: "mysql" | "mariadb",
  partial: { readonly stdout?: string; readonly stderr?: string; readonly exitCode?: number },
): ClientResult => {
  const exitCode = partial.exitCode ?? 0;
  const stderr = partial.stderr ?? "";
  return {
    stdout: partial.stdout ?? "",
    stderr,
    exitCode,
    state: classifyDatabaseClientResult(family, { exitCode, stderr }),
  };
};

const rejected = (family: "mysql" | "mariadb") =>
  result(family, {
    exitCode: 1,
    stderr: "ERROR 1045 (28000): Access denied for user 'root'@'localhost' (using password: YES)",
  });

const makeContext = (options: {
  readonly family?: "mysql" | "mariadb";
  readonly host?: string;
  readonly desired?: Partial<AdapterContext["desired"]>;
  readonly applied?: Partial<AdapterContext["applied"]>;
  readonly handle: Handler;
}): AdapterContext => {
  const family = options.family ?? "mysql";
  return {
    family,
    port: 3306,
    host: options.host ?? "10.89.0.2",
    desired: {
      user: "lando",
      database: "appdb",
      password: SECRET,
      ...options.desired,
    },
    applied: {
      user: "lando",
      password: "old-app",
      rootPassword: OLD_ROOT,
      ...options.applied,
    },
    service: ServiceName.make("database"),
    run: (request) => Effect.succeed(options.handle(request)),
    failure,
  };
};

const runAdmin = <A>(effect: Effect.Effect<A, SqlCredentialApplyError>) => Effect.runPromise(effect);
const runExit = <A>(effect: Effect.Effect<A, SqlCredentialApplyError>) => Effect.runPromiseExit(effect);

const firstStep = (steps: readonly CredentialStep[]) => {
  const step = steps[0];
  if (step === undefined) throw new Error("expected at least one credential step");
  return step;
};

const stdinOf = (steps: readonly CredentialStep[]) => steps.map((step) => step.request.stdin ?? "");
const argvJoined = (steps: readonly CredentialStep[]) => steps.map((step) => step.request.argv.join(" "));

const catalogHandler = (options: {
  readonly family?: "mysql" | "mariadb";
  readonly users?: string;
  readonly schema?: string;
  readonly partial?: string;
  readonly grants?: string;
  readonly appLogin?: ClientResult;
  readonly rootLocal?: ClientResult;
  readonly rootPercent?: ClientResult;
  readonly adminPassword?: string;
}): Handler => {
  const family = options.family ?? "mysql";
  return (request) => {
    const stdin = request.stdin ?? "";
    const argv = request.argv.join(" ");
    const isSocket = argv.includes("--protocol=SOCKET");
    const userFlag = request.argv[request.argv.indexOf("-u") + 1];

    if (stdin.includes("SELECT CURRENT_USER()") && stdin.includes("FROM mysql.user LIMIT 1")) {
      if (userFlag !== "root") return rejected(family);
      if (options.adminPassword !== undefined && request.env?.MYSQL_PWD !== options.adminPassword) {
        return rejected(family);
      }
      return result(family, { stdout: "root@localhost\n1\n1\n" });
    }

    if (stdin.includes("SELECT 'lando', 'users';")) {
      const users =
        options.users ??
        "lando\t%\tcaching_sha2_password\nroot\t%\tcaching_sha2_password\nroot\tlocalhost\tcaching_sha2_password\n";
      const unsupported = options.partial === undefined && family === "mariadb";
      return result(family, {
        stdout: `lando\tusers\n${users}lando\tschemas\n${options.schema ?? "appdb\n"}lando\tpartial-revokes\n${
          unsupported ? "" : `${options.partial ?? "0"}\nlando\tend\n`
        }`,
        ...(unsupported
          ? { exitCode: 1, stderr: "ERROR 1193 (HY000) at line 7: Unknown system variable 'partial_revokes'" }
          : {}),
      });
    }
    if (stdin.includes("SHOW GRANTS FOR")) {
      return result(family, {
        stdout:
          options.grants ??
          "GRANT ALL PRIVILEGES ON `appdb`.* TO `lando`@`%`\nGRANT ALL PRIVILEGES ON `appdb\\_test%`.* TO `lando`@`%`\nGRANT ALL PRIVILEGES ON `test\\_appdb%`.* TO `lando`@`%`\n",
      });
    }
    if (stdin.includes("SELECT CURRENT_USER()") && !isSocket && userFlag === "lando") {
      return options.appLogin ?? result(family, { stdout: "lando@%\n" });
    }
    if (stdin.includes("SELECT CURRENT_USER()") && isSocket && userFlag === "root") {
      return options.rootLocal ?? rejected(family);
    }
    if (stdin.includes("SELECT CURRENT_USER()") && !isSocket && userFlag === "root") {
      return options.rootPercent ?? rejected(family);
    }
    if (stdin.includes("CREATE ") || stdin.includes("ALTER ") || stdin.includes("GRANT ")) {
      return result(family, { stdout: "" });
    }
    return result(family, {
      exitCode: 1,
      stderr: `unhandled probe: ${stdin.slice(0, 80)}`,
    });
  };
};

describe("mysqlFamily admin", () => {
  test("accepts root over the stock socket with catalog read proof", async () => {
    const adapter = mysqlFamily(
      makeContext({
        handle: catalogHandler({ adminPassword: OLD_ROOT }),
      }),
    );
    await expect(runAdmin(adapter.admin({ user: "root", password: OLD_ROOT }))).resolves.toBe("accepted");
  });

  test("rejects a wrong root password without mutation probes", async () => {
    const calls: ClientRequest[] = [];
    const adapter = mysqlFamily(
      makeContext({
        handle: (request) => {
          calls.push(request);
          return rejected("mysql");
        },
      }),
    );
    await expect(runAdmin(adapter.admin({ user: "root", password: "nope" }))).resolves.toBe("rejected");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.argv).toContain("--protocol=SOCKET");
    expect(calls[0]?.argv.join(" ")).not.toContain(CANARY);
  });

  test("returns insufficient-privilege when root cannot read mysql.user", async () => {
    const adapter = mysqlFamily(
      makeContext({
        handle: () =>
          result("mysql", {
            exitCode: 1,
            stderr: "ERROR 1142 (42000): SELECT command denied to user 'root'@'localhost' for table 'user'",
          }),
      }),
    );
    await expect(runAdmin(adapter.admin({ user: "root", password: OLD_ROOT }))).resolves.toBe(
      "insufficient-privilege",
    );
  });

  test("never puts the password on argv and uses MYSQL_PWD", async () => {
    const calls: ClientRequest[] = [];
    const adapter = mysqlFamily(
      makeContext({
        handle: (request) => {
          calls.push(request);
          return result("mysql", { stdout: "root@localhost\n1\n1\n" });
        },
      }),
    );
    await runAdmin(adapter.admin({ user: "root", password: OLD_ROOT }));
    expect(calls[0]?.argv.some((part) => part.includes(OLD_ROOT))).toBe(false);
    expect(calls[0]?.env?.MYSQL_PWD).toBe(OLD_ROOT);
    expect(calls[0]?.argv[0]).toBe("mysql");
    expect(calls[0]?.argv).toContain("--no-defaults");
    expect(calls[0]?.argv).toContain("--binary-mode");
  });

  test("mariadb admin resolves the client through the shared MySQL-family tool names", async () => {
    const calls: ClientRequest[] = [];
    const adapter = mysqlFamily(
      makeContext({
        family: "mariadb",
        handle: (request) => {
          calls.push(request);
          return result("mariadb", { stdout: "root@localhost\n1\n1\n" });
        },
      }),
    );
    await runAdmin(adapter.admin({ user: "root", password: OLD_ROOT }));
    expect(calls[0]?.argv.slice(0, 4)).toEqual([...mysqlFamilyToolArgv("mariadb", "client", [])]);
  });
});

describe("mysqlFamily delta", () => {
  const admin: AdminCredential = { user: "root", password: OLD_ROOT };

  test("returns no steps when app user, password, database, and grants already match", async () => {
    const adapter = mysqlFamily(
      makeContext({
        handle: catalogHandler({
          appLogin: result("mysql", { stdout: "lando@%\n" }),
          grants:
            "GRANT ALL PRIVILEGES ON `appdb`.* TO `lando`@`%`\nGRANT ALL PRIVILEGES ON `appdb\\_test%`.* TO `lando`@`%`\nGRANT ALL PRIVILEGES ON `test\\_appdb%`.* TO `lando`@`%`\n",
        }),
      }),
    );
    const steps = await runAdmin(observedDelta(adapter, admin));
    expect(steps).toEqual([]);
  });

  test("plans CREATE DATABASE, CREATE USER, and scoped primary + test GRANTs for a fresh baseline", async () => {
    const adapter = mysqlFamily(
      makeContext({
        handle: catalogHandler({
          users: "root\tlocalhost\tcaching_sha2_password\n",
          schema: "",
        }),
      }),
    );
    const steps = await runAdmin(observedDelta(adapter, admin));
    expect(steps.map((step) => [...step.members])).toEqual([
      ["database"],
      ["user", "password"],
      ["user"],
      ["user"],
      ["user"],
    ]);
    const sql = stdinOf(steps).join("\n");
    expect(sql).toContain("CREATE DATABASE `appdb`;");
    expect(sql).toContain("CREATE USER `lando`@`%` IDENTIFIED BY ");
    expect(sql).toContain(`'${SECRET}'`);
    expect(sql).toContain("GRANT ALL PRIVILEGES ON `appdb`.* TO `lando`@`%`;");
    expect(sql).toContain("GRANT ALL PRIVILEGES ON `appdb\\_test%`.* TO `lando`@`%`;");
    expect(sql).toContain("GRANT ALL PRIVILEGES ON `test\\_appdb%`.* TO `lando`@`%`;");
    expect(sql).not.toContain("ON *.* TO `lando`");
    expect(argvJoined(steps).every((argv) => argv.includes("--protocol=SOCKET"))).toBe(true);
    expect(argvJoined(steps).some((argv) => argv.includes(SECRET))).toBe(false);
  });

  test("plans ALTER USER when the desired app password is rejected over TCP", async () => {
    const adapter = mysqlFamily(
      makeContext({
        handle: catalogHandler({
          appLogin: rejected("mysql"),
        }),
      }),
    );
    const steps = await runAdmin(observedDelta(adapter, admin));
    expect(steps).toHaveLength(1);
    const alter = firstStep(steps);
    expect([...alter.members]).toEqual(["password"]);
    expect(alter.request.stdin).toContain("ALTER USER `lando`@`%` IDENTIFIED BY ");
    expect(alter.request.stdin).toContain(SECRET);
  });

  test("plans primary and scoped test GRANTs when direct database grants are missing", async () => {
    const adapter = mysqlFamily(
      makeContext({
        handle: catalogHandler({
          appLogin: result("mysql", { stdout: "lando@%\n" }),
          grants: "GRANT USAGE ON *.* TO `lando`@`%`\n",
        }),
      }),
    );
    const steps = await runAdmin(observedDelta(adapter, admin));
    expect(steps).toHaveLength(3);
    expect(steps.map((step) => [...step.members])).toEqual([["user"], ["user"], ["user"]]);
    expect(stdinOf(steps)[0]).toContain("GRANT ALL PRIVILEGES ON `appdb`.* TO `lando`@`%`;");
    expect(stdinOf(steps)[1]).toContain("GRANT ALL PRIVILEGES ON `appdb\\_test%`.* TO `lando`@`%`;");
    expect(stdinOf(steps)[2]).toContain("GRANT ALL PRIVILEGES ON `test\\_appdb%`.* TO `lando`@`%`;");
  });

  test("plans only missing scoped test GRANTs when an existing login already has the primary database grant", async () => {
    const adapter = mysqlFamily(
      makeContext({
        family: "mariadb",
        handle: catalogHandler({
          family: "mariadb",
          appLogin: result("mariadb", { stdout: "lando@%\n" }),
          grants: "GRANT ALL PRIVILEGES ON `appdb`.* TO `lando`@`%`\n",
        }),
      }),
    );
    const steps = await runAdmin(observedDelta(adapter, admin));
    expect(steps).toHaveLength(2);
    expect(steps.map((step) => [...step.members])).toEqual([["user"], ["user"]]);
    expect(stdinOf(steps)[0]).toContain("GRANT ALL PRIVILEGES ON `appdb\\_test%`.* TO `lando`@`%`;");
    expect(stdinOf(steps)[1]).toContain("GRANT ALL PRIVILEGES ON `test\\_appdb%`.* TO `lando`@`%`;");
  });

  test("also grants Rails <stem>_test% when primary database ends with _development", async () => {
    const adapter = mysqlFamily(
      makeContext({
        family: "mariadb",
        desired: { database: "app_development" },
        handle: catalogHandler({
          family: "mariadb",
          schema: "app_development\n",
          appLogin: result("mariadb", { stdout: "lando@%\n" }),
          grants: "GRANT ALL PRIVILEGES ON `app\\_development`.* TO `lando`@`%`\n",
        }),
      }),
    );
    const steps = await runAdmin(observedDelta(adapter, admin));
    expect(steps).toHaveLength(3);
    expect(stdinOf(steps)[0]).toContain("ON `app\\_development\\_test%`.* TO `lando`@`%`;");
    expect(stdinOf(steps)[1]).toContain("ON `app\\_test%`.* TO `lando`@`%`;");
    expect(stdinOf(steps)[2]).toContain("ON `test\\_app\\_development%`.* TO `lando`@`%`;");
  });

  test("escapes underscore database names for primary and test grants when partial_revokes is off", async () => {
    const adapter = mysqlFamily(
      makeContext({
        desired: { database: "my_db" },
        handle: catalogHandler({
          users: "root\tlocalhost\tmysql_native_password\n",
          schema: "my_db\n",
          partial: "0",
        }),
      }),
    );
    const steps = await runAdmin(observedDelta(adapter, admin));
    const grants = steps.filter((step) => step.request.stdin?.includes("GRANT "));
    expect(grants).toHaveLength(3);
    expect(grants[0]?.request.stdin).toContain("ON `my\\_db`.* TO");
    expect(grants[1]?.request.stdin).toContain("ON `my\\_db\\_test%`.* TO");
    expect(grants[2]?.request.stdin).toContain("ON `test\\_my\\_db%`.* TO");
  });

  test("uses literal primary and exact test grant scopes when partial_revokes is on", async () => {
    const adapter = mysqlFamily(
      makeContext({
        desired: { database: "my_db" },
        handle: catalogHandler({
          users: "root\tlocalhost\tmysql_native_password\n",
          schema: "",
          partial: "ON",
        }),
      }),
    );
    const steps = await runAdmin(observedDelta(adapter, admin));
    const grants = steps.filter((step) => step.request.stdin?.includes("GRANT "));
    expect(grants).toHaveLength(3);
    expect(grants[0]?.request.stdin).toContain("ON `my_db`.* TO");
    expect(grants[0]?.request.stdin).not.toContain("my\\_db");
    expect(grants[1]?.request.stdin).toContain("ON `my_db_test`.* TO");
    expect(grants[1]?.request.stdin).not.toContain("_test%");
    expect(grants[2]?.request.stdin).toContain("ON `test_my_db`.* TO");
    expect(grants[2]?.request.stdin).not.toContain("test_my_db%");
  });

  test("skips test-schema grants when the primary database is already a test name or exceeds 64-byte limit", async () => {
    for (const testDb of ["app_test", "APP_TEST", "test_app", "TEST_APP"]) {
      const alreadyTest = mysqlFamily(
        makeContext({
          desired: { database: testDb },
          handle: catalogHandler({
            schema: `${testDb}\n`,
            appLogin: result("mariadb", { stdout: "lando@%\n" }),
            grants: `GRANT ALL PRIVILEGES ON \`${testDb.replaceAll("_", "\\_")}\`.* TO \`lando\`@\`%\`\n`,
          }),
        }),
      );
      expect(await runAdmin(observedDelta(alreadyTest, admin))).toEqual([]);
    }

    const exactFit = "a".repeat(58);
    const exactFitAdapter = mysqlFamily(
      makeContext({
        desired: { database: exactFit },
        handle: catalogHandler({
          schema: `${exactFit}\n`,
          appLogin: result("mariadb", { stdout: "lando@%\n" }),
          grants: `GRANT ALL PRIVILEGES ON \`${exactFit}\`.* TO \`lando\`@\`%\`\n`,
        }),
      }),
    );
    const exactSteps = await runAdmin(observedDelta(exactFitAdapter, admin));
    expect(exactSteps).toHaveLength(2);
    expect(stdinOf(exactSteps)[0]).toContain(`ON \`${exactFit}\\_test\`.* TO`);
    expect(stdinOf(exactSteps)[0]).not.toContain("_test%");
    expect(stdinOf(exactSteps)[1]).toContain(`ON \`test\\_${exactFit}\`.* TO`);
    expect(stdinOf(exactSteps)[1]).not.toContain(`test\\_${exactFit}%`);

    const tooLong = "a".repeat(60);
    const tooLongAdapter = mysqlFamily(
      makeContext({
        desired: { database: tooLong },
        handle: catalogHandler({
          schema: `${tooLong}\n`,
          appLogin: result("mariadb", { stdout: "lando@%\n" }),
          grants: `GRANT ALL PRIVILEGES ON \`${tooLong}\`.* TO \`lando\`@\`%\`\n`,
        }),
      }),
    );
    expect(await runAdmin(observedDelta(tooLongAdapter, admin))).toEqual([]);
  });

  test("quotes identifiers and literals with doubled metacharacters", async () => {
    const password = "p'ass`word";
    const adapter = mysqlFamily(
      makeContext({
        desired: { user: "u`x", database: "db`y", password },
        handle: catalogHandler({
          users: "root\tlocalhost\tcaching_sha2_password\n",
          schema: "",
        }),
      }),
    );
    const steps = await runAdmin(observedDelta(adapter, admin));
    const sql = stdinOf(steps).join("\n");
    expect(sql).toContain("CREATE DATABASE `db``y`;");
    expect(sql).toContain("CREATE USER `u``x`@`%` IDENTIFIED BY 'p''ass`word';");
  });

  test("refuses unsafe grant patterns", async () => {
    for (const database of ["db%name", "db\\name"]) {
      const adapter = mysqlFamily(
        makeContext({
          desired: { database },
          handle: catalogHandler({}),
        }),
      );
      const exit = await runExit(observedDelta(adapter, admin));
      expect(Exit.isFailure(exit)).toBe(true);
    }
  });

  test("refuses application user root", async () => {
    const adapter = mysqlFamily(
      makeContext({
        desired: { user: "root" },
        handle: catalogHandler({}),
      }),
    );
    const exit = await runExit(observedDelta(adapter, admin));
    expect(Exit.isFailure(exit)).toBe(true);
  });

  test("refuses non-native authentication plugins for password rotation", async () => {
    const adapter = mysqlFamily(
      makeContext({
        handle: catalogHandler({
          users: "lando\t%\tunix_socket\nroot\tlocalhost\tcaching_sha2_password\n",
          appLogin: rejected("mysql"),
        }),
      }),
    );
    const exit = await runExit(observedDelta(adapter, admin));
    expect(Exit.isFailure(exit)).toBe(true);
  });

  test("refuses shadowed CURRENT_USER on a successful TCP login", async () => {
    const adapter = mysqlFamily(
      makeContext({
        handle: catalogHandler({
          appLogin: result("mysql", { stdout: "lando@127.0.0.1\n" }),
        }),
      }),
    );
    const exit = await runExit(observedDelta(adapter, admin));
    expect(Exit.isFailure(exit)).toBe(true);
  });

  test("shadowed-login diagnostic never echoes client stdout", async () => {
    const canary = `shadow-canary-${CANARY}`;
    const adapter = mysqlFamily(
      makeContext({
        handle: catalogHandler({
          appLogin: result("mysql", { stdout: `${canary}\n` }),
        }),
      }),
    );
    const exit = await runExit(observedDelta(adapter, admin));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const message = String(exit.cause);
      expect(message).toContain("refusing shadowed credentials");
      expect(message).toContain("lando@%");
      expect(message).not.toContain(canary);
      expect(message).not.toContain(CANARY);
    }
  });

  test("rotates drifted configured root credentials even with no descriptor change", async () => {
    const adapter = mysqlFamily(
      makeContext({
        desired: { rootPassword: ROOT_SECRET },
        applied: { rootPassword: ROOT_SECRET },
        handle: catalogHandler({
          appLogin: result("mysql", { stdout: "lando@%\n" }),
          rootLocal: rejected("mysql"),
          rootPercent: rejected("mysql"),
        }),
      }),
    );
    const steps = await runAdmin(observedDelta(adapter, admin));
    const rootSteps = steps.filter((step) => step.members.includes("rootPassword"));
    expect(steps.slice(-2)).toEqual(rootSteps);
    expect(rootSteps).toHaveLength(2);
    expect(rootSteps[0]?.request.stdin).toContain("ALTER USER `root`@`%`");
    expect(rootSteps[1]?.request.stdin).toContain("ALTER USER `root`@`localhost`");
    expect(rootSteps.every((step) => step.request.argv.includes("--protocol=SOCKET"))).toBe(true);
    expect(rootSteps.every((step) => step.request.env?.MYSQL_PWD === OLD_ROOT)).toBe(true);
  });

  test("skips root rows that already accept the desired root password", async () => {
    const adapter = mysqlFamily(
      makeContext({
        desired: { rootPassword: ROOT_SECRET },
        handle: catalogHandler({
          appLogin: result("mysql", { stdout: "lando@%\n" }),
          rootLocal: result("mysql", { stdout: "root@localhost\n" }),
          rootPercent: result("mysql", { stdout: "root@%\n" }),
        }),
      }),
    );
    const steps = await runAdmin(observedDelta(adapter, admin));
    expect(steps.some((step) => step.members.includes("rootPassword"))).toBe(false);
  });

  test("refuses root@'%' rotation when only a loopback host is available", async () => {
    const adapter = mysqlFamily(
      makeContext({
        host: "127.0.0.1",
        desired: { rootPassword: ROOT_SECRET },
        handle: catalogHandler({
          appLogin: result("mysql", { stdout: "lando@%\n" }),
          users:
            "lando\t%\tcaching_sha2_password\nroot\t%\tcaching_sha2_password\nroot\tlocalhost\tcaching_sha2_password\n",
        }),
      }),
    );
    const exit = await runExit(observedDelta(adapter, admin));
    expect(Exit.isFailure(exit)).toBe(true);
  });

  test("does not block app repair when rootPassword is not requested", async () => {
    const adapter = mysqlFamily(
      makeContext({
        handle: catalogHandler({
          appLogin: rejected("mysql"),
          users: "lando\t%\tcaching_sha2_password\nroot\t%\tunix_socket\n",
        }),
      }),
    );
    const steps = await runAdmin(observedDelta(adapter, admin));
    expect(steps).toHaveLength(1);
    expect([...firstStep(steps).members]).toEqual(["password"]);
  });

  test("after root rotation, delta with the desired root admin is already-matched for root", async () => {
    const adapter = mysqlFamily(
      makeContext({
        desired: { rootPassword: ROOT_SECRET },
        handle: catalogHandler({
          adminPassword: ROOT_SECRET,
          appLogin: result("mysql", { stdout: "lando@%\n" }),
          rootLocal: result("mysql", { stdout: "root@localhost\n" }),
          rootPercent: result("mysql", { stdout: "root@%\n" }),
        }),
      }),
    );
    const steps = await runAdmin(observedDelta(adapter, { user: "root", password: ROOT_SECRET }));
    expect(steps).toEqual([]);
  });

  test("sets NO_BACKSLASH_ESCAPES and never places secrets on argv", async () => {
    const calls: ClientRequest[] = [];
    const adapter = mysqlFamily(
      makeContext({
        handle: (request) => {
          calls.push(request);
          return catalogHandler({
            users: "root\tlocalhost\tcaching_sha2_password\n",
            schema: "",
          })(request);
        },
      }),
    );
    const steps = await runAdmin(observedDelta(adapter, admin));
    for (const step of steps) {
      expect(step.request.stdin?.startsWith("SET SESSION sql_mode")).toBe(true);
      expect(step.request.argv.some((part) => part.includes(SECRET))).toBe(false);
      expect(JSON.stringify(step.request.argv)).not.toContain(SECRET);
    }
    expect(calls.some((call) => JSON.stringify(call.argv).includes(SECRET))).toBe(false);
  });

  test("every client states UTF-8, and only mariadb skips certificate verification", async () => {
    const mysqlCalls: string[] = [];
    const mariaCalls: string[] = [];
    const mysql = mysqlFamily(
      makeContext({
        family: "mysql",
        handle: (request) => {
          mysqlCalls.push(request.argv.join(" "));
          return catalogHandler({ family: "mysql", appLogin: rejected("mysql") })(request);
        },
      }),
    );
    const maria = mysqlFamily(
      makeContext({
        family: "mariadb",
        handle: (request) => {
          mariaCalls.push(request.argv.join(" "));
          return catalogHandler({ family: "mariadb", appLogin: rejected("mariadb") })(request);
        },
      }),
    );
    await runAdmin(observedDelta(mysql, admin));
    await runAdmin(observedDelta(maria, admin));
    expect(
      mysqlCalls.some((argv) => argv.includes("127.0.0.1") && argv.includes("--skip-ssl-verify-server-cert")),
    ).toBe(false);
    expect(
      mariaCalls.some((argv) => argv.includes("127.0.0.1") && argv.includes("--skip-ssl-verify-server-cert")),
    ).toBe(true);
    // A socket client that read names in another character set would manage another account.
    for (const argv of [...mysqlCalls, ...mariaCalls])
      expect(argv).toContain("--default-character-set=utf8mb4");
  });

  test("fail-closed when app password proof is unverified", async () => {
    const adapter = mysqlFamily(
      makeContext({
        handle: catalogHandler({
          appLogin: result("mysql", { exitCode: 2, stderr: "Can't connect to MySQL server" }),
        }),
      }),
    );
    const exit = await runExit(observedDelta(adapter, admin));
    expect(Exit.isFailure(exit)).toBe(true);
  });
});

describe("mysqlFamily matchedBatch test-schema probe", () => {
  const baseInput = {
    family: "mariadb" as const,
    port: 3306,
    user: "lando",
    password: SECRET,
    rootPassword: ROOT_SECRET,
    adminPassword: "admin-password",
  };

  test("sets wildcard and literal suffix + prefix test-schema env vars for ordinary database names", () => {
    const req = matchedBatch({ ...baseInput, database: "my_app" });
    expect(req?.env?.TEST_GRANTS_PRIMARY).toBe("my\\_app\\_test% test\\_my\\_app%");
    expect(req?.env?.TEST_GRANTS_LITERAL).toBe("my_app_test test_my_app");
  });

  test("includes Rails <stem>_test% pattern when database ends with _development", () => {
    const req = matchedBatch({ ...baseInput, database: "blog_development" });
    expect(req?.env?.TEST_GRANTS_PRIMARY).toBe(
      "blog\\_development\\_test% blog\\_test% test\\_blog\\_development%",
    );
    expect(req?.env?.TEST_GRANTS_LITERAL).toBe("blog_development_test blog_test test_blog_development");
  });

  test("clears test-schema probe vars when database is already a test name", () => {
    for (const database of ["my_app_test", "test_my_app"]) {
      const req = matchedBatch({ ...baseInput, database });
      expect(req?.env?.TEST_GRANTS_PRIMARY).toBe("");
      expect(req?.env?.TEST_GRANTS_LITERAL).toBe("");
    }
  });

  test("falls back to exact escaped test patterns when wildcards exceed 64 bytes", () => {
    const db = "a".repeat(58);
    const req = matchedBatch({ ...baseInput, database: db });
    expect(req?.env?.TEST_GRANTS_PRIMARY).toBe(`${db}\\_test test\\_${db}`);
    expect(req?.env?.TEST_GRANTS_LITERAL).toBe(`${db}_test test_${db}`);
  });

  test("keeps single-exec batch for 59-byte names and checks @@partial_revokes only on mysql", () => {
    const db = "a".repeat(59);
    const mariaReq = matchedBatch({ ...baseInput, family: "mariadb", database: db });
    expect(mariaReq?.env?.TEST_GRANTS_PRIMARY).toBe("");
    expect(mariaReq?.env?.TEST_GRANTS_LITERAL).toBe(`${db}_test test_${db}`);

    const mysqlReq = matchedBatch({ ...baseInput, family: "mysql", database: db });
    expect(mysqlReq?.env?.TEST_GRANTS_PRIMARY).toBe("");
    expect(mysqlReq?.env?.TEST_GRANTS_LITERAL).toBe(`${db}_test test_${db}`);
    expect(mysqlReq?.argv[2]).toContain("SELECT @@partial_revokes");
  });

  test("POSIX shell loop accepts full grant set and rejects any missing test grant", () => {
    const req = matchedBatch({ ...baseInput, family: "mysql", database: "my_app" });
    const script = req?.argv[2] ?? "";
    const loopMatch = /if \[ "\$partial" = 1 \][\s\S]*?done\nfi/mu.exec(script);
    expect(loopMatch).not.toBeNull();
    const checkSnippet = loopMatch?.[0] ?? "";
    expect(checkSnippet).toContain("for pattern in $expected_test_grants; do");

    const runCheck = (partial: string, grants: string) =>
      Bun.spawnSync(["sh", "-ec", checkSnippet], {
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          partial,
          grants,
          TEST_GRANTS_PRIMARY: req?.env?.TEST_GRANTS_PRIMARY ?? "",
          TEST_GRANTS_LITERAL: req?.env?.TEST_GRANTS_LITERAL ?? "",
        },
      }).exitCode;

    // partial_revokes=0 requires BOTH wildcard patterns
    expect(
      runCheck(
        "0",
        "GRANT ALL PRIVILEGES ON `my\\_app\\_test%`.* TO `lando`@`%`\nGRANT ALL PRIVILEGES ON `test\\_my\\_app%`.* TO `lando`@`%`",
      ),
    ).toBe(0);
    expect(runCheck("0", "GRANT ALL PRIVILEGES ON `my\\_app\\_test%`.* TO `lando`@`%`")).not.toBe(0);
    expect(runCheck("0", "GRANT ALL PRIVILEGES ON `my_app_test`.* TO `lando`@`%`")).not.toBe(0);

    // partial_revokes=1 requires BOTH literal patterns
    expect(
      runCheck(
        "1",
        "GRANT ALL PRIVILEGES ON `my_app_test`.* TO `lando`@`%`\nGRANT ALL PRIVILEGES ON `test_my_app`.* TO `lando`@`%`",
      ),
    ).toBe(0);
    expect(runCheck("1", "GRANT ALL PRIVILEGES ON `my_app_test`.* TO `lando`@`%`")).not.toBe(0);
  });

  test("mysqlTestSchemaGrants fails closed on % or backslash in database names", () => {
    expect(mysqlTestSchemaGrants("my%app", false)).toEqual([]);
    expect(mysqlTestSchemaGrants("my%app", true)).toEqual([]);
    expect(mysqlTestSchemaGrants("my\\app", false)).toEqual([]);
    expect(mysqlTestSchemaGrants("my\\app", true)).toEqual([]);
  });
});

describe("mysqlFamily catalog read", () => {
  const admin: AdminCredential = { user: "root", password: OLD_ROOT };
  const users = "lando\tusers\nroot\tlocalhost\tcaching_sha2_password\n";
  const denied =
    "ERROR 1142 (42000) at line 2: SELECT command denied to user 'root'@'localhost' for table 'user'";

  test.each([
    [
      "an account read the client stopped at",
      { stdout: "lando\tusers\n", exitCode: 1, stderr: denied },
      "privilege",
    ],
    [
      "a schema read the client stopped at",
      {
        stdout: `${users}lando\tschemas\n`,
        exitCode: 1,
        stderr: "ERROR 2013 (HY000) at line 4: Lost connection",
      },
      "information_schema.SCHEMATA",
    ],
    [
      "a read without its final marker",
      { stdout: `${users}lando\tschemas\nlando\tpartial-revokes\n0\n` },
      "malformed",
    ],
  ] as const)("fails on %s instead of planning from an empty inventory", async (_case, reply, message) => {
    const requests: ClientRequest[] = [];
    const handle = catalogHandler({});
    const adapter = mysqlFamily(
      makeContext({
        handle: (request) => {
          requests.push(request);
          return (request.stdin ?? "").includes("SELECT 'lando', 'users';")
            ? result("mysql", reply)
            : handle(request);
        },
      }),
    );

    const exit = await runExit(observedDelta(adapter, admin));

    expect(exit).toMatchObject(
      Exit.fail(expect.objectContaining({ message: expect.stringContaining(message) })),
    );
    expect(requests).toHaveLength(1);
  });

  test("reads an unsupported partial_revokes as off once the required result sets are complete", async () => {
    const adapter = mysqlFamily(
      makeContext({
        family: "mariadb",
        desired: { database: "my_db" },
        handle: catalogHandler({
          family: "mariadb",
          users: "root\tlocalhost\tcaching_sha2_password\n",
          schema: "",
        }),
      }),
    );

    const steps = await runAdmin(observedDelta(adapter, admin));

    // Off escapes the underscore wildcard; on would grant the literal name.
    expect(stdinOf(steps)).toContainEqual(expect.stringContaining("ON `my\\_db`.* TO"));
  });
});
