import { forSnapshotRetention } from "@lando/data-mover/snapshot-removal";
import { RedactionService } from "@lando/redaction/service";
import { mapFailures } from "@lando/sdk/command-result";
import { SqlRecoveryUnavailableError } from "@lando/sdk/errors";
import { storeErrorRemediation } from "@lando/state-store";
import { DateTime, Effect, Scope, Stream, absurd, flow } from "effect";

// allow: SIZE_OK — This command dispatcher keeps confirmation, recovery, and result publication in one ordered action state machine; family policy, readiness, seeding, and compatibility are separate modules.

import { planCredentialClassification } from "@lando/redaction/plan-values";
import { databaseClientEnvironment, systemDatabaseRefusal } from "@lando/sdk/database-creds";
import {
  PlanReplanRequiredError,
  SqlCredentialTargetError,
  SqlRecoveryOperationError,
  SqlServiceNotFoundError,
} from "@lando/sdk/errors";
import type {
  DataTransferResult,
  Environment,
  SnapshotFilter,
  SnapshotId,
  SnapshotInfo,
} from "@lando/sdk/schema";
import { snapshotHandle, snapshotInPruneBucket } from "@lando/sdk/schema";
import type { SqlExec } from "./actions.ts";
import { importTarget, requireVolume, runExport, runImport, runReset } from "./actions.ts";
import { requireAppliedSqliteTargets } from "./applied-sqlite.ts";
import { checkedSqlExecution } from "./checked-execution.ts";
import { parseCount, resolveDumpStdio, secretTokens, validateExportCompression } from "./command-input.ts";
import { bindDbCommandPaths } from "./command-paths.ts";
import type { DbCommandInput, SqlCommandDeps } from "./command-types.ts";
import { snapshotArchiveFormat } from "./compression.ts";
import {
  importQuestion,
  overwriteQuestion,
  resetQuestion,
  restoreQuestion,
} from "./confirmation-questions.ts";
import { type SqlCreds, currentAppliedDatabaseConnection, resolveSqlCreds } from "./creds.ts";
import { ensureDumpFile, prepareServiceDump } from "./dump-file.ts";
import { readDumpTarget, warnAboutDump } from "./dump-target.ts";
import {
  SqlEnvironmentSession,
  protectSqlEnvironment,
  registerSqlLiteralCredentials,
} from "./environment.ts";
import { ensureExportDestination } from "./export-destination.ts";
import {
  type SqlFamily,
  countCommand,
  dumpAdjuster,
  dumpCompleteness,
  readinessCommand,
} from "./families.ts";
import { publishTree } from "./progress.ts";
import { pruneQuestion } from "./prune-question.ts";
import { waitForSqlDatabase } from "./readiness.ts";
import { runPhysicalOperation, withPhysicalVolumeLock } from "./recovery.ts";
import {
  planRestoreResume,
  planSeriesRestore,
  restoresAppliedSeries,
  startAfterRestore,
  undoPrerequisiteFor,
} from "./restore-data-series.ts";
import { type ObservedSqlRuntime, observeDatabaseVersion, resumeSqlRuntime } from "./runtime-observation.ts";
import type { DbCommandResult, DbCommandStep } from "./schemas.ts";
import { executeSeed } from "./seed.ts";
import { precheckSeedEligibility } from "./seed-eligibility.ts";
import { prepareAppSeedDump, resolveSeedSource } from "./seed-source.ts";
import { requireRestoreCompatibleSnapshot } from "./snapshot-compatibility.ts";
import { DEFAULT_SNAPSHOT_KEEP_LATEST, removeConfirmedSnapshots } from "./snapshot-retention.ts";
import { resolveSnapshotSource } from "./snapshot-source.ts";
import { executeSqliteCommand } from "./sqlite-execute.ts";
import { resolveSqlTarget } from "./target.ts";
import { sqlPlanIdentity } from "./views.ts";
import { requireDatabaseMount, requireExclusiveRestoreVolume } from "./volume-target.ts";

export { dbCommandRedactionTokens, dbInputFromCommand } from "./command-input.ts";
export type { DbCommandInput, SqlCommandDeps } from "./command-types.ts";

const withSqlRedaction = flow(Effect.provide(RedactionService.layer), Effect.scoped);

const selectedCredentialsFor = (family: SqlFamily, action: DbCommandInput["action"], creds: SqlCreds) =>
  family === "mssql"
    ? [creds.rootPassword ?? creds.password]
    : [
        creds.password,
        ...((family === "mysql" || family === "mariadb") &&
        action === "reset" &&
        creds.rootPassword !== undefined
          ? [creds.rootPassword]
          : []),
      ];

type PreparedClientRuntime = {
  readonly creds: SqlCreds;
  readonly env: Environment;
  readonly session: SqlEnvironmentSession["Service"];
  readonly protectedEnvironment: Effect.Success<ReturnType<typeof protectSqlEnvironment>>;
  readonly exec: SqlExec;
  readonly waitForDatabase: Effect.Effect<void, unknown, SqlEnvironmentSession | RedactionService>;
};

export const executeDbCommand = Effect.fn("Sql.executeDbCommand")(function* (
  rawDeps: SqlCommandDeps,
  rawInput: DbCommandInput,
  participant?: {
    readonly target: import("./target.ts").SqlTarget;
    readonly onCapture?: (handle: import("@lando/sdk/schema").SnapshotHandle) => void;
  },
) {
  yield* validateExportCompression(rawInput);
  if (rawDeps.planSource !== "desired") {
    yield* requireAppliedSqliteTargets(rawDeps, rawInput.service);
  }
  const grantedStdio = yield* resolveDumpStdio(rawInput);
  const resolved = participant === undefined ? resolveSqlTarget(rawDeps.plan, rawInput.service) : undefined;
  if (resolved?._tag === "Failure") return yield* Effect.fail(resolved.failure);
  const target = participant?.target ?? resolved?.success;
  if (target === undefined) return yield* Effect.die("SQL target did not resolve.");
  if (target.kind === "file") {
    if (rawDeps.planSource === "desired") {
      return yield* Effect.fail(
        new PlanReplanRequiredError({
          app: rawDeps.plan.id,
          providerId: rawDeps.providerId,
          operation: "SQLite target",
          message: "No applied database plan is available for this app.",
          remediation: "Run `lando start` to apply the database plan, then retry.",
        }),
      );
    }
    const input = yield* bindDbCommandPaths(rawDeps, rawInput, target, grantedStdio);
    return yield* executeSqliteCommand(rawDeps, input, target);
  }
  const owner = sqlPlanIdentity(rawDeps.plan);
  const service = rawDeps.plan.services[target.name];
  if (service === undefined) {
    return yield* Effect.fail(
      new SqlServiceNotFoundError({
        message: `No SQL service named ${target.name}.`,
        service: target.name,
        available: [],
        remediation: "Add a mysql, mariadb, postgres, mongodb, mssql, or sqlite service.",
      }),
    );
  }
  const redaction = yield* RedactionService;
  const commandScope = yield* Effect.scope;

  let clientRuntime: PreparedClientRuntime | undefined;
  const requireClientRuntime: Effect.Effect<PreparedClientRuntime, unknown> = Effect.suspend(() => {
    if (clientRuntime !== undefined) return Effect.succeed(clientRuntime);
    return Effect.gen(function* () {
      const connection = yield* currentAppliedDatabaseConnection(service, {
        app: rawDeps.plan.id,
        providerId: rawDeps.providerId,
      });
      const creds = resolveSqlCreds(connection);
      const rawSession = yield* rawDeps.environmentResolver.openSession();
      const env = databaseClientEnvironment(target.family, creds);
      const selectedCredentials = selectedCredentialsFor(target.family, rawInput.action, creds);
      const protectedEnvironment = yield* protectSqlEnvironment(
        rawSession,
        rawDeps.plan,
        selectedCredentials,
      );
      const session = protectedEnvironment.session;
      const exec: SqlExec = (svc, command, commandEnv) =>
        Stream.unwrap(
          Effect.gen(function* () {
            yield* protectedEnvironment.register;
            const concrete =
              commandEnv === undefined ? undefined : yield* session.resolveEnvironment(commandEnv);
            return rawDeps.exec(svc, command, concrete);
          }),
        );
      const waitForDatabase = waitForSqlDatabase(exec, {
        service: target.name,
        command: readinessCommand(target.family, creds),
        env,
      });
      clientRuntime = { creds, env, session, protectedEnvironment, exec, waitForDatabase };
      return clientRuntime;
    }).pipe(
      Effect.provideService(RedactionService, redaction),
      Effect.provideService(Scope.Scope, commandScope),
    );
  });

  const rawAction = rawInput.action;
  const eagerClient =
    rawAction === "snapshots" || rawAction === "prune" || rawAction === "restore"
      ? undefined
      : yield* requireClientRuntime;

  if (
    eagerClient !== undefined &&
    (rawAction === "reset" ||
      rawAction === "import" ||
      (rawAction === "seed" && (rawInput.file ?? rawInput.fromApp ?? rawInput.fromPath) !== undefined))
  ) {
    const refusal = systemDatabaseRefusal({
      service: target.name,
      family: target.family,
      database: eagerClient.creds.database,
    });
    // These commands read the applied connection, so an edited name takes effect only after a start.
    if (refusal !== undefined)
      return yield* new SqlCredentialTargetError({
        message: refusal.message,
        reason: refusal.reason,
        service: target.name,
        remediation: `${refusal.remediation} Then run \`lando start\` to apply it.`,
      });
  }

  const input = yield* bindDbCommandPaths(rawDeps, rawInput, target, grantedStdio);
  const action = input.action;

  if ((action === "snapshots" || action === "prune") && service.connection !== undefined) {
    const literalCreds = resolveSqlCreds(service.connection);
    yield* registerSqlLiteralCredentials(
      planCredentialClassification(rawDeps.plan),
      selectedCredentialsFor(target.family, action, literalCreds),
    );
  }

  const recoveryDeps = {
    ...rawDeps,
    exec: (svc: string, command: ReadonlyArray<string>, commandEnv?: Environment) =>
      Stream.unwrap(requireClientRuntime.pipe(Effect.map((client) => client.exec(svc, command, commandEnv)))),
    resume: (serviceName: string, identity: Parameters<typeof rawDeps.resume>[1]) =>
      requireClientRuntime.pipe(
        Effect.flatMap((client) =>
          resumeSqlRuntime({
            deps: rawDeps,
            service: serviceName,
            identity,
            readiness: client.waitForDatabase,
          }).pipe(
            Effect.provideService(SqlEnvironmentSession, client.session),
            Effect.provideService(RedactionService, redaction),
          ),
        ),
      ),
  };

  const observeVersion = (runtime: ObservedSqlRuntime) =>
    requireClientRuntime.pipe(
      Effect.flatMap((client) =>
        observeDatabaseVersion({
          deps: { ...recoveryDeps, exec: client.exec },
          service: target.name,
          family: target.family,
          creds: client.creds,
          env: client.env,
          runtime,
        }).pipe(
          Effect.provideService(SqlEnvironmentSession, client.session),
          Effect.provideService(RedactionService, redaction),
        ),
      ),
    );

  const seedSource =
    action === "seed" && (input.fromApp !== undefined || input.sourceRoot !== undefined)
      ? yield* resolveSeedSource(rawDeps, input, target)
      : undefined;
  const dump = input.dump;
  let restoreSource: SnapshotInfo | undefined;
  const steps: DbCommandStep[] = [
    {
      id: action,
      label: `${action} ${target.name}`,
      target: target.name,
      destructive:
        action === "import" ||
        action === "reset" ||
        action === "restore" ||
        action === "prune" ||
        action === "export",
    },
  ];

  // Stdin carries the dump, so nothing can prompt: ask before anything reads it.
  const readsStdin = dump?.stdio?._tag === "stdin";
  if (action === "import" && readsStdin) yield* rawDeps.confirm(importQuestion(target, input.dump));
  if (action === "export" && input.dump.stdio === undefined) {
    const overwrites = yield* ensureExportDestination(input.dump.path);
    if (overwrites) yield* rawDeps.confirm(overwriteQuestion(input.dump.path));
  }

  const store = action === "export" ? undefined : yield* requireVolume(rawDeps.plan, service, target.name);
  const readsDump = dump !== undefined && action !== "export";
  // Missing or unreadable files fail before the count probe and confirmation prompt.
  if (readsDump && dump.stdio === undefined) yield* ensureDumpFile(dump.path, rawDeps.plan.root);

  const probeCount = Effect.suspend(() =>
    requireClientRuntime.pipe(
      Effect.flatMap((client) => {
        const command = countCommand(target.family, client.creds);
        return checkedSqlExecution(client.exec(target.name, command, client.env), {
          service: target.name,
          command,
          env: client.env,
          secrets: client.protectedEnvironment.secrets,
        }).pipe(
          Effect.map((counted) => counted.stdout),
          Effect.provideService(SqlEnvironmentSession, client.session),
        );
      }),
    ),
  );

  if (action === "seed" && (readsDump || seedSource !== undefined))
    yield* precheckSeedEligibility(recoveryDeps, {
      plan: rawDeps.plan,
      service,
      serviceName: target.name,
      count: probeCount.pipe(Effect.map((stdout) => parseCount(target.family, stdout))),
      failedSeedResetTarget: (store) =>
        rawDeps.failedSeedResetTarget?.(target.name, store) ?? Effect.succeed(undefined),
    });

  if (action === "import" && !readsStdin) {
    const count = yield* probeCount;
    if (count.trim() !== "0") yield* rawDeps.confirm(importQuestion(target, input.dump));
  }
  if (action === "reset") yield* rawDeps.confirm(resetQuestion(target));
  if (action === "restore") yield* rawDeps.confirm(restoreQuestion(target, input.snapshotId));
  if (action === "restore" || (action === "seed" && input.snapshotId !== undefined)) {
    const scope = yield* resolveSnapshotSource({
      plan: rawDeps.plan,
      findAppliedSource: rawDeps.findAppliedSource,
      ...(store === undefined ? {} : { store: store.store }),
      ownerKey: owner.ownerKey,
      ...(rawDeps.plan.identity?.repoGroupKey === undefined
        ? {}
        : { repoGroupKey: rawDeps.plan.identity.repoGroupKey }),
      ...(input.fromApp === undefined ? {} : { fromApp: input.fromApp }),
      ...(input.sourceRoot === undefined ? {} : { sourceRoot: input.sourceRoot }),
      service: target.name,
    });
    restoreSource = yield* rawDeps.resolveSnapshot(input.snapshotId ?? "", scope);
  }

  let pruneFilter: SnapshotFilter | undefined;
  let pruneCandidates: ReadonlyArray<SnapshotInfo> | undefined;
  if (action === "prune") {
    pruneFilter = yield* resolveSnapshotSource({
      plan: rawDeps.plan,
      findAppliedSource: rawDeps.findAppliedSource,
      ...(store === undefined ? {} : { store: store.store }),
      ownerKey: owner.ownerKey,
      ...(rawDeps.plan.identity?.repoGroupKey === undefined
        ? {}
        : { repoGroupKey: rawDeps.plan.identity.repoGroupKey }),
      service: target.name,
      ...(input.fromApp === undefined ? {} : { fromApp: input.fromApp }),
      ...(input.sourceRoot === undefined ? {} : { sourceRoot: input.sourceRoot }),
    });
    const keepLatest = input.keepLatest ?? DEFAULT_SNAPSHOT_KEEP_LATEST;
    const snapshots = yield* rawDeps.listSnapshots(pruneFilter).pipe(forSnapshotRetention);
    const recovery = input.recovery === true;
    // Explicit recovery pruning includes upgrade restore points.
    pruneCandidates = [...snapshots]
      .filter((snapshot) => snapshotInPruneBucket(snapshot, recovery, recovery))
      .sort((left, right) => DateTime.toEpochMillis(right.createdAt) - DateTime.toEpochMillis(left.createdAt))
      .slice(keepLatest);
    if (input.preview !== true && pruneCandidates.length > 0) {
      yield* rawDeps.confirm(
        pruneQuestion({
          count: pruneCandidates.length,
          kind: recovery ? "recovery" : "manual",
          scope: target.name,
          keepLatest,
        }),
      );
    }
  }

  const progress = yield* publishTree(rawDeps.publish, `db:${action}`, steps);

  const clientIo =
    eagerClient === undefined
      ? undefined
      : {
          plan: rawDeps.plan,
          service: target.name,
          family: target.family,
          creds: eagerClient.creds,
          env: eagerClient.env,
          secrets: eagerClient.protectedEnvironment.secrets,
        };

  const appDump =
    seedSource === undefined || eagerClient === undefined
      ? undefined
      : yield* prepareAppSeedDump(rawDeps, seedSource, eagerClient.session);
  const dumpSource =
    appDump !== undefined
      ? { source: appDump.dump }
      : readsDump
        ? {
            file: dump.path,
            completeness: dumpCompleteness(target.family),
            ...(dump.stdio?._tag === "stdin" ? { stdin: dump.stdio.stream } : {}),
          }
        : undefined;
  const dumpTarget =
    dumpSource !== undefined &&
    eagerClient !== undefined &&
    clientIo !== undefined &&
    (target.family === "mysql" || target.family === "mariadb")
      ? yield* readDumpTarget(eagerClient.exec, { ...clientIo, family: target.family }).pipe(
          Effect.provideService(SqlEnvironmentSession, eagerClient.session),
        )
      : undefined;
  // Read and verify the whole dump before a recovery snapshot or seed claim.
  const prepared =
    dumpSource !== undefined && eagerClient !== undefined && clientIo !== undefined
      ? yield* prepareServiceDump(recoveryDeps, {
          ...dumpSource,
          adjuster: dumpAdjuster(target.family, dumpTarget),
          to: yield* importTarget({ ...clientIo, sourceDatabase: appDump?.database }).pipe(
            Effect.provideService(SqlEnvironmentSession, eagerClient.session),
          ),
        })
      : undefined;
  if (prepared !== undefined) yield* warnAboutDump(rawDeps.publish, target.name, prepared);
  let snapshotId: string | undefined;
  let nextStep: string | undefined;
  let restoreOutcome:
    | Pick<DbCommandResult, "restoredSeries" | "databaseLeftStopped" | "startCommands" | "undoPrerequisite">
    | undefined;
  let listedSnapshots: ReadonlyArray<SnapshotInfo> | undefined;
  let restoreMatch: DbCommandResult["restoreMatch"];
  let prunedSnapshotIds: ReadonlyArray<SnapshotId> | undefined;
  let retentionApplied: boolean | undefined;
  let transfer: DataTransferResult | undefined;
  let seedStatus: "seeded" | undefined;
  let completionReceipt:
    | { readonly recoverySnapshotId: string; readonly operation: SqlRecoveryOperationError["operation"] }
    | undefined;
  const prepareResume = requireClientRuntime.pipe(
    Effect.flatMap((client) =>
      client.protectedEnvironment.register.pipe(
        Effect.andThen(client.session.resolveEnvironment(client.env)),
      ),
    ),
    Effect.asVoid,
  );

  const runPhysical = <A, E>(
    operation: Pick<
      Parameters<typeof runPhysicalOperation<A, E>>[0],
      "reason" | "body" | "resumeAfterSnapshot" | "preflight" | "retainSnapshotIds" | "restore"
    >,
  ) =>
    runPhysicalOperation({
      ...operation,
      deps: recoveryDeps,
      plan: rawDeps.plan,
      planSource: rawDeps.planSource,
      providerId: rawDeps.providerId,
      service,
      serviceName: target.name,
      family: target.family,
      observeVersion,
      prepareResume,
      ...(participant?.onCapture === undefined ? {} : { onCapture: participant.onCapture }),
      ...(input.label === undefined ? {} : { label: input.label }),
      ...(input.compression === undefined ? {} : { format: snapshotArchiveFormat[input.compression] }),
      publish: rawDeps.publish,
    }).pipe(
      Effect.map(({ result, recoverySnapshotId, undoMetadata }) => {
        const { reason } = operation;
        completionReceipt = { recoverySnapshotId, operation: reason === "manual" ? "snapshot" : reason };
        return { result, undoMetadata };
      }),
    );

  switch (action) {
    case "export":
      if (eagerClient === undefined || clientIo === undefined)
        return yield* Effect.die("Export client runtime was not prepared.");
      transfer = yield* runExport(recoveryDeps, eagerClient.exec, {
        ...clientIo,
        destination:
          input.dump.stdio?._tag === "stdout" ? input.dump.stdio : { _tag: "file", path: input.dump.path },
        compression: input.dump.compression,
        ...(input.compressionLevel === undefined ? {} : { compressionLevel: input.compressionLevel }),
      }).pipe(Effect.provideService(SqlEnvironmentSession, eagerClient.session));
      break;
    case "import":
      if (prepared === undefined || eagerClient === undefined || clientIo === undefined)
        return yield* Effect.die("Import dump was not prepared.");
      transfer = (yield* runPhysical({
        reason: "import",
        body: () =>
          runImport(eagerClient.exec, { ...clientIo, dumpTarget, prepared: prepared.transfer }).pipe(
            Effect.provideService(SqlEnvironmentSession, eagerClient.session),
          ),
        resumeAfterSnapshot: true,
      })).result;
      break;
    case "reset":
      if (eagerClient === undefined) return yield* Effect.die("Reset client runtime was not prepared.");
      yield* runPhysical({
        reason: "reset",
        body: () =>
          runReset(
            eagerClient.exec,
            target.name,
            target.family,
            eagerClient.creds,
            eagerClient.env,
            eagerClient.protectedEnvironment.secrets,
          ).pipe(Effect.provideService(SqlEnvironmentSession, eagerClient.session)),
        resumeAfterSnapshot: true,
      });
      break;
    case "snapshot": {
      const handle = (yield* runPhysical({
        reason: "manual",
        body: (_context, recoveryId) => Effect.succeed({ id: recoveryId }),
        resumeAfterSnapshot: true,
      })).result;
      snapshotId = handle.id;
      break;
    }
    case "snapshots": {
      const filter = yield* resolveSnapshotSource({
        plan: rawDeps.plan,
        findAppliedSource: rawDeps.findAppliedSource,
        ...(store === undefined ? {} : { store: store.store }),
        ownerKey: owner.ownerKey,
        ...(rawDeps.plan.identity?.repoGroupKey === undefined
          ? {}
          : { repoGroupKey: rawDeps.plan.identity.repoGroupKey }),
        service: target.name,
        ...(input.fromApp === undefined ? {} : { fromApp: input.fromApp }),
        ...(input.sourceRoot === undefined ? {} : { sourceRoot: input.sourceRoot }),
      });
      listedSnapshots = yield* rawDeps.listSnapshots(filter);
      if (input.fromApp === undefined && input.sourceRoot === undefined) {
        // `db:restore` compares versions with the service the Landofile describes.
        const contract =
          rawDeps.desiredDataVersion === undefined
            ? service.dataVersion
            : yield* rawDeps
                .desiredDataVersion(target.name, "never")
                .pipe(Effect.catch(({ contract }) => Effect.succeed(contract)));
        const series = contract?.series;
        // An image that isn't local yet still states its version once `db:restore` pulls it.
        const unstated = series?.imageId !== undefined && series.image === undefined;
        restoreMatch = series === undefined || unstated ? "image" : "version-series";
      }
      break;
    }
    case "prune": {
      if (input.preview === true) {
        prunedSnapshotIds = [];
        retentionApplied = false;
        break;
      }
      if (pruneFilter === undefined || pruneCandidates === undefined)
        return yield* Effect.die(new Error("retention candidates were not resolved"));
      const recovery = input.recovery === true;
      prunedSnapshotIds = yield* removeConfirmedSnapshots(rawDeps, pruneFilter, {
        snapshots: pruneCandidates,
        recovery,
        includeUpgrade: recovery,
      });
      retentionApplied = true;
      break;
    }
    case "restore": {
      if (restoreSource === undefined) return yield* Effect.die(new Error("Restore source was not resolved"));
      const restoreMount = yield* requireDatabaseMount(service, rawDeps.plan.id);
      yield* requireExclusiveRestoreVolume(rawDeps.plan, service, restoreMount);
      snapshotId = restoreSource.id;
      const handle = snapshotHandle(restoreSource);
      const authored = rawDeps.landofile.services?.[target.name];
      const match = yield* planSeriesRestore({
        source: restoreSource,
        service,
        desiredDataVersion: rawDeps.desiredDataVersion,
        desiredImageRef: rawDeps.desiredImageRef,
        anySeries: input.anySeries === true,
        versionKey:
          authored?.buildsImage === true ? "build" : authored?.image === undefined ? "type" : "image",
      });
      const seriesRestore = match.kind === "series" ? match.plan : undefined;
      let resumeAfterRestore = true;
      const { result: databaseLeftStopped, undoMetadata } = yield* runPhysical({
        reason: "restore",
        body: Effect.fnUntraced(function* ({ runtime, volume, volumeIdentity }, _recoveryId, quiet) {
          yield* quiet.confirm;
          const record =
            seriesRestore !== undefined && !restoresAppliedSeries(seriesRestore)
              ? rawDeps.recordRestoredData(volumeIdentity).pipe(
                  mapFailures(
                    (cause) =>
                      new SqlRecoveryUnavailableError({
                        message: `Lando did not restore ${target.name}.`,
                        service: target.name,
                        reason: "Lando could not record that the next start must check the data's version.",
                        remediation: storeErrorRemediation(
                          cause,
                          "Check permissions and free space in Lando's data directory, then retry.",
                        ),
                        cause,
                      }),
                  ),
                )
              : Effect.void;
          yield* rawDeps.restore(handle, volume, {
            beforeCommit: record.pipe(Effect.andThen(quiet.beforeCommit)),
            onCommit: quiet.onCommit,
          });
          if (runtime.kind !== "container" || !runtime.running || !resumeAfterRestore) return true;
          yield* runtime.resume;
          return false;
        }),
        resumeAfterSnapshot: false,
        preflight: Effect.fnUntraced(function* (context) {
          yield* requireRestoreCompatibleSnapshot(restoreSource, context, match);
          if (seriesRestore === undefined) return;
          resumeAfterRestore = yield* planRestoreResume({
            source: restoreSource,
            service: target.name,
            family: target.family,
            plan: seriesRestore,
            running: context.runtime.kind === "container" && context.runtime.running,
            runningVersion: context.metadata.version,
          });
        }),
        // The snapshot just restored from may itself be an automatic recovery snapshot.
        retainSnapshotIds: [restoreSource.id],
        restore: { ...match, source: restoreSource },
      });
      if (seriesRestore !== undefined) {
        const { restoredSeries, startCommands } = seriesRestore;
        const undoPrerequisite = undoPrerequisiteFor({
          serviceName: target.name,
          family: target.family,
          desiredSeries: seriesRestore.desiredSeries,
          restoredSeries,
          undoMetadata,
        });
        restoreOutcome = {
          databaseLeftStopped,
          ...(restoredSeries === undefined
            ? {}
            : {
                restoredSeries,
                ...(databaseLeftStopped && startCommands.length > 0 ? { startCommands } : {}),
              }),
          ...(undoPrerequisite === undefined ? {} : { undoPrerequisite }),
        };
        if (databaseLeftStopped) nextStep = startAfterRestore(seriesRestore);
      } else {
        // Without a version the undo point no longer passes the exact check, so give no command for it.
        restoreOutcome = {
          databaseLeftStopped,
          ...(undoMetadata.version === undefined
            ? { undoPrerequisite: { verified: false, step: "verify-data-series" } }
            : {}),
        };
      }
      break;
    }
    case "seed": {
      if (eagerClient === undefined || clientIo === undefined)
        return yield* Effect.die("Seed client runtime was not prepared.");
      const source =
        restoreSource !== undefined
          ? { kind: "snapshot" as const, snapshot: restoreSource }
          : prepared === undefined
            ? undefined
            : { kind: "dump" as const, prepared: prepared.transfer };
      if (source === undefined) return yield* Effect.die("Seed source was not prepared.");
      transfer = yield* withPhysicalVolumeLock({
        deps: recoveryDeps,
        plan: rawDeps.plan,
        planSource: rawDeps.planSource,
        providerId: rawDeps.providerId,
        service,
        serviceName: target.name,
        family: target.family,
        observeVersion,
        publish: rawDeps.publish,
        body: (context) =>
          executeSeed(recoveryDeps, context, {
            ...clientIo,
            dumpTarget,
            store: context.volume,
            failedSeedResetTarget: rawDeps.failedSeedResetTarget?.(target.name, context.volume.store),
            source,
          }).pipe(
            Effect.provideService(SqlEnvironmentSession, eagerClient.session),
            Effect.provideService(RedactionService, redaction),
          ),
      });
      seedStatus = "seeded";
      break;
    }
    default:
      return absurd<never>(action);
  }

  yield* progress.complete.pipe(
    mapFailures((cause) =>
      completionReceipt === undefined
        ? cause
        : new SqlRecoveryOperationError({
            message: `${completionReceipt.operation} COMPLETED for ${target.name}, but its completion notification failed. Snapshot ${completionReceipt.recoverySnapshotId} remains available.`,
            service: target.name,
            operation: completionReceipt.operation,
            recoverySnapshotId: completionReceipt.recoverySnapshotId,
            cause,
            remediation:
              "Do not repeat the completed database operation. Resolve the notification failure; use lando db:snapshots to inspect available snapshots. No automatic rollback was performed.",
          }),
    ),
  );
  const redactionTokens =
    clientRuntime !== undefined
      ? clientRuntime.protectedEnvironment.tokens()
      : (action === "snapshots" || action === "prune") && service.connection !== undefined
        ? secretTokens(resolveSqlCreds(service.connection), rawDeps.plan)
        : [];
  return {
    service: target.name,
    family: target.family,
    steps,
    redactionTokens: [...redactionTokens, ...(appDump?.tokens() ?? [])],
    ...(dump === undefined ? {} : { file: dump.path }),
    ...(snapshotId === undefined ? {} : { snapshotId }),
    ...(nextStep === undefined ? {} : { nextStep }),
    ...restoreOutcome,
    ...(completionReceipt === undefined || completionReceipt.operation === "snapshot"
      ? {}
      : { recoverySnapshotId: completionReceipt.recoverySnapshotId }),
    ...(listedSnapshots === undefined ? {} : { snapshots: listedSnapshots }),
    ...(restoreMatch === undefined ? {} : { restoreMatch }),
    ...(pruneCandidates === undefined
      ? {}
      : { pruneCandidates: pruneCandidates.map((snapshot) => snapshot.id) }),
    ...(prunedSnapshotIds === undefined ? {} : { prunedSnapshotIds }),
    ...(retentionApplied === undefined ? {} : { retentionApplied }),
    ...(seedStatus === undefined ? {} : { seedStatus }),
    ...(transfer?.accelerated === undefined ? {} : { accelerated: transfer.accelerated }),
    ...(transfer?.sizeBytes === undefined ? {} : { sizeBytes: transfer.sizeBytes }),
    ...(prepared === undefined || prepared.adjustments.length === 0
      ? {}
      : { dumpAdjustments: prepared.adjustments }),
  };
}, withSqlRedaction);
