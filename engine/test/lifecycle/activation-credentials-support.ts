import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import {
  type AppPlan,
  type DatabaseConnection,
  PortNumber,
  PortablePath,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import {
  type EnvironmentValueResolverSession,
  PathsService,
  type RuntimeProviderShape,
  StateStore,
  type StateStoreShape,
} from "@lando/sdk/services";
import { TestRuntimeProvider, makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Stream } from "effect";
import { makeActivationCredentialWorker } from "../../src/lifecycle/activation-credentials.ts";
import { withPlanVolumeCoordination } from "../../src/lifecycle/volume-coordination.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
import * as Events from "../../src/services/event-service.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { plan, web } from "../operations/start-progress-topology-support.ts";

export const activation = (
  family: DatabaseConnection["family"],
  options: {
    readonly userDataRoot?: string;
    readonly privateFileAccess?: boolean;
    readonly authorOwned?: boolean;
    readonly database?: string;
    readonly password?: string;
    readonly redaction?: ReturnType<typeof makeRedactionService>;
    readonly built?: boolean;
    readonly inspectContainerId?: () => string;
    readonly inspectExited?: () => boolean;
    readonly restart?: string;
    readonly generation?: () => string;
    readonly rootPassword?: string;
    readonly stateStore?: (store: StateStoreShape) => StateStoreShape;
    readonly resolveEnvironment?: EnvironmentValueResolverSession["resolveEnvironment"];
  } = {},
) => {
  const store = `${family}-data`;
  const catalog = {
    postgres: { image: "postgres:16", mount: "/var/lib/postgresql/data", port: 5432, user: "app_user" },
    mssql: {
      image: "mcr.microsoft.com/mssql/server:2022-latest",
      mount: "/var/opt/mssql",
      port: 1433,
      user: "sa",
    },
    mongodb: { image: "mongo:7", mount: "/data/db", port: 27017, user: "app_user" },
    mysql: { image: "mysql:8.0", mount: "/var/lib/mysql", port: 3306, user: "app_user" },
    mariadb: { image: "mariadb:10.11", mount: "/var/lib/mysql", port: 3306, user: "app_user" },
  }[family];
  const { command: _command, sqlite: _sqlite, nonSqlCreds: _nonSqlCreds, ...base } = web;
  const db: ServicePlan = makeServicePlanFixture({
    ...base,
    extensions: options.authorOwned
      ? {}
      : {
          "@lando/core/catalog-database": catalog.image,
          ...(options.restart === undefined ? {} : { compose: { restart: options.restart } }),
        },
    type: family,
    serviceTypeId: family,
    artifact: {
      kind: "ref",
      ref: options.built ? "local/custom-database:fixture" : catalog.image,
      ...(options.built ? { origin: "build" as const } : {}),
    },
    mounts: [
      {
        type: "volume",
        store,
        target: PortablePath.make(catalog.mount),
        readOnly: false,
      },
    ],
    endpoints: [],
    connection: {
      family,
      port: PortNumber.make(catalog.port),
      creds: {
        user: catalog.user,
        password: options.password ?? "FixturePassword1!",
        database: options.database ?? "appdb",
        ...(options.rootPassword === undefined ? {} : { rootPassword: options.rootPassword }),
      },
    },
  });
  const target: AppPlan = makeAppPlanFixture({
    ...plan,
    stores: [{ name: store, kind: "data", scope: "service" }],
    services: { [db.name]: db },
    primaryService: plan.primaryService,
  });
  const calls = { inspect: 0, volume: 0, exec: 0 };
  const physical = {
    nativeName: store,
    ownerRoot: target.root,
    generation: "fixture-generation",
    coordinationKey: "fixture-volume-key",
    origin: "created" as const,
  };
  const provider: RuntimeProviderShape = {
    ...TestRuntimeProvider,
    capabilities: { ...TestRuntimeProvider.capabilities, serviceExec: true },
    inspect: () =>
      Effect.sync(() => {
        calls.inspect++;
        return {
          app: target.id,
          appRoot: target.root,
          providerId: target.provider,
          service: db.name,
          containerId: options.inspectContainerId?.() ?? "native-db",
          ...(options.inspectExited?.() === true
            ? { status: "exited" as const, exitCode: 1 }
            : { status: "running" as const }),
          publications: { status: "unknown" as const },
        };
      }),
    observeBoundVolume: () =>
      Effect.sync(() => {
        calls.volume++;
        return {
          ref: { app: target.id, store },
          identity: { ...physical, generation: options.generation?.() ?? physical.generation },
        };
      }),
    observeVolume: () => Effect.die("Unbound volume observation is not a credential capability"),
    locateVolume: () =>
      Effect.succeed({
        nativeName: store,
        coordinationKey: physical.coordinationKey,
        identity: physical,
      }),
    execStream: () => {
      calls.exec++;
      return Stream.make(
        { kind: "stdout" as const, chunk: new TextEncoder().encode("lando-matched\n") },
        { exitCode: 0 },
      );
    },
  };
  let warnings = makeCommandWarnings();
  // Each command invocation collects its own warnings; one collector dedupes a repeat.
  const nextInvocation = (collector = makeCommandWarnings()) => {
    warnings = collector;
    return warnings;
  };
  const paths =
    options.userDataRoot === undefined
      ? makeLandoPaths()
      : makeLandoPaths({
          env: {},
          sources: { user: false, env: false },
          userDataRoot: options.userDataRoot,
          userCacheRoot: join(options.userDataRoot, "cache"),
          userConfRoot: join(options.userDataRoot, "conf"),
          systemPluginRoot: join(options.userDataRoot, "plugins"),
        });
  const testStore = makeTestStateStore();
  const stateStore = options.stateStore?.(testStore.service) ?? testStore.service;
  const withServices = <A, E, R>(effect: Effect.Effect<A, E, R>, suppliedStore = stateStore) =>
    effect.pipe(
      Effect.scoped,
      Effect.provideService(PathsService, paths),
      Effect.provideService(RedactionService, options.redaction ?? makeRedactionService()),
      Effect.provideService(StateStore, suppliedStore),
      Effect.provideService(CommandWarnings, warnings),
      // The real event service is the invocation's only admission point.
      Effect.provide(Events.layerRuntime),
      (effect) =>
        options.privateFileAccess ? Effect.provide(effect, PrivateFileAccessService.layer) : effect,
    );
  const makeWorker = (
    previousPlan: AppPlan | undefined,
    execStream = provider.execStream,
    desiredPlan?: AppPlan,
  ) =>
    makeActivationCredentialWorker({
      plan: target,
      previousPlan,
      desiredPlan,
      provider: { ...provider, execStream },
      session: {
        resolveSecretFiles: () => Effect.succeed([]),
        resolveBuildSecrets: () => Effect.succeed([]),
        resolveEnvironment:
          options.resolveEnvironment ??
          ((env) =>
            Effect.succeed(
              Object.fromEntries(
                Object.entries(env).filter(
                  (entry): entry is [string, string] => typeof entry[1] === "string",
                ),
              ),
            )),
      },
    });
  const runEffect = (
    action: "kept" | "started" | "created" | "replaced",
    execStream = provider.execStream,
    fresh = false,
    previousPassword?: string | null,
  ) => {
    const previousPlan =
      previousPassword === null
        ? undefined
        : previousPassword === undefined || db.connection === undefined
          ? target
          : {
              ...target,
              services: {
                [db.name]: {
                  ...db,
                  connection: {
                    ...db.connection,
                    creds: { ...db.connection.creds, password: previousPassword },
                  },
                },
              },
            };
    return withServices(
      makeWorker(previousPlan, execStream).pipe(
        Effect.flatMap((worker) => {
          if (worker === undefined) return Effect.succeed([]);
          return worker
            .finish({
              changed: action !== "kept",
              services: { [db.name]: { action } },
              ...(fresh
                ? {
                    createdVolumes: [
                      { nativeName: store, ownerRoot: target.root, generation: "fixture-generation" },
                    ],
                  }
                : {}),
            })
            .pipe(Effect.map(({ credentialChanges }) => credentialChanges));
        }),
      ),
    );
  };
  const run = (...args: Parameters<typeof runEffect>) => Effect.runPromise(runEffect(...args));
  const gated = (
    options: {
      readonly containerId?: string;
      readonly secondContainerId?: string;
      readonly coordinationKey?: string;
      readonly desiredPlan?: AppPlan;
      readonly previousPlan?: AppPlan;
      readonly store?: StateStoreShape;
      readonly execStream?: RuntimeProviderShape["execStream"];
    } = {},
  ) =>
    withServices(
      Effect.gen(function* () {
        const worker = yield* makeWorker(options.previousPlan, options.execStream, options.desiredPlan);
        if (worker === undefined) throw new TypeError("Expected the activation credential worker");
        const attempts = yield* withPlanVolumeCoordination({
          plan: target,
          provider:
            options.coordinationKey === undefined
              ? provider
              : {
                  ...provider,
                  locateVolume: () =>
                    Effect.succeed({ nativeName: store, coordinationKey: options.coordinationKey ?? "" }),
                },
          stateStore,
          body: () =>
            Effect.forEach(["client-one", "client-two"], (name, index) =>
              worker.continueHealthyDependency({
                consumer: ServiceName.make(name),
                dependency: db.name,
                containerId:
                  (index === 1 ? options.secondContainerId : undefined) ?? options.containerId ?? "native-db",
                createdVolumes: [],
              }),
            ),
        });
        const { credentialChanges: changes } = yield* worker.finish({
          changed: false,
          services: { [db.name]: { action: "kept" } },
        });
        return { attempts, changes };
      }),
      options.store,
    );
  const runGated = (options?: Parameters<typeof gated>[0]) => Effect.runPromise(gated(options));
  return {
    run,
    runEffect,
    runGated,
    gated,
    calls,
    warnings,
    nextInvocation,
    db,
    target,
    provider,
    withServices,
    stateStore,
    testStore,
  };
};
