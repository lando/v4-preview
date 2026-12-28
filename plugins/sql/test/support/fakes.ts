import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

import { stageVerifiedStream } from "@lando/data-mover/staged-stream";
import { DATABASE_FAMILY_DEFAULT_PORTS } from "@lando/sdk/database-creds";
import {
  CommandConfirmationError,
  SnapshotNotFoundError,
  SqlRecoveryUnavailableError,
} from "@lando/sdk/errors";
import type {
  DataEndpoint,
  DataTransferSpec,
  SnapshotFilter,
  SnapshotHandle,
  VolumeInfo,
} from "@lando/sdk/schema";
import {
  AbsolutePath,
  AppId,
  PortNumber,
  PortablePath,
  ProviderId,
  ServiceName,
  SnapshotInfo,
  planAppIdentity,
} from "@lando/sdk/schema";
import type { CommandConfirmation, LandoEvent, ServiceRuntimeInfo } from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { makeTestStateStore } from "@lando/state-store/testing";
import { volumeInitialization } from "@lando/state-store/volume-initialization";
import { type Context, DateTime, Effect, Stream, absurd } from "effect";
import { familyFromServiceType } from "../../src/families.ts";
import { makeDatabaseVolumeDeps } from "../../src/retained-target.ts";

import type { SqlCommandDeps } from "../../src/run.ts";
import type { SqlLandofile, SqlPlan } from "../../src/views.ts";
import { FakeRestoreError, FakeStartError } from "./errors.ts";
import {
  MARIADB_NATIVE_HEADER,
  MYSQL_DEFAULTS_ROW,
  MYSQL_DUMP_BODY,
  MYSQL_NATIVE_HEADER,
} from "./mysql-export.ts";
import { MARIADB_10_11, MYSQL_8_4 } from "./mysql-servers.ts";
import {
  type RecordedExec,
  type RecordedSnapshot,
  type SqlLifecycleStep,
  type SqlTestHarness,
  type SqlTestOptions,
  fixtureDataDestination,
} from "./types.ts";

/** The host's `CommandConfirmation.require` when this invocation does not approve the change. */
export const refuseConfirmation: Context.Service.Shape<typeof CommandConfirmation>["require"] = ({ steps }) =>
  Effect.fail(
    new CommandConfirmationError({
      reason: "declined",
      commandId: "db:test",
      flag: "yes",
      message: "Command cancelled; nothing was changed.",
      remediation: "Re-run and confirm, or pass --yes.",
      ...(steps === undefined ? {} : { steps }),
    }),
  );

export { FakeRestoreError } from "./errors.ts";
export type * from "./types.ts";

/** The production proof over the fake container and volume observations, so test overrides reach it. */
const fakeVolumeDeps = (deps: SqlCommandDeps, volumeHolders: SqlTestOptions["volumeHolders"]) => {
  const providerId = ProviderId.make(deps.providerId);
  const root = AbsolutePath.make(deps.plan.root);
  const identity = planAppIdentity({
    root,
    ...(deps.plan.identity === undefined
      ? {}
      : {
          identity: {
            ...deps.plan.identity,
            appRoot: AbsolutePath.make(deps.plan.identity.appRoot),
          },
        }),
  });
  const plan = makeAppPlanFixture({
    id: AppId.make(deps.plan.id),
    root,
    identity,
    provider: providerId,
    services: Object.fromEntries(
      Object.values(deps.plan.services).map((service) => [
        service.name,
        makeServicePlanFixture({
          name: ServiceName.make(service.name),
          provider: providerId,
          mounts: service.storage.map(({ store, target }) => ({
            type: "volume",
            store,
            target: PortablePath.make(target ?? "/data"),
            readOnly: false,
          })),
          ...(service.provenance === undefined ? {} : { provenance: service.provenance }),
        }),
      ]),
    ),
    primaryService: undefined,
    stores: Object.values(deps.plan.services)
      .flatMap(({ storage }) => storage)
      .filter(({ store }, index, all) => all.findIndex((entry) => entry.store === store) === index)
      .map(({ store }) => ({ name: store, scope: "service", kind: "data" })),
  });
  return makeDatabaseVolumeDeps({
    plan,
    registry: {},
    provider: {
      id: providerId,
      inspect: ({ app, service }) =>
        deps.inspect(service).pipe(
          Effect.map(
            ({ status, containerId, imageIdentity }): ServiceRuntimeInfo => ({
              app,
              appRoot: identity.appRoot,
              service,
              providerId,
              status: status === "missing" ? "absent" : status === "running" ? "running" : "exited",
              ...(containerId === undefined ? {} : { containerId }),
              ...(imageIdentity === undefined ? {} : { imageIdentity }),
              publications: { status: "unknown" },
            }),
          ),
          Effect.orDie,
        ),
      locateVolume: () => Effect.die("The fixture only observes volumes through their container."),
      observeBoundVolume: ({ service }, target) =>
        deps
          .inspectVolume(
            service,
            deps.plan.services[service]?.storage.find((entry) => entry.target === target)?.store ?? "",
            target,
          )
          .pipe(
            Effect.flatMap((volume) =>
              volume === undefined
                ? Effect.die("The fixture has no mounted volume.")
                : Effect.succeed(volume),
            ),
            Effect.orDie,
          ),
      volumeHolders: () => Effect.sync(() => volumeHolders?.() ?? []),
    },
  });
};

const liveHarnesses: SqlTestHarness[] = [];

export const makeSqlTestDeps = (options: SqlTestOptions): SqlTestHarness => {
  const transfers: DataTransferSpec[] = [];
  const reads: DataEndpoint[] = [];
  const snapshots: RecordedSnapshot[] = [];
  const restores: Array<ReturnType<SqlTestHarness["restores"]>[number]> = [];
  const execs: RecordedExec[] = [];
  const published: string[] = [];
  const events: LandoEvent[] = [];
  const lifecycle: SqlLifecycleStep[] = [];
  const snapshotFilters: SnapshotFilter[] = [];
  let countAttempts = 0;
  const initializationStore = makeTestStateStore();
  let runtimeRunning = options.initiallyRunning !== false;
  const storage = options.storage ?? [
    { store: "sql-app_database_data", target: fixtureDataDestination(options.type ?? "mysql:8.0") },
  ];
  const services: Record<string, SqlPlan["services"][string]> = {
    database: {
      name: "database",
      type: options.type ?? "mysql:8.0",
      connection: options.connection ?? {
        family: familyFromServiceType(options.type ?? "mysql:8.0") ?? "mysql",
        port: PortNumber.make(
          DATABASE_FAMILY_DEFAULT_PORTS[familyFromServiceType(options.type ?? "mysql:8.0") ?? "mysql"],
        ),
        creds: {
          user: options.type?.startsWith("mssql") ? "sa" : "lando",
          database: "sql-app",
          password: options.password,
          ...(options.rootPassword === undefined ? {} : { rootPassword: options.rootPassword }),
        },
      },
      environment: options.environment ?? {
        MYSQL_USER: "lando",
        MYSQL_PASSWORD: options.password,
        MYSQL_DATABASE: "sql-app",
        ...(options.rootPassword === undefined ? {} : { MYSQL_ROOT_PASSWORD: options.rootPassword }),
      },
      mounts: [],
      extensions: {},
      storage,
    },
  };
  for (const extra of options.extraServices ?? []) {
    services[extra.name] = {
      name: extra.name,
      type: extra.type,
      environment: {},
      mounts: [],
      extensions: {},
      storage: [{ store: `sql-app_${extra.name}_data`, target: fixtureDataDestination(extra.type) }],
    };
  }

  const landofile: SqlLandofile = {
    name: "sql-app",
    services: Object.fromEntries(
      Object.values(services).map((service) => [
        service.name,
        {
          type: service.type,
          ...(options.rootPassword === undefined
            ? {}
            : { creds: { password: options.password, rootPassword: options.rootPassword } }),
        },
      ]),
    ),
  };

  const root = realpathSync(mkdtempSync(join(tmpdir(), "lando-sql-")));
  const owner = planAppIdentity({ root: AbsolutePath.make(root) });
  const plan: SqlPlan = {
    id: "sql-app",
    name: "sql-app",
    root,
    identity: {
      ...owner,
      repoGroupKey: "repository:sql-app",
    },
    services,
  };

  writeFileSync(join(plan.root, "dump.sql.gz"), gzipSync(Buffer.from("SELECT 1;\n")));
  writeFileSync(join(plan.root, "dump.sql"), "SELECT 1;\n");
  writeFileSync(join(plan.root, "dump.bak"), "x");

  const stagingDir = join(root, "transfer-staging");
  const privateFileAccess = { enforce: async () => undefined, verify: async () => undefined };
  const deliver: SqlTestHarness["deliver"] = (spec) =>
    Effect.sync(() => {
      transfers.push(spec);
      return { accelerated: true };
    });
  const prepareWithDelivery: SqlTestHarness["prepareWithDelivery"] = (deliverPrepared) => (input) =>
    Effect.gen(function* () {
      const { path, verified } = yield* stageVerifiedStream({
        body: input.body,
        transferStagingDir: stagingDir,
        prefix: "service",
        privateFileAccess,
      });
      return {
        sizeBytes: verified.sizeBytes,
        digest: verified.sha256,
        deliver: Effect.suspend(() =>
          deliverPrepared({
            from: { _tag: "hostPath", path: AbsolutePath.make(path), trusted: true },
            to: input.to,
            ...(input.overwrite === undefined ? {} : { overwrite: input.overwrite }),
          }),
        ).pipe(
          Effect.map((result) => ({
            ...result,
            sizeBytes: verified.sizeBytes,
            digest: verified.sha256,
          })),
        ),
      };
    });

  const deps: SqlCommandDeps = {
    landofile,
    plan,
    planSource: "applied",
    invocationDirectory: Effect.succeed(AbsolutePath.make(root)),
    hostEnvironment: {},
    providerId: "test",
    environmentResolver: {
      openSession: () =>
        Effect.succeed({
          resolveSecretFiles: () => Effect.succeed([]),
          resolveBuildSecrets: () => Effect.succeed([]),
          resolveEnvironment: (environment) =>
            Effect.sync(() =>
              Object.fromEntries(
                Object.entries(environment).map(([key, value]) => {
                  if (typeof value !== "string")
                    throw new Error("Fixture resolver requires an explicit binding implementation");
                  return [key, value];
                }),
              ),
            ),
        }),
    },
    ...(options.findAppliedSource === undefined ? {} : { findAppliedSource: options.findAppliedSource }),
    ...(options.appliedPlans === undefined
      ? {}
      : {
          findAppliedSource: (selector) =>
            (options.appliedPlans ?? Effect.succeed([])).pipe(
              Effect.map((plans) =>
                plans.find((plan) =>
                  "id" in selector ? selector.id === plan.id : selector.root === plan.root,
                ),
              ),
            ),
        }),
    inspectSource:
      options.inspectSource ??
      ((target) =>
        Effect.succeed({
          app: target.app,
          service: target.service,
          providerId: ProviderId.make("test"),
          status: "running",
          publications: { status: "unknown" as const },
        })),
    execSource: () => (_service, command) =>
      sqlResult({
        exitCode: 0,
        stdout: command.some((arg) => arg.includes("@@session.character_set_database"))
          ? MYSQL_DEFAULTS_ROW
          : "",
        stderr: "",
      }),
    resolveSnapshot(reference, scope) {
      const list = this.listSnapshots;
      return Effect.gen(function* () {
        const exact = (yield* list({ ...scope, id: reference })).find((entry) => entry.id === reference);
        if (exact !== undefined) return exact;
        // Mirror production: the newest snapshot with the label wins (ties break by id, like listings).
        const match = (yield* list({ ...scope, label: reference }))
          .filter((entry) => entry.label === reference)
          .toSorted(
            (left, right) =>
              DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt) ||
              (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
          )
          .at(-1);
        if (match !== undefined) return match;
        return yield* Effect.fail(
          new SnapshotNotFoundError({
            message: `Snapshot ${reference} was not found.`,
            snapshotId: reference,
            remediation: "Run `lando db:snapshots` to list snapshot ids and labels.",
          }),
        );
      });
    },
    prepareServiceTransfer: prepareWithDelivery(deliver),
    read: (from) =>
      Stream.unwrap(
        Effect.sync(() => {
          reads.push(from);
          if (options.readPayload !== undefined) return Stream.succeed(options.readPayload);
          const family =
            from._tag === "serviceCmd" ? familyFromServiceType(options.type ?? "mysql:8.0") : undefined;
          if (family === "mongodb")
            return Stream.fromEffect(
              Effect.promise(() =>
                Bun.file(join(import.meta.dir, "../fixtures/mongo-archive/no-collections.archive")).bytes(),
              ),
            );
          const dump =
            family === "mysql"
              ? MYSQL_NATIVE_HEADER + MYSQL_DUMP_BODY
              : family === "mariadb"
                ? MARIADB_NATIVE_HEADER + MYSQL_DUMP_BODY
                : family === "postgres"
                  ? "--\n-- PostgreSQL database dump\n--\n\nSELECT 1;\n\n--\n-- PostgreSQL database dump complete\n--\n"
                  : "dump";
          return Stream.succeed(new TextEncoder().encode(dump));
        }),
      ),
    snapshot: (store, opts) =>
      Effect.sync((): SnapshotHandle => {
        lifecycle.push("snapshot");
        if (options.snapshotFails === true) throw new FakeRestoreError();
        snapshots.push({
          owner,
          store: store.store,
          ...(opts?.format === undefined ? {} : { format: opts.format }),
          ...(opts?.label === undefined ? {} : { label: opts.label }),
          ...(opts?.repoGroupKey === undefined ? {} : { repoGroupKey: opts.repoGroupKey }),
          ...(opts?.metadata === undefined ? {} : { metadata: opts.metadata }),
        });
        return {
          id: `snap-${store.store}-${snapshots.length}`,
          store,
          ownerKey: owner.ownerKey,
        };
      }),
    // Runs the caller's last check before it replaces anything, like the real mover.
    restore: Effect.fnUntraced(function* (handle, store, { beforeCommit, onCommit, ...opts } = {}) {
      if (beforeCommit !== undefined) yield* beforeCommit;
      restores.push({ id: handle.id, handle, store, ...(Object.keys(opts).length === 0 ? {} : { opts }) });
      lifecycle.push("restore");
      if (options.restoreFails === true) return yield* Effect.fail(new FakeRestoreError());
      onCommit?.();
    }),
    listSnapshots: (filter) =>
      Effect.sync(() => {
        snapshotFilters.push(filter);
        return filter.id === undefined
          ? []
          : [
              SnapshotInfo.make({
                owner,
                id: filter.id,
                store: { app: AppId.make("sql-app"), store: storage[0]?.store ?? "" },
                digest: "sha256:test",
                sizeBytes: 12,
                createdAt: DateTime.makeUnsafe("2026-09-11T00:00:00Z"),
                metadata: {
                  service: ServiceName.make("database"),
                  volumeInstanceId:
                    options.snapshotVolumeInstance ?? `volume-instance:${storage[0]?.store ?? ""}`,
                  family: (options.type ?? "mysql:8.0").startsWith("postgres") ? "postgres" : "mysql",
                  version: options.snapshotVersion ?? (options.type ?? "mysql:8.0").split(":")[1] ?? "8.0",
                  imageIdentity: "sha256:mysql-runtime",
                  recoveryReason: "manual",
                },
              }),
            ];
      }),
    removeSnapshot: () => Effect.void,
    pruneSnapshots: () => Effect.succeed([]),
    stagingDir,
    privateFileAccess,
    canonicalizeSourcePath: (path) =>
      Effect.try({
        try: () => AbsolutePath.make(realpathSync(path)),
        catch: () =>
          new SqlRecoveryUnavailableError({
            message: `Cannot resolve snapshot source path ${path}.`,
            service: "database",
            reason: "The selected source path does not exist or is not accessible.",
            remediation: "Pass an existing app root with --from-path.",
          }),
      }),
    exec: (_service, command, env) => {
      const joined = command.join(" ");
      if (joined.includes("@@session.character_set_database")) {
        execs.push({ command, ...(env === undefined ? {} : { env }) });
        return sqlResult({ exitCode: 0, stdout: MYSQL_DEFAULTS_ROW, stderr: "" });
      }
      if (joined.includes("COLLATION_CHARACTER_SET_APPLICABILITY"))
        return sqlResult({
          exitCode: 0,
          stdout:
            options.serverAnswer ??
            ((options.type ?? "mysql:8.0").startsWith("mariadb") ? MARIADB_10_11 : MYSQL_8_4),
          stderr: "",
        });
      const isVersion =
        joined.includes("SELECT VERSION()") ||
        joined.includes("SHOW server_version") ||
        joined.includes("db.version()") ||
        joined.includes("SERVERPROPERTY('ProductVersion')");
      const isProbe =
        command.includes("SELECT 1") ||
        joined.includes("SELECT EXISTS") ||
        joined.includes("COUNT(*)") ||
        joined.includes("db.getCollectionNames().length");
      if (isVersion) {
        execs.push({ command, ...(env === undefined ? {} : { env }) });
        return sqlResult({ exitCode: 0, stdout: options.observedVersion ?? "8.0", stderr: "" });
      }
      if (isProbe) {
        return Stream.unwrap(
          Effect.map(
            Effect.sync(() => {
              countAttempts += 1;
              if (options.countFails === true || countAttempts <= (options.countFailuresBeforeSuccess ?? 0)) {
                return { exitCode: 1, stdout: "", stderr: "" };
              }
              return { exitCode: 0, stdout: options.countStdout ?? "0", stderr: "" };
            }),
            sqlResult,
          ),
        );
      }
      execs.push({ command, ...(env === undefined ? {} : { env }) });
      return sqlResult({
        exitCode: options.execFails === true ? 1 : 0,
        stdout: "",
        stderr: options.execStderr ?? "",
      });
    },
    confirm: () => Effect.void,
    waitForReady: () => Effect.void,
    resume: Effect.fnUntraced(function* () {
      lifecycle.push("resume");
      if (options.startFails === true) return yield* Effect.fail(new FakeStartError());
      runtimeRunning = true;
    }),
    suspend: () =>
      Effect.sync(() => {
        lifecycle.push("suspend");
        runtimeRunning = false;
      }),
    inspect: () =>
      Effect.succeed({
        status: options.runtimeExists === false ? "missing" : runtimeRunning ? "running" : "stopped",
        running: runtimeRunning,
        ...(options.runtimeExists === false
          ? {}
          : { containerId: options.containerId ?? "container:database" }),
        ...(options.omitImageIdentity === true ? {} : { imageIdentity: "sha256:mysql-runtime" }),
      }),
    inspectVolume: (_service, store) =>
      Effect.succeed({
        ref: { app: AppId.make("sql-app"), store },
        instanceId: `volume-instance:${store}`,
        provenance: "known",
        identity: {
          coordinationKey: `daemon:${store}`,
          nativeName: store,
          generation: `volume-instance:${store}`,
          ownerRoot: AbsolutePath.make(root),
          origin: "created",
        },
      } satisfies VolumeInfo),
    proveQuiet(input) {
      return fakeVolumeDeps(this, options.volumeHolders).proveQuiet(input);
    },
    observeMounted(input) {
      return fakeVolumeDeps(this, options.volumeHolders).observeMounted(input);
    },
    finishInterrupted: () => Effect.succeed({ kind: "none" }),
    recordRestoredData: () => Effect.void,
    withVolumeLock: (_request, body) =>
      Effect.sync(() => {
        lifecycle.push("lock");
      }).pipe(Effect.andThen(body)),
    initialization: Effect.fnUntraced(function* (identity) {
      const state = yield* volumeInitialization(initializationStore.service, identity);
      if ((yield* state.read) === null) {
        yield* state.recordCreation;
        const status = options.seedStatus ?? "fresh";
        switch (status) {
          case "fresh":
            break;
          case "in-progress":
            yield* state.begin("fixture-operation");
            break;
          case "seeded":
          case "failed":
            yield* state.begin("fixture-operation");
            yield* state.finish({ operationId: "fixture-operation", outcome: status });
            break;
          default:
            return absurd(status);
        }
      }
      return state;
    }),
    publish: (event) =>
      Effect.sync(() => {
        published.push(String(event._tag));
        events.push(event);
      }),
  };

  const harness: SqlTestHarness = {
    root,
    deps,
    deliver,
    prepareWithDelivery,
    transfers: () => transfers,
    reads: () => reads,
    snapshots: () => snapshots,
    restores: () => restores,
    execs: () => execs,
    published: () => published,
    events: () => events,
    lifecycle: () => lifecycle,
    snapshotFilters: () => snapshotFilters,
    countAttempts: () => countAttempts,
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
  liveHarnesses.push(harness);
  return harness;
};

export const cleanupSqlTestDeps = (): void => {
  for (const harness of liveHarnesses.splice(0)) {
    harness.dispose();
  }
};

export const sqlResult = (result: {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}) =>
  Stream.make(
    { kind: "stdout" as const, chunk: new TextEncoder().encode(result.stdout) },
    { kind: "stderr" as const, chunk: new TextEncoder().encode(result.stderr) },
    { exitCode: result.exitCode },
  );
