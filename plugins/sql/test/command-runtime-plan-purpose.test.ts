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
  LoadScopedLandofile,
  NamedLandofile,
  PortNumber,
  PortablePath,
  ProviderId,
  type ServiceDataVersion,
  ServiceName,
  SnapshotInfo,
  appliedPlanRecord,
  planAppIdentity,
} from "@lando/sdk/schema";
import {
  AppPlanner,
  type ArtifactLookupSpec,
  type ArtifactPullSpec,
  CommandConfirmation,
  DataMover,
  EnvironmentValueResolver,
  EventService,
  PathsService,
  RuntimeCwd,
  RuntimeProviderRegistry,
  ServiceReadiness,
  StateStore,
  UserAppResolver,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeExecutableAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeTestStateStore } from "@lando/state-store/testing";
import { DateTime, Effect, Layer, Schema, Stream } from "effect";
import { runDbCommand } from "../src/command-runtime.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const scenarios = ["restore", "idle catalog", "foreign catalog", "reachable catalog"] as const;

test.each(scenarios)("%s resolves desired series without create planning", async (scenario) => {
  const root = mkdtempSync(join(tmpdir(), "lando-sql-plan-purpose-"));
  roots.push(root);
  const providerId = ProviderId.make("test");
  const serviceName = ServiceName.make("database");
  const identity = planAppIdentity({ root: AbsolutePath.make(root) });
  const database = (stated: { readonly image?: string }) => ({
    database: makeServicePlanFixture({
      name: serviceName,
      type: "mysql:8.0",
      serviceTypeId: "mysql",
      provider: providerId,
      artifact: { kind: "ref", ref: "mysql:latest" },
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
        family: "mysql",
        port: PortNumber.make(3306),
        creds: { user: "lando", password: "test-only", database: "sql-app" },
      },
      dataVersion: {
        label: "MySQL",
        target: PortablePath.make("/var/lib/mysql"),
        series: {
          imageVersion: { env: "MYSQL_VERSION", pattern: String.raw`^(\d+\.\d+)` },
          ...stated,
          depth: 2,
          records: [],
          upgrade: "in-place",
        },
        refusals: [],
      } satisfies ServiceDataVersion,
    }),
  });
  const desired = makeExecutableAppPlanFixture({
    id: AppId.make("sql-app"),
    name: "sql-app",
    slug: "sql-app",
    root: AbsolutePath.make(root),
    identity,
    provider: providerId,
    services: database({}),
    primaryService: undefined,
  });
  const engine = {
    fingerprint: `podman-storage-v1:${"a".repeat(64)}`,
    endpoint: "unix:///managed/podman.sock",
  };
  const recorded = appliedPlanRecord({
    ...desired,
    services: database({ image: "8.0" }),
    ...(scenario === "restore" ? {} : { engineIdentity: engine }),
  });
  const pulls: ArtifactPullSpec[] = [];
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
    id: providerId,
    ...(scenario === "restore"
      ? {}
      : {
          engineIdentity: engine,
          readEngineIdentity: Effect.succeed(
            scenario === "idle catalog"
              ? undefined
              : scenario === "foreign catalog"
                ? { ...engine, fingerprint: `podman-storage-v1:${"b".repeat(64)}` }
                : engine,
          ),
          getStatus: Effect.succeed({ state: "idle" as const }),
          ensureReady: Effect.die("Catalog listing must not prepare the runtime."),
        }),
    findArtifact: ({ ref }: ArtifactLookupSpec) =>
      Effect.succeed({ providerId, ref, imageId: "sha256:mysql-runtime" }),
    pullArtifact: (spec: ArtifactPullSpec) => {
      pulls.push(spec);
      return Effect.succeed({
        providerId,
        ref: spec.ref,
        imageId: "sha256:mysql-runtime",
        env: { MYSQL_VERSION: "8.0.46-1.el9" },
      });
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
          message: "The runtime provider is unavailable.",
          remediation: "Retry when the provider answers.",
        }),
      ),
  };
  const landofile = LoadScopedLandofile.make({
    stage: "load-scoped",
    document: Schema.decodeUnknownSync(NamedLandofile)({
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
          resolveSecretFiles: () => Effect.succeed([]),
          resolveBuildSecrets: () => Effect.succeed([]),
          resolveEnvironment: (environment: Readonly<Record<string, unknown>>) =>
            Effect.succeed(
              Object.fromEntries(Object.entries(environment).map(([key, value]) => [key, String(value)])),
            ),
        }),
    }),
    Layer.succeed(CommandConfirmation, { require: () => Effect.void }),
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
  if (scenario !== "restore") {
    const listed = await Effect.runPromise(
      runDbCommand({ action: "snapshots" }).pipe(Effect.provide(layers)),
    );
    expect(listed).toMatchObject({
      restoreMatch: scenario === "reachable catalog" ? "image" : "version-series",
    });
    expect(pulls).toEqual([]);
    return;
  }
  // When
  const outcome = await Effect.runPromise(
    runDbCommand({ action: "restore", snapshotId: "snap-1" }).pipe(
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
    },
  });
  expect(pulls).toEqual([{ ref: "mysql:latest", policy: "missing", readEnv: ["MYSQL_VERSION"] }]);
});
