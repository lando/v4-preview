import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeTestDataMover } from "@lando/data-mover/testing";
import { makeLandoPaths } from "@lando/paths";
import { LandofileValidationError, ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  LandofileShape,
  LoadScopedLandofile,
  PortNumber,
  PortablePath,
  ProviderId,
  ServiceName,
  SnapshotInfo,
  appliedPlanRecord,
  planAppIdentity,
} from "@lando/sdk/schema";
import {
  AppPlanner,
  DataMover,
  EnvironmentValueResolver,
  EventService,
  InteractionService,
  PathsService,
  RuntimeCwd,
  RuntimeProviderRegistry,
  ServiceReadiness,
  StateStore,
  UserAppResolver,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeTestStateStore } from "@lando/state-store/testing";
import { DateTime, Effect, Layer, Schema, Stream } from "effect";
import { runDbCommand } from "../src/command-runtime.ts";
import { familyFromServiceType } from "../src/families.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const series = (image: string) =>
  ({
    label: "MySQL",
    target: PortablePath.make("/var/lib/mysql"),
    series: { image, depth: 2, records: [], upgrade: "in-place" as const },
    refusals: [],
  }) as const;

test("SQL commands plan desired state as existing so a create-only stop signal does not hide it", async () => {
  const root = mkdtempSync(join(tmpdir(), "lando-sql-plan-purpose-"));
  roots.push(root);
  const providerId = ProviderId.make("test");
  const serviceName = ServiceName.make("database");
  const identity = planAppIdentity({ root: AbsolutePath.make(root) });
  const services = {
    database: makeServicePlanFixture({
      name: serviceName,
      type: "mysql:8.0",
      serviceTypeId: "mysql",
      provider: providerId,
      artifact: { kind: "ref", ref: "mysql:8.0" },
      mounts: [
        {
          type: "volume",
          store: "sql-app_database_data",
          target: PortablePath.make("/var/lib/mysql"),
          readOnly: false,
        },
      ],
      endpoints: [
        {
          kind: "published",
          port: 3306,
          protocol: "tcp",
          name: "database",
          publication: { hostPort: 3306 },
        },
      ],
      extensions: {},
      connection: {
        family: familyFromServiceType("mysql:8.0") ?? "mysql",
        port: PortNumber.make(3306),
        creds: { user: "lando", password: "test-only", database: "sql-app" },
      },
      dataVersion: series("8.0"),
    }),
  };
  const applied: AppPlan = makeAppPlanFixture({
    id: AppId.make("sql-app"),
    name: "sql-app",
    slug: "sql-app",
    root: AbsolutePath.make(root),
    identity,
    provider: providerId,
    services,
    primaryService: undefined,
  });
  const desired = {
    ...applied,
    valueModel: 1 as const,
    services: {
      ...services,
      database: { ...services.database, dataVersion: series("8.0") },
    },
  };
  const recorded = appliedPlanRecord(applied);
  const snapshot = SnapshotInfo.make({
    owner: identity,
    id: "snap-1",
    store: { app: AppId.make("sql-app"), store: "sql-app_database_data" },
    digest: "sha256:test",
    sizeBytes: 12,
    createdAt: DateTime.makeUnsafe("2026-09-11T00:00:00Z"),
    metadata: {
      service: serviceName,
      volumeInstanceId: "volume-instance:sql-app_database_data",
      family: "mysql",
      version: "8.0",
      dataVersion: { label: "MySQL", series: "8.0", source: "record" },
      imageIdentity: "sha256:mysql-runtime",
      recoveryReason: "manual",
    },
  });
  const rejected = new LandofileValidationError({
    message: "Lando cannot deliver SIGCHLD to a supervised service as its stop signal.",
    remediation: "Use a signal name such as SIGTERM, or remove the key.",
    file: join(root, ".lando.yml"),
    issues: [{ path: ["services", "app", "stop_signal"], message: "reserved stop signal" }],
  });
  const provider = {
    ...TestRuntimeProvider,
    id: "test",
    capabilities: {
      ...TestRuntimeProvider.capabilities,
      composeSpec: "native" as const,
      composeKnobs: { supported: ["stop_signal" as const] },
    },
    observeVolume: () =>
      Effect.succeed({
        ref: { app: AppId.make("sql-app"), store: "sql-app_database_data" },
        identity: {
          coordinationKey: "daemon:sql-app_database_data",
          nativeName: "sql-app_database_data",
          generation: "volume-instance:sql-app_database_data",
          ownerRoot: AbsolutePath.make(root),
          origin: "created" as const,
        },
        provenance: "known" as const,
      }),
    inspect: () =>
      Effect.fail(
        new ProviderUnavailableError({
          providerId: "test",
          operation: "inspect",
          message: "Reached the runtime provider after planning existing state.",
          remediation: "Retry when the provider answers.",
        }),
      ),
  };
  const landofile = LoadScopedLandofile.make({
    stage: "load-scoped",
    document: Schema.decodeUnknownSync(LandofileShape)({
      name: "sql-app",
      services: { database: { type: "mysql:8.0" } },
    }),
    pendingSites: [],
    context: { appRoot: AbsolutePath.make(root), env: {} },
  });
  const unused = Effect.die("unused test service method");
  const stateStore = makeTestStateStore();
  const layers = Layer.mergeAll(
    Layer.succeed(
      ServiceReadiness,
      ServiceReadiness.of({
        wait: () => Effect.void,
      }),
    ),
    Layer.succeed(UserAppResolver, {
      current: Effect.succeed(landofile),
      load: () => Effect.succeed(landofile),
    }),
    Layer.succeed(
      RuntimeProviderRegistry,
      makeTestRuntimeProviderRegistry({
        list: Effect.succeed([providerId]),
        appliedPlansFor: () => Effect.succeed([recorded]),
        readAppliedPlanStrict: () => Effect.succeed(recorded),
        resolveAppliedPlan: () => Effect.succeed(recorded),
        select: () => Effect.succeed(provider),
      }),
    ),
    Layer.succeed(
      DataMover,
      DataMover.of({
        ...makeTestDataMover().service,
        resolveSnapshot: () => Effect.succeed(snapshot),
      }),
    ),
    Layer.succeed(EnvironmentValueResolver, {
      openSession: () =>
        Effect.succeed({
          resolveEnvironment: (environment: Readonly<Record<string, unknown>>) =>
            Effect.succeed(
              Object.fromEntries(Object.entries(environment).map(([key, value]) => [key, String(value)])),
            ),
        }),
    }),
    Layer.succeed(InteractionService, {
      id: "test",
      isInteractive: Effect.succeed(false),
      prompt: () => unused,
      promptAll: () => unused,
      confirm: () => unused,
      select: () => unused,
      secret: () => unused,
    }),
    Layer.succeed(
      EventService,
      EventService.of({
        publish: () => Effect.void,
        subscribe: () => Stream.empty,
        subscribeQueue: unused,
        subscribeWithHistory: () => unused,
        waitFor: () => unused,
        waitForAny: () => unused,
        query: () => Effect.succeed([]),
      }),
    ),
    Layer.succeed(PathsService, makeLandoPaths({ userDataRoot: join(root, "data"), env: {} })),
    Layer.succeed(RuntimeCwd, AbsolutePath.make(root)),
    Layer.succeed(StateStore, stateStore.service),
    PrivateFileAccessService.layer,
    Layer.succeed(
      AppPlanner,
      AppPlanner.of({
        plan: (_landofile, options) =>
          options.purpose === "existing" ? Effect.succeed(desired) : Effect.fail(rejected),
      }),
    ),
  );
  // When
  const outcome = await Effect.runPromise(
    runDbCommand({ action: "restore", yes: true, snapshotId: "snap-1" }).pipe(
      Effect.result,
      Effect.provide(layers),
      Effect.scoped,
    ),
  );
  // Then the command planned existing state and reached runtime inspection, not a create-purpose refusal
  expect(outcome).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "ProviderUnavailableError",
      operation: "inspect",
      message: expect.stringContaining("Reached the runtime provider"),
    },
  });
});
