import { SqlRecoveryUnavailableError } from "@lando/sdk/errors";
import { ServiceName, type SnapshotFilter, type SnapshotInfo } from "@lando/sdk/schema";
import { physicalVolumeLockKey } from "@lando/sdk/services";
import { Effect } from "effect";

import type { BoundDbCommandInput } from "./command-paths.ts";
import type { SqlCommandDeps } from "./command-types.ts";
import { ensureDumpFile, prepareDumpFile } from "./dump-file.ts";
import { ensureExportDestination } from "./export-destination.ts";
import { publishTree } from "./progress.ts";
import { pruneQuestion } from "./prune-question.ts";
import { DEFAULT_SNAPSHOT_KEEP_LATEST } from "./snapshot-retention.ts";
import { resolveSnapshotSource } from "./snapshot-source.ts";
import { sqlitePruneSelection } from "./sqlite-retention.ts";
import { sqliteSnapshotVolume } from "./sqlite-snapshot.ts";
import type { SqlFileTarget } from "./target.ts";
import { sqlPlanIdentity } from "./views.ts";

export const prepareSqliteCommand = Effect.fn("Sql.prepareSqliteCommand")(function* (
  deps: SqlCommandDeps,
  input: Exclude<BoundDbCommandInput, { readonly action: "seed" }>,
  target: SqlFileTarget,
) {
  const service = deps.plan.services[target.name];
  if (service === undefined) {
    return yield* Effect.fail(
      new SqlRecoveryUnavailableError({
        message: `No SQL service named ${target.name}.`,
        service: target.name,
        reason: "The applied plan does not include this SQLite service.",
        remediation: "Run `lando start` to apply the plan, then retry.",
      }),
    );
  }
  const sqlite = deps.sqlite;
  if (sqlite === undefined) {
    return yield* Effect.fail(
      new SqlRecoveryUnavailableError({
        message: `SQLite helper runtime is unavailable for ${target.name}.`,
        service: target.name,
        reason: "The command runtime did not provide a pinned sqlite3 helper.",
        remediation: "Retry from `lando db:*` after the SQL plugin is fully composed.",
      }),
    );
  }
  const owner = sqlPlanIdentity(deps.plan);
  const store = sqliteSnapshotVolume(deps.plan, target.path);
  if (input.action === "import" && input.dump.stdio === undefined)
    yield* ensureDumpFile(input.dump.path, deps.plan.root);
  const exportDestination =
    input.action === "export" && input.dump.stdio === undefined ? input.dump.path : undefined;
  const exportOverwrites =
    exportDestination === undefined ? false : yield* ensureExportDestination(exportDestination);
  const steps = [
    {
      id: input.action,
      label: `${input.action} ${target.name}`,
      target: target.name,
      destructive:
        input.action === "import" ||
        input.action === "reset" ||
        input.action === "restore" ||
        input.action === "prune" ||
        input.action === "export",
    },
  ];
  const stepLabels = steps.map((step) => step.label);
  if (exportOverwrites && exportDestination !== undefined)
    yield* deps.confirm({
      message: `Overwrite the existing file ${exportDestination} with this export?`,
      steps: stepLabels,
    });
  if (input.action === "import") {
    yield* deps.confirm({
      message: `Import into the SQLite database ${target.path} on ${target.name}? This replaces its data.`,
      steps: stepLabels,
    });
  }
  if (input.action === "reset") {
    yield* deps.confirm({
      message: `Reset the SQLite database ${target.path} on ${target.name}? This deletes all of its data. Recovery covers only this SQLite database; service, configuration, and other databases are preserved. No migrations or seeds will run.`,
      steps: stepLabels,
    });
  }
  if (input.action === "restore") {
    yield* deps.confirm({
      message: `Restore the SQLite database ${target.path} on ${target.name} from a snapshot? This replaces its data.`,
      steps: stepLabels,
    });
  }

  let restoreSource: SnapshotInfo | undefined;
  if (input.action === "restore") {
    const scope = yield* resolveSnapshotSource({
      plan: deps.plan,
      findAppliedSource: deps.findAppliedSource,
      store: store.store,
      ownerKey: owner.ownerKey,
      service: target.name,
    });
    restoreSource = yield* deps.resolveSnapshot(input.snapshotId ?? "", scope);
  }

  let pruneFilter: SnapshotFilter | undefined;
  let pruneCandidates: ReadonlyArray<SnapshotInfo> | undefined;
  if (input.action === "prune") {
    const sourceFilter = yield* resolveSnapshotSource({
      plan: deps.plan,
      findAppliedSource: deps.findAppliedSource,
      store: store.store,
      ownerKey: owner.ownerKey,
      ...(deps.plan.identity?.repoGroupKey === undefined
        ? {}
        : { repoGroupKey: deps.plan.identity.repoGroupKey }),
      service: target.name,
      ...(input.fromApp === undefined ? {} : { fromApp: input.fromApp }),
      ...(input.sourceRoot === undefined ? {} : { sourceRoot: input.sourceRoot }),
    });
    const filter = { ...sourceFilter, service: ServiceName.make(target.name) };
    const keepLatest = input.keepLatest ?? DEFAULT_SNAPSHOT_KEEP_LATEST;
    const snapshots = yield* deps.listSnapshots(filter);
    pruneFilter = filter;
    const recovery = input.recovery === true;
    pruneCandidates = sqlitePruneSelection(snapshots, keepLatest, recovery).candidates;
    if (input.preview !== true && pruneCandidates.length > 0) {
      yield* deps.confirm({
        message: pruneQuestion({
          count: pruneCandidates.length,
          kind: `${recovery ? "recovery" : "manual"} SQLite`,
          scope: `${target.name} from ${input.sourceRoot ?? input.fromApp ?? owner.appRoot}`,
          keepLatest,
          keptPer: "service and path",
        }),
        steps: stepLabels,
      });
    }
  }

  const progress = yield* publishTree(deps.publish, `db:${input.action}`, steps);
  const dump =
    input.action === "import"
      ? yield* prepareDumpFile({
          file: input.dump.path,
          stagingDir: deps.stagingDir,
          privateFileAccess: deps.privateFileAccess,
          ...(input.dump.stdio?._tag === "stdin" ? { stdin: input.dump.stdio.stream } : {}),
        })
      : undefined;
  const lockKey = physicalVolumeLockKey(`sql-sqlite:${owner.ownerKey}:${store.store}`);
  return {
    service,
    sqlite,
    owner,
    store,
    steps,
    restoreSource,
    pruneFilter,
    pruneCandidates,
    progress,
    dump,
    lockKey,
  };
});
