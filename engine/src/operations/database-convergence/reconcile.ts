import { databaseAdminSeedPath } from "@lando/paths";
import { classifyCredentialLiterals, planCredentialClassification } from "@lando/redaction/plan-values";
import { RedactionService } from "@lando/redaction/service";
import { mapFailures } from "@lando/sdk/command-result";
import { mysqlFamilyToolShellWord, systemDatabaseRefusal } from "@lando/sdk/database-creds";
import { SqlCredentialApplyError, type SqlCredentialFailureKind } from "@lando/sdk/errors";
import type { AppPlanBase, DatabaseConnection, EnvironmentValue, ServicePlan } from "@lando/sdk/schema";
import {
  type DatabaseCredentialConvergenceRequest,
  type DatabaseCredentialConvergenceResult,
  type EnvironmentValueResolverSession,
  type RuntimeProviderShape,
  StateStore,
} from "@lando/sdk/services";
import { deriveDatabaseAdminPassword } from "@lando/state-store/database-admin-seed";
import {
  type DatabaseAdminSeedFailure,
  databaseAdminSeedFailureOf,
  evaluateDatabaseAdminSeedRoot,
} from "@lando/state-store/database-admin-seed-policy";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { withPhysicalVolumeLock } from "@lando/state-store/volume-lock";
import { Effect, Equal, Option, Redacted, Result } from "effect";
import { isAdmissionError } from "../../execution/admission.ts";
import {
  type AdminSeedUnavailableNotice,
  publishAdminSeedUnavailable,
} from "../../lifecycle/activation-credential-warnings.ts";
import { settleOrdinaryFailure } from "../../lifecycle/failure-compensation.ts";
import { chooseAdmin, validPassword } from "./admin.ts";
import { credentialClient } from "./client.ts";
import { containerAddress } from "./container-address.ts";
import type { CredentialClock } from "./credential-clock.ts";
import { matchedBatch } from "./matched-probe.ts";
import { mongodb } from "./mongodb.ts";
import { mssql } from "./mssql.ts";
import {
  type CredentialMutationEvidence,
  credentialMembers,
  makeCredentialMutationEvidence,
} from "./mutation-evidence.ts";
import { mysqlFamily } from "./mysql-family.ts";
import { postgres } from "./postgres.ts";
import { retryTransientRead } from "./probe-policy.ts";
import { type ActivatedDatabaseTarget, observeTarget, targetError } from "./target.ts";
import type { AdapterContext, CredentialStep } from "./types.ts";

const adapters = { postgres, mysql: mysqlFamily, mariadb: mysqlFamily, mongodb, mssql };

/** Advice for a database that did not answer, or was still starting, before the credential work gave up. */
export const databaseNotReadyRemediation =
  "The database did not accept connections in time. Check the database service's logs and health.";

/** Remediation for a failure before any database write may have been dispatched. */
const remediationBeforeWrite = (kind: SqlCredentialFailureKind | undefined): string => {
  switch (kind) {
    case "transient":
      return databaseNotReadyRemediation;
    case "credential-reference":
      return "Check the database service's `creds` references: each must resolve, for example from its secret store, to a non-empty value without control characters.";
    case "credential-config":
      return "Correct the database service's `creds`: set every member the database needs, and use a login and database name the database can represent.";
    case "volume-lock":
      return "Another Lando operation may be holding the database volume. Wait for other Lando commands on this app to finish.";
    case undefined:
      return "Check database authentication and administrator privileges.";
  }
};
const changed = (delta: readonly CredentialStep[]) =>
  credentialMembers.filter((member) => delta.some((step) => step.members.includes(member)));

export const prepareReconciliation = Effect.fn("DatabaseConvergence.prepare")(function* (input: {
  readonly plan: AppPlanBase;
  readonly service: ServicePlan;
  readonly provider: RuntimeProviderShape;
  readonly desired: DatabaseConnection;
  readonly previous?: DatabaseConnection;
  readonly session: EnvironmentValueResolverSession;
  readonly fallback?: Pick<DatabaseCredentialConvergenceRequest, "adminUser" | "readPassword">;
  readonly adminSeedRoot: string;
  readonly onAdminSeedUnavailable?: (
    notice: AdminSeedUnavailableNotice,
  ) => Effect.Effect<void, never, RedactionService>;
  readonly applying?: ActivatedDatabaseTarget;
  readonly retained?: readonly ServicePlan[];
  readonly mutationEvidence?: CredentialMutationEvidence;
  readonly clock?: CredentialClock;
}) {
  const {
    plan,
    service,
    provider,
    session,
    fallback,
    desired: { family, creds },
    previous,
  } = input;
  const old = previous?.creds ?? creds;
  const redaction = yield* RedactionService;
  const register = (value: string) =>
    redaction.registerValues([
      value,
      encodeURIComponent(value),
      value.replaceAll("'", "''"),
      JSON.stringify(value).slice(1, -1),
    ]);
  // Literal descriptors take the plan's redaction tier: a published default password such as
  // "lando" is not a secret, and a substring registration would mask every later "lando".
  const classification = planCredentialClassification(plan);
  const registerCredential = Effect.fnUntraced(function* (descriptor: EnvironmentValue, resolved: string) {
    if (typeof descriptor !== "string") return yield* register(resolved);
    const { substring, wholeToken } = classifyCredentialLiterals(classification, [descriptor]);
    for (const value of substring) yield* register(value);
    if (wholeToken.length > 0) yield* redaction.registerValues(wholeToken, { match: "whole-token" });
  });
  if (
    [creds.user, old.user].some((user) => user.toLowerCase() === "lando_admin") ||
    fallback?.adminUser?.toLowerCase() === "lando_admin"
  ) {
    return yield* targetError(
      "unsafe-name",
      "The database administrator name lando_admin is reserved.",
      service.name,
    );
  }
  if (!validPassword(creds.user, 255) || !validPassword(creds.database, 255)) {
    return yield* targetError(
      "unsafe-name",
      "The desired login or database name cannot be represented safely.",
      service.name,
    );
  }
  if (
    fallback?.adminUser !== undefined &&
    ((family !== "postgres" && family !== "mongodb") || !validPassword(fallback.adminUser, 63))
  ) {
    return yield* targetError(
      "unsafe-name",
      "An explicit administrator name is supported only for PostgreSQL and MongoDB.",
      service.name,
    );
  }
  const systemDatabase = systemDatabaseRefusal({
    family,
    service: service.name,
    database: creds.database,
  });
  if (systemDatabase !== undefined) return yield* systemDatabase;
  const observed = yield* observeTarget(input);
  const evidence = input.mutationEvidence ?? makeCredentialMutationEvidence();
  // The write evidence, not the code position, decides whether a failure may be retried:
  // until a write is dispatched every failure is preflight, afterwards apply. Verification
  // builds its own failures, so a check after the writes always reports `verify`.
  const failureIn =
    (stage: "converge" | "verify"): AdapterContext["failure"] =>
    (message, exitCode, kind) => {
      const snapshot = evidence.snapshot();
      const phase = stage === "verify" ? "verify" : snapshot.mutation === "none" ? "preflight" : "apply";
      return new SqlCredentialApplyError({
        service: service.name,
        family,
        phase,
        message,
        ...snapshot,
        ...(kind === undefined ? {} : { kind }),
        ...(kind === "transient" && phase === "preflight" ? { retryable: true } : {}),
        ...(exitCode === undefined ? {} : { exitCode }),
        remediation:
          snapshot.mutation !== "none"
            ? "Preview the database state before retrying; do not reset the volume."
            : remediationBeforeWrite(kind),
      });
    };
  const failure = failureIn("converge");
  const resolve = Effect.fnUntraced(function* (value: typeof creds.rootPassword, required: boolean) {
    if (value === undefined) return undefined;
    const result = yield* settleOrdinaryFailure(
      session
        .resolveEnvironment({ value })
        .pipe(
          mapFailures((error) =>
            isAdmissionError(error)
              ? error
              : failure("A database credential could not be resolved.", undefined, "credential-reference"),
          ),
        ),
    );
    if (Result.isFailure(result) && isAdmissionError(result.failure)) return yield* result.failure;
    if (
      Result.isSuccess(result) &&
      result.success.value !== undefined &&
      validPassword(result.success.value)
    ) {
      yield* registerCredential(value, result.success.value);
      return result.success.value;
    }
    if (required)
      return yield* failure(
        "A desired credential could not be resolved or represented safely.",
        undefined,
        "credential-reference",
      );
    return undefined;
  });
  const password = yield* resolve(creds.password, true);
  if (password === undefined)
    return yield* failure("The desired password is absent.", undefined, "credential-config");
  const rootPassword = yield* resolve(creds.rootPassword, true);
  const oldPassword = yield* resolve(old.password, false);
  const oldRoot = yield* resolve(old.rootPassword, false);
  const target = { app: plan.id, service: service.name, plan, expectedContainerId: observed.containerId };
  const clientFor = (stageFailure: AdapterContext["failure"]) =>
    credentialClient({
      provider,
      target,
      family,
      failure: stageFailure,
      ...(input.clock === undefined ? {} : { clock: input.clock }),
    });
  const run = clientFor(failure);
  let managedPassword: string | undefined;
  if (family === "postgres") managedPassword = "";
  else {
    const access = yield* Effect.serviceOption(PrivateFileAccessService);
    const seedPath = databaseAdminSeedPath(input.adminSeedRoot);
    const seedResult = Option.isNone(access)
      ? undefined
      : yield* Effect.result(
          deriveDatabaseAdminPassword({
            userDataRoot: input.adminSeedRoot,
            family,
            generation: observed.physical.generation,
            register: redaction.registerValues,
            ...(fallback === undefined ? {} : { mode: "read" as const }),
          }).pipe(Effect.provideService(PrivateFileAccessService, access.value)),
        );
    let derived = seedResult !== undefined && Result.isSuccess(seedResult) ? seedResult.success : undefined;
    let seedFailure: DatabaseAdminSeedFailure | undefined =
      seedResult !== undefined && Result.isFailure(seedResult)
        ? databaseAdminSeedFailureOf(seedResult.failure)
        : undefined;
    if (derived !== undefined && fallback !== undefined) {
      // Explicit credential repair reads seed material by handle without an ancestry walk, but
      // adopting or installing lando_admin from it mutates state, so prove ancestry before use.
      const refused = yield* Effect.promise(() =>
        evaluateDatabaseAdminSeedRoot({ userDataRoot: input.adminSeedRoot, mode: "adopt" }),
      );
      if (refused !== undefined) {
        derived = undefined;
        seedFailure = refused;
      }
    }
    if (derived !== undefined) managedPassword = Redacted.value(derived);
    else {
      // A read-only probe with an ordinary missing seed still uses administrator fallback quietly.
      if (seedFailure?._tag !== "DatabaseAdminSeedMissing") {
        const notice: AdminSeedUnavailableNotice = {
          failure: seedFailure,
          seedPath,
          dataRoot: input.adminSeedRoot,
        };
        if (input.onAdminSeedUnavailable !== undefined) yield* input.onAdminSeedUnavailable(notice);
        else yield* publishAdminSeedUnavailable(notice);
      }
    }
  }
  const managed =
    managedPassword === undefined ? undefined : { user: "lando_admin", password: managedPassword };
  if (managed !== undefined) {
    const probe = matchedBatch({
      family,
      port: input.desired.port,
      user: creds.user,
      database: creds.database,
      password,
      rootPassword,
      adminPassword: managed.password,
    });
    if (probe !== undefined) {
      const result = yield* run(probe);
      if (result.exitCode === 0 && result.stdout.trim() === "lando-matched") {
        const preview: DatabaseCredentialConvergenceResult = {
          service: service.name,
          family,
          outcome: "already-matched",
          changedMembers: [],
        };
        return {
          preview,
          apply: Effect.succeed(preview),
          volume: observed.physical,
          containerId: observed.containerId,
        };
      }
    }
  }
  const isMysqlFamily = family === "mysql" || family === "mariadb";
  if (family === "mongodb") {
    // The image's temporary initialization server listens only on loopback.
    // Keep the authenticated connection on loopback, but do not trust its catalog
    // until the final server is also listening on the container's own address.
    const listener = yield* run({
      argv: [
        "bash",
        "-ec",
        `${containerAddress}\naddress=$(container_address); test -n "$address"; timeout 2 bash -c ': >"/dev/tcp/$1/$2"' _ "$address" "$PORT"`,
      ],
      env: { PORT: String(input.desired.port) },
      helper: true,
    });
    if (listener.exitCode !== 0) {
      return yield* failure("The final MongoDB listener is not ready.", listener.exitCode, "transient");
    }
  }
  let host: string | undefined;
  if (family === "postgres" || isMysqlFamily) {
    // Both entrypoints initialize through a socket-only server. Do not inspect its
    // partial catalog or adopt an admin until the final server is listening on TCP.
    const ping = isMysqlFamily
      ? `${mysqlFamilyToolShellWord(family, "admin")} --no-defaults --protocol=TCP -h 127.0.0.1 -P "$PORT" --connect-timeout=2 ping >/dev/null 2>&1\n`
      : 'pg_isready -q -h 127.0.0.1 -p "$PORT" -t 2\n';
    const address = yield* run({
      argv: ["sh", "-ec", `${ping}${containerAddress}\ncontainer_address`],
      env: { PORT: String(input.desired.port) },
      helper: true,
    });
    if (address.exitCode !== 0)
      return yield* failure("The final database TCP listener is not ready.", address.exitCode, "transient");
    host = address.stdout.trim() || undefined;
    if (host === undefined) {
      return yield* failure(
        "Could not resolve the database container address.",
        address.exitCode,
        "transient",
      );
    }
  }
  const context = {
    service: service.name,
    family,
    port: input.desired.port,
    host: host ?? "127.0.0.1",
    failure,
    run,
    desired: {
      user: creds.user,
      database: creds.database,
      password,
      ...(rootPassword === undefined ? {} : { rootPassword }),
    },
    applied: {
      user: old.user,
      ...(oldPassword === undefined ? {} : { password: oldPassword }),
      ...(oldRoot === undefined ? {} : { rootPassword: oldRoot }),
    },
  } satisfies AdapterContext;
  const adapter = adapters[family](context);
  const managedAccess = managed === undefined ? undefined : adapter.managed;
  let managedWorks =
    managed !== undefined && managedAccess !== undefined && (yield* managedAccess.prove(managed));
  let admin =
    managedWorks && managed !== undefined
      ? managed
      : yield* chooseAdmin({
          context,
          adapter,
          register,
          ...(fallback === undefined ? {} : { fallback }),
        });
  // SQL Server can reject a login while starting up and accept it by the time
  // the sa proof succeeds. Do not use the earlier negative result to classify
  // an existing reserved login as a collision.
  if (family === "mssql" && !managedWorks && managed !== undefined && managedAccess !== undefined) {
    managedWorks = yield* managedAccess.prove(managed);
    if (managedWorks) admin = managed;
  }
  const stale = targetError(
    "target-changed",
    "The database target or pending changes no longer match the preview.",
    service.name,
  );
  const adopt = managed !== undefined && managedAccess !== undefined && !managedWorks ? managed : undefined;
  const adoptRequest = adopt === undefined ? {} : { adopt };
  const observation = yield* adapter.observe(admin, { ...adoptRequest, siblings: true });
  // Only an observation that proves its own login can be unproven; this one asks for no proof.
  if (observation.kind === "unproven") return yield* stale;
  const { delta, adoption } = observation;
  const changedMembers = changed(delta);
  const siblings = observation.siblings?.filter((name) => name !== creds.database).sort();
  const databaseCreation =
    siblings === undefined
      ? undefined
      : {
          database: creds.database,
          otherDatabases: siblings.slice(0, 16),
          omittedCount: Math.max(0, siblings.length - 16),
        };
  const summary = { service: service.name, family, changedMembers };
  const preview: DatabaseCredentialConvergenceResult = {
    ...summary,
    outcome: delta.length === 0 && adoption === undefined ? "already-matched" : "planned",
    ...(adoption === undefined ? {} : { adminAdoption: true }),
    ...(databaseCreation === undefined ? {} : { databaseCreation }),
  };
  const sameObservation = Effect.fnUntraced(function* () {
    const current = yield* observeTarget(input);
    if (!Equal.equals(current, observed)) return yield* stale;
  });
  const apply = Effect.gen(function* () {
    if (delta.length === 0 && adoption === undefined) return preview;
    const store = yield* StateStore;
    return yield* withPhysicalVolumeLock(
      store,
      {
        key: observed.physical.coordinationKey,
        name: observed.physical.nativeName,
        mode: "exclusive",
      },
      Effect.gen(function* () {
        yield* sameObservation();
        // Read the catalog again under the lock; nothing observed before it is reused.
        const confirmed = yield* adapter.observe(admin, {
          ...adoptRequest,
          proof: managedWorks ? "managed" : "administrator",
        });
        if (
          confirmed.kind === "unproven" ||
          !Equal.equals(confirmed.delta, delta) ||
          !Equal.equals(confirmed.adoption, adoption)
        )
          return yield* stale;
        const confirmedAdoption = confirmed.adoption;
        if (confirmedAdoption !== undefined && managedAccess !== undefined && managed !== undefined) {
          yield* sameObservation();
          const result = yield* evidence.run(run(confirmedAdoption));
          const proven =
            result.exitCode === 0 &&
            (yield* retryTransientRead({
              id: `database-admin-adoption:${service.name}`,
              family,
              read: managedAccess.prove(managed),
              unfinished: failure("Could not prove the Lando-owned database administrator in time."),
            }));
          if (!proven) {
            return yield* failure(
              "Could not establish the Lando-owned database administrator.",
              result.exitCode,
            );
          }
        }
        for (const step of delta) {
          yield* sameObservation();
          const response = yield* evidence.run(run(step.request), step.members);
          if (response.exitCode !== 0)
            return yield* failure("The database declined a credential change.", response.exitCode);
        }
        yield* sameObservation();
        const verifyFailure = failureIn("verify");
        const verification = adapters[family]({
          ...context,
          failure: verifyFailure,
          run: clientFor(verifyFailure),
        });
        const verifier =
          (family === "mssql" && admin.user === "sa" && changedMembers.includes("password")) ||
          ((family === "postgres" || family === "mongodb") &&
            admin.user === creds.user &&
            changedMembers.includes("password"))
            ? { ...admin, password }
            : isMysqlFamily &&
                admin.user === "root" &&
                rootPassword !== undefined &&
                changedMembers.includes("rootPassword")
              ? { ...admin, password: rootPassword }
              : admin;
        const verified =
          managed !== undefined && verification.managed !== undefined
            ? yield* verification.verify(managed, "managed")
            : yield* verification.verify(verifier, "administrator");
        if (verified.kind === "unproven" || verified.delta.length !== 0) {
          return yield* verifyFailure(
            "The database catalog or fresh login did not match the requested changes.",
          );
        }
        return {
          ...preview,
          outcome: "applied",
        } satisfies DatabaseCredentialConvergenceResult;
      }),
    ).pipe(
      mapFailures((error) =>
        error._tag === "StateStoreError"
          ? failure("Could not lock the database volume.", undefined, "volume-lock")
          : error,
      ),
    );
  });
  return { preview, apply, volume: observed.physical, containerId: observed.containerId };
});
