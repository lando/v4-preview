import {
  mssqlBootRecoveredFragment,
  quoteMssqlIdentifier,
  quoteMssqlString,
} from "@lando/sdk/database-creds";
import { Effect } from "effect";
import { classifyAdminFailure, firstTrimmedLine, step } from "./client.ts";
import {
  type MssqlCatalog,
  mssqlAdministratorProofSql,
  mssqlCatalogScript,
  mssqlManagedProofSql,
  parseMssqlCatalog,
} from "./mssql-catalog.ts";
import { createsDatabase } from "./observation.ts";
import { retryTransientRead } from "./probe-policy.ts";
import type {
  AdapterContext,
  AdminCredential,
  CatalogObservation,
  ClientRequest,
  ClientResult,
  CredentialAdapter,
  CredentialStep,
  ObservationRequest,
} from "./types.ts";

const SQLCMD = "/opt/mssql-tools18/bin/sqlcmd";
const IDENT_MAX = 128;
const CONNECT_TIMEOUT = "2";
const QUERY_TIMEOUT = "5";

const isSafeSqlcmdValue = (value: string): boolean =>
  value.length > 0 && value.length <= IDENT_MAX && !/[\p{Cc}\p{Cs}]/u.test(value) && !value.includes("\x00");

const envFor = (password: string): Record<string, string> => ({
  SQLCMDPASSWORD: password,
  SA_PASSWORD: password,
  MSSQL_SA_PASSWORD: password,
});

const baseArgv = (port: number, login: { readonly user: string; readonly database?: string }): string[] => [
  SQLCMD,
  "-S",
  `127.0.0.1,${port}`,
  "-U",
  login.user,
  "-C",
  "-b",
  "-r1",
  "-d",
  login.database ?? "master",
  "-l",
  CONNECT_TIMEOUT,
  "-t",
  QUERY_TIMEOUT,
  "-x",
  "-h",
  "-1",
  "-W",
];

const sqlRequest = (
  context: AdapterContext,
  password: string,
  sql: string,
  login: Parameters<typeof baseArgv>[1] = { user: "sa" },
): ClientRequest => ({
  argv: baseArgv(context.port, login),
  env: envFor(password),
  stdin: `${sql.trimEnd()}\nGO\n`,
});

const privilegeDenied = (result: ClientResult): boolean =>
  /permission was denied/iu.test(result.stderr) ||
  /is not a valid login or you do not have permission/iu.test(result.stderr) ||
  /Cannot find the (?:server |database )?principal/iu.test(result.stderr);

export const mssql = (context: AdapterContext): CredentialAdapter => {
  if (context.family !== "mssql") {
    return {
      admin: () => Effect.fail(context.failure("mssql adapter only serves mssql.")),
      observe: () => Effect.fail(context.failure("mssql adapter only serves mssql.")),
      verify: () => Effect.fail(context.failure("mssql adapter only serves mssql.")),
    };
  }

  const proveSa = Effect.fnUntraced(function* (
    candidate: AdminCredential,
  ): Effect.fn.Return<
    "accepted" | "rejected" | "insufficient-privilege",
    ReturnType<AdapterContext["failure"]>
  > {
    if (candidate.user !== "sa") return "rejected";
    const result = yield* context.run(
      sqlRequest(context, candidate.password, ["SET NOCOUNT ON;", ...mssqlAdministratorProofSql].join("\n")),
    );
    if (result.exitCode !== 0 || result.state !== "accepted") {
      return yield* classifyAdminFailure(context, result, privilegeDenied);
    }
    const out = result.stdout
      .split(/\r?\n/u)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    const proof = out[0];
    const disabled = out[1];
    if (proof !== "1") return "insufficient-privilege";
    if (disabled === "1") {
      return yield* Effect.fail(context.failure("The sa login is disabled; refusing credential apply."));
    }
    return "accepted";
  });

  const admin: CredentialAdapter["admin"] = Effect.fnUntraced(function* (candidate) {
    const proof = yield* proveSa(candidate);
    if (proof !== "insufficient-privilege") return proof;

    // A cold server may accept sa before it can prove sysadmin. Only a failed proof needs
    // the boot log. Recovery can finish between the proof and the log read, so confirm
    // the result once on the recovered server before reporting a privilege failure.
    const boot = yield* context.run({ argv: ["/bin/sh", "-c", mssqlBootRecoveredFragment], helper: true });
    if (boot.exitCode !== 0) {
      return yield* context.failure(
        "The database server is still starting up or recovering.",
        undefined,
        "transient",
      );
    }
    return yield* proveSa(candidate);
  });

  type Pending = { readonly pending: ReturnType<AdapterContext["failure"]> };
  const unproven = { kind: "unproven" } as const;

  const readCatalog = Effect.fnUntraced(function* (
    adminCredential: AdminCredential,
    request: ObservationRequest,
  ): Effect.fn.Return<MssqlCatalog | typeof unproven, ReturnType<AdapterContext["failure"]>> {
    const query = {
      ...(request.proof === undefined ? {} : { proof: request.proof }),
      database: context.desired.database,
      reserved: request.adopt !== undefined,
      siblings: request.siblings === true,
    };
    const read = yield* context.run(
      sqlRequest(context, adminCredential.password, mssqlCatalogScript(query), {
        user: adminCredential.user,
      }),
    );
    if (read.state === "rejected") {
      if (request.proof !== undefined) return unproven;
      return yield* context.failure(
        "Administrator authentication failed while reading the catalog.",
        read.exitCode,
        "transient",
      );
    }
    if (read.exitCode !== 0) {
      if (privilegeDenied(read)) {
        if (request.proof !== undefined) return unproven;
        return yield* context.failure("Administrator lacks privilege to inspect databases.", read.exitCode);
      }
      return yield* context.failure("Could not inspect the SQL Server catalog.", read.exitCode);
    }
    return (
      parseMssqlCatalog(query, read.stdout) ??
      (yield* context.failure("The SQL Server catalog observation was incomplete or malformed."))
    );
  });

  const readOnce = Effect.fnUntraced(function* (
    adminCredential: AdminCredential,
    request: ObservationRequest,
  ): Effect.fn.Return<CatalogObservation | Pending, ReturnType<AdapterContext["failure"]>> {
    const { desired } = context;
    if (!isSafeSqlcmdValue(desired.database)) {
      return yield* Effect.fail(
        context.failure(
          "The desired database name cannot be represented safely.",
          undefined,
          "credential-config",
        ),
      );
    }
    const password = desired.rootPassword ?? desired.password;
    if (!isSafeSqlcmdValue(password)) {
      return yield* Effect.fail(
        context.failure(
          "The desired sa password cannot be represented safely.",
          undefined,
          "credential-config",
        ),
      );
    }
    if (request.proof === "administrator" && adminCredential.user !== "sa") return unproven;

    const catalog = yield* readCatalog(adminCredential, request);
    if ("kind" in catalog) return catalog;
    if (catalog.proof?.holds === false) return unproven;
    if (catalog.proof?.disabled === true) {
      return yield* Effect.fail(context.failure("The sa login is disabled; refusing credential apply."));
    }

    // Positive catalog evidence only (sys.databases). Never use classifier database-missing as absence.
    const state = catalog.databaseState;
    const steps: CredentialStep[] = [];
    if (state === undefined) {
      steps.push(
        step(
          ["database"],
          sqlRequest(
            context,
            adminCredential.password,
            `CREATE DATABASE ${quoteMssqlIdentifier(desired.database)};`,
            { user: adminCredential.user },
          ),
        ),
      );
    } else if (state !== "ONLINE") {
      const failure = context.failure(
        `Database ${desired.database} exists but is not ONLINE; refusing to change policy or recreate it.`,
        undefined,
        state === "RECOVERING" ? "transient" : undefined,
      );
      if (state === "RECOVERING") return { pending: failure };
      return yield* failure;
    }

    const login = yield* context.run(
      sqlRequest(context, password, "SET NOCOUNT ON;\nSELECT ORIGINAL_LOGIN();", {
        user: "sa",
        ...(state === undefined ? {} : { database: desired.database }),
      }),
    );
    // The catalog can report ONLINE before a restarting SQL Server can open the database.
    if (state !== undefined && login.state === "database-missing")
      return {
        pending: context.failure(
          `SQL Server could not open the existing database ${desired.database} for the requested login.`,
          login.exitCode,
          "transient",
        ),
      };
    if (login.state === "rejected") {
      // One sa mutation is reported under both password and rootPassword aliases.
      steps.push(
        step(
          ["password", "rootPassword"],
          sqlRequest(
            context,
            adminCredential.password,
            `ALTER LOGIN ${quoteMssqlIdentifier("sa")} WITH PASSWORD = ${quoteMssqlString(password)};`,
            { user: adminCredential.user },
          ),
        ),
      );
    } else if (
      login.state !== "accepted" ||
      login.exitCode !== 0 ||
      firstTrimmedLine(login.stdout).toLowerCase() !== "sa"
    ) {
      return yield* Effect.fail(
        context.failure("Could not prove the desired sa password against SQL Server.", login.exitCode),
      );
    }

    if (request.adopt !== undefined && catalog.reservedLogins !== 0) {
      return yield* context.failure(
        "Cannot prove the reserved SQL Server administrator is absent. Inspect lando_admin or restore the Lando seed.",
      );
    }
    const siblings = createsDatabase(steps) ? catalog.siblings : undefined;
    return {
      kind: "observed",
      delta: steps,
      ...(request.adopt === undefined
        ? {}
        : {
            adoption: sqlRequest(
              context,
              adminCredential.password,
              `SET XACT_ABORT ON; BEGIN TRANSACTION; CREATE LOGIN [lando_admin] WITH PASSWORD = ${quoteMssqlString(request.adopt.password)}; ALTER SERVER ROLE [sysadmin] ADD MEMBER [lando_admin]; COMMIT TRANSACTION;`,
            ),
          }),
      ...(siblings === undefined ? {} : { siblings }),
    };
  });

  const observe: CredentialAdapter["observe"] = Effect.fnUntraced(function* (adminCredential, request) {
    const result = yield* readOnce(adminCredential, request);
    return "pending" in result ? yield* result.pending : result;
  });

  // Only the read-only observation and login proof are repeated, never the mutation, so a server
  // still recovering after the write is retried even though a write was dispatched.
  const verify: CredentialAdapter["verify"] = (adminCredential, proof) =>
    retryTransientRead({
      id: `mssql-database-verification:${context.service}`,
      family: context.family,
      read: observe(adminCredential, { proof }),
      unfinished: context.failure("Could not verify the SQL Server database."),
    });

  const prove = Effect.fnUntraced(function* (candidate: AdminCredential) {
    const result = yield* context.run(
      sqlRequest(context, candidate.password, `SET NOCOUNT ON; ${mssqlManagedProofSql}`, {
        user: candidate.user,
      }),
    );
    return result.exitCode === 0 && firstTrimmedLine(result.stdout) === "1";
  });
  return { admin, observe, verify, managed: { prove } };
};
