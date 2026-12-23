import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DATABASE_FAMILY_DEFAULT_PORTS } from "@lando/sdk/database-creds";
import {
  CommandConfirmationError,
  SnapshotNotFoundError,
  SqlCommandFailedError,
  SqlDumpNotFoundError,
  SqlRecoveryOperationError,
  SqlRecoveryUnavailableError,
  SqlSeedSourceError,
  SqlSeedStateError,
  SqlServiceAmbiguousError,
  VolumeNotFoundError,
  appliedStateVersionError,
} from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  ServiceName,
  SnapshotInfo,
  appIdentityKey,
  planAppIdentity,
} from "@lando/sdk/schema";
import { Cause, Clock, DateTime, Effect, Exit, Option } from "effect";

import { dumpCommand, loadCommand } from "../src/families.ts";
import { type SqlCommandDeps, dbInputFromCommand, executeDbCommand } from "../src/run.ts";
import {
  FakeRestoreError,
  cleanupSqlTestDeps,
  makeSqlTestDeps,
  refuseConfirmation,
} from "./support/fakes.ts";
import { sourcePlan } from "./support/source-plan.ts";

const SECRET = "s3cret-pass";

const writeCompressed = async (path: string, payload: string, compression: "gzip" | "zstd") => {
  switch (compression) {
    case "gzip":
      writeFileSync(path, Bun.gzipSync(payload));
      return;
    case "zstd":
      writeFileSync(path, Bun.zstdCompressSync(payload));
      return;
    default:
      return compression satisfies never;
  }
};

afterEach(cleanupSqlTestDeps);

const run = (
  deps: ReturnType<typeof makeSqlTestDeps>["deps"],
  input: Parameters<typeof executeDbCommand>[1],
) => Effect.runPromiseExit(Effect.scoped(executeDbCommand(deps, input)));

describe("executeDbCommand", () => {
  test.each(["seed", "snapshots"] as const)(
    "%s keeps the upgrade diagnosis for a protected source app",
    async (action) => {
      const protection = appliedStateVersionError({
        providerId: "test",
        operation: "applied-state.read",
        path: "/state/sibling.json",
        storedVersion: 12,
        supportedVersion: 11,
        scope: "app",
        appId: "sibling",
      });
      const harness = makeSqlTestDeps({ password: SECRET, findAppliedSource: () => Effect.fail(protection) });
      const exit = await run(harness.deps, { action, fromApp: "sibling" });
      expect(
        Exit.isFailure(exit) ? Option.getOrUndefined(Cause.findErrorOption(exit.cause)) : undefined,
      ).toMatchObject({ remediation: protection.remediation });
      expect(harness.snapshotFilters()).toEqual([]);
    },
  );
  test("maps app seed source flags at the command boundary", () => {
    // Given: command flags selecting a source app and service.
    const command = {
      argv: [],
      parsedArgv: [],
      flags: { "from-app": "shop", "from-service": "analytics" },
      args: {},
    };
    // When: the command boundary produces SQL input.
    const input = dbInputFromCommand("seed", command);
    // Then: both selectors survive with their distinct meanings.
    expect(input).toMatchObject({ action: "seed", fromApp: "shop", fromService: "analytics" });
  });

  test("inspects the applied source plan before any target database access", async () => {
    // Given: a source inspection that records both identity and ordering.
    const source = sourcePlan("/shop");
    const inspected: Array<Parameters<SqlCommandDeps["inspectSource"]>[0]> = [];
    const harness = makeSqlTestDeps({
      password: SECRET,
      appliedPlans: Effect.succeed([source]),
      inspectSource: (target) =>
        Effect.sync(() => {
          inspected.push(target);
          expect(harness.countAttempts()).toBe(0);
          expect(harness.lifecycle()).toEqual([]);
          return {
            app: target.app,
            service: target.service,
            providerId: source.provider,
            status: "running",
            publications: { status: "unknown" as const },
          };
        }),
    });
    // When: seeding from the applied source.
    const exit = await run(harness.deps, { action: "seed", fromApp: "shop" });
    // Then: inspection uses the exact source selector rather than the target plan.
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(inspected).toEqual([{ app: source.id, service: ServiceName.make("database"), plan: source }]);
  });

  for (const family of ["mysql", "mariadb", "postgres", "mongodb"] as const) {
    test(`seeds ${family} from a running app through one logical transfer`, async () => {
      // Given: an unrelated running source app and a fresh target with distinct credentials.
      const source = sourcePlan("/unrelated/shop", `${family}:8.0`);
      const harness = makeSqlTestDeps({
        password: SECRET,
        type: `${family}:8.0`,
        ...(family === "mariadb" ? { observedVersion: "8.0-MariaDB" } : {}),
        environment: {
          MYSQL_PASSWORD: SECRET,
          POSTGRES_PASSWORD: SECRET,
          MONGO_INITDB_ROOT_PASSWORD: SECRET,
        },
        appliedPlans: Effect.succeed([source]),
      });
      // When: seeding by app id.
      const exit = await run(harness.deps, { action: "seed", fromApp: "shop" });
      // Then: a single credential-safe transfer crosses app ids and preserves seed semantics.
      expect(Exit.isSuccess(exit)).toBe(true);
      if (!Exit.isSuccess(exit)) return;
      expect(exit.value.seedStatus).toBe("seeded");
      expect(harness.transfers()).toHaveLength(1);
      const transfer = harness.transfers()[0];
      if (transfer?.from._tag !== "serviceCmd" || transfer.to._tag !== "serviceCmd")
        throw new Error("expected command transfer");
      expect([transfer.from.app, transfer.to.app]).toEqual([AppId.make("shop"), AppId.make("sql-app")]);
      expect(transfer.from.command).toEqual(
        dumpCommand(family, {
          user: "source-user",
          database: "source-db",
          port: DATABASE_FAMILY_DEFAULT_PORTS[family],
        }),
      );
      expect(transfer.to.command).toEqual(
        loadCommand(
          family,
          { user: "lando", database: "sql-app", port: DATABASE_FAMILY_DEFAULT_PORTS[family] },
          "source-db",
        ),
      );
      expect(Object.values(transfer.from.env ?? {}).join(" ")).toContain("source-secret");
      expect(Object.values(transfer.to.env ?? {}).join(" ")).toContain(SECRET);
      expect([...transfer.from.command, ...transfer.to.command].join(" ")).not.toContain("source-secret");
      expect([...transfer.from.command, ...transfer.to.command].join(" ")).not.toContain(SECRET);
      expect(harness.lifecycle()).toEqual(["lock"]);
      expect(harness.snapshots()).toEqual([]);
    });
  }

  test("remaps mongodb namespaces when the source and target databases differ", async () => {
    // Given: a worktree target database seeded from a source app with a different database name.
    const harness = makeSqlTestDeps({
      password: SECRET,
      type: "mongodb:7",
      environment: { MONGO_INITDB_ROOT_PASSWORD: SECRET },
      appliedPlans: Effect.succeed([sourcePlan("/shop", "mongodb:7")]),
    });
    // When: seeding by app id.
    const exit = await run(harness.deps, { action: "seed", fromApp: "shop" });
    // Then: the restore selects the source namespace and renames it into the target database.
    expect(Exit.isSuccess(exit)).toBe(true);
    const transfer = harness.transfers()[0];
    if (transfer?.to._tag !== "serviceCmd") throw new Error("expected command transfer");
    const command =
      typeof transfer.to.command === "string" ? transfer.to.command : transfer.to.command.join(" ");
    expect(command).toContain("--nsInclude='source-db.*' --nsFrom='source-db.*' --nsTo='sql-app.*'");
    expect(command).not.toContain(SECRET);
    expect(command).not.toContain("source-secret");
  });

  test("matches a source checkout by canonical root", async () => {
    // Given: an invocation in a nested directory and a relative path back to the source root.
    const harness = makeSqlTestDeps({ password: SECRET });
    const source = sourcePlan(harness.root);
    const nested = join(harness.root, "nested");
    mkdirSync(nested);
    const deps: SqlCommandDeps = {
      ...harness.deps,
      invocationDirectory: Effect.succeed(AbsolutePath.make(nested)),
      findAppliedSource: (selector) =>
        Effect.succeed("root" in selector && selector.root === source.root ? source : undefined),
    };
    // When: seeding by path instead of id.
    const exit = await run(deps, { action: "seed", fromPath: ".." });
    // Then: the source app id comes from the applied plan.
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(harness.transfers()[0]?.from).toMatchObject({ _tag: "serviceCmd", app: "shop" });
  });

  for (const [names, requested, expected] of [
    [["database", "other"], undefined, "database"],
    [["only"], undefined, "only"],
    [["database", "other"], "other", "other"],
  ] as const) {
    test(`selects source service ${expected} from ${names.join(",")} with override ${requested}`, async () => {
      // Given: a source with matching-name, sole-service, or explicitly selected candidates.
      const harness = makeSqlTestDeps({
        password: SECRET,
        appliedPlans: Effect.succeed([sourcePlan("/shop", "mysql:8.0", names)]),
      });
      // When: seeding with the optional source service selector.
      const exit = await run(harness.deps, {
        action: "seed",
        fromApp: "shop",
        ...(requested === undefined ? {} : { fromService: requested }),
      });
      // Then: the selected source command targets the expected service.
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(harness.transfers()[0]?.from).toMatchObject({ service: expected });
    });
  }

  test("reports source SQL service ambiguity without touching the target", async () => {
    // Given: neither of two source services matches the target name.
    const harness = makeSqlTestDeps({
      password: SECRET,
      appliedPlans: Effect.succeed([sourcePlan("/shop", "mysql:8.0", ["one", "two"])]),
    });
    // When: no source service is selected.
    const exit = await run(harness.deps, { action: "seed", fromApp: "shop" });
    // Then: source candidates and the source-specific selector are exposed.
    if (!Exit.isFailure(exit)) throw new Error("expected failure");
    expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toMatchObject({
      _tag: "SqlServiceAmbiguousError",
      available: ["one", "two"],
      remediation: "Pass --from-service <name>.",
    });
    expect(harness.lifecycle()).toEqual([]);
  });

  for (const [scenario, sourceType, remediation] of [
    ["unknown", "mysql:8.0", "--from-path"],
    ["unavailable", "mysql:8.0", "db:export"],
    ["stopped", "mysql:8.0", "--from-path"],
    ["mismatch", "postgres:16", "same family"],
    ["mssql", "mssql:2022", "db:export"],
    ["two-sources", "mysql:8.0", "--from-path"],
  ] as const) {
    test(`rejects ${scenario} app seed before touching the target`, async () => {
      // Given: an invalid source or unsupported source/target combination.
      const source = sourcePlan("/shop", sourceType);
      const harness = makeSqlTestDeps({
        password: SECRET,
        ...(scenario === "mssql" ? { type: "mssql:2022" } : {}),
        ...(scenario === "unavailable"
          ? {}
          : { appliedPlans: Effect.succeed(scenario === "unknown" ? [] : [source]) }),
        ...(scenario === "stopped"
          ? {
              inspectSource: (target) =>
                Effect.succeed({
                  app: target.app,
                  service: target.service,
                  providerId: source.provider,
                  status: "exited",
                  publications: { status: "unknown" as const },
                }),
            }
          : {}),
      });
      // When: the invalid source is requested.
      const exit = await run(harness.deps, {
        action: "seed",
        fromApp: "shop",
        ...(scenario === "two-sources" ? { file: "dump.sql" } : {}),
      });
      // Then: a tagged source failure gives actionable remediation and no mutation occurs.
      if (!Exit.isFailure(exit)) throw new Error("expected failure");
      const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
      expect(error).toBeInstanceOf(SqlSeedSourceError);
      if (!(error instanceof SqlSeedSourceError)) return;
      expect(error.remediation).toContain(remediation);
      if (scenario === "unknown" || scenario === "stopped")
        expect(error.remediation).toContain("lando start");
      if (scenario === "unknown") expect(error.message).toBe("No applied source app matches shop.");
      if (scenario === "unavailable") {
        expect(error.message).toContain("Provider test");
        expect(error.remediation).toContain("lando db:seed <file>");
        expect(error.remediation).not.toContain("lando start");
      }
      expect(harness.lifecycle()).toEqual([]);
      expect(harness.transfers()).toEqual([]);
      expect(harness.countAttempts()).toBe(0);
    });
  }

  for (const status of ["in-progress", "seeded", "failed"] as const) {
    test(`rejects app seed when target initialization is ${status}`, async () => {
      // Given: a running source but a target already claimed or consumed.
      const harness = makeSqlTestDeps({
        password: SECRET,
        seedStatus: status,
        appliedPlans: Effect.succeed([sourcePlan("/shop")]),
      });
      // When: app seeding is requested.
      const exit = await run(harness.deps, { action: "seed", fromApp: "shop" });
      // Then: the existing freshness gate prevents transfer.
      if (!Exit.isFailure(exit)) throw new Error("expected failure");
      expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toBeInstanceOf(SqlSeedStateError);
      expect(harness.transfers()).toEqual([]);
    });
  }

  test("rejects app seed when a fresh target contains data", async () => {
    // Given: initialization says fresh but the target database is populated.
    const harness = makeSqlTestDeps({
      password: SECRET,
      countStdout: "1",
      appliedPlans: Effect.succeed([sourcePlan("/shop")]),
    });
    // When: app seeding is requested.
    const exit = await run(harness.deps, { action: "seed", fromApp: "shop" });
    // Then: the emptiness gate prevents transfer.
    if (!Exit.isFailure(exit)) throw new Error("expected failure");
    expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toBeInstanceOf(SqlSeedStateError);
    expect(harness.transfers()).toEqual([]);
  });

  test("maps the db:seed snapshot flag to its physical source", () => {
    const input = dbInputFromCommand("seed", {
      argv: [],
      parsedArgv: [],
      flags: { snapshot: "snapshot-id" },
      args: {},
    });

    expect(input.snapshotId).toBe("snapshot-id");
  });

  test("maps explicit snapshot source selectors", () => {
    // Given: snapshot listing flags naming a sibling app and its canonical root.
    const input = dbInputFromCommand("snapshots", {
      argv: [],
      parsedArgv: [],
      flags: { "from-app": "sibling", "from-path": "/workspace/sibling" },
      args: {},
    });

    // When: the command boundary parses those selectors.
    const fromApp = Reflect.get(input, "fromApp");
    const fromPath = Reflect.get(input, "fromPath");

    // Then: both typed selectors survive into SQL execution input.
    expect({ fromApp, fromPath }).toEqual({ fromApp: "sibling", fromPath: "/workspace/sibling" });
  });

  test.each([false, true])(
    "lists only the current owner with an identity-less plan: %s",
    async (legacyPlan) => {
      // Given: snapshots stored under an app id shared by more than one worktree.
      const harness = makeSqlTestDeps({ password: SECRET });
      const { identity: _identity, ...planWithoutIdentity } = harness.deps.plan;

      // When: the user lists snapshots without an explicit source selector.
      await run(
        { ...harness.deps, plan: legacyPlan ? planWithoutIdentity : harness.deps.plan },
        { action: "snapshots" },
      );

      // Then: the query is constrained by planner-owned app identity.
      expect(harness.snapshotFilters()).toEqual([
        {
          app: AppId.make("sql-app"),
          service: ServiceName.make("database"),
          store: "sql-app_database_data",
          ownerKey: appIdentityKey("owner", harness.root),
        },
      ]);
    },
  );

  test("constrains an explicit app source to sibling worktrees in the same repository", async () => {
    // Given: an app with a proven Git repository group.
    const harness = makeSqlTestDeps({ password: SECRET });

    // When: a sibling app name is selected explicitly.
    const exit = await run(harness.deps, { action: "snapshots", fromApp: "sibling" });

    // Then: both the logical app and repository group constrain the query.
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(harness.snapshotFilters()).toEqual([
      {
        app: AppId.make("sibling"),
        service: ServiceName.make("database"),
        repoGroupKey: "repository:sql-app",
      },
    ]);
  });

  test("fails closed for an app source when repository grouping is unavailable", async () => {
    // Given: an app planned outside a Git repository.
    const harness = makeSqlTestDeps({ password: SECRET });
    const deps = {
      ...harness.deps,
      plan: {
        id: harness.deps.plan.id,
        name: harness.deps.plan.name,
        root: harness.deps.plan.root,
        services: harness.deps.plan.services,
      },
    };

    // When: a logical app source is selected without repository proof.
    const exit = await run(deps, { action: "snapshots", fromApp: "sibling" });

    // Then: listing fails before querying snapshots from an unrelated project.
    expect(Exit.isFailure(exit)).toBe(true);
    expect(harness.snapshotFilters()).toEqual([]);
  });

  test("canonicalizes an explicit path source before listing snapshots", async () => {
    // Given: a relative source path that traverses a symbolic link.
    const harness = makeSqlTestDeps({ password: SECRET });
    const sibling = join(harness.root, "sibling");
    const alias = join(harness.root, "sibling-link");
    mkdirSync(sibling);
    symlinkSync(sibling, alias, "dir");

    // When: the linked path is selected explicitly.
    const exit = await run(harness.deps, {
      action: "snapshots",
      fromPath: "sibling-link",
    });

    // Then: the query uses the canonical physical source root.
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(harness.snapshotFilters()).toEqual([
      { ownerKey: appIdentityKey("owner", sibling), service: ServiceName.make("database") },
    ]);
  });

  test("fails closed when an explicit snapshot source path cannot be resolved", async () => {
    // Given: a path selector that does not identify an existing app root.
    const harness = makeSqlTestDeps({ password: SECRET });

    // When: snapshots are listed from the missing path.
    const exit = await run(harness.deps, {
      action: "snapshots",
      fromPath: "missing-app",
    });

    // Then: the typed recovery failure prevents an unconstrained snapshot query.
    expect(Exit.isFailure(exit)).toBe(true);
    if (!Exit.isFailure(exit)) throw new Error("expected failure");
    expect(Option.getOrUndefined(Cause.findErrorOption(exit.cause))).toBeInstanceOf(
      SqlRecoveryUnavailableError,
    );
    expect(harness.snapshotFilters()).toEqual([]);
  });

  test("previews and confirms retention within the current root and service", async () => {
    // Given: two manual snapshots and an automatic recovery point for the selected database.
    const harness = makeSqlTestDeps({ password: SECRET });
    const owner = planAppIdentity({ root: AbsolutePath.make(harness.root) });
    const snapshots = [
      SnapshotInfo.make({
        id: "manual-new",
        owner,
        store: { app: AppId.make("sql-app"), store: "sql-app_database_data" },
        digest: "sha256:new",
        sizeBytes: 12,
        createdAt: DateTime.makeUnsafe("2026-09-11T03:00:00Z"),
        metadata: {
          service: ServiceName.make("database"),
          volumeInstanceId: "volume-instance:database",
          family: "mysql",
          version: "8.0",
          imageIdentity: "sha256:mysql-runtime",
          recoveryReason: "manual",
        },
      }),
      SnapshotInfo.make({
        id: "manual-old",
        owner,
        store: { app: AppId.make("sql-app"), store: "sql-app_database_data" },
        digest: "sha256:old",
        sizeBytes: 12,
        createdAt: DateTime.makeUnsafe("2026-09-11T01:00:00Z"),
        metadata: {
          service: ServiceName.make("database"),
          volumeInstanceId: "volume-instance:database",
          family: "mysql",
          version: "8.0",
          imageIdentity: "sha256:mysql-runtime",
          recoveryReason: "manual",
        },
      }),
      SnapshotInfo.make({
        id: "reset-recovery",
        owner,
        store: { app: AppId.make("sql-app"), store: "sql-app_database_data" },
        digest: "sha256:recovery",
        sizeBytes: 12,
        createdAt: DateTime.makeUnsafe("2026-09-11T00:00:00Z"),
        metadata: {
          service: ServiceName.make("database"),
          volumeInstanceId: "volume-instance:database",
          family: "mysql",
          version: "8.0",
          imageIdentity: "sha256:mysql-runtime",
          recoveryReason: "reset",
        },
      }),
    ];
    const filters: unknown[] = [];
    const removed: unknown[] = [];
    const deps = {
      ...harness.deps,
      listSnapshots: (filter: unknown) =>
        Effect.sync(() => {
          filters.push(filter);
          return snapshots;
        }),
      removeSnapshot: (handle: unknown) =>
        Effect.sync(() => {
          removed.push(handle);
        }),
    };

    // When: retention is previewed, then explicitly confirmed.
    const preview = await run(deps, { action: "prune", keepLatest: 1, preview: true });
    const confirmed = await run(deps, { action: "prune", keepLatest: 1, preview: false });

    // Then: preview is read-only, every listing uses the root/service filter, and recovery is excluded.
    expect(Exit.isSuccess(preview)).toBe(true);
    expect(Exit.isSuccess(confirmed)).toBe(true);
    if (Exit.isFailure(preview) || Exit.isFailure(confirmed)) throw new Error("expected retention success");
    expect(preview.value.pruneCandidates).toEqual(["manual-old"]);
    expect(preview.value.prunedSnapshotIds).toEqual([]);
    expect(preview.value.retentionApplied).toBe(false);
    expect(confirmed.value.pruneCandidates).toEqual(["manual-old"]);
    expect(confirmed.value.prunedSnapshotIds).toEqual(["manual-old"]);
    expect(confirmed.value.retentionApplied).toBe(true);
    expect(removed).toEqual([
      {
        ownerKey: owner.ownerKey,
        id: "manual-old",
        store: { app: AppId.make("sql-app"), store: "sql-app_database_data" },
      },
    ]);
    expect(new Set(filters.map((filter) => JSON.stringify(filter)))).toEqual(
      new Set([
        JSON.stringify({
          app: AppId.make("sql-app"),
          service: ServiceName.make("database"),
          store: "sql-app_database_data",
          ownerKey: appIdentityKey("owner", harness.root),
        }),
      ]),
    );
  });

  test("prune previews exactly the bucket the confirmation deletes", async () => {
    // Given: manual, unclassified, and automatic recovery snapshots for the selected database.
    const harness = makeSqlTestDeps({ password: SECRET });
    const owner = planAppIdentity({ root: AbsolutePath.make(harness.root) });
    const snapshot = (id: string, hour: number, recoveryReason?: "manual" | "import" | "restore") =>
      SnapshotInfo.make({
        id,
        owner,
        store: { app: AppId.make("sql-app"), store: "sql-app_database_data" },
        digest: `sha256:${id}`,
        sizeBytes: 12,
        createdAt: DateTime.makeUnsafe(`2026-09-11T0${hour}:00:00Z`),
        ...(recoveryReason === undefined
          ? {}
          : {
              metadata: {
                service: ServiceName.make("database"),
                volumeInstanceId: "volume-instance:database",
                family: "mysql",
                version: "8.0",
                imageIdentity: "sha256:mysql-runtime",
                recoveryReason,
              },
            }),
      });
    const snapshots = [
      snapshot("manual-new", 5, "manual"),
      snapshot("unclassified", 4),
      snapshot("restore-new", 3, "restore"),
      snapshot("import-old", 2, "import"),
      snapshot("manual-old", 1, "manual"),
    ];
    const confirmations: string[] = [];
    const deps = {
      ...harness.deps,
      listSnapshots: () => Effect.succeed(snapshots),
      confirm: ({ message }: { readonly message: string }) =>
        Effect.sync(() => {
          confirmations.push(message);
        }),
    };

    // When: each bucket is pruned down to its newest snapshot.
    const manual = await run(deps, { action: "prune", keepLatest: 1 });
    const recovery = await run(deps, { action: "prune", keepLatest: 1, recovery: true });

    // Then: unclassified snapshots count as manual, and deletion removes the same bucket.
    if (!Exit.isSuccess(manual) || !Exit.isSuccess(recovery)) throw new Error("expected retention success");
    expect(manual.value.pruneCandidates).toEqual(["unclassified", "manual-old"]);
    expect(manual.value.prunedSnapshotIds).toEqual(["unclassified", "manual-old"]);
    expect(recovery.value.pruneCandidates).toEqual(["import-old"]);
    expect(recovery.value.prunedSnapshotIds).toEqual(["import-old"]);
    expect(confirmations).toHaveLength(2);
    expect(confirmations[0]).toBe("Delete 2 manual snapshots for database and keep the latest 1?");
    expect(confirmations[1]).toBe("Delete 1 recovery snapshot for database and keep the latest 1?");
  });

  test("exports a single mysql service without --service via serviceCmd to hostPath", async () => {
    const harness = makeSqlTestDeps({ password: SECRET });

    const exit = await run(harness.deps, { action: "export" });

    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isFailure(exit)) throw new Error("expected success");
    expect(exit.value.service).toBe("database");
    expect(exit.value.family).toBe("mysql");
    expect(exit.value.file).toBe(join(harness.root, "database.sql.gz"));
    expect(exit.value.steps.length).toBeGreaterThan(0);
    expect(exit.value.redactionTokens).toContain(SECRET);
    expect(harness.published()).toEqual([
      "task.tree.start",
      "task.start",
      "task.complete",
      "task.tree.complete",
    ]);

    const transfer = harness.transfers()[0];
    expect(transfer?.from._tag).toBe("serviceCmd");
    expect(transfer?.to._tag).toBe("hostPath");
    if (transfer?.from._tag === "serviceCmd") {
      expect(transfer.from.command).toEqual(
        dumpCommand("mysql", { user: "lando", database: "sql-app", port: 3306 }),
      );
      expect(transfer.from.env?.MYSQL_PWD).toBe(SECRET);
      expect(JSON.stringify(transfer.from.command)).not.toContain(SECRET);
    }
    expect(
      new Uint8Array(await Bun.file(join(harness.root, "database.sql.gz")).bytes()).subarray(0, 2),
    ).toEqual(Uint8Array.from([0x1f, 0x8b]));
  });

  test("exports postgres through serviceCmd and gzip on the host", async () => {
    const harness = makeSqlTestDeps({
      password: SECRET,
      type: "postgres:16",
      environment: { POSTGRES_USER: "lando", POSTGRES_PASSWORD: SECRET, POSTGRES_DB: "sql-app" },
    });

    const exit = await run(harness.deps, { action: "export" });

    expect(Exit.isSuccess(exit)).toBe(true);
    const transfer = harness.transfers()[0];
    expect(transfer?.from._tag).toBe("serviceCmd");
    if (transfer?.from._tag === "serviceCmd") {
      expect(transfer.from.command).toEqual(
        dumpCommand("postgres", { user: "lando", database: "sql-app", port: 5432 }),
      );
      expect(transfer.from.env?.PGPASSWORD).toBe(SECRET);
    }
  });

  test("exports mongodb through serviceCmd and gzip on the host", async () => {
    const harness = makeSqlTestDeps({
      password: SECRET,
      type: "mongodb:7",
      environment: {
        MONGO_INITDB_ROOT_USERNAME: "lando",
        MONGO_INITDB_ROOT_PASSWORD: SECRET,
        MONGO_INITDB_DATABASE: "sql-app",
      },
    });

    const exit = await run(harness.deps, { action: "export" });

    expect(Exit.isSuccess(exit)).toBe(true);
    const transfer = harness.transfers()[0];
    expect(transfer?.from._tag).toBe("serviceCmd");
    if (transfer?.from._tag === "serviceCmd") {
      const command = transfer.from.command;
      expect(Array.isArray(command)).toBe(true);
      if (!Array.isArray(command)) throw new Error("expected argv command");
      expect(command[0]).toBe("bash");
      expect(command.join(" ")).toContain("mongodump --archive");
      expect(command.join(" ")).not.toContain("| gzip");
      expect(command.join(" ")).not.toContain("zstd");
      expect(transfer.from.env?.MONGO_URI).toContain(SECRET);
      expect(JSON.stringify(command)).not.toContain(SECRET);
    }
  });

  test("exports mssql by backing up in-service then transferring the bak", async () => {
    const harness = makeSqlTestDeps({
      password: SECRET,
      type: "mssql:2022",
      environment: { SA_PASSWORD: SECRET },
    });

    const exit = await run(harness.deps, { action: "export", file: "dump.bak" });

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(
      harness
        .execs()
        .map(({ command }) => command)
        .slice(-2),
    ).toEqual([
      expect.arrayContaining(["/var/opt/mssql/backup", "/var/opt/mssql/backup/sql-app.bak"]),
      expect.arrayContaining(["/opt/mssql-tools18/bin/sqlcmd", "-C"]),
    ]);
    const transfer = harness.transfers()[0];
    expect(transfer?.from._tag).toBe("servicePath");
    expect(transfer?.to._tag).toBe("hostPath");
  });

  test("imports mssql by transferring the bak then restoring in-service", async () => {
    const harness = makeSqlTestDeps({
      password: SECRET,
      type: "mssql:2022",
      environment: { SA_PASSWORD: SECRET },
      countStdout: "0",
    });

    const exit = await run(harness.deps, { action: "import", file: "dump.bak" });

    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isFailure(exit)) throw new Error("expected success");
    const transfer = harness.transfers()[0];
    expect(transfer?.from._tag).toBe("hostPath");
    expect(transfer?.to._tag).toBe("servicePath");
    expect(
      harness
        .execs()
        .map(({ command }) => command)
        .slice(-2),
    ).toEqual([
      expect.arrayContaining(["/var/opt/mssql/backup", "/var/opt/mssql/backup/sql-app.bak"]),
      expect.arrayContaining(["/opt/mssql-tools18/bin/sqlcmd", "-C"]),
    ]);
    expect(exit.value.sizeBytes).toBe(12);
  });

  test("exports zstd when the destination ends with .zst", async () => {
    const harness = makeSqlTestDeps({ password: SECRET });
    const file = join(harness.root, "dump.sql.zst");

    const exit = await run(harness.deps, { action: "export", file });

    expect(Exit.isSuccess(exit)).toBe(true);
    const transfer = harness.transfers()[0];
    expect(transfer?.from._tag).toBe("serviceCmd");
    if (transfer?.from._tag === "serviceCmd") {
      const command = transfer.from.command;
      expect(typeof command === "string" ? command : command.join(" ")).not.toContain("| gzip");
      expect(typeof command === "string" ? command : command.join(" ")).not.toContain("zstd");
    }
    expect(new Uint8Array(await Bun.file(file).bytes()).subarray(0, 4)).toEqual(
      Uint8Array.from([0x28, 0xb5, 0x2f, 0xfd]),
    );
  });

  test("imports zstd from magic bytes without an in-service decompressor", async () => {
    const harness = makeSqlTestDeps({ password: SECRET, countStdout: "0" });
    const file = join(harness.root, "magic.sql");
    await writeCompressed(file, "select 1;", "zstd");

    const exit = await run(harness.deps, { action: "import", file });

    expect(Exit.isSuccess(exit)).toBe(true);
    const transfer = harness.transfers()[0];
    expect(transfer?.to._tag).toBe("serviceCmd");
    if (transfer?.to._tag === "serviceCmd") {
      expect(transfer.to.command).toEqual(
        loadCommand("mysql", { user: "lando", database: "sql-app", port: 3306 }),
      );
    }
    if (transfer?.from._tag === "hostPath") expect(transfer.from.path).not.toBe(file);
  });

  test("exports mssql bak.zst on the host without in-service compression", async () => {
    const harness = makeSqlTestDeps({
      password: SECRET,
      type: "mssql:2022",
      environment: { SA_PASSWORD: SECRET },
    });
    const file = join(harness.root, "dump.bak.zst");

    const exit = await run(harness.deps, { action: "export", file });

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(
      harness
        .execs()
        .map(({ command }) => command.join(" "))
        .join("\n"),
    ).not.toContain("gzip");
    expect(
      harness
        .execs()
        .map(({ command }) => command.join(" "))
        .join("\n"),
    ).not.toContain("zstd");
    expect(new Uint8Array(await Bun.file(file).bytes()).subarray(0, 4)).toEqual(
      Uint8Array.from([0x28, 0xb5, 0x2f, 0xfd]),
    );
  });

  test("imports mssql bak.gz on the host without in-service gunzip", async () => {
    const harness = makeSqlTestDeps({
      password: SECRET,
      type: "mssql:2022",
      environment: { SA_PASSWORD: SECRET },
      countStdout: "0",
    });
    const file = join(harness.root, "dump.bak.gz");
    await writeCompressed(file, "bak", "gzip");

    const exit = await run(harness.deps, { action: "import", file });

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(
      harness
        .execs()
        .map(({ command }) => command.join(" "))
        .join("\n"),
    ).not.toContain("gzip");
    expect(
      harness
        .execs()
        .map(({ command }) => command.join(" "))
        .join("\n"),
    ).not.toContain("gunzip");
    const destination = harness.transfers()[0]?.to;
    if (destination?._tag === "servicePath") {
      expect(String(destination.path)).toBe("/var/opt/mssql/backup/sql-app.bak");
    }
  });

  test("fails closed with available services when more than one SQL target exists", async () => {
    const harness = makeSqlTestDeps({
      password: SECRET,
      extraServices: [{ name: "analytics", type: "postgres:16" }],
    });

    const exit = await run(harness.deps, { action: "export" });

    expect(Exit.isFailure(exit)).toBe(true);
    if (!Exit.isFailure(exit)) throw new Error("expected failure");
    const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
    expect(error).toBeInstanceOf(SqlServiceAmbiguousError);
    if (error instanceof SqlServiceAmbiguousError) {
      expect(error.available).toEqual(["analytics", "database"]);
    }
    expect(harness.transfers()).toEqual([]);
  });

  test("fails closed when the import dump file is missing, before the count probe", async () => {
    const harness = makeSqlTestDeps({ password: SECRET });

    const exit = await run(harness.deps, { action: "import", file: "_backups/missing.sql.gz" });

    expect(Exit.isFailure(exit)).toBe(true);
    if (!Exit.isFailure(exit)) throw new Error("expected failure");
    const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
    expect(error).toBeInstanceOf(SqlDumpNotFoundError);
    if (error instanceof SqlDumpNotFoundError) {
      expect(error.path).toBe(join(harness.root, "_backups/missing.sql.gz"));
      expect(error.appRoot).toBe(harness.root);
      expect(error.message).toContain("Dump file not found");
    }
    expect(harness.transfers()).toEqual([]);
    expect(harness.published()).toEqual([]);
    expect(harness.execs()).toEqual([]);
  });

  test("fails closed when the import dump exists but is unreadable, before the count probe", async () => {
    // root bypasses mode bits, so the permission miss cannot be provoked there.
    if (process.getuid?.() === 0 || process.platform === "win32") return;
    const harness = makeSqlTestDeps({ password: SECRET, countStdout: "3" });
    const locked = join(harness.root, "locked.sql.gz");
    writeFileSync(locked, "x");
    chmodSync(locked, 0o000);

    const exit = await run(harness.deps, { action: "import", file: "locked.sql.gz" });

    expect(Exit.isFailure(exit)).toBe(true);
    if (!Exit.isFailure(exit)) throw new Error("expected failure");
    const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
    expect(error).toBeInstanceOf(SqlDumpNotFoundError);
    if (error instanceof SqlDumpNotFoundError) expect(error.message).toContain("not readable");
    // Neither the count probe nor the overwrite confirmation ran.
    expect(harness.execs()).toEqual([]);
    expect(harness.published()).toEqual([]);
    expect(harness.transfers()).toEqual([]);
  });

  test.each([
    ["mysql:8.0", "3"],
    ["mariadb:11.4", "3"],
    ["postgres:16", "3"],
    ["mssql:2022", "3"],
    ["mongodb:7", "3"],
    ["mysql:8.0", "unknown"],
    ["mysql:8.0", "0\nunrecognized output"],
  ])("requires confirmation for %s file imports with count output %j", async (type, countStdout) => {
    const harness = makeSqlTestDeps({ password: SECRET, type, countStdout });
    const file = type.startsWith("mssql") ? "dump.bak" : "dump.sql.gz";

    const exit = await run({ ...harness.deps, confirm: refuseConfirmation }, { action: "import", file });

    expect(Exit.isFailure(exit)).toBe(true);
    if (!Exit.isFailure(exit)) throw new Error("expected failure");
    const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
    expect(error).toBeInstanceOf(CommandConfirmationError);
    if (error instanceof CommandConfirmationError) {
      expect(error.reason).toBe("declined");
      expect(error.steps).toEqual([`Replace the data in database with ${join(harness.root, file)}.`]);
    }
    expect(harness.transfers()).toEqual([]);
    expect(harness.published()).toEqual([]);
  });

  test.each(["backups", "..backups"])(
    "resolves a relative import dump from the in-app directory %s",
    async (directory) => {
      const harness = makeSqlTestDeps({ password: SECRET, countStdout: "0" });
      const nested = join(harness.root, directory);
      mkdirSync(nested, { recursive: true });
      writeFileSync(join(nested, "nested.sql.gz"), "x");

      const exit = await run(
        { ...harness.deps, invocationDirectory: Effect.succeed(AbsolutePath.make(nested)) },
        {
          action: "import",
          file: "nested.sql.gz",
        },
      );

      expect(Exit.isSuccess(exit)).toBe(true);
      if (Exit.isFailure(exit)) throw new Error("expected success");
      expect(exit.value.file).toBe(join(nested, "nested.sql.gz"));
    },
  );

  test("exports its default dump in the invocation directory outside the app", async () => {
    const harness = makeSqlTestDeps({ password: SECRET });
    const cwd = mkdtempSync(join(harness.root, "..", "sql-invocation-"));
    try {
      const exit = await run(
        { ...harness.deps, invocationDirectory: Effect.succeed(AbsolutePath.make(cwd)) },
        { action: "export" },
      );
      expect(Exit.isSuccess(exit)).toBe(true);
      if (Exit.isFailure(exit)) throw new Error("expected success");
      expect(exit.value.file).toBe(join(cwd, "database.sql.gz"));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("marks an explicitly selected external import file as trusted after hashing it", async () => {
    const harness = makeSqlTestDeps({ password: SECRET, countStdout: "0" });
    const external = join(
      harness.root,
      "..",
      `external-${await Effect.runPromise(Clock.currentTimeMillis)}.sql`,
    );
    writeFileSync(external, "SELECT 1;");
    try {
      const exit = await run(harness.deps, { action: "import", file: external });

      expect(Exit.isSuccess(exit)).toBe(true);
      const transfer = harness.transfers()[0];
      expect(transfer?.from._tag).toBe("hostPath");
      if (transfer?.from._tag === "hostPath") expect(transfer.from.trusted).toBe(true);
    } finally {
      rmSync(external, { force: true });
    }
  });

  test.each(["mysql:8.0", "mariadb:11.4", "postgres:16"])(
    "imports a file into an empty %s database unattended, after a recovery snapshot",
    async (type) => {
      const harness = makeSqlTestDeps({
        password: SECRET,
        type,
        countStdout: "0\n",
        ...(type.startsWith("mariadb") ? { observedVersion: "11.4-MariaDB" } : {}),
      });
      const file = "dump.sql.gz";
      let recoveryAtDelivery: string | undefined;

      const exit = await run(
        {
          ...harness.deps,
          confirm: refuseConfirmation,
          transfer: (spec) =>
            Effect.suspend(() => {
              recoveryAtDelivery = harness.snapshots()[0]?.metadata?.recoveryReason;
              return harness.deps.transfer(spec);
            }),
        },
        { action: "import", file },
      );

      expect(exit).toMatchObject({ _tag: "Success", value: { recoverySnapshotId: expect.any(String) } });
      expect(harness.transfers()).toHaveLength(1);
      expect(recoveryAtDelivery).toBe("import");
    },
  );

  test("imports once approved even when the database is non-empty", async () => {
    const harness = makeSqlTestDeps({ password: SECRET, countStdout: "3" });

    const exit = await run(harness.deps, { action: "import", file: "dump.sql.gz" });

    expect(Exit.isSuccess(exit)).toBe(true);
    const transfer = harness.transfers()[0];
    expect(transfer?.from._tag).toBe("hostPath");
    expect(transfer?.to._tag).toBe("serviceCmd");
    if (transfer?.to._tag === "serviceCmd") {
      expect(transfer.to.command).toEqual(
        loadCommand("mysql", { user: "lando", database: "sql-app", port: 3306 }),
      );
      const command = transfer.to.command;
      expect(typeof command === "string" ? command : command.join(" ")).not.toContain("gunzip");
      expect(typeof command === "string" ? command : command.join(" ")).not.toContain("zstd");
    }
  });

  test("reports a failed count before requesting import confirmation", async () => {
    const harness = makeSqlTestDeps({ password: SECRET, countFails: true });

    const exit = await run(harness.deps, { action: "import", file: "dump.sql" });

    expect(Exit.isFailure(exit)).toBe(true);
    if (!Exit.isFailure(exit)) throw new Error("expected failure");
    expect(Option.getOrUndefined(Cause.findErrorOption(exit.cause))).toBeInstanceOf(SqlCommandFailedError);
    expect(harness.transfers()).toEqual([]);
  });

  test("resets only once approved and never puts the password on argv", async () => {
    const rootPassword = "root-reset-secret";
    const harness = makeSqlTestDeps({ password: SECRET, rootPassword });

    const denied = await run({ ...harness.deps, confirm: refuseConfirmation }, { action: "reset" });
    expect(denied._tag).toBe("Failure");
    expect(harness.execs()).toEqual([]);

    const allowed = await run(harness.deps, { action: "reset" });
    expect(Exit.isSuccess(allowed)).toBe(true);
    expect(harness.snapshots()).toHaveLength(1);
    expect(harness.snapshots()[0]?.metadata?.recoveryReason).toBe("reset");
    const exec = harness.execs().find((entry) => entry.command.join(" ").includes("DROP DATABASE"));
    expect(exec?.command[0]).toBe("mysql");
    expect(exec?.command.slice(0, 7)).toEqual(["mysql", "-h", "127.0.0.1", "-P", "3306", "-u", "root"]);
    expect(exec?.env?.MYSQL_PWD).toBe(rootPassword);
    expect(exec?.command.join(" ")).not.toContain(SECRET);
    expect(exec?.command.join(" ")).not.toContain(rootPassword);
  });

  test("does not start the task tree before a denied reset", async () => {
    const harness = makeSqlTestDeps({ password: SECRET });

    const exit = await run({ ...harness.deps, confirm: refuseConfirmation }, { action: "reset" });

    expect(exit._tag).toBe("Failure");
    expect(harness.execs()).toEqual([]);
    expect(harness.published()).toEqual([]);
  });

  test("fails closed when reset exec returns a non-zero exit", async () => {
    const harness = makeSqlTestDeps({ password: SECRET, execFails: true });

    const exit = await run(harness.deps, { action: "reset" });

    expect(Exit.isFailure(exit)).toBe(true);
    if (!Exit.isFailure(exit)) throw new Error("expected failure");
    const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
    expect(error).toBeInstanceOf(SqlCommandFailedError);
    if (error instanceof SqlCommandFailedError) {
      expect(error.exitCode).toBe(1);
      expect(error.recoverySnapshotId).toMatch(/^snap-/u);
    }
  });

  test("waits for the restarted database before running reset", async () => {
    const harness = makeSqlTestDeps({ password: SECRET, countFailuresBeforeSuccess: 1 });

    const exit = await run(harness.deps, { action: "reset" });

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(harness.countAttempts()).toBe(2);
  });

  test("fails closed when an mssql backup exec returns a non-zero exit", async () => {
    const harness = makeSqlTestDeps({ password: SECRET, type: "mssql:2022", execFails: true });

    const exit = await run(harness.deps, { action: "export" });

    expect(Exit.isFailure(exit)).toBe(true);
    if (!Exit.isFailure(exit)) throw new Error("expected failure");
    expect(Option.getOrUndefined(Cause.findErrorOption(exit.cause))).toBeInstanceOf(SqlCommandFailedError);
    expect(harness.transfers()).toEqual([]);
  });

  test("requests a volume snapshot in the data mover default format with an optional label", async () => {
    const harness = makeSqlTestDeps({ password: SECRET });

    const exit = await run(harness.deps, { action: "snapshot", label: "before-change" });

    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isFailure(exit)) throw new Error("expected success");
    expect(exit.value.snapshotId).not.toBe("before-change");
    expect(harness.snapshots()[0]?.store).toBe("sql-app_database_data");
    expect(harness.snapshots()[0]?.format).toBeUndefined();
    expect(harness.snapshots()[0]?.repoGroupKey).toBe("repository:sql-app");
    const metadata = harness.snapshots()[0]?.metadata;
    expect(harness.snapshots()[0]?.owner.appRoot).toBe(AbsolutePath.make(harness.root));
    expect(String(metadata?.service)).toBe("database");
    expect(metadata?.volumeInstanceId).toBe("volume-instance:sql-app_database_data");
    expect(metadata?.family).toBe("mysql");
    expect(metadata?.version).toBe("8.0");
    expect(metadata?.imageIdentity).toBe("sha256:mysql-runtime");
    expect(metadata?.recoveryReason).toBe("manual");
  });

  test("records the observed database version instead of the planned artifact version", async () => {
    const harness = makeSqlTestDeps({
      password: SECRET,
      type: "mysql:8.0",
      observedVersion: "8.4.1",
    });

    const exit = await run(harness.deps, { action: "snapshot" });

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(harness.snapshots()[0]?.metadata?.version).toBe("8.4.1");
  });

  for (const [type, expectedCommand] of [
    ["mysql:8.0", "SELECT VERSION()"],
    ["mariadb:11.4", "SELECT VERSION()"],
    ["postgres:16", "SHOW server_version"],
    ["mongodb:7", "db.version()"],
    ["mssql:2022", "SERVERPROPERTY('ProductVersion')"],
  ] as const) {
    test(`observes ${type} with its family-native version query`, async () => {
      const observedVersion = type.startsWith("mariadb") ? "11.4.3-MariaDB" : "16.0.1";
      const harness = makeSqlTestDeps({ password: SECRET, type, observedVersion });

      const exit = await run(harness.deps, { action: "snapshot" });

      expect(Exit.isSuccess(exit)).toBe(true);
      const query = harness.execs().find((entry) => entry.command.join(" ").includes(expectedCommand));
      expect(query).toBeDefined();
      expect(JSON.stringify(query?.command)).not.toContain(SECRET);
      expect(query?.env).toBeDefined();
    });
  }

  test("fails closed when the observed database version is malformed", async () => {
    const harness = makeSqlTestDeps({ password: SECRET, observedVersion: "not-a-version" });

    const exit = await run(harness.deps, { action: "snapshot" });

    expect(Exit.isFailure(exit)).toBe(true);
    expect(harness.snapshots()).toEqual([]);
  });

  test("fails closed when a mysql target reports a MariaDB version", async () => {
    const harness = makeSqlTestDeps({ password: SECRET, observedVersion: "11.4.3-MariaDB" });

    const exit = await run(harness.deps, { action: "snapshot" });

    expect(Exit.isFailure(exit)).toBe(true);
    expect(harness.snapshots()).toEqual([]);
  });

  test.each([
    ["gzip", "tar.gz"],
    ["zstd", "tar.zst"],
    ["none", "tar"],
  ] as const)("creates %s snapshots when explicitly requested", async (compression, format) => {
    const harness = makeSqlTestDeps({ password: SECRET });

    const exit = await run(harness.deps, { action: "snapshot", compression });

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(harness.snapshots()[0]?.format).toBe(format);
  });

  test("fails restore when the service has no data volume", async () => {
    const harness = makeSqlTestDeps({ password: SECRET, storage: [] });

    const exit = await run(harness.deps, { action: "restore", snapshotId: "missing" });

    expect(Exit.isFailure(exit)).toBe(true);
    if (!Exit.isFailure(exit)) throw new Error("expected failure");
    expect(Option.getOrUndefined(Cause.findErrorOption(exit.cause))).toBeInstanceOf(VolumeNotFoundError);
    expect(harness.lifecycle()).toEqual([]);
  });

  test("restores a snapshot by stopping, restoring, then starting the service", async () => {
    const harness = makeSqlTestDeps({ password: SECRET, countFailuresBeforeSuccess: 1 });

    const exit = await run(harness.deps, { action: "restore", snapshotId: "before-change" });

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(harness.lifecycle()).toEqual(["lock", "suspend", "snapshot", "restore", "resume"]);
    expect(harness.countAttempts()).toBe(2);
  });

  test.each([
    ["starts the service again after a failed restore that changed nothing", { kind: "none" }, ["resume"]],
    [
      "leaves the service stopped after a failed restore that may have changed the data",
      { kind: "refused", reason: "lock-not-held" },
      [],
    ],
  ] as const)("%s", async (_title, settled, afterwards) => {
    const harness = makeSqlTestDeps({ password: SECRET, restoreFails: true });
    const deps = {
      ...harness.deps,
      finishInterrupted: () =>
        Effect.sync(() => (harness.lifecycle().includes("restore") ? settled : { kind: "none" as const })),
    };

    const exit = await run(deps, { action: "restore", snapshotId: "before-change" });

    expect(Exit.isFailure(exit)).toBe(true);
    if (!Exit.isFailure(exit)) throw new Error("expected failure");
    const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
    expect(error).toBeInstanceOf(SqlRecoveryOperationError);
    if (error instanceof SqlRecoveryOperationError) {
      expect(error.cause).toBeInstanceOf(FakeRestoreError);
      expect(error.recoverySnapshotId).toMatch(/^snap-/u);
    }
    expect(harness.lifecycle()).toEqual(["lock", "suspend", "snapshot", "restore", ...afterwards]);
  });

  test("does not start a previously stopped service after successful restore", async () => {
    const harness = makeSqlTestDeps({
      password: SECRET,
      initiallyRunning: false,
    });

    const exit = await run(harness.deps, { action: "restore", snapshotId: "before-change" });

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(harness.lifecycle()).toEqual(["lock", "resume", "suspend", "snapshot", "restore"]);
  });

  test("fails closed before restoring a snapshot from another database version", async () => {
    const harness = makeSqlTestDeps({ password: SECRET, snapshotVersion: "5.7" });

    const exit = await run(harness.deps, { action: "restore", snapshotId: "before-change" });

    expect(Exit.isFailure(exit)).toBe(true);
    if (!Exit.isFailure(exit)) throw new Error("expected failure");
    expect(Option.getOrUndefined(Cause.findErrorOption(exit.cause))).toBeInstanceOf(
      SqlRecoveryUnavailableError,
    );
    expect(harness.lifecycle()).toEqual(["lock"]);
  });

  test("fails closed before mutating when a snapshot belongs to another physical volume", async () => {
    const harness = makeSqlTestDeps({
      password: SECRET,
      snapshotVolumeInstance: "volume-instance:foreign",
    });

    const exit = await run(harness.deps, { action: "restore", snapshotId: "foreign" });

    expect(Exit.isFailure(exit)).toBe(true);
    expect(harness.lifecycle()).toEqual(["lock"]);
  });

  test("seeds a provenance-confirmed fresh empty volume from a logical dump", async () => {
    const harness = makeSqlTestDeps({ password: SECRET, countStdout: "0" });

    const exit = await run(harness.deps, { action: "seed", file: "dump.sql.gz" });

    expect(Exit.isSuccess(exit)).toBe(true);
    if (Exit.isFailure(exit)) throw new Error("expected success");
    expect(exit.value.seedStatus).toBe("seeded");
    expect(harness.transfers()).toHaveLength(1);
    expect(harness.snapshots()).toHaveLength(0);
  });

  test("seeds a provenance-confirmed fresh volume from a compatible physical snapshot", async () => {
    const harness = makeSqlTestDeps({
      password: SECRET,
      countStdout: "0",
      snapshotVolumeInstance: "volume-instance:previous-generation",
    });

    const exit = await run(harness.deps, { action: "seed", snapshotId: "seed-source" });

    expect(Exit.isSuccess(exit)).toBe(true);
    expect(harness.lifecycle()).toEqual(["lock", "suspend", "restore", "resume"]);
    expect(harness.restores()).toEqual([
      {
        id: "seed-source",
        handle: {
          id: "seed-source",
          ownerKey: appIdentityKey("owner", harness.root),
          store: { app: AppId.make("sql-app"), store: "sql-app_database_data" },
        },
        store: { app: AppId.make("sql-app"), store: "sql-app_database_data" },
        opts: { mode: "seed" },
      },
    ]);
  });

  for (const action of ["restore", "seed"] as const) {
    test(`${action} prefers an exact id over matching labels`, async () => {
      // Given: an exact id and a different snapshot with the same label.
      const harness = makeSqlTestDeps({ password: SECRET });
      const [source] = await Effect.runPromise(harness.deps.listSnapshots({ id: "baseline" }));
      if (source === undefined) throw new Error("missing fixture snapshot");
      const deps = {
        ...harness.deps,
        listSnapshots: (filter: Parameters<typeof harness.deps.listSnapshots>[0]) =>
          Effect.succeed(
            filter.id === undefined ? [{ ...source, id: "label-match", label: "baseline" }] : [source],
          ),
      };
      // When: the reference could identify either snapshot.
      const exit = await run(deps, { action, snapshotId: "baseline" });
      // Then: the exact id wins.
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(harness.restores()[0]).toMatchObject({ id: "baseline" });
    });

    test(`${action} resolves a unique label within the current app and store`, async () => {
      // Given: a label whose id differs from the supplied reference.
      const harness = makeSqlTestDeps({ password: SECRET });
      const [source] = await Effect.runPromise(harness.deps.listSnapshots({ id: "source-id" }));
      if (source === undefined) throw new Error("missing fixture snapshot");
      const filters: unknown[] = [];
      const deps = {
        ...harness.deps,
        listSnapshots: (filter: Parameters<typeof harness.deps.listSnapshots>[0]) => {
          filters.push(filter);
          return Effect.succeed(filter.id === undefined ? [{ ...source, label: "baseline" }] : []);
        },
      };
      // When: either command is given the label.
      const exit = await run(deps, { action, snapshotId: "baseline" });
      // Then: resolution uses the default listing scope and mutation receives the resolved id.
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(harness.restores()[0]).toMatchObject({ id: "source-id" });
      expect(filters).toEqual([
        {
          id: "baseline",
          app: AppId.make("sql-app"),
          service: ServiceName.make("database"),
          store: "sql-app_database_data",
          ownerKey: appIdentityKey("owner", harness.root),
        },
        {
          app: AppId.make("sql-app"),
          service: ServiceName.make("database"),
          store: "sql-app_database_data",
          ownerKey: appIdentityKey("owner", harness.root),
          label: "baseline",
        },
      ]);
    });

    test(`${action} resolves a shared label to the newest matching snapshot`, async () => {
      // Given: three snapshots sharing a label, listed out of creation order.
      const harness = makeSqlTestDeps({ password: SECRET });
      const [source] = await Effect.runPromise(harness.deps.listSnapshots({ id: "older" }));
      if (source === undefined) throw new Error("missing fixture snapshot");
      const deps = {
        ...harness.deps,
        listSnapshots: (filter: Parameters<typeof harness.deps.listSnapshots>[0]) =>
          Effect.succeed(
            filter.id !== undefined
              ? []
              : [
                  { ...source, label: "baseline", createdAt: DateTime.makeUnsafe("2026-09-11T00:00:00Z") },
                  {
                    ...source,
                    id: "newer",
                    label: "baseline",
                    createdAt: DateTime.makeUnsafe("2026-09-12T00:00:00Z"),
                  },
                  {
                    ...source,
                    id: "oldest",
                    label: "baseline",
                    createdAt: DateTime.makeUnsafe("2026-09-10T00:00:00Z"),
                  },
                  {
                    ...source,
                    id: "unrelated",
                    label: "other",
                    createdAt: DateTime.makeUnsafe("2026-09-13T00:00:00Z"),
                  },
                ],
          ),
      };
      // When: the shared label is selected.
      const exit = await run(deps, { action, snapshotId: "baseline" });
      // Then: the newest labelled snapshot is the one applied and reported.
      expect(Exit.isSuccess(exit)).toBe(true);
      if (!Exit.isSuccess(exit)) throw new Error("expected success");
      expect(harness.restores()).toHaveLength(1);
      expect(harness.restores()[0]).toMatchObject({ id: "newer" });
      // Restore reports the snapshot it applied; seed reports only its seed status.
      if (action === "restore") expect(exit.value).toMatchObject({ snapshotId: "newer" });
    });

    test(`${action} reports unknown references as not found`, async () => {
      // Given: neither an id nor a label exists.
      const harness = makeSqlTestDeps({ password: SECRET });
      const deps = { ...harness.deps, listSnapshots: () => Effect.succeed([]) };
      // When: the missing reference is selected.
      const exit = await run(deps, { action, snapshotId: "no-such-snapshot" });
      // Then: the typed failure points to the discovery command.
      expect(Exit.isFailure(exit)).toBe(true);
      if (!Exit.isFailure(exit)) throw new Error("expected missing snapshot");
      const error = Option.getOrThrow(Cause.findErrorOption(exit.cause));
      expect(error).toBeInstanceOf(SnapshotNotFoundError);
      if (error instanceof SnapshotNotFoundError) expect(error.remediation).toContain("lando db:snapshots");
      expect(harness.lifecycle()).toEqual([]);
    });
  }

  for (const mismatch of [
    "version",
    "ownerKey",
    "imageIdentity",
    "sourceRoot",
    "service",
    "family",
  ] as const) {
    test(`snapshot seed rejects mismatched ${mismatch} before claiming the fresh volume`, async () => {
      // Given: a snapshot of a previous generation with one incompatible lineage field.
      const harness = makeSqlTestDeps({ password: SECRET, snapshotVolumeInstance: "previous-generation" });
      const [source] = await Effect.runPromise(harness.deps.listSnapshots({ id: "seed-source" }));
      if (
        source?.metadata === undefined ||
        source.metadata.volumeInstanceId === undefined ||
        source.metadata.capture === "offline-volume"
      )
        throw new Error("missing fixture metadata");
      const metadata = source.metadata;
      const incompatible = {
        version: { version: "5.7" },
        ownerKey: {},
        imageIdentity: { imageIdentity: "foreign-image" },
        sourceRoot: {},
        service: { service: ServiceName.make("other-service") },
        family: { family: "postgres" },
      };
      const deps = {
        ...harness.deps,
        listSnapshots: () =>
          Effect.succeed([
            {
              ...source,
              owner: {
                ...source.owner,
                ...(mismatch === "ownerKey" ? { ownerKey: "foreign-owner" } : {}),
                ...(mismatch === "sourceRoot" ? { appRoot: AbsolutePath.make("/foreign-root") } : {}),
              },
              metadata: { ...metadata, ...incompatible[mismatch] },
            },
          ]),
      };
      // When: a physical seed is attempted.
      const exit = await run(deps, { action: "seed", snapshotId: "seed-source" });
      // Then: compatibility fails before suspend or restore.
      expect(Exit.isFailure(exit)).toBe(true);
      if (!Exit.isFailure(exit)) throw new Error("expected incompatible snapshot");
      expect(Option.getOrThrow(Cause.findErrorOption(exit.cause))).toBeInstanceOf(
        SqlRecoveryUnavailableError,
      );
      expect(harness.lifecycle()).toEqual(["lock"]);
    });
  }

  test("quarantines an interrupted seed instead of trusting an empty database", async () => {
    const harness = makeSqlTestDeps({ password: SECRET, countStdout: "0", seedStatus: "in-progress" });

    const exit = await run(harness.deps, { action: "seed", file: "dump.sql.gz" });

    expect(Exit.isFailure(exit)).toBe(true);
    if (!Exit.isFailure(exit)) throw new Error("expected failure");
    expect(Option.getOrUndefined(Cause.findErrorOption(exit.cause))).toBeInstanceOf(SqlSeedStateError);
    expect(harness.transfers()).toHaveLength(0);
  });

  test("requires exactly one seed source", async () => {
    const harness = makeSqlTestDeps({ password: SECRET, countStdout: "0" });

    const exit = await run(harness.deps, { action: "seed" });

    expect(Exit.isFailure(exit)).toBe(true);
    if (!Exit.isFailure(exit)) throw new Error("expected failure");
    expect(Option.getOrUndefined(Cause.findErrorOption(exit.cause))).toBeInstanceOf(SqlSeedSourceError);
  });
});
