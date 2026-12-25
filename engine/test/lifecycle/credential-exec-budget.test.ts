import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type RuntimeProviderShape, type StateStoreShape, physicalVolumeLockKey } from "@lando/sdk/services";
import { Effect } from "effect";
import { activation } from "./activation-credentials-support.ts";
import { replyStream } from "./database-fake-support.ts";
import { coldMongoServer, mongoExec } from "./mongodb-fake-support.ts";
import { mssqlExec } from "./mssql-exec-support.ts";
import { coldMysqlServer, mysqlExec } from "./mysql-fake-support.ts";
import { coldPostgresServer, postgresExec } from "./postgres-fake-support.ts";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
const seededActivation = async (...[family, options]: Parameters<typeof activation>) => {
  const root = await mkdtemp(join(tmpdir(), "lando-credential-budget-"));
  roots.push(root);
  return activation(family, { ...options, userDataRoot: root, privateFileAccess: true });
};

/**
 * Every target revalidation inspects the container once: before reading, again under the volume
 * lock, before each write, and before verification. Execs between two inspections share a phase.
 */
const countPhases = (
  fixture: { readonly calls: { readonly inspect: number } },
  execStream: RuntimeProviderShape["execStream"],
) => {
  const segments: number[] = [];
  const counted: RuntimeProviderShape["execStream"] = (target, options) => {
    segments.push(fixture.calls.inspect);
    return execStream(target, options);
  };
  const phases = () => {
    const verify = Math.max(...segments);
    const count = (inPhase: (segment: number) => boolean) => segments.filter(inPhase).length;
    return {
      prepare: count((segment) => segment === 1),
      lock: count((segment) => segment === 2),
      writes: count((segment) => segment > 2 && segment < verify),
      verify: count((segment) => segment === verify),
    };
  };
  const verifySessions = <T>(sessions: readonly T[]) =>
    sessions.slice(segments.indexOf(Math.max(...segments)));
  return { counted, phases, verifySessions };
};

test("a cold SQL Server start adopts the administrator and creates the database within its exec budget", async () => {
  const fixture = await seededActivation("mssql");
  const state = { databaseExists: false, writes: [] as string[], sessions: [] as string[] };
  const { counted, phases, verifySessions } = countPhases(fixture, mssqlExec(state));

  expect(await fixture.run("created", counted, true)).toEqual([]);

  expect(state.writes.map((write) => write.split(" WITH ")[0])).toEqual([
    "CREATE LOGIN [lando_admin]",
    "ALTER SERVER ROLE [sysadmin] ADD MEMBER [lando_admin]",
    "CREATE DATABASE [appdb]",
  ]);
  // One exec per client session: the two refused `lando_admin` proofs read this boot's log inside
  // their own session instead of adding a following log exec.
  expect(phases()).toEqual({ prepare: 6, lock: 2, writes: 3, verify: 2 });
  // Verification proves the Lando-owned administrator, then logs in fresh as the desired sa.
  expect(verifySessions(state.sessions)).toEqual(["lando_admin@master", "sa@appdb"]);
  expect(await Effect.runPromise(fixture.warnings.list)).toEqual([]);
});

test("a login timeout on the read right after a write is retried without repeating the write", async () => {
  const fixture = await seededActivation("mssql");
  const state = { databaseExists: false, writes: [] as string[], sessions: [] as string[] };
  const exec = mssqlExec(state);
  let timedOut = 0;
  // SQL Server 2022 can briefly stop answering logins just after it first accepts one.
  const stalling: RuntimeProviderShape["execStream"] = (target, options) => {
    if (state.writes.length > 0 && !state.databaseExists && timedOut === 0) {
      timedOut++;
      return replyStream({
        stderr:
          "Sqlcmd: Error: Microsoft ODBC Driver 18 for SQL Server : Login timeout expired.\nSqlcmd: Error: Microsoft ODBC Driver 18 for SQL Server : TCP Provider: Timeout error [258]. .\n",
        exitCode: 1,
      });
    }
    return exec(target, options);
  };
  const { counted, phases } = countPhases(fixture, stalling);

  expect(await fixture.run("created", counted, true)).toEqual([]);

  expect(timedOut).toBe(1);
  expect(state.writes.map((write) => write.split(" WITH ")[0])).toEqual([
    "CREATE LOGIN [lando_admin]",
    "ALTER SERVER ROLE [sysadmin] ADD MEMBER [lando_admin]",
    "CREATE DATABASE [appdb]",
  ]);
  // The adoption proof is read twice and the read after the write once more; each is one session,
  // so each is one exec, and the writes run once each.
  expect(phases()).toEqual({ prepare: 6, lock: 2, writes: 4, verify: 2 });
  expect(await Effect.runPromise(fixture.warnings.list)).toEqual([]);
});

const lockedBy =
  (key: string, onLock: () => void) =>
  (store: StateStoreShape): StateStoreShape => ({
    ...store,
    withLock: (lockKey, body, options) =>
      store.withLock(
        lockKey,
        lockKey === physicalVolumeLockKey(key) ? Effect.sync(onLock).pipe(Effect.andThen(body)) : body,
        options,
      ),
  });

test.each(["catalog", "generation"] as const)(
  "a %s change while acquiring the volume lock refuses before any write",
  async (change) => {
    const state = { databaseExists: false, writes: [] as string[] };
    let generation = "fixture-generation";
    const fixture = await seededActivation("mssql", {
      generation: () => generation,
      stateStore: lockedBy("fixture-volume-key", () => {
        if (change === "catalog") state.databaseExists = true;
        else generation = "replacement-generation";
      }),
    });

    await fixture.run("created", mssqlExec(state), true);

    expect(state.writes).toEqual([]);
    expect(await Effect.runPromise(fixture.warnings.list)).toMatchObject([
      {
        code: "LANDO_DATABASE_CREDENTIAL_CONVERGENCE_FAILED",
        context: { reason: "target-changed", mutation: "none" },
      },
    ]);
  },
);

test.each(["mysql", "mariadb"] as const)(
  "a cold %s start adopts the administrator and adds the test-schema grants within its exec budget",
  async (family) => {
    const fixture = await seededActivation(family, { rootPassword: "RootPassword1!" });
    const server = coldMysqlServer(family);
    const { counted, phases, verifySessions } = countPhases(fixture, mysqlExec(server));

    expect(await fixture.run("created", counted, true)).toEqual([]);

    expect(server.writes.map((write) => write.split(" IDENTIFIED BY ")[0])).toEqual([
      "CREATE USER 'lando_admin'@'localhost'",
      "GRANT ALL PRIVILEGES ON *.* TO 'lando_admin'@'localhost' WITH GRANT OPTION",
      ...(family === "mysql"
        ? ["GRANT SYSTEM_USER ON *.* TO 'lando_admin'@'localhost' WITH GRANT OPTION"]
        : []),
      "GRANT ALL PRIVILEGES ON `appdb\\_test%`.* TO `app_user`@`%`",
      "GRANT ALL PRIVILEGES ON `test\\_appdb%`.* TO `app_user`@`%`",
    ]);
    expect(phases()).toEqual({ prepare: 10, lock: 7, writes: 4, verify: 6 });
    // The Lando-owned administrator proves itself and reads the catalog; the app login and both
    // root accounts then log in fresh.
    expect(verifySessions(server.sessions)).toEqual([
      "lando_admin@localhost",
      "lando_admin@localhost",
      "app_user@127.0.0.1",
      "lando_admin@localhost",
      "root@10.89.0.2",
      "root@localhost",
    ]);
    expect(await Effect.runPromise(fixture.warnings.list)).toEqual([]);
  },
);

test.each(["mysql", "mariadb"] as const)(
  "a first %s start on a volume an earlier failed start created reports no credential change",
  async (family) => {
    const fixture = await seededActivation(family, { rootPassword: "RootPassword1!" });
    const server = coldMysqlServer(family);

    expect(await fixture.run("created", mysqlExec(server), false)).toEqual([]);

    expect(server.writes.filter((write) => write.includes("app_user"))).toHaveLength(2);
    expect(await Effect.runPromise(fixture.warnings.list)).toEqual([]);
  },
);

test("a test-schema grant that succeeded before the next one failed counts as a change made", async () => {
  const fixture = await seededActivation("mysql", { rootPassword: "RootPassword1!" });
  const server = coldMysqlServer("mysql");
  const exec = mysqlExec(server);

  await fixture.run(
    "created",
    (target, options) =>
      server.writes.some((write) => write.includes("app_user"))
        ? replyStream({ stderr: "ERROR 1044 (42000): Access denied\n", exitCode: 1 })
        : exec(target, options),
    true,
  );

  expect(server.writes.filter((write) => write.includes("app_user"))).toHaveLength(1);
  expect(await Effect.runPromise(fixture.warnings.list)).toMatchObject([
    {
      code: "LANDO_DATABASE_CREDENTIAL_CONVERGENCE_FAILED",
      context: { reason: "apply", mutation: "partial" },
    },
  ]);
});

test("a cold PostgreSQL start adopts the administrator within its exec budget", async () => {
  const fixture = await seededActivation("postgres");
  const server = coldPostgresServer();
  const { counted, phases, verifySessions } = countPhases(fixture, postgresExec(server));

  expect(await fixture.run("created", counted, true)).toEqual([]);

  expect(server.writes).toEqual([
    "BEGIN; CREATE ROLE lando_admin LOGIN SUPERUSER PASSWORD NULL; COMMENT ON ROLE lando_admin IS 'lando:db-admin:v1'; COMMIT;",
  ]);
  expect(phases()).toEqual({ prepare: 7, lock: 4, writes: 2, verify: 4 });
  // The Lando-owned administrator proves itself over the socket and reads the inventory; the app
  // login's password, then a wrong-password control, are proved over the container address.
  expect(verifySessions(server.sessions)).toEqual([
    "lando_admin@/var/run/postgresql",
    "lando_admin@/var/run/postgresql",
    "app_user@10.89.0.2",
    "app_user@10.89.0.2",
  ]);
  expect(await Effect.runPromise(fixture.warnings.list)).toEqual([]);
});

test("a cold MongoDB start adopts the administrator within its exec budget", async () => {
  const fixture = await seededActivation("mongodb");
  const server = coldMongoServer();
  const { counted, phases, verifySessions } = countPhases(fixture, mongoExec(server));

  expect(await fixture.run("created", counted, true)).toEqual([]);

  expect(server.writes).toEqual(["createUser lando_admin as app_user"]);
  expect(phases()).toEqual({ prepare: 6, lock: 3, writes: 2, verify: 3 });
  // The Lando-owned administrator proves its marker and reads the users; the app user then
  // authenticates on a connection of its own.
  expect(verifySessions(server.sessions)).toEqual(["lando_admin", "lando_admin", "app_user"]);
  expect(await Effect.runPromise(fixture.warnings.list)).toEqual([]);
});
