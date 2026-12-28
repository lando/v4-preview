import { afterEach, describe, expect, test } from "bun:test";
import type { DataVersionRead } from "@lando/container-runtime/data-version-records";
import type { InterruptedPublicationResult } from "@lando/container-runtime/interrupted-publication";
import type { QuietVolumeRefusal } from "@lando/container-runtime/quiet-volume";
import { failureOutcomeFromCause, storageWorkRecovery } from "@lando/sdk/command-result";
import { SecretNotFoundError, StateStoreError } from "@lando/sdk/errors";
import { AppId, PortablePath, type ServiceDataVersion, ServiceName } from "@lando/sdk/schema";
import { Cause, Deferred, Effect, Exit, Fiber, Stream } from "effect";
import { TestClock } from "effect/testing";
import { renderRecoveryHint } from "../src/commands/recovery-hint.ts";
import { type SqlCommandDeps, executeDbCommand } from "../src/run.ts";
import type { DbCommandResult } from "../src/schemas.ts";
import { FakeRestoreError, type SqlTestOptions, cleanupSqlTestDeps, sqlResult } from "./support/fakes.ts";
import { makeRetentionTestDeps } from "./support/retention-store.ts";

afterEach(cleanupSqlTestDeps);

const testSeries = (image: string): ServiceDataVersion => ({
  label: "MySQL",
  target: PortablePath.make("/var/lib/mysql"),
  series: { image, depth: 2, records: [], upgrade: "in-place" },
  refusals: [],
});

const fixture = async (input: {
  readonly applied: string;
  readonly desired: string;
  readonly running?: boolean;
  readonly verified?: boolean;
}) => {
  const f = await makeRetentionTestDeps({
    password: "lando",
    initiallyRunning: input.running ?? true,
    observedVersion: `${input.applied}.30`,
  });
  const service = f.deps.plan.services.database;
  if (service === undefined) throw new Error("fixture requires a database service");
  const point = await Effect.runPromise(
    f.snapshot("upgrade", {
      dataVersion: {
        label: "MySQL",
        series: "8.0",
        source: input.verified === false ? "applied-plan" : "record",
      },
    }),
  );
  const deps = {
    ...f.deps,
    plan: { ...f.deps.plan, services: { database: { ...service, dataVersion: testSeries(input.applied) } } },
    desiredDataVersion: () => Effect.succeed(testSeries(input.desired)),
  };
  return { ...f, deps, point, options: { action: "restore", snapshotId: point.id } as const };
};

test.each([
  ["8.4", "8.0", true, ["lock", "suspend", "restore"], /lando start/u],
  ["8.4", "8.0", false, ["lock", "restore"], /lando start/u],
  ["8.0", "8.0", true, ["lock", "suspend", "restore", "resume"], undefined],
] as const)(
  "restores 8.0 with applied=%s and desired=%s and initially running=%s",
  async (applied, desired, running, lifecycle, nextStep) => {
    const f = await fixture({ applied, desired, running });
    const result: DbCommandResult = await Effect.runPromise(executeDbCommand(f.deps, f.options));
    expect(result.snapshotId).toBe(f.point.id);
    expect(f.harness.lifecycle()).toEqual(lifecycle);
    expect(result.restoredSeries).toBe("8.0");
    expect(result.databaseLeftStopped).toBe(!lifecycle.some((action) => action === "resume"));
    if (nextStep === undefined) expect(result.nextStep).toBeUndefined();
    else expect(result.nextStep).toMatch(nextStep);
    if (applied !== desired) expect(result.nextStep).not.toContain("services.database.type");
    const backup = await Effect.runPromise(
      f.mover.listSnapshots({ id: result.recoverySnapshotId ?? "missing" }),
    );
    // Only a running server can say which patch wrote the data. The undo point keeps that.
    expect(backup[0]?.metadata).toMatchObject({
      recoveryReason: "restore",
      ...(running
        ? { version: `${applied}.30` }
        : { dataVersion: { series: applied, source: "applied-plan" } }),
    });
    expect(result.undoPrerequisite).toEqual(
      !running
        ? { verified: false, step: "verify-data-series" }
        : applied === desired
          ? undefined
          : {
              verified: true,
              step: "select-data-series",
              series: applied,
              command: `lando app:config:set services.database.type mysql:${applied}`,
            },
    );
  },
);

test("the undo point of a restored upgrade point refuses a server older than the one that wrote it", async () => {
  const f = await fixture({ applied: "8.0", desired: "8.0" });
  const { recoverySnapshotId }: DbCommandResult = await Effect.runPromise(
    executeDbCommand(f.deps, f.options),
  );
  const older = {
    ...f.deps,
    desiredImageRef: () => Effect.succeed("mysql:8.0.29"),
    exec: (...args: Parameters<typeof f.deps.exec>) =>
      args[1].join(" ").includes("SELECT VERSION()")
        ? sqlResult({ exitCode: 0, stdout: "8.0.29", stderr: "" })
        : f.deps.exec(...args),
  };
  const error = await Effect.runPromise(
    executeDbCommand(older, { ...f.options, snapshotId: recoverySnapshotId ?? "missing" }).pipe(Effect.flip),
  );
  expect(error).toMatchObject({
    _tag: "SqlRecoveryUnavailableError",
    message: `Snapshot ${recoverySnapshotId} holds MySQL 8.0.30 data, but database runs MySQL 8.0.29.`,
  });
});

test("a running server that never answers doesn't block restoring an upgrade point", async () => {
  const f = await fixture({ applied: "8.0", desired: "8.0" });
  const asked = Deferred.makeUnsafe<void>();
  const deps = {
    ...f.deps,
    exec: (...args: Parameters<typeof f.deps.exec>) =>
      args[1].join(" ").includes("SELECT VERSION()")
        ? Stream.fromEffect(Deferred.succeed(asked, undefined).pipe(Effect.andThen(Effect.never)))
        : f.deps.exec(...args),
  };
  const result: DbCommandResult = await Effect.runPromise(
    Effect.gen(function* () {
      const fiber = yield* executeDbCommand(deps, f.options).pipe(Effect.forkChild);
      yield* Deferred.await(asked);
      yield* TestClock.adjust("1 minute");
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestClock.layer())),
  );
  expect(result.snapshotId).toBe(f.point.id);
  expect(result.undoPrerequisite).toEqual({ verified: false, step: "verify-data-series" });
});

test.each([
  ["5.7", true],
  ["8.4", true],
  ["8.0", false],
] as const)(
  "refuses a snapshot not proven to match desired series %s (verified=%s) before stopping or replacing data",
  async (desired, verified) => {
    const f = await fixture({ applied: "8.4", desired, verified });
    const error = await Effect.runPromise(executeDbCommand(f.deps, f.options).pipe(Effect.flip));
    expect(error).toMatchObject({ _tag: "SqlRecoveryUnavailableError" });
    expect(f.harness.lifecycle()).toEqual(["lock"]);
    expect(f.captured).toEqual([]);
  },
);

test("an explicitly accepted unverified snapshot leaves the database stopped", async () => {
  const f = await fixture({ applied: "8.0", desired: "8.0", verified: false });
  const result: DbCommandResult = await Effect.runPromise(
    executeDbCommand(f.deps, { ...f.options, anySeries: true }),
  );
  expect(result.snapshotId).toBe(f.point.id);
  expect(result.restoredSeries).toBeUndefined();
  expect(result.databaseLeftStopped).toBe(true);
  expect(result.startCommands).toBeUndefined();
  expect(f.harness.lifecycle()).toEqual(["lock", "suspend", "restore"]);
});

test.each([
  [
    "is from a newer Lando",
    new StateStoreError({
      reason: "newer-version",
      operation: "get",
      path: "/data/database-migration/volume.json",
      remediation: "Upgrade Lando.",
    }),
    "Upgrade Lando.",
  ],
  ["cannot be written", new Error("disk full"), "Check permissions and free space in Lando's data directory"],
])("keeps the data when the record of other data %s", async (_name, cause, advice) => {
  const f = await fixture({ applied: "8.4", desired: "8.0" });
  const deps = { ...f.deps, recordRestoredData: () => Effect.fail(cause) };
  const error = await Effect.runPromise(executeDbCommand(deps, f.options).pipe(Effect.flip));
  expect(error).toMatchObject({ remediation: expect.stringContaining(advice) });
  expect(f.harness.restores()).toEqual([]);
});

test("refuses to replace files if the database starts again during the undo snapshot", async () => {
  const f = await fixture({ applied: "8.4", desired: "8.0" });
  const deps = {
    ...f.deps,
    snapshot: (...args: Parameters<typeof f.deps.snapshot>) =>
      f.deps.snapshot(...args).pipe(
        Effect.tap(() =>
          f.deps.resume("database", {
            containerId: "container:database",
            imageIdentity: "sha256:mysql-runtime",
          }),
        ),
      ),
  };
  const error = await Effect.runPromise(executeDbCommand(deps, f.options).pipe(Effect.flip));
  expect(error).toMatchObject({ _tag: "SqlRecoveryOperationError", recoverySnapshotId: f.captured[0] });
  expect(f.harness.restores()).toEqual([]);
});

test("container-bound series restore records verified undo metadata and select-data-series prerequisite when undo series differs from desired", async () => {
  const f = await fixture({ applied: "8.4", desired: "8.0" });
  const deps = {
    ...f.deps,
    readOfflineSeries: () => Effect.succeed<DataVersionRead>({ kind: "verified", version: "8.4" }),
  };
  const result: DbCommandResult = await Effect.runPromise(executeDbCommand(deps, f.options));
  expect(result.undoPrerequisite).toEqual({
    verified: true,
    step: "select-data-series",
    series: "8.4",
    command: "lando app:config:set services.database.type mysql:8.4",
  });
  const backup = await Effect.runPromise(
    f.mover.listSnapshots({ id: result.recoverySnapshotId ?? "missing" }),
  );
  expect(backup[0]?.metadata).toMatchObject({
    recoveryReason: "restore",
    dataVersion: { label: "MySQL", series: "8.4", source: "record" },
  });
  const hint = renderRecoveryHint(result);
  const nextIndex = hint.indexOf("\nNext:\n");
  expect(nextIndex).toBeGreaterThanOrEqual(0);
  expect(hint.slice(nextIndex)).toContain("lando start");
  expect(hint.slice(nextIndex)).not.toContain("lando db:restore");
  expect(hint.slice(0, nextIndex)).toContain(
    `To undo this restore instead, run \`lando db:restore ${result.recoverySnapshotId} --service database --yes --any-series\`.`,
  );
  expect(hint.slice(0, nextIndex)).not.toContain("Run `lando start`");
});

test("container-bound series restore omits undoPrerequisite when verified undo series matches desired", async () => {
  const f = await fixture({ applied: "8.0", desired: "8.0" });
  const deps = {
    ...f.deps,
    readOfflineSeries: () => Effect.succeed<DataVersionRead>({ kind: "verified", version: "8.0" }),
  };
  const result: DbCommandResult = await Effect.runPromise(executeDbCommand(deps, f.options));
  expect(result.undoPrerequisite).toBeUndefined();
  const backup = await Effect.runPromise(
    f.mover.listSnapshots({ id: result.recoverySnapshotId ?? "missing" }),
  );
  expect(backup[0]?.metadata).toMatchObject({
    recoveryReason: "restore",
    dataVersion: { label: "MySQL", series: "8.0", source: "record" },
  });
  const hint = renderRecoveryHint(result);
  expect(hint).toContain(`lando db:restore ${result.recoverySnapshotId} --service database --yes`);
  expect(hint).not.toContain("lando app:config:set");
});

test.each([
  { kind: "unavailable", reason: "helper failed" } as const,
  { kind: "floor", version: "8.4" } as const,
])(
  "container-bound series restore falls back to applied-plan undo metadata when a stopped server's disk read is $kind",
  async (readResult) => {
    const f = await fixture({ applied: "8.4", desired: "8.0", running: false });
    const deps = {
      ...f.deps,
      readOfflineSeries: () => Effect.succeed<DataVersionRead>(readResult),
    };
    const result: DbCommandResult = await Effect.runPromise(executeDbCommand(deps, f.options));
    expect(result.undoPrerequisite).toEqual({ verified: false, step: "verify-data-series" });
    const backup = await Effect.runPromise(
      f.mover.listSnapshots({ id: result.recoverySnapshotId ?? "missing" }),
    );
    expect(backup[0]?.metadata).toMatchObject({
      recoveryReason: "restore",
      dataVersion: { label: "MySQL", series: "8.4", source: "applied-plan" },
    });
    const hint = renderRecoveryHint(result);
    expect(hint).not.toContain(`lando db:restore ${result.recoverySnapshotId}`);
  },
);

test("failing credential resolution on a running container series restore fails before suspend, snapshot, or restore", async () => {
  const f = await fixture({ applied: "8.4", desired: "8.0", running: true });
  const secretError = new SecretNotFoundError({
    message: "Secret DATABASE_PASSWORD is missing.",
    secret: "DATABASE_PASSWORD",
    remediation: "Set DATABASE_PASSWORD and retry.",
  });
  const deps = {
    ...f.deps,
    environmentResolver: {
      openSession: () =>
        Effect.succeed({
          resolveSecretFiles: () => Effect.succeed([]),
          resolveBuildSecrets: () => Effect.succeed([]),
          resolveEnvironment: () => Effect.fail(secretError),
        }),
    },
  };
  const error = await Effect.runPromise(executeDbCommand(deps, f.options).pipe(Effect.flip));
  expect(error).toBe(secretError);
  expect(f.harness.lifecycle()).toEqual(["lock"]);
  expect(f.captured).toEqual([]);
  expect(f.harness.restores()).toEqual([]);
});

test("container-bound series restore succeeds and leaves database stopped when applied contract has no series.image", async () => {
  const f = await fixture({ applied: "8.4", desired: "8.0", running: true });
  const service = f.deps.plan.services.database;
  if (service === undefined) throw new Error("missing fixture service");
  const digestContract: ServiceDataVersion = {
    label: "MySQL",
    target: PortablePath.make("/var/lib/mysql"),
    series: { depth: 2, records: [], upgrade: "in-place" },
    refusals: [],
  };
  const deps = {
    ...f.deps,
    plan: {
      ...f.deps.plan,
      services: { database: { ...service, dataVersion: digestContract } },
    },
  };
  const result: DbCommandResult = await Effect.runPromise(executeDbCommand(deps, f.options));
  expect(result.snapshotId).toBe(f.point.id);
  expect(result.databaseLeftStopped).toBe(true);
  expect(result.restoredSeries).toBe("8.0");
  expect(f.harness.lifecycle()).toEqual(["lock", "suspend", "restore"]);
  const backup = await Effect.runPromise(
    f.mover.listSnapshots({ id: result.recoverySnapshotId ?? "missing" }),
  );
  expect(backup[0]?.metadata?.dataVersion).toBeUndefined();
});

test("container-bound restore refuses shared store or subpath mount before capture", async () => {
  const f = await fixture({ applied: "8.4", desired: "8.0", running: true });
  const service = f.deps.plan.services.database;
  if (service === undefined) throw new Error("missing fixture service");

  // Shared store with another service
  const sharedDeps = {
    ...f.deps,
    plan: {
      ...f.deps.plan,
      services: {
        ...f.deps.plan.services,
        worker: {
          name: "worker",
          type: "php:8.3",
          environment: {},
          mounts: [
            {
              type: "volume" as const,
              store: "sql-app_database_data",
              target: "/mnt/shared",
              readOnly: false,
            },
          ],
          extensions: {},
          storage: [{ store: "sql-app_database_data", target: "/mnt/shared" }],
        },
      },
    },
  };
  const sharedError = await Effect.runPromise(executeDbCommand(sharedDeps, f.options).pipe(Effect.flip));
  expect(sharedError).toMatchObject({ _tag: "SqlRecoveryUnavailableError" });
  const sharedFailure = sharedError as { message?: string; remediation?: string };
  expect(`${sharedFailure.message ?? ""} ${sharedFailure.remediation ?? ""}`).toContain("worker");
  expect(sharedFailure.remediation ?? "").toContain("lando db:export");
  expect(sharedFailure.remediation ?? "").toContain("lando db:import");
  expect(f.captured).toEqual([]);
  expect(f.harness.restores()).toEqual([]);

  // Subpath mount
  const subpathDeps = {
    ...f.deps,
    plan: {
      ...f.deps.plan,
      services: {
        database: {
          ...service,
          mounts: [
            {
              type: "volume" as const,
              store: "sql-app_database_data",
              target: "/var/lib/mysql",
              readOnly: false,
              subpath: "mysql-data",
            },
          ],
        },
      },
    },
  };
  const subpathError = await Effect.runPromise(executeDbCommand(subpathDeps, f.options).pipe(Effect.flip));
  expect(subpathError).toMatchObject({ _tag: "SqlRecoveryUnavailableError" });
  expect((subpathError as { reason?: string }).reason ?? "").toContain("mysql-data");
  expect((subpathError as { remediation?: string }).remediation ?? "").toContain("lando db:import");
  expect(f.captured).toEqual([]);
});

test("container-bound restore passes beforeCommit that blocks publication if the container restarts during restore", async () => {
  const f = await fixture({ applied: "8.4", desired: "8.0", running: true });
  let published = false;
  const deps = {
    ...f.deps,
    restore: (
      _handle: Parameters<typeof f.deps.restore>[0],
      _store: Parameters<typeof f.deps.restore>[1],
      opts?: Parameters<typeof f.deps.restore>[2],
    ) =>
      Effect.gen(function* () {
        yield* f.deps.resume("database", {
          containerId: "container:database",
          imageIdentity: "sha256:mysql-runtime",
        });
        const beforeCommit = (opts as { readonly beforeCommit?: Effect.Effect<void, unknown> } | undefined)
          ?.beforeCommit;
        if (beforeCommit !== undefined) yield* beforeCommit;
        published = true;
      }),
  };
  const error = await Effect.runPromise(executeDbCommand(deps, f.options).pipe(Effect.flip));
  expect(error).toMatchObject({ _tag: "SqlRecoveryOperationError", recoverySnapshotId: f.captured[0] });
  expect(published).toBe(false);
});

const contracts = {
  mysql: testSeries,
  postgres: (image: string): ServiceDataVersion => ({
    label: "PostgreSQL",
    target: PortablePath.make("/var/lib/postgresql/data"),
    series: { image, depth: 1, records: [], upgrade: "unsupported" },
    refusals: [],
  }),
};

/** A snapshot as `db:snapshot` records it: a server version and image, no data series. */
const running = { version: "8.0.46", running: "8.0.46", appliedImage: "mysql:8.0" } as const;

const manualFixture = async (input: {
  readonly family?: "mysql" | "postgres";
  readonly version: string;
  readonly running: string;
  readonly appliedImage: string;
  readonly desiredImage?: string;
  readonly snapshotImageIdentity?: string;
  readonly noSeriesImage?: boolean;
  readonly initiallyRunning?: boolean;
  readonly startFails?: boolean;
  readonly restoreFails?: boolean;
  readonly volumeHolders?: SqlTestOptions["volumeHolders"];
}) => {
  const family = input.family ?? "mysql";
  const series = family === "mysql" ? "8.0" : "16";
  const f = await makeRetentionTestDeps({
    password: "lando",
    type: `${family}:${series}`,
    observedVersion: input.running,
    countStdout: "0",
    initiallyRunning: input.initiallyRunning ?? true,
    ...(input.startFails === undefined ? {} : { startFails: input.startFails }),
    ...(input.restoreFails === undefined ? {} : { restoreFails: input.restoreFails }),
    ...(input.volumeHolders === undefined ? {} : { volumeHolders: input.volumeHolders }),
  });
  const service = f.deps.plan.services.database;
  if (service === undefined) throw new Error("fixture requires a database service");
  const { image, ...unknownSeries } = contracts[family](series).series ?? {
    depth: 2 as const,
    records: [],
    upgrade: "in-place" as const,
  };
  const contract =
    input.noSeriesImage === true
      ? { ...contracts[family](series), series: unknownSeries }
      : contracts[family](image ?? series);
  const store = "sql-app_database_data";
  const point = await Effect.runPromise(
    Effect.scoped(
      f.mover.snapshot(
        { app: AppId.make("sql-app"), store },
        {
          volumeSnapshot: "native",
          metadata: {
            service: ServiceName.make("database"),
            volumeInstanceId: `volume-instance:${store}`,
            family,
            version: input.version,
            imageIdentity: input.snapshotImageIdentity ?? "sha256:older-image",
            recoveryReason: "manual",
          },
        },
      ),
    ),
  );
  const deps = {
    ...f.deps,
    plan: {
      ...f.deps.plan,
      services: { database: { ...service, image: input.appliedImage, dataVersion: contract } },
    },
    desiredDataVersion: () => Effect.succeed(contract),
    desiredImageRef: () => Effect.succeed(input.desiredImage ?? input.appliedImage),
  };
  return { ...f, deps, point, options: { action: "restore", snapshotId: point.id } as const };
};

test.each([
  ["mysql", "8.0.45", "8.0.46", "mysql:8.0"],
  ["postgres", "16.15", "16.16", "postgres:16"],
  ["postgres", "16.16", "16.15", "postgres:16.15"],
] as const)(
  "a %s %s snapshot restores into a running %s container and resumes it, and so does its undo point",
  async (family, version, running, appliedImage) => {
    const f = await manualFixture({ family, version, running, appliedImage });
    const result: DbCommandResult = await Effect.runPromise(executeDbCommand(f.deps, f.options));
    expect(result.databaseLeftStopped).toBe(false);
    expect(result.undoPrerequisite).toBeUndefined();
    expect(f.harness.lifecycle()).toEqual(["lock", "suspend", "restore", "resume"]);

    const undo: DbCommandResult = await Effect.runPromise(
      executeDbCommand(f.deps, { ...f.options, snapshotId: result.recoverySnapshotId ?? "missing" }),
    );
    expect(undo.snapshotId).toBe(result.recoverySnapshotId);
    expect(undo.databaseLeftStopped).toBe(false);
  },
);

test.each([false, true])(
  "a running older MySQL patch that would open the data is refused before it stops (any-series=%s)",
  async (anySeries) => {
    const f = await manualFixture({ version: "8.0.46", running: "8.0.30", appliedImage: "mysql:8.0" });
    const error = await Effect.runPromise(
      executeDbCommand(f.deps, { ...f.options, anySeries }).pipe(Effect.flip),
    );
    expect(error).toMatchObject({
      _tag: "SqlRecoveryUnavailableError",
      remediation: `Run \`lando rebuild --service database\`, then \`lando db:restore ${f.point.id} --service database\`.`,
    });
    expect(f.harness.lifecycle()).toEqual(["lock"]);
    expect(f.captured).toEqual([]);
  },
);

test("an older running container stays stopped when the Landofile already selects a new enough image", async () => {
  const f = await manualFixture({
    version: "8.0.46",
    running: "8.0.30",
    appliedImage: "mysql:8.0.30",
    desiredImage: "mysql:8.0.46",
  });
  const result: DbCommandResult = await Effect.runPromise(executeDbCommand(f.deps, f.options));
  expect(result.databaseLeftStopped).toBe(true);
  expect(result.startCommands).toEqual(["lando start"]);
  expect(f.harness.lifecycle()).toEqual(["lock", "suspend", "restore"]);
});

test("a stopped container is not started to learn its version", async () => {
  const f = await manualFixture({
    ...running,
    initiallyRunning: false,
  });
  const result: DbCommandResult = await Effect.runPromise(executeDbCommand(f.deps, f.options));
  expect(result.databaseLeftStopped).toBe(true);
  expect(f.harness.lifecycle()).toEqual(["lock", "restore"]);
});

test("a server that can't report its version doesn't block the restore", async () => {
  const f = await manualFixture({ version: "8.0.46", running: "garbage", appliedImage: "mysql:8.0" });
  const result: DbCommandResult = await Effect.runPromise(executeDbCommand(f.deps, f.options));
  expect(result.snapshotId).toBe(f.point.id);
  expect(result.undoPrerequisite).toEqual({ verified: false, step: "verify-data-series" });
});

test("an image whose tag names no series keeps the exact version and image rule", async () => {
  const input = { version: "8.0.46", running: "8.0.46", appliedImage: "mysql:latest", noSeriesImage: true };
  const same = await manualFixture({ ...input, snapshotImageIdentity: "sha256:mysql-runtime" });
  const restored: DbCommandResult = await Effect.runPromise(executeDbCommand(same.deps, same.options));
  expect(restored.databaseLeftStopped).toBe(false);

  const updated = await manualFixture(input);
  const error = await Effect.runPromise(executeDbCommand(updated.deps, updated.options).pipe(Effect.flip));
  expect(error).toMatchObject({ _tag: "SqlRecoveryUnavailableError" });
  expect(updated.captured).toEqual([]);
});

test("a snapshot seed still requires the exact image where a restore does not", async () => {
  const f = await manualFixture(running);
  const error = await Effect.runPromise(
    executeDbCommand(f.deps, { ...f.options, action: "seed" }).pipe(Effect.flip),
  );
  expect(error).toMatchObject({ _tag: "SqlRecoveryUnavailableError" });
  expect(f.harness.restores()).toEqual([]);
});

test.each([
  ["image", { type: "mysql", image: "mysql:8.0" }],
  ["type", { type: "mysql:8.0" }],
] as const)(
  "a version refusal names services.database.%s when that is what the Landofile sets",
  async (key, authored) => {
    const f = await manualFixture({ version: "8.4.5", running: "8.0.46", appliedImage: "mysql:8.0" });
    const deps = { ...f.deps, landofile: { ...f.deps.landofile, services: { database: authored } } };
    const error = await Effect.runPromise(executeDbCommand(deps, f.options).pipe(Effect.flip));
    expect(error).toMatchObject({
      remediation: `Run \`lando app:config:set services.database.${key} mysql:8.4\`, then \`lando db:restore ${f.point.id} --service database\`.`,
    });

    const forced: DbCommandResult = await Effect.runPromise(
      executeDbCommand(deps, { ...f.options, anySeries: true }),
    );
    expect(forced.startCommands).toEqual([
      `lando app:config:set services.database.${key} mysql:8.4`,
      "lando start",
    ]);
  },
);

test("the undo instructions name services.database.image when the Landofile sets the image", async () => {
  const f = await fixture({ applied: "8.4", desired: "8.0" });
  const result: DbCommandResult = await Effect.runPromise(
    executeDbCommand(
      { ...f.deps, landofile: { services: { database: { type: "mysql", image: "mysql:8.0" } } } },
      f.options,
    ),
  );
  expect(result.undoPrerequisite).toMatchObject({
    command: "lando app:config:set services.database.image mysql:8.4",
  });
});

test.each([
  ["mysql:8.0.30-oraclelinux9", "8.4", "-oraclelinux9", ""],
  ["docker.io/library/mysql:8.0.30-debian", "8.4", "-debian", "docker.io/library/"],
] as const)(
  "every version command keeps the registry and variant of the authored image %s",
  async (image, series, suffix, registry) => {
    const authored = { services: { database: { type: "mysql", image } } };
    const set = (version: string) =>
      `lando app:config:set services.database.image ${registry}mysql:${version}${suffix}`;

    // The refusal of a snapshot from another series, and the commands that follow a forced restore.
    const other = await manualFixture({ version: `${series}.5`, running: "8.0.30", appliedImage: image });
    const deps = { ...other.deps, landofile: authored };
    const refusal = await Effect.runPromise(executeDbCommand(deps, other.options).pipe(Effect.flip));
    expect(refusal).toMatchObject({ remediation: expect.stringContaining(`\`${set(series)}\``) });
    const forced: DbCommandResult = await Effect.runPromise(
      executeDbCommand(deps, { ...other.options, anySeries: true }),
    );
    expect(forced.startCommands).toEqual([set(series), "lando start"]);

    // The refusal of a server too old for its own series.
    const older = await manualFixture({ version: "8.0.46", running: "8.0.30", appliedImage: image });
    const patch = await Effect.runPromise(
      executeDbCommand({ ...older.deps, landofile: authored }, older.options).pipe(Effect.flip),
    );
    expect(patch).toMatchObject({ remediation: expect.stringContaining(`\`${set("8.0.46")}\``) });

    // The way back from a restore.
    const undo = await fixture({ applied: series, desired: "8.0" });
    const restored: DbCommandResult = await Effect.runPromise(
      executeDbCommand(
        { ...undo.deps, landofile: authored, desiredImageRef: () => Effect.succeed(image) },
        undo.options,
      ),
    );
    expect(restored.undoPrerequisite).toMatchObject({ command: set(series) });
  },
);

const heldBy = (...services: string[]): InterruptedPublicationResult => ({
  kind: "refused",
  reason: "held",
  holders: services.map((service) => ({
    id: `container:${service}`,
    name: `sql-app-${service}-1`,
    service: ServiceName.make(service),
  })),
});
const finished: InterruptedPublicationResult = { kind: "reconciled", outcome: "finished-swap" };

const discarded: InterruptedPublicationResult = { kind: "reconciled", outcome: "discarded-staging" };
const HOLDS_SNAPSHOT =
  "database is stopped and holds the snapshot's data. Run `lando start` to start the database.";
const INCOMPLETE = "database is stopped, and its data may be incomplete.";
const FINISHES = "Run `lando start` to finish or discard the restore.";
const failedHelper: InterruptedPublicationResult = { kind: "refused", reason: "helper-failed", exitCode: 1 };
const RUNNING_AGAIN = "database is running again. Its data is unchanged.";

/** Answers each attempt to finish an interrupted restore in turn, and logs it beside the lifecycle. */
const interrupted = (
  harness: Awaited<ReturnType<typeof makeRetentionTestDeps>>["harness"],
  ...results: InterruptedPublicationResult[]
) => {
  const attempts: string[][] = [];
  const finishInterrupted = () =>
    Effect.suspend(() => {
      attempts.push([...harness.lifecycle()]);
      const next = results[attempts.length - 1];
      return next === undefined ? Effect.die("unexpected attempt") : Effect.succeed(next);
    });
  return { attempts, finishInterrupted };
};

test("a restore finishes an interrupted one after the running database stops and before it saves the data", async () => {
  const f = await manualFixture({ version: "8.0.45", running: "8.0.46", appliedImage: "mysql:8.0" });
  const { attempts, finishInterrupted } = interrupted(f.harness, heldBy("database"), finished);
  const savedAtFinish: number[] = [];
  const result: DbCommandResult = await Effect.runPromise(
    executeDbCommand(
      {
        ...f.deps,
        finishInterrupted: () =>
          finishInterrupted().pipe(
            Effect.tap(() => Effect.sync(() => savedAtFinish.push(f.captured.length))),
          ),
      },
      f.options,
    ),
  );
  expect(attempts).toEqual([["lock"], ["lock", "suspend"]]);
  expect(savedAtFinish).toEqual([0, 0]);
  expect(f.captured).toHaveLength(1);
  expect(f.harness.lifecycle()).toEqual(["lock", "suspend", "restore", "resume"]);
  expect(f.harness.events()).toContainEqual(
    expect.objectContaining({
      _tag: "message.info",
      body: "Finished an interrupted restore of database.",
    }),
  );
  const undo = await Effect.runPromise(f.mover.listSnapshots({ id: result.recoverySnapshotId ?? "missing" }));
  expect(undo[0]?.metadata).not.toHaveProperty("version");
});

test("a restore that can't finish the interrupted one leaves the database stopped and saves nothing", async () => {
  const f = await manualFixture({ version: "8.0.45", running: "8.0.46", appliedImage: "mysql:8.0" });
  const { finishInterrupted } = interrupted(f.harness, heldBy("database"), {
    kind: "refused",
    reason: "helper-unavailable",
    cause: undefined,
  });
  const error = await Effect.runPromise(
    executeDbCommand({ ...f.deps, finishInterrupted }, f.options).pipe(Effect.flip),
  );
  expect(error).toMatchObject({
    _tag: "SqlRecoveryUnavailableError",
    message:
      "An earlier restore, import, or upgrade of the database volume for database was cut short and couldn't be finished. database is stopped.",
    reason: "Lando could not finish it: Lando's storage helper image is not available.",
    remediation: "Check network access to the container registry, then retry. Run `lando start` to start it.",
  });
  expect(f.harness.lifecycle()).toEqual(["lock", "suspend"]);
  expect(f.captured).toEqual([]);
});

test.each(["snapshot", "reset", "seed"] as const)(
  "db:%s names `lando start` when a running database blocks an interrupted restore",
  async (action) => {
    const f = await manualFixture(running);
    const { finishInterrupted } = interrupted(f.harness, heldBy("database"));
    const { snapshotId, ...options } = f.options;
    const error = await Effect.runPromise(
      executeDbCommand(
        { ...f.deps, finishInterrupted },
        { ...options, action, ...(action === "seed" ? { snapshotId } : {}) },
      ).pipe(Effect.flip),
    );
    expect(error).toMatchObject({
      _tag: "SqlRecoveryUnavailableError",
      message:
        "An earlier restore, import, or upgrade of the database volume for database was cut short, and it can't be finished while database is running.",
      remediation: "Run `lando start` to finish it, then retry.",
    });
    expect(f.harness.lifecycle()).toEqual(["lock"]);
    expect(f.captured).toEqual([]);
  },
);

test("db:snapshot names every service of the app that blocks an interrupted restore", async () => {
  const f = await manualFixture(running);
  const { finishInterrupted } = interrupted(f.harness, heldBy("database", "web"));
  const error = await Effect.runPromise(
    executeDbCommand({ ...f.deps, finishInterrupted }, { action: "snapshot" }).pipe(Effect.flip),
  );
  expect(error).toMatchObject({
    message:
      "An earlier restore, import, or upgrade of the database volume for database was cut short, and it can't be finished while database and web are running.",
    remediation: "Run `lando start` to finish it, then retry.",
  });
});

/** The database plus one running service that mounts the same volume. */
const besideRunning = async (name: string, provenance?: Record<string, unknown>) => {
  const f = await manualFixture({
    ...running,
    volumeHolders: () => [
      { id: "container:database", name: "sql-app-database-1" },
      { id: `container:${name}`, name: `sql-app-${name}-1` },
      { id: "container:old", name: "old", idle: true },
    ],
  });
  const { database } = f.deps.plan.services;
  const { connection: _connection, ...rest } = database;
  const deps: SqlCommandDeps = {
    ...f.deps,
    plan: {
      ...f.deps.plan,
      services: {
        database,
        [name]: { ...rest, name, ...(provenance === undefined ? { type: "php:8.3" } : { provenance }) },
      },
    },
    inspect: (service) =>
      service === name
        ? Effect.succeed({
            status: "running",
            running: true,
            containerId: `container:${name}`,
            imageIdentity: "sha256:other",
          })
        : f.deps.inspect(service),
  };
  return { ...f, deps, options: { ...f.options, service: "database" } };
};

test("a running schedule container and a stopped container don't block a restore", async () => {
  const f = await besideRunning("database-schedule", {
    clonedBy: { feature: "schedule.compile", from: "database" },
  });
  await Effect.runPromise(executeDbCommand(f.deps, f.options));
  expect(f.harness.lifecycle()).toEqual(["lock", "suspend", "restore", "resume"]);
});

test("db:snapshot works while another service of the app uses the volume", async () => {
  const f = await besideRunning("web");
  await Effect.runPromise(executeDbCommand(f.deps, { action: "snapshot", service: "database" }));
  expect(f.captured).toHaveLength(1);
});

test("another container using the volume stops a restore before it saves or replaces data, and the database runs again", async () => {
  const f = await manualFixture({
    ...running,
    volumeHolders: () => [
      { id: "container:database", name: "sql-app-database-1" },
      { id: "container:adminer", name: "adminer" },
    ],
  });
  const error = await Effect.runPromise(executeDbCommand(f.deps, f.options).pipe(Effect.flip));
  expect(error).toMatchObject({
    _tag: "SqlRecoveryUnavailableError",
    message: `Other containers are using the database volume for database. ${RUNNING_AGAIN}`,
    reason: "Lando stopped because adminer is using the volume.",
    remediation: "Stop adminer, then run this command again.",
  });
  expect(f.harness.lifecycle()).toEqual(["lock", "suspend", "resume"]);
  expect(f.captured).toEqual([]);
});

test("a container that mounts the volume during the restore stops it before the data is replaced", async () => {
  const holders = [{ id: "container:database", name: "sql-app-database-1" }];
  const f = await manualFixture({
    ...running,
    volumeHolders: () => holders,
  });
  let replaced = false;
  const error = await Effect.runPromise(
    executeDbCommand(
      {
        ...f.deps,
        restore: (_handle, _volume, opts) =>
          Effect.gen(function* () {
            holders.push({ id: "container:adminer", name: "adminer" });
            yield* opts?.beforeCommit ?? Effect.void;
            replaced = true;
          }),
      },
      f.options,
    ).pipe(Effect.flip),
  );
  expect(error).toMatchObject({ _tag: "SqlRecoveryOperationError", recoverySnapshotId: f.captured[0] });
  expect(String(error)).not.toContain("is stopped");
  expect(replaced).toBe(false);
  expect(f.harness.lifecycle()).toEqual(["lock", "suspend", "resume"]);
});

const refused = <const R extends Omit<QuietVolumeRefusal, "kind">>(refusal: R) => ({
  kind: "refused" as const,
  ...refusal,
});
const unreadable = refused({ reason: "observation-failed", step: "holders", cause: "slow engine" });

test.each([
  [
    "another container using the volume",
    refused({ reason: "volume-held", holders: [{ id: "a", name: "a" }] }),
  ],
  ["an engine that can't answer", unreadable],
  ["a provider without the check", refused({ reason: "capability-missing", capability: "volumeHolders" })],
] as const)("the database runs again after a restore is refused for %s", async (_title, refusal) => {
  const f = await manualFixture(running);
  const error = await Effect.runPromise(
    executeDbCommand({ ...f.deps, proveQuiet: () => Effect.succeed(refusal) }, f.options).pipe(Effect.flip),
  );
  expect(error).toMatchObject({ _tag: "SqlRecoveryUnavailableError" });
  expect(String(error)).not.toContain("is stopped");
  expect(f.harness.lifecycle()).toEqual(["lock", "suspend", "resume"]);
});

test.each([
  [
    "a replaced volume",
    refused({ reason: "generation-changed", expected: "one", observed: "two" }),
    "The database volume for database changed while Lando was working. database is stopped. Lando did not change its data.",
  ],
  [
    "a replaced container",
    refused({ reason: "container-changed", status: "exited" }),
    "The database container changed while Lando was working. database is stopped. Lando did not change its data.",
  ],
] as const)(
  "the database stays stopped, and the error says so, after %s",
  async (_title, refusal, message) => {
    const f = await manualFixture(running);
    const error = await Effect.runPromise(
      executeDbCommand({ ...f.deps, proveQuiet: () => Effect.succeed(refusal) }, f.options).pipe(Effect.flip),
    );
    expect(error).toMatchObject({
      _tag: "SqlRecoveryUnavailableError",
      message,
      remediation: expect.stringContaining("Run `lando start` to start it."),
    });
    expect(stateNotices(f)).toEqual([]);
    expect(f.harness.lifecycle()).toEqual(["lock", "suspend"]);
  },
);

test("a failed restart is reported beside the refusal that led to it", async () => {
  const f = await manualFixture({ ...running, startFails: true });
  const exit = await Effect.runPromiseExit(
    executeDbCommand({ ...f.deps, proveQuiet: () => Effect.succeed(unreadable) }, f.options),
  );
  const { error, additionalErrors } = failureOutcomeFromCause(
    Exit.isFailure(exit) ? exit.cause : Cause.empty,
  );
  expect(error).toMatchObject({
    _tag: "SqlRecoveryUnavailableError",
    message:
      "Lando couldn't check the database volume for database. database is stopped. Lando did not change its data.",
    cause: "slow engine",
  });
  expect(additionalErrors).toEqual([{ role: "rollback", error: expect.anything() }]);
});

test("a failed copy stays the primary error when the database can't start again", async () => {
  const f = await manualFixture({ ...running, startFails: true });
  const exit = await Effect.runPromiseExit(
    executeDbCommand(
      { ...f.deps, snapshot: () => Effect.fail(new FakeRestoreError()) },
      { action: "snapshot" },
    ),
  );
  const { error, additionalErrors } = failureOutcomeFromCause(
    Exit.isFailure(exit) ? exit.cause : Cause.empty,
  );
  expect(error).toMatchObject({
    _tag: "FakeRestoreError",
    message: expect.stringContaining("database is stopped. Lando did not change its data."),
  });
  expect(additionalErrors).toHaveLength(1);
});

test("a restored database that starts but never answers says which data it runs on", async () => {
  const f = await manualFixture(running);
  const error = await Effect.runPromise(
    executeDbCommand(
      {
        ...f.deps,
        resume: (...args) => f.deps.resume(...args).pipe(Effect.andThen(Effect.fail(new FakeRestoreError()))),
      },
      f.options,
    ).pipe(Effect.flip),
  );
  expect(error).toMatchObject({
    message: expect.stringContaining("database is running on the snapshot's data."),
  });
});

/** A snapshot this exact server took, which is the only kind a seed accepts. */
const seedFixture = () =>
  manualFixture({ ...running, snapshotImageIdentity: "sha256:mysql-runtime", restoreFails: true });

test.each([
  ["fails", failedHelper, [], `${INCOMPLETE} ${FINISHES}`],
  ["finds the swap never started", discarded, ["resume" as const], RUNNING_AGAIN],
  [
    "finishes the swap",
    finished,
    [],
    "database is stopped and holds the snapshot's data. Run `lando start` to start it.",
  ],
] as const)(
  "a snapshot seed that fails after its last check says what the data is when settling it %s",
  async (_title, outcome, after, says) => {
    const f = await seedFixture();
    const { finishInterrupted } = interrupted(f.harness, { kind: "none" }, outcome);
    const error = await Effect.runPromise(
      executeDbCommand({ ...f.deps, finishInterrupted }, { ...f.options, action: "seed" }).pipe(Effect.flip),
    );
    expect(f.harness.lifecycle()).toEqual(["lock", "suspend", "restore", ...after]);
    expect(error).toMatchObject({
      _tag: "FakeRestoreError",
      message: expect.stringContaining(says),
    });
  },
);

test("the database runs again after a snapshot fails to unpack", async () => {
  const f = await manualFixture(running);
  const error = await Effect.runPromise(
    executeDbCommand({ ...f.deps, restore: () => Effect.fail(new FakeRestoreError()) }, f.options).pipe(
      Effect.flip,
    ),
  );
  expect(error).toMatchObject({ _tag: "SqlRecoveryOperationError", cause: { _tag: "FakeRestoreError" } });
  expect(String(error)).toContain(RUNNING_AGAIN);
  expect(f.harness.lifecycle()).toEqual(["lock", "suspend", "resume"]);
  expect(stateNotices(f)).toEqual([]);
});

test("a failure to unpack stays the primary error when the database can't start again", async () => {
  const f = await manualFixture({ ...running, startFails: true });
  const exit = await Effect.runPromiseExit(
    executeDbCommand({ ...f.deps, restore: () => Effect.fail(new FakeRestoreError()) }, f.options),
  );
  const { error, additionalErrors } = failureOutcomeFromCause(
    Exit.isFailure(exit) ? exit.cause : Cause.empty,
  );
  expect(error).toMatchObject({ _tag: "SqlRecoveryOperationError", cause: { _tag: "FakeRestoreError" } });
  expect(String(error)).toContain("database is stopped.");
  expect(additionalErrors).toEqual([{ role: "rollback", error: expect.anything() }]);
  expect(f.harness.lifecycle()).toEqual(["lock", "suspend", "resume"]);
  expect(stateNotices(f)).toEqual([]);
});

/** Cancels the restore once it hangs, either while it unpacks or after the last check passed. */
const cancelRestore = async (f: Awaited<ReturnType<typeof manualFixture>>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const reached = yield* Deferred.make<void>();
      const fiber = yield* executeDbCommand(
        {
          ...f.deps,
          restore: () => Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never)),
        },
        f.options,
      ).pipe(Effect.forkChild);
      yield* Deferred.await(reached);
      yield* Fiber.interrupt(fiber);
      return yield* Fiber.await(fiber);
    }),
  );

/** What a cancelled command prints last: the state of the database, then the one thing to do. */
const cancelOutput = (f: Awaited<ReturnType<typeof manualFixture>>, exit: Exit.Exit<unknown, unknown>) =>
  [
    ...stateNotices(f),
    ...(Exit.isFailure(exit)
      ? [storageWorkRecovery(failureOutcomeFromCause(exit.cause).failureContext)?.remediation ?? []]
      : []),
  ]
    .flat()
    .join(" ");

/** What the command printed about the database's state. It must never say two things. */
const stateNotices = (f: Awaited<ReturnType<typeof manualFixture>>) =>
  f.harness
    .events()
    .flatMap((event) =>
      event._tag === "message.info" && String(event.body).startsWith("database is ") ? [event.body] : [],
    );

test("the database runs again after a restore is cancelled while it unpacks, and it stays a cancel", async () => {
  const f = await manualFixture(running);
  const exit = await cancelRestore(f);
  expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  expect(f.harness.lifecycle()).toEqual(["lock", "suspend", "resume"]);
  expect(stateNotices(f)).toEqual([RUNNING_AGAIN]);
});

test.each([
  ["8.0", "Run `lando start` to start the database."],
  [
    "8.4",
    "Run `lando app:config:set services.database.type mysql:8.0`, then `lando start` to start the database on version 8.0.",
  ],
] as const)(
  "a cancelled restore that turns out complete names the commands for a Landofile on %s",
  async (desired, commands) => {
    const f = await manualFixture(running);
    const { finishInterrupted } = interrupted(f.harness, { kind: "none" }, finished);
    const output = await endReplacement(
      {
        ...f,
        deps: { ...f.deps, desiredDataVersion: () => Effect.succeed(testSeries(desired)) },
        options: { ...f.options, ...(desired === "8.0" ? {} : { anySeries: true }) },
      },
      "cancelled",
      finishInterrupted,
    );
    expect(f.harness.lifecycle()).toEqual(["lock", "suspend"]);
    expect(output).toBe(`database is stopped and holds the snapshot's data. ${commands}`);
  },
);

/** Cancels a restore as soon as `at` is reached. */
const cancelAt = async (
  f: Awaited<ReturnType<typeof manualFixture>>,
  deps: (reached: Effect.Effect<never>) => Partial<SqlCommandDeps>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const reached = yield* Deferred.make<void>();
      const hang = Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never));
      const fiber = yield* executeDbCommand({ ...f.deps, ...deps(hang) }, f.options).pipe(Effect.forkChild);
      yield* Deferred.await(reached);
      yield* Fiber.interrupt(fiber);
      return yield* Fiber.await(fiber);
    }),
  );

/** A restore whose last check passed, and which then ends the given way. */
const endReplacement = async (
  f: Awaited<ReturnType<typeof manualFixture>>,
  how: "fails" | "cancelled",
  finishInterrupted: SqlCommandDeps["finishInterrupted"],
  replacement: "attempted" | "complete" = "attempted",
) => {
  const exit = await Effect.runPromiseExit(
    executeDbCommand(
      {
        ...f.deps,
        finishInterrupted,
        restore: (_handle, _volume, opts) =>
          (opts?.beforeCommit ?? Effect.void).pipe(
            Effect.andThen(
              Effect.sync(() => {
                if (replacement === "complete") opts?.onCommit?.();
              }),
            ),
            Effect.andThen(how === "fails" ? Effect.fail(new FakeRestoreError()) : Effect.interrupt),
          ),
      },
      f.options,
    ),
  );
  if (!Exit.isFailure(exit)) throw new Error("expected the restore to end early");
  if (how === "cancelled") {
    expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    return cancelOutput(f, exit);
  }
  expect(stateNotices(f)).toEqual([]);
  const error = Cause.squash(exit.cause);
  expect(error).toMatchObject({ recoverySnapshotId: f.captured[0], cause: { _tag: "FakeRestoreError" } });
  const { message, remediation } = error as { readonly message: string; readonly remediation: string };
  return `${message} ${remediation}`;
};

describe.each(["fails", "cancelled"] as const)("a restore that %s after its last check", (how) => {
  test.each([
    ["nothing was recorded", { kind: "none" }, ["resume"], [RUNNING_AGAIN]],
    ["the swap never started", discarded, ["resume"], [RUNNING_AGAIN]],
    [
      "nothing was left on the volume",
      { kind: "reconciled", outcome: "nothing-to-do" },
      ["resume"],
      [RUNNING_AGAIN],
    ],
    ["the swap had started", finished, [], ["database is stopped and holds the snapshot's data."]],
    ["the helper fails", failedHelper, [], [INCOMPLETE, FINISHES]],
  ] as const)("is settled before Lando describes the data when %s", async (_title, outcome, after, says) => {
    const f = await manualFixture(running);
    const { attempts, finishInterrupted } = interrupted(f.harness, { kind: "none" }, outcome);
    const output = await endReplacement(f, how, finishInterrupted);
    expect(attempts).toEqual([["lock"], ["lock", "suspend"]]);
    expect(f.harness.lifecycle()).toEqual(["lock", "suspend", ...after]);
    for (const text of says) expect(output).toContain(text);
    if (outcome.kind !== "refused") expect(output).not.toContain("incomplete");
    // Settling its own restore is not finishing an earlier one.
    expect(f.harness.events()).not.toContainEqual(
      expect.objectContaining({ body: expect.stringContaining("interrupted restore") }),
    );
  });

  test.each([
    [
      "volume-absent",
      "database is stopped, and its volume was removed while Lando was restoring it.",
      "Check what removed it. `lando start` creates an empty database.",
    ],
    [
      "generation-changed",
      "database is stopped, and its volume was replaced by another one while Lando was restoring it.",
      "Check what replaced it before you use database again.",
    ],
  ] as const)(
    "says that the volume is lost, not that a restore can be finished: %s",
    async (because, state, next) => {
      const f = await manualFixture(running);
      const { finishInterrupted } = interrupted(f.harness, { kind: "none" }, { kind: "retired", because });
      const output = await endReplacement(f, how, finishInterrupted);
      expect(f.harness.lifecycle()).toEqual(["lock", "suspend"]);
      expect(output).toEndWith(`${state} ${next}`);
      // No snapshot of the lost volume restores into another one.
      expect(output).not.toMatch(/incomplete|db:restore|retry/u);
    },
  );

  test("is replaced once the mover says so, even before it returns", async () => {
    const f = await manualFixture(running);
    // The record is already gone here, which would otherwise read as unchanged data.
    const { attempts, finishInterrupted } = interrupted(f.harness, { kind: "none" }, { kind: "none" });
    const output = await endReplacement(f, how, finishInterrupted, "complete");
    expect(attempts).toHaveLength(2);
    expect(output).toContain("database is stopped and holds the snapshot's data.");
    expect(output).not.toContain("disk space");
  });

  test.each([
    ["removes", finished, ""],
    ["can't remove", failedHelper, " The old data still takes up disk space until the next `lando start`."],
  ] as const)("%s the old copy a finished swap left behind", async (_title, outcome, kept) => {
    const f = await manualFixture(running);
    const { finishInterrupted } = interrupted(f.harness, { kind: "none" }, outcome);
    const output = await endReplacement(f, how, finishInterrupted, "complete");
    expect(output).toEndWith(
      `database is stopped and holds the snapshot's data.${kept} Run \`lando start\` to start the database.`,
    );
    expect(output).not.toContain("retry");
  });
});

test.each([
  ["a settling that never ends", true, ["lock", "suspend"], `${INCOMPLETE} ${FINISHES}`],
  ["a second Ctrl+C while it settles", false, ["lock", "suspend", "resume"], RUNNING_AGAIN],
] as const)("%s still leaves one complete statement", async (_title, hangs, lifecycle, notice) => {
  const f = await manualFixture(running);
  const exit = await Effect.runPromise(
    Effect.gen(function* () {
      const replacing = yield* Deferred.make<void>();
      const settling = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let attempts = 0;
      const fiber = yield* executeDbCommand(
        {
          ...f.deps,
          finishInterrupted: () =>
            Effect.suspend((): Effect.Effect<InterruptedPublicationResult> => {
              attempts += 1;
              return attempts === 1
                ? Effect.succeed({ kind: "none" as const })
                : Deferred.succeed(settling, undefined).pipe(
                    Effect.andThen(Deferred.await(release)),
                    Effect.as(discarded),
                  );
            }),
          restore: (_handle, _volume, opts) =>
            (opts?.beforeCommit ?? Effect.void).pipe(
              Effect.andThen(Deferred.succeed(replacing, undefined)),
              Effect.andThen(Effect.never),
            ),
        },
        f.options,
      ).pipe(Effect.forkChild);
      yield* Deferred.await(replacing);
      const first = yield* Fiber.interrupt(fiber).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(settling);
      const second = yield* Fiber.interrupt(fiber).pipe(Effect.forkChild({ startImmediately: true }));
      if (hangs) yield* TestClock.adjust("1 minute");
      else yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      return yield* Fiber.await(fiber);
    }).pipe(Effect.provide(TestClock.layer())),
  );
  expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  expect(f.harness.lifecycle()).toEqual([...lifecycle]);
  expect(cancelOutput(f, exit)).toBe(notice);
});

test("settling its own restore keeps the state of the earlier restore this command finished", async () => {
  const f = await manualFixture(running);
  const { finishInterrupted } = interrupted(f.harness, heldBy("database"), finished, discarded);
  const output = await endReplacement(f, "cancelled", finishInterrupted);
  expect(f.harness.lifecycle()).toEqual(["lock", "suspend"]);
  expect(output).toBe("database is stopped. Run `lando start` to start it.");
});

test("another Lando operation on the volume is waited for, never stopped", async () => {
  const f = await manualFixture(running);
  const helper = { id: "h", name: "lando-helper", helper: true } as const;
  for (const [holders, remediation] of [
    [[helper], "Wait for that operation to finish, then retry."],
    [[helper, { id: "x", name: "adminer" }], "Stop adminer, then retry."],
  ] as const) {
    const { finishInterrupted } = interrupted(f.harness, { kind: "refused", reason: "held", holders });
    const error = await Effect.runPromise(
      executeDbCommand({ ...f.deps, finishInterrupted }, f.options).pipe(Effect.flip),
    );
    expect(error).toMatchObject({ _tag: "SqlRecoveryUnavailableError", remediation });
  }
});

test("a cancel while an earlier restore is being finished claims nothing about the data", async () => {
  const f = await manualFixture(running);
  const { attempts, finishInterrupted } = interrupted(f.harness, heldBy("database"));
  const exit = await cancelAt(f, (hang) => ({
    finishInterrupted: () => (attempts.length === 0 ? finishInterrupted() : hang),
  }));
  expect(f.harness.lifecycle()).toEqual(["lock", "suspend"]);
  expect(cancelOutput(f, exit)).toBe("database is stopped. Run `lando start` to start it.");
});

test("a database that runs again on data from an earlier restore isn't called unchanged", async () => {
  const f = await manualFixture(running);
  const { finishInterrupted } = interrupted(f.harness, heldBy("database"), finished);
  await cancelAt(f, (hang) => ({
    finishInterrupted,
    readOfflineSeries: () => Effect.succeed<DataVersionRead>({ kind: "verified", version: "8.0.46" }),
    restore: () => hang,
  }));
  expect(f.harness.lifecycle()).toEqual(["lock", "suspend", "resume"]);
  expect(stateNotices(f)).toEqual(["database is running again."]);
});

test.each([
  [
    "restore",
    "database is running on the snapshot's data. The restore is finished, so there is nothing to run again.",
  ],
  ["snapshot", "database is running again. Its data is unchanged."],
] as const)(
  "cancelling db:%s while the database starts again says which data it runs on",
  async (action, expected) => {
    const f = await manualFixture(running);
    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const fiber = yield* executeDbCommand(
          {
            ...f.deps,
            resume: (...args) =>
              f.deps
                .resume(...args)
                .pipe(Effect.andThen(Deferred.succeed(started, undefined)), Effect.andThen(Effect.never)),
          },
          { ...f.options, action },
        ).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* Fiber.interrupt(fiber);
        return yield* Fiber.await(fiber);
      }),
    );
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(cancelOutput(f, exit)).toBe(expected);
  },
);

test("a cancelled restore whose database can't start again stays a cancel and says it is stopped", async () => {
  const f = await manualFixture({ ...running, startFails: true });
  const exit = await cancelRestore(f);
  expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  expect(f.harness.lifecycle()).toEqual(["lock", "suspend", "resume"]);
  expect(cancelOutput(f, exit)).toBe(
    "database is stopped. Lando did not change its data. Run `lando start` to start it.",
  );
});

test.each([
  ["complete", finished, HOLDS_SNAPSHOT],
  ["untouched", discarded, ""],
  ["unknown", failedHelper, `${INCOMPLETE} ${FINISHES}`],
] as const)(
  "cancelling the restore of a database that was already stopped says only what changed when its data is %s",
  async (_title, outcome, says) => {
    const f = await manualFixture({ ...running, initiallyRunning: false });
    const { finishInterrupted } = interrupted(f.harness, { kind: "none" }, outcome);
    expect(await endReplacement(f, "cancelled", finishInterrupted)).toBe(says);
    expect(f.harness.lifecycle()).toEqual(["lock"]);
  },
);

test("a restore cancelled while the database stops starts it again", async () => {
  const f = await manualFixture(running);
  const exit = await Effect.runPromise(
    Effect.gen(function* () {
      const stopping = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const fiber = yield* executeDbCommand(
        {
          ...f.deps,
          suspend: (service, identity) =>
            Deferred.succeed(stopping, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.andThen(f.deps.suspend(service, identity)),
            ),
        },
        f.options,
      ).pipe(Effect.forkChild);
      yield* Deferred.await(stopping);
      const cancelled = yield* Fiber.interrupt(fiber).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(cancelled);
      return yield* Fiber.await(fiber);
    }),
  );
  expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  expect(f.harness.lifecycle()).toEqual(["lock", "suspend", "resume"]);
});

test.each([
  ["the same release", { kind: "verified", version: "8.0.46" }, true],
  ["an older patch", { kind: "verified", version: "8.0.45" }, true],
  ["a newer patch", { kind: "verified", version: "8.0.47" }, false],
  ["another series", { kind: "verified", version: "8.4.1" }, false],
  ["nothing readable", { kind: "unavailable", reason: "no record" }, false],
] as const)(
  "after finishing an interrupted restore that left %s on disk, a failed one starts the database only if it can open that",
  async (_title, onDisk, restarts) => {
    const f = await manualFixture(running);
    const { finishInterrupted } = interrupted(f.harness, heldBy("database"), finished);
    const error = await Effect.runPromise(
      executeDbCommand(
        {
          ...f.deps,
          finishInterrupted,
          readOfflineSeries: () => Effect.succeed(onDisk),
          restore: () => Effect.fail(new FakeRestoreError()),
        },
        f.options,
      ).pipe(Effect.flip),
    );
    expect(f.harness.lifecycle()).toEqual(["lock", "suspend", ...(restarts ? ["resume" as const] : [])]);
    expect(String(error).includes("database is stopped.")).toBe(!restarts);
  },
);

test("discarding an interrupted restore keeps the reported version and lets a failure start the database", async () => {
  const f = await manualFixture(running);
  const { finishInterrupted } = interrupted(f.harness, heldBy("database"), {
    kind: "reconciled",
    outcome: "discarded-staging",
  });
  await Effect.runPromise(
    executeDbCommand(
      { ...f.deps, finishInterrupted, restore: () => Effect.fail(new FakeRestoreError()) },
      f.options,
    ).pipe(Effect.flip),
  );
  expect(f.harness.lifecycle()).toEqual(["lock", "suspend", "resume"]);
  const saved = await Effect.runPromise(f.mover.listSnapshots({ id: f.captured[0] ?? "missing" }));
  expect(saved[0]?.metadata).toMatchObject({ version: "8.0.46" });
});

test("an exact restore that finishes an interrupted one doesn't label its undo point with the old version", async () => {
  const f = await manualFixture({
    ...running,
    appliedImage: "mysql:latest",
    noSeriesImage: true,
    snapshotImageIdentity: "sha256:mysql-runtime",
  });
  const { finishInterrupted } = interrupted(f.harness, heldBy("database"), finished);
  const result: DbCommandResult = await Effect.runPromise(
    executeDbCommand({ ...f.deps, finishInterrupted }, f.options),
  );
  expect(result.undoPrerequisite).toEqual({ verified: false, step: "verify-data-series" });
  const undo = await Effect.runPromise(f.mover.listSnapshots({ id: result.recoverySnapshotId ?? "missing" }));
  expect(undo[0]?.metadata).toMatchObject({ imageIdentity: "sha256:mysql-runtime" });
  expect(undo[0]?.metadata).not.toHaveProperty("version");

  const pinned = contracts.mysql("8.0");
  const restored: DbCommandResult = await Effect.runPromise(
    executeDbCommand(
      { ...f.deps, desiredDataVersion: () => Effect.succeed(pinned) },
      { ...f.options, snapshotId: result.recoverySnapshotId ?? "missing", anySeries: true },
    ),
  );
  expect(restored.snapshotId).toBe(result.recoverySnapshotId);
});

test.each([
  [
    "a newer Lando",
    { remediation: "Update Lando to 4.2 or later, then retry." },
    "Update Lando to 4.2 or later, then retry.",
  ],
  ["an unknown reason", undefined, "Restore access to your Lando data directory, then retry."],
])(
  "an unreadable record of an interrupted restore gives the advice for %s",
  async (_title, cause, remediation) => {
    const f = await manualFixture(running);
    const { finishInterrupted } = interrupted(f.harness, {
      kind: "refused",
      reason: "observation-failed",
      step: "record",
      cause,
    });
    const error = await Effect.runPromise(
      executeDbCommand({ ...f.deps, finishInterrupted }, f.options).pipe(Effect.flip),
    );
    expect(error).toMatchObject({ _tag: "SqlRecoveryUnavailableError", remediation });
    expect(f.harness.lifecycle()).toEqual(["lock"]);
  },
);

test("an image that states no version takes only its own snapshots, unless --any-series says otherwise", async () => {
  const f = await fixture({ applied: "8.4", desired: "8.4" });
  const point = await Effect.runPromise(f.snapshot("manual"));
  const { series, ...contract } = testSeries("8.4");
  if (series === undefined) throw new Error("fixture requires a series");
  const { image: _unstated, ...unstated } = series;
  const deps = { ...f.deps, desiredDataVersion: () => Effect.succeed({ ...contract, series: unstated }) };
  const options = { action: "restore", snapshotId: point.id } as const;
  const error = await Effect.runPromise(executeDbCommand(deps, options).pipe(Effect.flip));
  expect(error).toMatchObject({
    remediation: `If database is set to the version that the snapshot holds, run \`lando db:restore ${point.id} --service database --any-series\`.`,
  });
  const result: DbCommandResult = await Effect.runPromise(
    executeDbCommand(deps, { ...options, anySeries: true }),
  );
  expect(result).toMatchObject({ restoredSeries: "8.0", databaseLeftStopped: true });
});
