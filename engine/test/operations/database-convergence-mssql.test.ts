import { describe, expect, test } from "bun:test";
import { classifyDatabaseClientResult } from "@lando/sdk/database-creds";
import { SqlCredentialApplyError } from "@lando/sdk/errors";
import { AppId, ServiceName } from "@lando/sdk/schema";
import { Effect, Exit, Stream } from "effect";

import { credentialClient } from "../../src/operations/database-convergence/client.ts";
import { mssql } from "../../src/operations/database-convergence/mssql.ts";
import type {
  AdapterContext,
  AdminCredential,
  ClientRequest,
  ClientResult,
  CredentialStep,
} from "../../src/operations/database-convergence/types.ts";
import { observedDelta } from "./database-convergence-support.ts";

const SECRET = "MssqlDesired1!";
const ADMIN_SECRET = "MssqlAdmin1!";
const CANARY = "leak-canary-Mssql9!";

const failure: AdapterContext["failure"] = (message, exitCode, kind) =>
  new SqlCredentialApplyError({
    service: "database",
    family: "mssql",
    phase: "preflight",
    mutation: "none",
    completed: [],
    message,
    ...(exitCode === undefined ? {} : { exitCode }),
    ...(kind === undefined ? {} : { kind }),
    ...(kind === "transient" ? { retryable: true } : {}),
    remediation: "Check database authentication and administrator privileges before retrying.",
  });

type Handler = (request: ClientRequest) => ClientResult;

const result = (partial: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number;
}): ClientResult => {
  const exitCode = partial.exitCode ?? 0;
  const stderr = partial.stderr ?? "";
  return {
    stdout: partial.stdout ?? "",
    stderr,
    exitCode,
    state: classifyDatabaseClientResult("mssql", { exitCode, stderr }),
  };
};

const rejected = () =>
  result({
    exitCode: 1,
    stderr: "Sqlcmd: Error: Microsoft ODBC Driver 18 for SQL Server : Login failed for user 'sa'.",
  });

const makeContext = (options: {
  readonly desired?: Partial<AdapterContext["desired"]>;
  readonly applied?: Partial<AdapterContext["applied"]>;
  readonly handle: Handler;
}): AdapterContext => ({
  family: "mssql",
  port: 1433,
  host: "127.0.0.1",
  desired: {
    user: "sa",
    database: "appdb",
    password: SECRET,
    rootPassword: SECRET,
    ...options.desired,
  },
  applied: {
    user: "sa",
    password: ADMIN_SECRET,
    rootPassword: ADMIN_SECRET,
    ...options.applied,
  },
  service: ServiceName.make("database"),
  run: (request) => Effect.succeed(options.handle(request)),
  failure,
});

const runAdmin = <A>(effect: Effect.Effect<A, SqlCredentialApplyError>) => Effect.runPromise(effect);
const runExit = <A>(effect: Effect.Effect<A, SqlCredentialApplyError>) => Effect.runPromiseExit(effect);

const firstStep = (steps: readonly CredentialStep[]) => {
  const step = steps[0];
  if (step === undefined) throw new Error("expected at least one credential step");
  return step;
};

const stdinOf = (request: ClientRequest): string => request.stdin ?? "";
const argvJoined = (request: ClientRequest): string => request.argv.join(" ");

const isAdminProof = (request: ClientRequest): boolean =>
  stdinOf(request).includes("ORIGINAL_LOGIN()") && stdinOf(request).includes("IS_SRVROLEMEMBER");
const isInventory = (request: ClientRequest): boolean => stdinOf(request).includes("lando:database");
/** The observation's reply: the database's catalog state, or no row when the catalog lacks it. */
const catalogReply = (state: string | undefined) =>
  result({ stdout: `lando:database\n${state === undefined ? "" : `${state}\n`}lando:end\n` });
const isPasswordProbe = (request: ClientRequest): boolean =>
  stdinOf(request).includes("ORIGINAL_LOGIN()") && !stdinOf(request).includes("IS_SRVROLEMEMBER");
const isCreateDatabase = (request: ClientRequest): boolean => stdinOf(request).includes("CREATE DATABASE");
const isAlterLogin = (request: ClientRequest): boolean => stdinOf(request).includes("ALTER LOGIN");

const catalogHandler = (options: {
  readonly databaseState?: string | null;
  readonly passwordProbe?: ClientResult;
  readonly adminPassword?: string;
}): Handler => {
  return (request) => {
    const pwd = request.env?.SQLCMDPASSWORD ?? "";
    if (isAdminProof(request)) {
      if (options.adminPassword !== undefined && pwd !== options.adminPassword) return rejected();
      return result({ stdout: "1\n0\n" });
    }
    if (isInventory(request)) {
      if (options.adminPassword !== undefined && pwd !== options.adminPassword) return rejected();
      return catalogReply(options.databaseState === null ? undefined : (options.databaseState ?? "ONLINE"));
    }
    if (isPasswordProbe(request)) {
      return options.passwordProbe ?? result({ stdout: "sa\n" });
    }
    if (isCreateDatabase(request) || isAlterLogin(request)) {
      return result({ stdout: "" });
    }
    return result({ exitCode: 1, stderr: `unhandled: ${stdinOf(request).slice(0, 80)}` });
  };
};

test.each(["RECOVERING", "ONLINE"])(
  "defers credential changes when a database catalog state is %s but login is unavailable",
  async (state) => {
    const handle = catalogHandler({ databaseState: state });
    const adapter = mssql(
      makeContext({
        handle: (request) =>
          isPasswordProbe(request) && request.argv[request.argv.indexOf("-d") + 1] === "appdb"
            ? result({
                exitCode: 1,
                stderr: `Sqlcmd: Error: Microsoft ODBC Driver 18 for SQL Server : Cannot open database "appdb" requested by the login. The login failed..\nSqlcmd: Error: Microsoft ODBC Driver 18 for SQL Server : Login failed for user 'sa'..`,
              })
            : handle(request),
      }),
    );
    await expect(
      runAdmin(observedDelta(adapter, { user: "sa", password: ADMIN_SECRET })),
    ).rejects.toMatchObject({
      retryable: true,
    });
  },
);

describe("mssql credential adapter admin", () => {
  test("accepts sa with sysadmin proof", async () => {
    const adapter = mssql(
      makeContext({
        handle: catalogHandler({ adminPassword: ADMIN_SECRET }),
      }),
    );
    await expect(runAdmin(adapter.admin({ user: "sa", password: ADMIN_SECRET }))).resolves.toBe("accepted");
  });

  test("rejects non-sa candidates without a client call", async () => {
    let called = 0;
    const adapter = mssql(
      makeContext({
        handle: () => {
          called += 1;
          return result({ stdout: "1\n0\n" });
        },
      }),
    );
    await expect(runAdmin(adapter.admin({ user: "app", password: ADMIN_SECRET }))).resolves.toBe("rejected");
    expect(called).toBe(0);
  });

  test("classifies login failure via shared classifier", async () => {
    const adapter = mssql(
      makeContext({
        handle: () => rejected(),
      }),
    );
    await expect(runAdmin(adapter.admin({ user: "sa", password: "nope" }))).resolves.toBe("rejected");
  });

  test("projects sa aliases into SQLCMDPASSWORD environment and keeps secrets off argv", async () => {
    const calls: ClientRequest[] = [];
    const adapter = mssql(
      makeContext({
        handle: (request) => {
          calls.push(request);
          return result({ stdout: "1\n0\n" });
        },
      }),
    );
    await runAdmin(adapter.admin({ user: "sa", password: ADMIN_SECRET }));
    expect(calls[0]?.env?.SQLCMDPASSWORD).toBe(ADMIN_SECRET);
    expect(calls[0]?.env?.SA_PASSWORD).toBe(ADMIN_SECRET);
    expect(calls[0]?.env?.MSSQL_SA_PASSWORD).toBe(ADMIN_SECRET);
    expect(
      argvJoined(
        calls[0] ??
          (() => {
            throw new Error("expected call");
          })(),
      ),
    ).not.toContain(ADMIN_SECRET);
    expect(calls[0]?.argv[0]).toBe("/opt/mssql-tools18/bin/sqlcmd");
    expect(calls[0]?.argv).toContain("-x");
  });
});

describe("mssql credential adapter delta", () => {
  const admin: AdminCredential = { user: "sa", password: ADMIN_SECRET };

  test("returns no steps when database and sa password already match", async () => {
    const adapter = mssql(
      makeContext({
        handle: catalogHandler({
          databaseState: "ONLINE",
          passwordProbe: result({ stdout: "sa\n" }),
        }),
      }),
    );
    const steps = await runAdmin(observedDelta(adapter, admin));
    expect(steps).toEqual([]);
  });

  test("missing database plans CREATE DATABASE from positive catalog absence", async () => {
    const adapter = mssql(
      makeContext({
        handle: catalogHandler({
          databaseState: null,
          passwordProbe: result({ stdout: "sa\n" }),
        }),
      }),
    );
    const steps = await runAdmin(observedDelta(adapter, admin));
    expect(steps).toHaveLength(1);
    expect([...firstStep(steps).members]).toEqual(["database"]);
    expect(isCreateDatabase(firstStep(steps).request)).toBe(true);
    expect(stdinOf(firstStep(steps).request)).toContain("CREATE DATABASE [appdb];");
  });

  test("rejected desired sa password plans ALTER LOGIN under both aliases", async () => {
    const adapter = mssql(
      makeContext({
        handle: catalogHandler({
          databaseState: "ONLINE",
          passwordProbe: rejected(),
        }),
      }),
    );
    const steps = await runAdmin(observedDelta(adapter, admin));
    expect(steps).toHaveLength(1);
    expect([...firstStep(steps).members]).toEqual(["password", "rootPassword"]);
    expect(isAlterLogin(firstStep(steps).request)).toBe(true);
    expect(stdinOf(firstStep(steps).request)).toContain("ALTER LOGIN [sa] WITH PASSWORD = ");
    expect(stdinOf(firstStep(steps).request)).toContain(`N'${SECRET}'`);
    expect(argvJoined(firstStep(steps).request)).not.toContain(SECRET);
  });

  test("plans create then rotate when both database and password need repair", async () => {
    const adapter = mssql(
      makeContext({
        handle: catalogHandler({
          databaseState: null,
          passwordProbe: rejected(),
        }),
      }),
    );
    const steps = await runAdmin(observedDelta(adapter, admin));
    expect(steps.map((step: CredentialStep) => [...step.members])).toEqual([
      ["database"],
      ["password", "rootPassword"],
    ]);
  });

  test("quotes identifiers and password literals with doubled metacharacters", async () => {
    const password = "p'ass]word!";
    const adapter = mssql(
      makeContext({
        desired: { database: "db]y", password, rootPassword: password },
        handle: catalogHandler({
          databaseState: null,
          passwordProbe: rejected(),
        }),
      }),
    );
    const steps = await runAdmin(observedDelta(adapter, admin));
    const sql = steps.map((step) => stdinOf(step.request)).join("\n");
    expect(sql).toContain("CREATE DATABASE [db]]y];");
    expect(sql).toContain("ALTER LOGIN [sa] WITH PASSWORD = N'p''ass]word!';");
  });

  test("refuses offline existing database rather than recreating it", async () => {
    const adapter = mssql(
      makeContext({
        handle: catalogHandler({
          databaseState: "OFFLINE",
        }),
      }),
    );
    const exit = await runExit(observedDelta(adapter, admin));
    expect(Exit.isFailure(exit)).toBe(true);
  });

  test("never treats classifier database-missing as permission to create", async () => {
    // Positive absence is empty inventory stdout; a login that would classify as
    // database-missing must not by itself schedule CREATE DATABASE.
    const adapter = mssql(
      makeContext({
        handle: (request) => {
          if (isInventory(request)) return catalogReply("ONLINE");
          if (isPasswordProbe(request)) {
            return result({
              exitCode: 1,
              stderr: `Sqlcmd: Error: Microsoft ODBC Driver 18 for SQL Server : Cannot open database "other" requested by the login. The login failed..\nSqlcmd: Error: Microsoft ODBC Driver 18 for SQL Server : Login failed for user 'sa'..`,
            });
          }
          if (isAdminProof(request)) return result({ stdout: "1\n0\n" });
          return result({ stdout: "" });
        },
      }),
    );
    const exit = await runExit(observedDelta(adapter, admin));
    // Password probe unclassified as rejected (database-missing state) is fail-closed, not create.
    expect(Exit.isFailure(exit)).toBe(true);
  });

  test("fail-closed when desired password proof is unverified", async () => {
    const adapter = mssql(
      makeContext({
        handle: catalogHandler({
          databaseState: "ONLINE",
          passwordProbe: result({ exitCode: 2, stderr: "Sqlcmd: Error: network error" }),
        }),
      }),
    );
    const exit = await runExit(observedDelta(adapter, admin));
    expect(Exit.isFailure(exit)).toBe(true);
  });

  test("keeps canary secrets off argv", async () => {
    const adapter = mssql(
      makeContext({
        desired: { password: CANARY, rootPassword: CANARY, database: "freshdb" },
        handle: catalogHandler({
          databaseState: null,
          passwordProbe: rejected(),
        }),
      }),
    );
    const steps = await runAdmin(observedDelta(adapter, admin));
    for (const step of steps) {
      expect(argvJoined(step.request)).not.toContain(CANARY);
      expect(JSON.stringify(step.request.argv)).not.toContain(CANARY);
    }
    const alter = steps.find((step) => isAlterLogin(step.request));
    expect(alter?.request.stdin).toContain(CANARY);
  });
});

describe("mssql catalog observation", () => {
  const admin: AdminCredential = { user: "sa", password: ADMIN_SECRET };

  test.each([
    ["no final marker", "lando:database\n"],
    ["a missing section marker", "lando:end\n"],
    ["an extra database row", "lando:database\nONLINE\nONLINE\nlando:end\n"],
    ["a row after the final marker", "lando:database\nlando:end\nONLINE\n"],
  ])("refuses %s instead of reading an empty inventory", async (_case, stdout) => {
    const requests: ClientRequest[] = [];
    const adapter = mssql(
      makeContext({
        handle: (request) => {
          requests.push(request);
          return isInventory(request) ? result({ stdout }) : result({ stdout: "sa\n" });
        },
      }),
    );

    const exit = await runExit(adapter.observe(admin, {}));

    expect(exit).toMatchObject(
      Exit.fail(expect.objectContaining({ message: expect.stringContaining("incomplete or malformed") })),
    );
    expect(requests.some(isCreateDatabase)).toBe(false);
  });

  test("reads the identity proof, inventory, reserved login, and siblings in one session", async () => {
    const requests: ClientRequest[] = [];
    const adapter = mssql(
      makeContext({
        handle: (request) => {
          requests.push(request);
          if (isPasswordProbe(request)) return result({ stdout: "sa\n" });
          return result({
            stdout:
              "lando:proof\n1\n0\nlando:database\nlando:reserved\n0\nlando:siblings\nlegacy\nlando:end\n",
          });
        },
      }),
    );
    const managed = { user: "lando_admin", password: "ManagedSeed1!" };

    const observation = await runAdmin(
      adapter.observe(admin, { proof: "administrator", adopt: managed, siblings: true }),
    );

    expect(observation).toMatchObject({ kind: "observed", siblings: ["legacy"] });
    if (observation.kind !== "observed") throw new Error("expected an observation");
    expect(observation.delta.map((step) => [...step.members])).toEqual([["database"]]);
    expect(stdinOf(observation.adoption ?? { argv: [] })).toContain("CREATE LOGIN [lando_admin]");
    // One catalog session as sa, then the fresh desired-sa login.
    expect(requests.map((request) => request.argv[request.argv.indexOf("-U") + 1])).toEqual(["sa", "sa"]);
    expect(requests.filter(isPasswordProbe)).toHaveLength(1);
  });

  test.each([
    ["a rejected login", rejected()],
    [
      "a denied privilege",
      result({ exitCode: 1, stderr: "Msg 229, Level 14: The SELECT permission was denied" }),
    ],
    ["a proof that does not hold", result({ stdout: "lando:proof\n0\n0\nlando:database\nlando:end\n" })],
  ])("reports %s under an identity proof as unproven", async (_case, reply) => {
    const adapter = mssql(makeContext({ handle: () => reply }));

    expect(await runAdmin(adapter.observe(admin, { proof: "administrator" }))).toEqual({ kind: "unproven" });
  });

  test("refuses a reserved administrator that already exists", async () => {
    const adapter = mssql(
      makeContext({
        handle: (request) =>
          isPasswordProbe(request)
            ? result({ stdout: "sa\n" })
            : result({ stdout: "lando:database\nONLINE\nlando:reserved\n1\nlando:end\n" }),
      }),
    );

    const exit = await runExit(
      adapter.observe(admin, { adopt: { user: "lando_admin", password: "Seed1!" } }),
    );

    expect(exit).toMatchObject(
      Exit.fail(
        expect.objectContaining({ message: expect.stringContaining("reserved SQL Server administrator") }),
      ),
    );
  });
});

describe("mssql boot recovery", () => {
  const reply = (clientResult: ClientResult) => {
    const encoder = new TextEncoder();
    return Stream.make(
      ...(clientResult.stdout
        ? [{ kind: "stdout" as const, chunk: encoder.encode(clientResult.stdout) }]
        : []),
      ...(clientResult.stderr
        ? [{ kind: "stderr" as const, chunk: encoder.encode(clientResult.stderr) }]
        : []),
      { exitCode: clientResult.exitCode },
    );
  };
  const loginRefused =
    "Sqlcmd: Error: Microsoft ODBC Driver 18 for SQL Server : Login failed for user 'sa'..";
  const refused = result({ exitCode: 1, stderr: loginRefused });
  const accepted = result({ stdout: "1\n" });
  const login = {
    argv: ["/opt/mssql-tools18/bin/sqlcmd", "-S", "127.0.0.1,1433", "-U", "sa", "-d", "master"],
    env: { SQLCMDPASSWORD: SECRET },
    stdin: "SET NOCOUNT ON;\nSELECT 1;\nGO\n",
  };
  /**
   * A client whose `sqlcmd` answer is fixed and whose boot log reads are simulated. Each call is one
   * provider exec: the wrapper's shell runs the client and, only when that answer refuses a login,
   * reports the fragment's verdict through the nonce line.
   */
  const session = (options: { readonly sqlcmd: ClientResult; readonly recovered?: boolean }) => {
    const reads = { count: 0 };
    const execs = { count: 0 };
    const nonces: string[] = [];
    const run = credentialClient({
      provider: {
        execStream: (_target, command) => {
          execs.count++;
          const nonce = command.command[4];
          if (command.command[3] !== "lando-mssql-client" || nonce === undefined)
            return reply(options.sqlcmd);
          nonces.push(nonce);
          if (!options.sqlcmd.stderr.includes("Login failed for user '")) return reply(options.sqlcmd);
          reads.count++;
          return reply({
            ...options.sqlcmd,
            stderr: `${options.sqlcmd.stderr}\n${nonce}=${options.recovered === true ? 1 : 0}\n`,
          });
        },
      },
      target: { app: AppId.make("app"), service: ServiceName.make("database") },
      family: "mssql",
      failure,
    });
    return { run, reads, execs, nonces };
  };

  test("a login refused before this boot recovered is a server still starting", async () => {
    const client = session({ sqlcmd: refused });
    const error = await Effect.runPromise(Effect.flip(client.run(login)));

    expect({
      message: error.message,
      phase: error.phase,
      kind: error.kind,
      retryable: error.retryable,
    }).toEqual({
      message: "The database server is still starting up or recovering.",
      phase: "preflight",
      kind: "transient",
      retryable: true,
    });
    expect(client.execs.count).toBe(1);
    expect(client.reads.count).toBe(1);
  });

  test("the same refusal is a real rejection once this boot recovered", async () => {
    const client = session({ sqlcmd: refused, recovered: true });
    const answered = await Effect.runPromise(client.run(login));
    const [nonce] = client.nonces;
    if (nonce === undefined) throw new TypeError("expected one wrapped client session");

    expect(answered).toMatchObject({ state: "rejected" });
    expect(client.execs.count).toBe(1);
    expect(client.reads.count).toBe(1);
    expect(answered.stderr).toContain(loginRefused);
    expect(answered.stderr).not.toContain(`${nonce}=`);
  });

  test("a log read that fails closed is not proof of recovery", async () => {
    const client = session({ sqlcmd: refused, recovered: false });
    const error = await Effect.runPromise(Effect.flip(client.run(login)));
    const [nonce] = client.nonces;
    if (nonce === undefined) throw new TypeError("expected one wrapped client session");

    expect({ kind: error.kind, retryable: error.retryable }).toEqual({
      kind: "transient",
      retryable: true,
    });
    expect(client.execs.count).toBe(1);
    expect(error.message).not.toContain(nonce);
  });

  test("a helper batch that reports a refused login stays that refusal", async () => {
    const client = session({
      sqlcmd: result({
        exitCode: 1,
        stderr:
          "Sqlcmd: Error: Microsoft ODBC Driver 18 for SQL Server : Login failed for user 'lando_admin'..",
      }),
    });
    const answered = await Effect.runPromise(
      client.run({ argv: ["sh", "-ec", "printf 'lando-matched\\n'"], helper: true }),
    );

    expect(answered).toMatchObject({ state: "rejected", exitCode: 1 });
    expect(client.execs.count).toBe(1);
    expect(client.reads.count).toBe(0);
    expect(client.nonces).toEqual([]);
  });

  test("a successful client session never reads the boot log", async () => {
    const client = session({ sqlcmd: accepted });
    const answered = await Effect.runPromise(client.run(login));

    expect(answered).toMatchObject({ state: "accepted" });
    expect(client.execs.count).toBe(1);
    expect(client.reads.count).toBe(0);
  });
});
