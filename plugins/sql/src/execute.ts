import { RedactionService } from "@lando/redaction/service";
import { mapFailures } from "@lando/sdk/command-result";
import { DateTime, Effect, Stream, absurd, flow } from "effect";

// allow: SIZE_OK — This command dispatcher keeps confirmation, recovery, and result publication in one ordered action state machine; family policy, readiness, seeding, and compatibility are separate modules.

import { planCredentialClassification } from "@lando/redaction/plan-values";
import { databaseClientEnvironment, systemDatabaseRefusal } from "@lando/sdk/database-creds";
import {
  SqlConfirmRequiredError,
  SqlCredentialTargetError,
  SqlRecoveryOperationError,
  SqlServiceNotFoundError,
} from "@lando/sdk/errors";
import type { DataTransferResult, SnapshotFilter, SnapshotId, SnapshotInfo } from "@lando/sdk/schema";
import { snapshotHandle, snapshotInPruneBucket } from "@lando/sdk/schema";
import type { SqlExec } from "./actions.ts";
import { requireVolume, runExport, runImport, runReset } from "./actions.ts";
import { requireAppliedSqliteTargets } from "./applied-sqlite.ts";
import { checkedSqlExecution } from "./checked-execution.ts";
import { parseCount, resolveDumpStdio, secretTokens, validateExportCompression } from "./command-input.ts";
import { bindDbCommandPaths } from "./command-paths.ts";
import type { DbCommandInput, SqlCommandDeps } from "./command-types.ts";
import { currentAppliedDatabaseConnection, resolveSqlCreds } from "./creds.ts";
import { ensureDumpFile, prepareImportDump } from "./dump-file.ts";
import {
  SqlEnvironmentSession,
  protectSqlEnvironment,
  registerSqlLiteralCredentials,
} from "./environment.ts";
import { ensureExportDestination } from "./export-destination.ts";
import { countCommand, dumpCompleteness, sandboxLineCheck } from "./families.ts";
import { confirmOrFail, publishTree } from "./progress.ts";
import { waitForSqlDatabase } from "./readiness.ts";
import { runPhysicalOperation, withPhysicalVolumeLock } from "./recovery.ts";
import { planSeriesRestore } from "./restore-data-series.ts";
import { resumeSqlRuntime } from "./runtime-observation.ts";
import type { DbCommandResult, DbCommandStep } from "./schemas.ts";
import { executeSeed } from "./seed.ts";
import { precheckSeedEligibility } from "./seed-eligibility.ts";
import { resolveSeedSource } from "./seed-source.ts";
import { requireRestoreCompatibleSnapshot } from "./snapshot-compatibility.ts";
import { DEFAULT_SNAPSHOT_KEEP_LATEST, removeConfirmedSnapshots } from "./snapshot-retention.ts";
import { resolveSnapshotSource } from "./snapshot-source.ts";
import { executeSqliteCommand } from "./sqlite-execute.ts";
import { resolveSqlTarget } from "./target.ts";
import { sqlPlanIdentity } from "./views.ts";

export { dbCommandRedactionTokens, dbInputFromCommand } from "./command-input.ts";
export type { DbCommandInput, SqlCommandDeps } from "./command-types.ts";

const withSqlRedaction = flow(Effect.provide(RedactionService.layer), Effect.scoped);

export const executeDbCommand = Effect.fn("Sql.executeDbCommand")(function* (
  rawDeps: SqlCommandDeps,
  rawInput: DbCommandInput,
) {
  yield* validateExportCompression(rawInput);
  yield* requireAppliedSqliteTargets(rawDeps, rawInput.service);
  const grantedStdio = yield* resolveDumpStdio(rawInput);
  const resolved = resolveSqlTarget(rawDeps.plan, rawInput.service);
  if (resolved._tag === "Failure") return yield* Effect.fail(resolved.failure);
  const target = resolved.success;
  if (target.kind === "file") {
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
  const connection = yield* currentAppliedDatabaseConnection(service, {
    app: rawDeps.plan.id,
    providerId: rawDeps.providerId,
  });
  const creds = resolveSqlCreds(connection);
  // A reset drops the configured database, and an import or logical seed loads into it.
  if (
    rawInput.action === "reset" ||
    rawInput.action === "import" ||
    (rawInput.action === "seed" && (rawInput.file ?? rawInput.fromApp ?? rawInput.fromPath) !== undefined)
  ) {
    const refusal = systemDatabaseRefusal({
      service: target.name,
      family: target.family,
      database: creds.database,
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
  const rawSession = yield* rawDeps.environmentResolver.openSession();
  const redaction = yield* RedactionService;
  const env = databaseClientEnvironment(target.family, creds);
  const selectedCredentials =
    target.family === "mssql"
      ? [creds.rootPassword ?? creds.password]
      : [
          creds.password,
          ...((target.family === "mysql" || target.family === "mariadb") &&
          input.action === "reset" &&
          creds.rootPassword !== undefined
            ? [creds.rootPassword]
            : []),
        ];
  const protectedEnvironment = yield* protectSqlEnvironment(rawSession, rawDeps.plan, selectedCredentials);
  const session = protectedEnvironment.session;
  const exec: SqlExec = (service, command, env) =>
    Stream.unwrap(
      Effect.gen(function* () {
        yield* protectedEnvironment.register;
        const concrete = env === undefined ? undefined : yield* session.resolveEnvironment(env);
        return rawDeps.exec(service, command, concrete);
      }),
    );
  const deps = { ...rawDeps, exec };
  return yield* Effect.gen(function* () {
    const waitForDatabase = waitForSqlDatabase(deps.exec, {
      service: target.name,
      command: countCommand(target.family, creds),
      env,
    });
    // Every physical operation that resumes the database waits until it answers queries again.
    const recoveryDeps = {
      ...deps,
      resume: (serviceName: string, identity: Parameters<typeof deps.resume>[1]) =>
        resumeSqlRuntime({ deps, service: serviceName, identity, readiness: waitForDatabase }).pipe(
          Effect.provideService(SqlEnvironmentSession, session),
        ),
    };
    const seedSource =
      input.action === "seed" && (input.fromApp !== undefined || input.sourceRoot !== undefined)
        ? yield* resolveSeedSource(rawDeps, input, target)
        : undefined;
    const dump = input.dump;
    const action = input.action;
    if (action === "snapshots" || action === "prune")
      yield* registerSqlLiteralCredentials(planCredentialClassification(deps.plan), selectedCredentials);
    let restoreSource: SnapshotInfo | undefined;
    const steps: DbCommandStep[] = [
      {
        id: action,
        label: `${action} ${target.name}`,
        target: target.name,
        destructive: action === "import" || action === "reset" || action === "restore",
      },
    ];

    // Stdin carries the dump, so a stdin import cannot prompt. Refuse before reading stdin.
    if (action === "import" && dump?.stdio?._tag === "stdin" && !input.yes) {
      return yield* Effect.fail(
        new SqlConfirmRequiredError({
          message: `Import from stdin into ${target.name} requires --yes.`,
          service: target.name,
          steps,
          remediation: "Pass --yes. Stdin carries the dump, so Lando cannot prompt for confirmation.",
        }),
      );
    }
    if (action === "export" && input.dump.stdio === undefined)
      yield* ensureExportDestination(input.dump.path);

    const store = action === "export" ? undefined : yield* requireVolume(deps.plan, service, target.name);
    const readsDump = dump !== undefined && action !== "export";
    // Missing or unreadable files fail before the count probe and confirmation prompt.
    if (readsDump && dump.stdio === undefined) yield* ensureDumpFile(dump.path, deps.plan.root);
    const countTables = Effect.suspend(() => {
      const command = countCommand(target.family, creds);
      return checkedSqlExecution(deps.exec(target.name, command, env), {
        service: target.name,
        command,
        env,
        secrets: protectedEnvironment.secrets,
      }).pipe(Effect.map((counted) => parseCount(counted.stdout)));
    });
    if (action === "seed" && readsDump)
      yield* precheckSeedEligibility(deps, {
        plan: deps.plan,
        service,
        serviceName: target.name,
        count: countTables,
        failedSeedResetTarget: (store) =>
          deps.failedSeedResetTarget?.(target.name, store) ?? Effect.succeed(undefined),
      });

    if (action === "import") {
      const count = yield* countTables;
      yield* confirmOrFail(
        input,
        deps.confirm,
        target.name,
        steps,
        count === undefined || count > 0
          ? `Import will replace data in ${target.name}.`
          : `Import will initialize ${target.name}.`,
      );
    }
    if (action === "reset") {
      yield* confirmOrFail(
        input,
        deps.confirm,
        target.name,
        steps,
        `Reset will destroy data in ${target.name}.`,
      );
    }
    if (action === "restore") {
      yield* confirmOrFail(
        input,
        deps.confirm,
        target.name,
        steps,
        `Restore will replace data in ${target.name}.`,
      );
    }
    if (action === "restore" || (action === "seed" && input.snapshotId !== undefined)) {
      const scope = yield* resolveSnapshotSource({
        plan: deps.plan,
        findAppliedSource: deps.findAppliedSource,
        ...(store === undefined ? {} : { store: store.store }),
        ownerKey: owner.ownerKey,
        ...(deps.plan.identity?.repoGroupKey === undefined
          ? {}
          : { repoGroupKey: deps.plan.identity.repoGroupKey }),
        ...(input.fromApp === undefined ? {} : { fromApp: input.fromApp }),
        ...(input.sourceRoot === undefined ? {} : { sourceRoot: input.sourceRoot }),
        service: target.name,
      });
      restoreSource = yield* deps.resolveSnapshot(input.snapshotId ?? "", scope);
    }

    let pruneFilter: SnapshotFilter | undefined;
    let pruneCandidates: ReadonlyArray<SnapshotInfo> | undefined;
    if (action === "prune") {
      pruneFilter = yield* resolveSnapshotSource({
        plan: deps.plan,
        findAppliedSource: deps.findAppliedSource,
        ...(store === undefined ? {} : { store: store.store }),
        ownerKey: owner.ownerKey,
        ...(deps.plan.identity?.repoGroupKey === undefined
          ? {}
          : { repoGroupKey: deps.plan.identity.repoGroupKey }),
        service: target.name,
        ...(input.fromApp === undefined ? {} : { fromApp: input.fromApp }),
        ...(input.sourceRoot === undefined ? {} : { sourceRoot: input.sourceRoot }),
      });
      const keepLatest = input.keepLatest ?? DEFAULT_SNAPSHOT_KEEP_LATEST;
      const snapshots = yield* deps.listSnapshots(pruneFilter);
      const recovery = input.recovery === true;
      // Explicit recovery pruning includes upgrade restore points.
      pruneCandidates = [...snapshots]
        .filter((snapshot) => snapshotInPruneBucket(snapshot, recovery, recovery))
        .sort(
          (left, right) => DateTime.toEpochMillis(right.createdAt) - DateTime.toEpochMillis(left.createdAt),
        )
        .slice(keepLatest);
      if (input.preview !== true) {
        yield* confirmOrFail(
          input,
          deps.confirm,
          target.name,
          steps,
          `Retention will delete ${pruneCandidates.length} ${recovery ? "recovery" : "manual"} snapshot(s) for ${target.name}, keeping ${keepLatest}.`,
        );
      }
    }

    const progress = yield* publishTree(deps.publish, `db:${action}`, steps);

    // A client that can't read the sandbox line stops at line 1 with `Unknown command '\-'`.
    const sandboxCheck = sandboxLineCheck(target.family);
    const stripSandboxLine =
      sandboxCheck._tag === "known"
        ? Effect.succeed(sandboxCheck.strip)
        : checkedSqlExecution(deps.exec(target.name, sandboxCheck.command), {
            service: target.name,
            command: sandboxCheck.command,
            stdout: "discard",
          }).pipe(
            Effect.as(false),
            // Only a client that rejects `--sandbox` loses the line. A probe that can't run leaves the
            // dump as written, so a passing glitch never turns sandbox mode off.
            Effect.catch((error) =>
              Effect.succeed(error._tag === "SqlCommandFailedError" && error.reason === "exit"),
            ),
          );
    // The whole dump is read (stdin, decompression, completeness, digest) after confirmation and
    // before the recovery snapshot, so a bad dump fails without touching the database.
    const prepared = readsDump
      ? yield* prepareImportDump({
          file: dump.path,
          appRoot: deps.plan.root,
          stagingDir: deps.stagingDir,
          privateFileAccess: deps.privateFileAccess,
          completeness: dumpCompleteness(target.family),
          stripSandboxLine: yield* stripSandboxLine,
          ...(dump.stdio?._tag === "stdin" ? { stdin: dump.stdio.stream } : {}),
        })
      : undefined;
    const io = {
      plan: deps.plan,
      service: target.name,
      family: target.family,
      creds,
      env,
      secrets: protectedEnvironment.secrets,
    };
    let snapshotId: string | undefined;
    let nextStep: string | undefined;
    let restoreOutcome:
      | Pick<DbCommandResult, "restoredSeries" | "databaseLeftStopped" | "startCommands" | "undoPrerequisite">
      | undefined;
    let listedSnapshots: ReadonlyArray<SnapshotInfo> | undefined;
    let prunedSnapshotIds: ReadonlyArray<SnapshotId> | undefined;
    let retentionApplied: boolean | undefined;
    let transfer: DataTransferResult | undefined;
    let seedStatus: "seeded" | undefined;
    let completionReceipt:
      | { readonly recoverySnapshotId: string; readonly operation: SqlRecoveryOperationError["operation"] }
      | undefined;
    const runPhysical = <A, E>(
      operation: Pick<
        Parameters<typeof runPhysicalOperation<A, E>>[0],
        "reason" | "body" | "resumeAfterSnapshot" | "preflight" | "retainSnapshotIds" | "offlineDataVersion"
      >,
    ) =>
      runPhysicalOperation({
        ...operation,
        deps: recoveryDeps,
        plan: deps.plan,
        service,
        serviceName: target.name,
        family: target.family,
        creds,
        env,
        ...(input.label === undefined ? {} : { label: input.label }),
        ...(input.compression === undefined
          ? {}
          : {
              format:
                input.compression === "gzip" ? "tar.gz" : input.compression === "zstd" ? "tar.zst" : "tar",
            }),
        publish: deps.publish,
      }).pipe(
        Effect.map(({ result, recoverySnapshotId }) => {
          const { reason } = operation;
          completionReceipt = { recoverySnapshotId, operation: reason === "manual" ? "snapshot" : reason };
          return result;
        }),
      );
    switch (action) {
      case "export":
        transfer = yield* runExport(deps, deps.exec, {
          ...io,
          destination:
            input.dump.stdio?._tag === "stdout" ? input.dump.stdio : { _tag: "file", path: input.dump.path },
          compression: input.dump.compression,
          ...(input.compressionLevel === undefined ? {} : { compressionLevel: input.compressionLevel }),
        });
        break;
      case "import":
        if (prepared === undefined) return yield* Effect.die("Import dump was not prepared.");
        transfer = yield* runPhysical({
          reason: "import",
          body: () =>
            runImport(deps, deps.exec, { ...io, file: prepared.path, expectedDigest: prepared.digest }).pipe(
              Effect.provideService(SqlEnvironmentSession, session),
            ),
          resumeAfterSnapshot: true,
        });
        break;
      case "reset":
        yield* runPhysical({
          reason: "reset",
          body: () =>
            runReset(deps.exec, target.name, target.family, creds, env, protectedEnvironment.secrets).pipe(
              Effect.provideService(SqlEnvironmentSession, session),
            ),
          resumeAfterSnapshot: true,
        });
        break;
      case "snapshot": {
        const handle = yield* runPhysical({
          reason: "manual",
          body: (_context, recoveryId) => Effect.succeed({ id: recoveryId }),
          resumeAfterSnapshot: true,
        });
        snapshotId = handle.id;
        break;
      }
      case "snapshots": {
        const filter = yield* resolveSnapshotSource({
          plan: deps.plan,
          findAppliedSource: deps.findAppliedSource,
          ...(store === undefined ? {} : { store: store.store }),
          ownerKey: owner.ownerKey,
          ...(deps.plan.identity?.repoGroupKey === undefined
            ? {}
            : { repoGroupKey: deps.plan.identity.repoGroupKey }),
          service: target.name,
          ...(input.fromApp === undefined ? {} : { fromApp: input.fromApp }),
          ...(input.sourceRoot === undefined ? {} : { sourceRoot: input.sourceRoot }),
        });
        listedSnapshots = yield* deps.listSnapshots(filter);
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
        prunedSnapshotIds = yield* removeConfirmedSnapshots(deps, pruneFilter, {
          snapshots: pruneCandidates,
          recovery,
          includeUpgrade: recovery,
        });
        retentionApplied = true;
        break;
      }
      case "restore": {
        if (restoreSource === undefined)
          return yield* Effect.die(new Error("Restore source was not resolved"));
        snapshotId = restoreSource.id;
        const handle = snapshotHandle(restoreSource);
        const seriesRestore = yield* planSeriesRestore({
          source: restoreSource,
          service,
          desiredDataVersion: deps.desiredDataVersion,
          anySeries: input.anySeries === true,
        });
        const databaseLeftStopped = yield* runPhysical({
          reason: "restore",
          body: Effect.fnUntraced(function* (context) {
            yield* context.verifyVolume;
            yield* context.verifyStopped;
            yield* deps.restore(handle, context.volume);
            const resume = context.running && (seriesRestore?.resume ?? true);
            if (resume) yield* context.resume;
            return !resume;
          }),
          resumeAfterSnapshot: false,
          preflight: (context) =>
            requireRestoreCompatibleSnapshot(restoreSource, context, seriesRestore?.desiredSeries),
          // The snapshot just restored from may itself be an automatic recovery snapshot.
          retainSnapshotIds: [restoreSource.id],
          ...(seriesRestore === undefined ? {} : { offlineDataVersion: seriesRestore.currentDataVersion }),
        });
        if (seriesRestore !== undefined) {
          const { restoredSeries, startCommands } = seriesRestore;
          restoreOutcome = {
            databaseLeftStopped,
            ...(restoredSeries === undefined
              ? {}
              : { restoredSeries, ...(databaseLeftStopped ? { startCommands } : {}) }),
            undoPrerequisite: { verified: false, step: "verify-data-series" },
          };
          if (databaseLeftStopped)
            nextStep =
              restoredSeries === undefined
                ? "Verify the restored data series and pin it in the Landofile before running `lando start`."
                : `Run ${startCommands.map((command) => `\`${command}\``).join(", then ")} to start the database on the restored series.`;
        } else {
          restoreOutcome = { databaseLeftStopped };
        }
        break;
      }
      case "seed": {
        const source =
          seedSource !== undefined
            ? { kind: "app" as const, app: seedSource }
            : restoreSource !== undefined
              ? { kind: "snapshot" as const, snapshot: restoreSource }
              : prepared === undefined
                ? undefined
                : { kind: "dump" as const, file: prepared.path, expectedDigest: prepared.digest };
        if (source === undefined) return yield* Effect.die("Seed source was not prepared.");
        transfer = yield* withPhysicalVolumeLock({
          deps: recoveryDeps,
          plan: deps.plan,
          service,
          serviceName: target.name,
          family: target.family,
          creds,
          env,
          body: (context) =>
            executeSeed(recoveryDeps, context, {
              ...io,
              store: context.volume,
              failedSeedResetTarget: deps.failedSeedResetTarget?.(target.name, context.volume.store),
              source,
            }).pipe(
              Effect.provideService(SqlEnvironmentSession, session),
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
    return {
      service: target.name,
      family: target.family,
      steps,
      redactionTokens: [
        ...(action === "snapshots" || action === "prune"
          ? secretTokens(creds, deps.plan)
          : protectedEnvironment.tokens()),
        ...(seedSource?.redactionTokens ?? []),
      ],
      ...(dump === undefined ? {} : { file: dump.path }),
      ...(snapshotId === undefined ? {} : { snapshotId }),
      ...(nextStep === undefined ? {} : { nextStep }),
      ...restoreOutcome,
      ...(completionReceipt === undefined || completionReceipt.operation === "snapshot"
        ? {}
        : { recoverySnapshotId: completionReceipt.recoverySnapshotId }),
      ...(listedSnapshots === undefined ? {} : { snapshots: listedSnapshots }),
      ...(pruneCandidates === undefined
        ? {}
        : { pruneCandidates: pruneCandidates.map((snapshot) => snapshot.id) }),
      ...(prunedSnapshotIds === undefined ? {} : { prunedSnapshotIds }),
      ...(retentionApplied === undefined ? {} : { retentionApplied }),
      ...(seedStatus === undefined ? {} : { seedStatus }),
      ...(transfer?.accelerated === undefined ? {} : { accelerated: transfer.accelerated }),
      ...(transfer?.sizeBytes === undefined ? {} : { sizeBytes: transfer.sizeBytes }),
    };
  }).pipe(Effect.provideService(SqlEnvironmentSession, session));
}, withSqlRedaction);
