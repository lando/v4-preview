import { afterEach, expect, test } from "bun:test";
import type { DataVersionRead } from "@lando/container-runtime/data-version-records";
import type { QuietVolumeRefusal } from "@lando/container-runtime/quiet-volume";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import { SecretNotFoundError } from "@lando/sdk/errors";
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
  return { ...f, deps, point, options: { action: "restore", yes: true, snapshotId: point.id } as const };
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
    `To undo this restore: \`lando app:config:set services.database.type mysql:8.4\`, then \`lando db:restore ${result.recoverySnapshotId} --service database --yes\`.`,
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
  return { ...f, deps, point, options: { action: "restore", yes: true, snapshotId: point.id } as const };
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
  await Effect.runPromise(executeDbCommand(f.deps, { action: "snapshot", yes: true, service: "database" }));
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
    reason: "The volume is in use by: adminer.",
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
      { action: "snapshot", yes: true },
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

test.each([true, false])(
  "a restore that fails after the replacement began says how to finish (running=%p)",
  async (initiallyRunning) => {
    const f = await manualFixture({ ...running, initiallyRunning, restoreFails: true });
    const error = await Effect.runPromise(executeDbCommand(f.deps, f.options).pipe(Effect.flip));
    expect(error).toMatchObject({
      _tag: "SqlRecoveryOperationError",
      recoverySnapshotId: f.captured[0],
      message: expect.stringContaining("database is stopped, and its data may be incomplete."),
      remediation: expect.stringContaining(
        `Run \`lando db:restore ${f.point.id} --service database\`, then \`lando start\`.`,
      ),
    });
    expect(stateNotices(f)).toEqual([]);
    expect(f.harness.lifecycle()).not.toContain("resume");
  },
);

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

test("a snapshot seed that fails after the replacement began says how it gets finished", async () => {
  const f = await seedFixture();
  const error = await Effect.runPromise(
    executeDbCommand(f.deps, { ...f.options, action: "seed" }).pipe(Effect.flip),
  );
  expect(f.harness.lifecycle()).toEqual(["lock", "suspend", "restore"]);
  expect(error).toMatchObject({
    _tag: "FakeRestoreError",
    message: expect.stringContaining(
      "database is stopped, and its data may be incomplete. The next `lando db:` command for database finishes replacing it.",
    ),
  });
});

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
const cancelRestore = async (
  f: Awaited<ReturnType<typeof manualFixture>>,
  phase: "unpacking" | "replacing",
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const reached = yield* Deferred.make<void>();
      const fiber = yield* executeDbCommand(
        {
          ...f.deps,
          restore: (_handle, _volume, opts) =>
            (phase === "replacing" ? (opts?.beforeCommit ?? Effect.void) : Effect.void).pipe(
              Effect.andThen(Deferred.succeed(reached, undefined)),
              Effect.andThen(Effect.never),
            ),
        },
        f.options,
      ).pipe(Effect.forkChild);
      yield* Deferred.await(reached);
      yield* Fiber.interrupt(fiber);
      return yield* Fiber.await(fiber);
    }),
  );

/** What the command printed about the database's state. It must never say two things. */
const stateNotices = (f: Awaited<ReturnType<typeof manualFixture>>) =>
  f.harness
    .events()
    .flatMap((event) =>
      event._tag === "message.info" && String(event.body).startsWith("database is ") ? [event.body] : [],
    );
const RUNNING_AGAIN = "database is running again. Its data is unchanged.";

test("the database runs again after a restore is cancelled while it unpacks, and it stays a cancel", async () => {
  const f = await manualFixture(running);
  const exit = await cancelRestore(f, "unpacking");
  expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  expect(f.harness.lifecycle()).toEqual(["lock", "suspend", "resume"]);
  expect(stateNotices(f)).toEqual([RUNNING_AGAIN]);
});

test.each([
  ["8.0", "`lando db:restore ID --service database`, then `lando start`"],
  [
    "8.4",
    "`lando db:restore ID --service database --any-series`, then `lando app:config:set services.database.type mysql:8.0`, then `lando start`",
  ],
] as const)(
  "a restore cancelled after the replacement began leaves the database stopped and says how to finish (Landofile on %s)",
  async (desired, commands) => {
    const f = await manualFixture(running);
    const anySeries = desired !== "8.0";
    const exit = await cancelRestore(
      {
        ...f,
        deps: { ...f.deps, desiredDataVersion: () => Effect.succeed(testSeries(desired)) },
        options: { ...f.options, ...(anySeries ? { anySeries } : {}) },
      },
      "replacing",
    );
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(f.harness.lifecycle()).toEqual(["lock", "suspend"]);
    expect(stateNotices(f)).toEqual([
      `database is stopped, and its data may be incomplete. Run ${commands.replace("ID", f.point.id)}.`,
    ]);
  },
);

test("a restore cancelled after the replacement finished says how to start the database", async () => {
  const f = await manualFixture(running);
  const exit = await Effect.runPromise(
    Effect.gen(function* () {
      const starting = yield* Deferred.make<void>();
      const fiber = yield* executeDbCommand(
        {
          ...f.deps,
          resume: () => Deferred.succeed(starting, undefined).pipe(Effect.andThen(Effect.never)),
        },
        f.options,
      ).pipe(Effect.forkChild);
      yield* Deferred.await(starting);
      yield* Fiber.interrupt(fiber);
      return yield* Fiber.await(fiber);
    }),
  );
  expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  expect(stateNotices(f)).toEqual([
    "database is stopped and holds the snapshot's data. Run `lando start` to start the database on the restored series.",
  ]);
});

test.each([
  ["restore", "database is running on the snapshot's data."],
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
    expect(stateNotices(f)).toEqual([expected]);
  },
);

test("a cancelled restore whose database can't start again stays a cancel and says it is stopped", async () => {
  const f = await manualFixture({ ...running, startFails: true });
  const exit = await cancelRestore(f, "unpacking");
  expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  expect(f.harness.lifecycle()).toEqual(["lock", "suspend", "resume"]);
  expect(stateNotices(f)).toEqual([
    "database is stopped. Lando did not change its data. Run `lando start` to start it.",
  ]);
});

test("cancelling the replacement of a database that was already stopped still says how to finish", async () => {
  const f = await manualFixture({ ...running, initiallyRunning: false });
  await cancelRestore(f, "replacing");
  expect(stateNotices(f)).toEqual([
    `database is stopped, and its data may be incomplete. Run \`lando db:restore ${f.point.id} --service database\`, then \`lando start\`.`,
  ]);
});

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
