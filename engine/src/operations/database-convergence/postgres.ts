import { Effect } from "effect";
import { classifyAdminFailure, firstTrimmedLine, step } from "./client.ts";
import { createsDatabase, proveThenObserve } from "./observation.ts";
import { postgresAdminAdoptionBlockedSql, postgresManagedAdminProofSql } from "./postgres-admin-policy.ts";
import {
  MAINTENANCE_DB,
  isLoopback,
  isSafeName,
  passwordRequest,
  privilegeDenied,
  provePasswordNotTrust,
  sqlRequest,
} from "./postgres-client.ts";
import type {
  AdapterContext,
  AdminCredential,
  CredentialAdapter,
  CredentialStep,
  ObservationRequest,
} from "./types.ts";

export const postgres = (context: AdapterContext): CredentialAdapter => {
  if (context.family !== "postgres") {
    return {
      admin: () => Effect.fail(context.failure("postgres adapter only serves postgres.")),
      observe: () => Effect.fail(context.failure("postgres adapter only serves postgres.")),
      verify: () => Effect.fail(context.failure("postgres adapter only serves postgres.")),
    };
  }

  const admin = Effect.fnUntraced(function* (
    candidate: AdminCredential,
  ): Effect.fn.Return<
    "accepted" | "rejected" | "insufficient-privilege",
    ReturnType<AdapterContext["failure"]>
  > {
    if (!isSafeName(candidate.user)) return "rejected";
    if (candidate.explicit === true && isLoopback(context.host)) {
      return yield* Effect.fail(
        context.failure(
          "An explicit administrator password must be proved over non-loopback TCP; the stock image trusts the local socket and loopback.",
        ),
      );
    }
    const result = yield* context.run(
      sqlRequest(context, candidate, {
        sql: "SELECT rolsuper FROM pg_roles WHERE rolname = current_user",
      }),
    );
    if (result.exitCode !== 0 || result.state !== "accepted") {
      return yield* classifyAdminFailure(context, result, privilegeDenied);
    }
    const superuser = firstTrimmedLine(result.stdout);
    if (superuser === "t" || superuser === "true") return "accepted";
    if (superuser.length > 0) return "insufficient-privilege";
    return yield* Effect.fail(
      context.failure("Could not read rolsuper for the connected PostgreSQL role.", result.exitCode),
    );
  });

  /** The delta and, when adoption is considered, whether adopting `lando_admin` is blocked. */
  const delta = Effect.fnUntraced(function* (
    adminCredential: AdminCredential,
    adopting: boolean,
  ): Effect.fn.Return<
    { readonly steps: readonly CredentialStep[]; readonly adoptionBlocked: boolean },
    ReturnType<AdapterContext["failure"]>
  > {
    const { desired } = context;
    if (
      !isSafeName(desired.user) ||
      !isSafeName(desired.database) ||
      /^postgres(?:ql)?:\/\//u.test(desired.database)
    ) {
      return yield* Effect.fail(
        context.failure(
          "The desired database or login name cannot be represented safely.",
          undefined,
          "credential-config",
        ),
      );
    }
    // Every PostgreSQL apply ends with a TCP password proof, so refuse before any write when the
    // container has no non-loopback address; the stock image trusts loopback and the socket.
    if (isLoopback(context.host)) {
      return yield* Effect.fail(
        context.failure(
          "PostgreSQL credential apply needs the container's non-loopback address to prove passwords; the stock image trusts loopback and the local socket.",
        ),
      );
    }

    // role_exists | db_exists — positive catalog evidence only (never classifier database-missing).
    const inventory = yield* context.run(
      sqlRequest(context, adminCredential, {
        vars: [
          ["u", desired.user],
          ["db", desired.database],
        ],
        sql: [
          "SELECT",
          "  EXISTS(SELECT 1 FROM pg_roles WHERE rolname = :'u')::text,",
          "  EXISTS(SELECT 1 FROM pg_database WHERE datname = :'db')::text",
          ...(adopting ? [`, (${postgresAdminAdoptionBlockedSql})::text`] : []),
        ].join(" "),
      }),
    );
    if (inventory.state === "rejected") {
      return yield* Effect.fail(
        context.failure(
          "Administrator authentication failed while reading the catalog.",
          inventory.exitCode,
          "transient",
        ),
      );
    }
    if (inventory.exitCode !== 0) {
      if (privilegeDenied(inventory)) {
        return yield* Effect.fail(
          context.failure(
            "Administrator lacks privilege to inspect roles and databases.",
            inventory.exitCode,
          ),
        );
      }
      return yield* Effect.fail(
        context.failure("Could not inspect the PostgreSQL catalog.", inventory.exitCode),
      );
    }
    const parts = firstTrimmedLine(inventory.stdout).split("\t");
    if (
      parts.length !== (adopting ? 3 : 2) ||
      parts.some((value) => value !== "true" && value !== "false" && value !== "t" && value !== "f")
    ) {
      return yield* Effect.fail(context.failure("Unexpected PostgreSQL catalog inventory shape."));
    }
    const asBool = (value: string | undefined): boolean => value === "t" || value === "true";
    const roleExists = asBool(parts[0]);
    const databaseExists = asBool(parts[1]);
    const adoptionBlocked = adopting && asBool(parts[2]);

    if (desired.database === MAINTENANCE_DB && !databaseExists) {
      return yield* Effect.fail(
        context.failure(
          "The maintenance database postgres is missing; refusing to create it as an application database.",
        ),
      );
    }

    const steps: CredentialStep[] = [];

    if (!roleExists) {
      steps.push(
        step(
          ["user", "password"],
          sqlRequest(context, adminCredential, {
            vars: [["u", desired.user]],
            sql: 'CREATE ROLE :"u" LOGIN SUPERUSER',
          }),
        ),
      );
      steps.push(
        step(["password"], passwordRequest(context, adminCredential, desired.user, desired.password)),
      );
    }

    if (!databaseExists) {
      steps.push(
        step(
          ["database"],
          sqlRequest(context, adminCredential, {
            vars: [
              ["db", desired.database],
              ["u", desired.user],
            ],
            sql: 'CREATE DATABASE :"db" OWNER :"u"',
          }),
        ),
      );
    }
    if (
      roleExists &&
      (yield* provePasswordNotTrust(context, {
        user: desired.user,
        password: desired.password,
        host: context.host,
      })) === "mismatch"
    ) {
      steps.push(
        step(["password"], passwordRequest(context, adminCredential, desired.user, desired.password)),
      );
    }

    return { steps, adoptionBlocked };
  });

  const prove = Effect.fnUntraced(function* (candidate: AdminCredential) {
    const result = yield* context.run(
      sqlRequest(context, candidate, {
        sql: `SELECT ${postgresManagedAdminProofSql}`,
      }),
    );
    return result.exitCode === 0 && firstTrimmedLine(result.stdout) === "t";
  });
  const listSiblings = Effect.fnUntraced(function* (candidate: AdminCredential) {
    const result = yield* context.run(
      sqlRequest(context, candidate, {
        sql: "SELECT datname FROM pg_database WHERE NOT datistemplate AND datname <> 'postgres' ORDER BY datname LIMIT 17",
      }),
    );
    if (result.exitCode !== 0)
      return yield* context.failure("Could not read the PostgreSQL database inventory.");
    return result.stdout.trim().split("\n").filter(Boolean);
  });
  const facts = Effect.fnUntraced(function* (adminCredential: AdminCredential, request: ObservationRequest) {
    const { steps, adoptionBlocked } = yield* delta(adminCredential, request.adopt !== undefined);
    if (adoptionBlocked) {
      return yield* context.failure(
        "Cannot prove safe PostgreSQL administrator adoption. Inspect the lando_admin role and host authentication rules.",
      );
    }
    const siblings =
      request.siblings === true && createsDatabase(steps) ? yield* listSiblings(adminCredential) : undefined;
    return {
      delta: steps,
      ...(request.adopt === undefined
        ? {}
        : {
            adoption: sqlRequest(context, adminCredential, {
              sql: "BEGIN; CREATE ROLE lando_admin LOGIN SUPERUSER PASSWORD NULL; COMMENT ON ROLE lando_admin IS 'lando:db-admin:v1'; COMMIT;",
            }),
          }),
      ...(siblings === undefined ? {} : { siblings }),
    };
  });
  const access = { admin, managed: { prove } };
  return { ...access, ...proveThenObserve(access, facts) };
};
