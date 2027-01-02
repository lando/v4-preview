import { afterEach, expect, test } from "bun:test";
import { makeTestDataMover } from "@lando/data-mover/testing";
import { makeLandoPaths } from "@lando/paths";
import { SqlCommandFailedError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  LoadScopedLandofile,
  NamedLandofile,
  PortNumber,
  PortablePath,
  ServiceName,
  appliedPlanRecord,
} from "@lando/sdk/schema";
import {
  CommandConfirmation,
  DataMover,
  EnvironmentValueResolver,
  EventService,
  PathsService,
  RuntimeCwd,
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  ServiceReadiness,
  StateStore,
  UserAppResolver,
} from "@lando/sdk/services";
import {
  makeServicePlanFixture,
  makeTestRuntimeProvider,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Layer, Result, Schema, Stream } from "effect";
import { spec } from "../src/commands/seed.ts";
import { cleanupSqlTestDeps, makeSqlTestDeps, sqlResult } from "./support/fakes.ts";
import { MYSQL_8_4 } from "./support/mysql-servers.ts";
import { sourcePlan } from "./support/source-plan.ts";

afterEach(cleanupSqlTestDeps);

const sourceScenarios = ["source query fails", "source engine changed"] as const;

test.each(sourceScenarios)("db:seed when the %s", async (scenario) => {
  const fixture = makeSqlTestDeps({ password: "target-secret" });
  const engine = (marker: "a" | "b") => ({
    fingerprint: `podman-storage-v1:${marker.repeat(64)}`,
    endpoint: "unix:///managed/podman.sock",
  });
  const engineIdentity = engine("a");
  let currentEngine = engineIdentity;
  const origin = appliedPlanRecord({ ...sourcePlan("/shop", "mysql:8.4", ["reports"]), engineIdentity });
  const database = ServiceName.make("database");
  const target = appliedPlanRecord({
    ...sourcePlan(fixture.root),
    id: AppId.make("sql-app"),
    name: "sql-app",
    engineIdentity,
    services: {
      [database]: makeServicePlanFixture({
        name: database,
        provider: origin.provider,
        type: "mysql:8.4",
        mounts: [
          {
            type: "volume",
            store: "sql-app_database_data",
            target: PortablePath.make("/var/lib/mysql"),
            readOnly: false,
          },
        ],
        connection: {
          family: "mysql",
          port: PortNumber.make(3306),
          creds: { user: "target-user", database: "target-db", password: "target-secret" },
        },
      }),
    },
  });
  const provider: RuntimeProviderShape = {
    ...makeTestRuntimeProvider(),
    id: origin.provider,
    engineIdentity,
    readEngineIdentity: Effect.sync(() => currentEngine),
    inspect: ({ app, service }) =>
      Effect.succeed({
        app,
        service,
        providerId: origin.provider,
        status: "running",
        publications: { status: "unknown" },
      }),
    execStream: (selected, request) =>
      Stream.suspend(() => {
        if (
          selected.app === origin.id &&
          selected.plan?.root === origin.root &&
          selected.service === "reports" &&
          request.env?.MYSQL_PWD === "source-secret" &&
          request.command.includes("source-db") &&
          request.command.some((arg) => arg.includes("@@session.collation_database"))
        ) {
          return sqlResult({
            stdout: "not safe to retain",
            exitCode: 2,
            stderr: "ERROR 1049: Unknown database 'source-db' as source-secret\n",
          });
        }
        if (
          selected.app === target.id &&
          request.env?.MYSQL_PWD === "target-secret" &&
          request.command.some((arg) => arg.includes("COLLATION_CHARACTER_SET_APPLICABILITY"))
        )
          return sqlResult({ stdout: MYSQL_8_4, exitCode: 0, stderr: "" });
        throw new Error(`Unexpected database command for ${selected.app}/${selected.service}`);
      }),
  };
  const mover = makeTestDataMover();
  const unused = Effect.die("unused test service method");
  const layers = Layer.mergeAll(
    Layer.succeed(ServiceReadiness, { wait: () => Effect.void }),
    Layer.succeed(UserAppResolver, {
      current: Effect.succeed(
        LoadScopedLandofile.make({
          stage: "load-scoped",
          pendingSites: [],
          context: { appRoot: target.root, env: {} },
          document: Schema.decodeUnknownSync(NamedLandofile)({
            name: target.name,
            services: { database: { type: "mysql:8.4" } },
          }),
        }),
      ),
      load: () => unused,
    }),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        select: () => Effect.succeed(provider),
        resolveAppliedPlan: () => Effect.succeed(target),
        readAppliedPlanStrict: ({ id }) =>
          Effect.sync(() => {
            if (id !== origin.id) return target;
            if (scenario === "source engine changed") currentEngine = engine("b");
            return origin;
          }),
      }),
    ),
    Layer.succeed(DataMover, mover.service),
    Layer.succeed(EnvironmentValueResolver, fixture.deps.environmentResolver),
    Layer.succeed(CommandConfirmation, { require: () => Effect.void }),
    Layer.succeed(EventService, {
      publish: () => Effect.void,
      subscribe: () => Stream.empty,
      subscribeQueue: unused,
      subscribeWithHistory: () => unused,
      waitFor: () => unused,
      waitForAny: () => unused,
      query: () => Effect.succeed([]),
    }),
    Layer.succeed(PathsService, makeLandoPaths()),
    Layer.succeed(RuntimeCwd, AbsolutePath.make(fixture.root)),
    Layer.succeed(StateStore, makeTestStateStore().service),
    Layer.succeed(PrivateFileAccessService, fixture.deps.privateFileAccess),
  );

  const result = await Effect.runPromise(
    spec
      .run({
        argv: [],
        parsedArgv: [],
        flags: { "from-app": origin.id, "from-service": "reports" },
        args: {},
      })
      .pipe(Effect.provide(layers), Effect.result),
  );

  expect(await Effect.runPromise(mover.reads())).toEqual([]);
  expect(await Effect.runPromise(mover.transfers())).toEqual([]);
  if (scenario === "source engine changed") {
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "AppPlacementError", app: { id: origin.id } },
    });
    return;
  }
  if (!Result.isFailure(result)) throw new Error("Expected the source database defaults query to fail");
  if (!(result.failure instanceof SqlCommandFailedError))
    throw new Error("Unexpected seed failure", { cause: result.failure });
  expect(result.failure).toMatchObject({
    service: "reports",
    exitCode: 2,
    stderrTail: "ERROR 1049: Unknown database 'source-db' as [redacted]\n",
    remediation: expect.stringContaining("lando db:seed"),
  });
  expect(JSON.stringify(result.failure)).not.toContain("not safe to retain");
});
