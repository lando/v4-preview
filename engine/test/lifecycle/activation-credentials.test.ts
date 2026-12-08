import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { databaseAdminSeedPath, makeLandoPaths } from "@lando/paths";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { FailureRoleAnnotation, mergeFailure, taggedErrorJson } from "@lando/sdk/command-result";
import { ProviderInternalError, StateStoreError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  type AppPlan,
  PortNumber,
  PortablePath,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import {
  type CommandSpec,
  EnvironmentValueResolver,
  type EnvironmentValueResolverSession,
  PathsService,
  type RuntimeProviderShape,
  StateStore,
  type StateStoreShape,
  physicalVolumeLockKey,
} from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Cause, Context, Deferred, Effect, Exit, Fiber, Stream } from "effect";
import { TestClock } from "effect/testing";
import { applyActivation } from "../../src/lifecycle/activation-apply.ts";
import {
  attemptActivationCredential,
  boundCredentialAttempt,
  credentialBudgetMs,
} from "../../src/lifecycle/activation-credential-attempt.ts";
import { makeActivationCredentialWorker } from "../../src/lifecycle/activation-credentials.ts";
import {
  readCredentialConvergenceFailures,
  recordCredentialConvergence,
} from "../../src/lifecycle/credential-convergence-failures.ts";
import { HostMountPoints } from "../../src/lifecycle/host-mount-points.ts";
import { routeOwnerFromPlan } from "../../src/lifecycle/route-owner.ts";
import { prepareServiceCertificates } from "../../src/lifecycle/service-certificates.ts";
import { withPlanVolumeCoordination } from "../../src/lifecycle/volume-coordination.ts";
import { prepareProvider } from "../../src/providers/prepared.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";
import * as Events from "../../src/services/event-service.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { plan, web } from "../operations/start-progress-topology-support.ts";
import { execUnavailable, mssqlExec } from "./mssql-exec-support.ts";

const activation = (
  family: "postgres" | "mssql" | "mongodb",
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
  }[family];
  const { command: _command, sqlite: _sqlite, nonSqlCreds: _nonSqlCreds, ...base } = web;
  const db: ServicePlan = {
    ...base,
    extensions: options.authorOwned
      ? {}
      : {
          "@lando/core/catalog-database": catalog.image,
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
      },
    },
  };
  const target: AppPlan = {
    ...plan,
    stores: [{ name: store, kind: "data", scope: "service" }],
    services: { [db.name]: db },
  };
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
          identity: physical,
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

test("initializes a kept standalone catalog database after an unrecorded failed first apply", async () => {
  const { run, calls } = activation("postgres");
  await run("kept", undefined, false, null);
  expect(calls.exec).toBe(1);
});

test.each(["continuation", "exec", "volume-binding", "paths", "redaction"] as const)(
  "refuses unsafe database-gated apply without %s",
  async (missing) => {
    const fixture = activation("postgres");
    const client = ServiceName.make("client");
    const target: AppPlan = {
      ...fixture.target,
      services: {
        ...fixture.target.services,
        [client]: {
          ...web,
          name: client,
          dependsOn: [{ service: fixture.db.name, condition: "service_healthy", required: true }],
        },
      },
    };
    const { observeBoundVolume, healthyDependencyContinuation, ...unbound } = fixture.provider;
    let applied = false;
    const provider = await Effect.runPromise(
      prepareProvider({
        ...unbound,
        ...(missing === "continuation" || healthyDependencyContinuation === undefined
          ? {}
          : { healthyDependencyContinuation }),
        ...(missing === "volume-binding" || observeBoundVolume === undefined ? {} : { observeBoundVolume }),
        capabilities: { ...fixture.provider.capabilities, serviceExec: missing !== "exec" },
        apply: () =>
          Effect.sync(() => {
            applied = true;
            return { changed: true };
          }),
      }),
    );
    const { certificates } = await Effect.runPromise(prepareServiceCertificates(target));
    const checked = Effect.result(
      applyActivation({
        plan: target,
        provider,
        certificates,
        reconcile: false,
        environment: { resolveEnvironment: () => Effect.succeed({}) },
      }),
    ).pipe(
      Effect.provide(HostMountPoints.layer),
      Effect.provideService(StateStore, fixture.stateStore),
      Effect.provideService(EnvironmentValueResolver, {
        openSession: () => Effect.die("unexpected session"),
      }),
    );
    const withPaths =
      missing === "paths" ? checked : checked.pipe(Effect.provideService(PathsService, makeLandoPaths()));
    const outcome = await Effect.runPromise(
      missing === "redaction"
        ? withPaths
        : withPaths.pipe(Effect.provideService(RedactionService, makeRedactionService())),
    );
    expect(outcome).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "ProviderCapabilityError",
        operation: "database-credential-convergence",
        details: { service: client, dependency: fixture.db.name },
      },
    });
    expect(applied).toBe(false);
  },
);

test("proves a kept database once for two consumers on a cold retry with no applied plan", async () => {
  const { runGated, calls } = activation("postgres");
  expect(await runGated()).toEqual({ attempts: [undefined, undefined], changes: [] });
  expect(calls).toEqual({ inspect: 1, volume: 1, exec: 1 });
});

test.each([false, true])(
  "retained storage does not suggest explicit repair after administrator authorization fails (recorded: %s)",
  async (recorded) => {
    const { runGated, target } = activation("mssql");
    const { attempts } = await runGated({
      ...(recorded ? { previousPlan: target } : {}),
      execStream: () =>
        Stream.make({ kind: "stdout", chunk: new TextEncoder().encode("0\n0\n") }, { exitCode: 0 }),
    });
    expect(attempts[0]).toMatchObject({
      _tag: "ServiceStartError",
      details: { reason: "insufficient-privilege" },
    });
    expect(attempts[0]?.remediation).not.toContain("db:creds:apply");
  },
);

test("does not make credential gate decisions for an author-owned database", async () => {
  const { runGated, calls } = activation("postgres", { authorOwned: true });
  expect(await runGated({ secondContainerId: "other-native-db" })).toEqual({
    attempts: [undefined, undefined],
    changes: [],
  });
  expect(calls).toEqual({ inspect: 0, volume: 0, exec: 0 });
});

test.each(["desired", "retained"] as const)(
  "selected convergence does not touch storage shared by a %s sibling",
  async (view) => {
    const { target, db, runGated, calls } = activation("postgres");
    const sibling = ServiceName.make("sibling");
    const shared = {
      ...target,
      services: { ...target.services, [sibling]: { ...web, name: sibling, mounts: db.mounts } },
    };
    const unmounted = {
      ...target,
      services: { ...target.services, [sibling]: { ...web, name: sibling, mounts: [] } },
    };
    expect(
      await runGated({
        desiredPlan: view === "desired" ? shared : unmounted,
        previousPlan: view === "retained" ? shared : unmounted,
      }),
    ).toEqual({ attempts: [undefined, undefined], changes: [] });
    expect(calls).toEqual({ inspect: 0, volume: 0, exec: 0 });
  },
);

test.each([
  ["standalone", "missing"],
  ["optional", "missing"],
  ["required", "missing"],
  ["standalone", "unreadable"],
  ["optional", "unreadable"],
  ["required", "unreadable"],
] as const)(
  "a custom database build stays read-only for %s activation (receipt: %s)",
  async (edge, receipt) => {
    const fixture = activation("postgres", { built: true });
    const store: StateStoreShape = {
      ...fixture.stateStore,
      open: (spec) =>
        receipt === "unreadable" && spec.key === "artifact-build-results.bin"
          ? Effect.fail(
              new StateStoreError({ reason: "io", operation: "read", remediation: "Check permissions." }),
            )
          : fixture.stateStore.open(spec),
    };
    const client = ServiceName.make("client");
    const target: AppPlan =
      edge === "standalone"
        ? fixture.target
        : {
            ...fixture.target,
            services: {
              ...fixture.target.services,
              [client]: {
                ...web,
                name: client,
                dependsOn: [
                  { service: fixture.db.name, condition: "service_healthy", required: edge === "required" },
                ],
              },
            },
          };
    const commands: CommandSpec[] = [];
    const result = await Effect.runPromise(
      fixture.withServices(
        Effect.gen(function* () {
          const provider = yield* prepareProvider({
            ...fixture.provider,
            execStream: (_target, command) => {
              commands.push(command);
              return Stream.make(
                { kind: "stderr", chunk: new TextEncoder().encode('FATAL: database "appdb" does not exist') },
                { exitCode: 2 },
              );
            },
            apply: (_plan, options) =>
              Effect.gen(function* () {
                if (edge !== "standalone") {
                  if (options.continueHealthyDependency === undefined)
                    return yield* Effect.die("Expected a healthy dependency continuation");
                  const refusal = yield* options.continueHealthyDependency({
                    consumer: client,
                    dependency: fixture.db.name,
                    containerId: "native-db",
                    createdVolumes: [],
                  });
                  if (refusal !== undefined && edge === "required") return yield* refusal;
                }
                return {
                  changed: true,
                  services: { [fixture.db.name]: { action: edge === "standalone" ? "started" : "kept" } },
                };
              }),
          });
          const { certificates } = yield* prepareServiceCertificates(target);
          return yield* Effect.result(
            applyActivation({
              plan: target,
              previousPlan: target,
              provider,
              certificates,
              reconcile: false,
              environment: { resolveEnvironment: () => Effect.succeed({ PGPASSWORD: "FixturePassword1!" }) },
            }),
          );
        }).pipe(
          Effect.provide(HostMountPoints.layer),
          Effect.provideService(EnvironmentValueResolver, {
            openSession: () => Effect.die("unexpected session"),
          }),
        ),
        store,
      ),
    );
    const warnings = await Effect.runPromise(fixture.warnings.list);
    expect(fixture.calls).toEqual({ inspect: 0, volume: 0, exec: 0 });
    if (edge === "required") {
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "ServiceStartError", service: client, details: { reason: "unsupported-target" } },
      });
      expect(commands).toEqual([]);
      expect(warnings).toEqual([]);
    } else {
      expect(result).toMatchObject({ _tag: "Success", success: { changed: true } });
      expect(
        commands.map(({ command, stdin, stdinStream }) => [
          command.some((arg) => arg.includes("psql ") && arg.endsWith('"SELECT 1"')),
          command.at(-1),
          stdin,
          stdinStream,
        ]),
      ).toEqual([[true, "appdb", undefined, undefined]]);
      expect(warnings).toMatchObject([
        { code: "LANDO_DATABASE_MISSING", context: { service: fixture.db.name, login: "app" } },
      ]);
    }
  },
);

test.each([false, true])(
  "the activation deadline joins catalog provenance cleanup (defect: %s)",
  async (cleanupDefect) => {
    const fixture = activation("postgres", { built: true });
    const canary = "sensitive deadline cleanup payload";
    await Effect.runPromise(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const cleaning = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        const store: StateStoreShape = {
          ...fixture.stateStore,
          open: (spec) =>
            spec.key === "artifact-build-results.bin"
              ? Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.ensuring(
                    Deferred.succeed(cleaning, undefined).pipe(
                      Effect.andThen(Deferred.await(finish)),
                      Effect.andThen(cleanupDefect ? Effect.die(canary) : Effect.void),
                    ),
                  ),
                )
              : fixture.stateStore.open(spec),
        };
        const attempt = yield* Effect.forkChild(fixture.gated({ store }));
        yield* Deferred.await(started);
        yield* TestClock.adjust("12 seconds");
        yield* Deferred.await(cleaning);
        const pending = attempt.pollUnsafe() === undefined;
        yield* Deferred.succeed(finish, undefined);
        const settled = yield* Fiber.await(attempt);
        expect(pending).toBe(true);
        if (cleanupDefect) {
          if (Exit.isSuccess(settled)) throw new TypeError("Deadline discarded the cleanup failure");
          expect(
            settled.cause.reasons.map((reason) => ({
              tag: reason._tag,
              role: Context.getOrUndefined(Cause.reasonAnnotations(reason), FailureRoleAnnotation),
            })),
          ).toEqual([{ tag: "Die", role: "cleanup" }]);
          expect(Cause.pretty(settled.cause)).not.toContain(canary);
        } else {
          if (Exit.isFailure(settled)) throw new TypeError("Deadline unexpectedly failed");
          expect(settled.value.attempts[0]).toMatchObject({
            _tag: "ServiceStartError",
            details: { reason: "timeout", mutation: "none", completed: [] },
          });
        }
      }).pipe(Effect.provide(TestClock.layer())),
    );
  },
);

test("preserves and sanitizes mixed database exec failure causes instead of returning a gate verdict", async () => {
  const { gated } = activation("postgres");
  const canary = "sensitive provider payload";
  const error = new ProviderInternalError({
    providerId: plan.provider,
    operation: "exec",
    message: canary,
    remediation: canary,
  });
  const exit = await Effect.runPromiseExit(
    gated({
      execStream: () => Stream.failCause(mergeFailure(Cause.fail(error), Cause.die(canary), "cleanup")),
    }),
  );
  if (Exit.isSuccess(exit)) throw new TypeError("Expected the exceptional cause");
  expect(
    exit.cause.reasons.map((reason) => ({
      tag: reason._tag,
      role: Context.getOrUndefined(Cause.reasonAnnotations(reason), FailureRoleAnnotation),
    })),
  ).toEqual([
    { tag: "Fail", role: undefined },
    { tag: "Die", role: "cleanup" },
  ]);
  expect(Cause.pretty(exit.cause)).not.toContain(canary);
});

test.each(["Die", "Interrupt"] as const)(
  "propagates provenance cleanup %s with sanitized state failure reasons",
  async (tag) => {
    const { gated, stateStore, calls } = activation("postgres", { built: true });
    const canary = "sensitive provenance payload";
    const read = new StateStoreError({ reason: "io", operation: canary, remediation: canary });
    const exit = await Effect.runPromiseExit(
      gated({
        store: {
          ...stateStore,
          open: (spec) =>
            spec.key === "artifact-build-results.bin"
              ? Effect.failCause(
                  mergeFailure(
                    Cause.fail(read),
                    tag === "Die" ? Cause.die(canary) : Cause.interrupt(42),
                    "cleanup",
                  ),
                )
              : stateStore.open(spec),
        },
      }),
    );
    if (Exit.isSuccess(exit)) throw new TypeError("Expected provenance cleanup failure");
    expect(
      exit.cause.reasons.map((reason) => ({
        tag: reason._tag,
        role: Context.getOrUndefined(Cause.reasonAnnotations(reason), FailureRoleAnnotation),
      })),
    ).toEqual([
      { tag: "Fail", role: undefined },
      { tag, role: tag === "Die" ? "cleanup" : undefined },
    ]);
    expect(Cause.pretty(exit.cause)).not.toContain(canary);
    expect(calls.exec).toBe(0);
  },
);

test.each([
  {
    containerId: "swapped-db",
  },
  {
    coordinationKey: "other-held-volume",
  },
])("refuses inline credential exec on mismatched admission %o", async (options) => {
  const { runGated, calls, warnings, db } = activation("postgres");
  const { attempts } = await runGated(options);
  expect(attempts).toMatchObject([
    {
      _tag: "ServiceStartError",
      service: "client-one",
      details: { dependency: db.name, reason: "target-changed" },
    },
    {
      _tag: "ServiceStartError",
      service: "client-two",
      details: { dependency: db.name, reason: "target-changed" },
    },
  ]);
  for (const attempt of attempts) expect(attempt?.remediation).not.toContain("db:creds:apply");
  expect(calls.exec).toBe(0);
  expect((await Effect.runPromise(warnings.list)).map(({ code }) => code)).toEqual([
    "LANDO_DATABASE_CREDENTIAL_CONVERGENCE_FAILED",
  ]);
});

test.each([
  { action: "kept", expected: { inspect: 0, volume: 0, exec: 0 } },
  { action: "started", expected: { inspect: 1, volume: 1, exec: 1 } },
] as const)(
  "performs only the necessary credential I/O for a $action database",
  async ({ action, expected }) => {
    const { run, calls } = activation("postgres");
    expect(await run(action)).toEqual([]);
    expect(calls).toEqual(expected);
  },
);

test.each([
  {
    action: "started",
    stderr: 'FATAL: password authentication failed for user "app_user"',
    warning: "LANDO_DATABASE_CREDENTIALS_REJECTED",
  },
  { action: "replaced", stderr: 'FATAL: database "appdb" does not exist', warning: "LANDO_DATABASE_MISSING" },
  {
    action: "kept",
    previousPassword: "old-password",
    stderr: 'FATAL: password authentication failed for user "app_user"',
    warning: "LANDO_DATABASE_CREDENTIALS_REJECTED",
  },
  { action: "kept", stderr: "", warning: undefined },
] as const)("observes an unmanaged $action database only in activation scope ($warning)", async (fixture) => {
  const { run, calls, warnings } = activation("postgres", { authorOwned: true });
  const commands: string[] = [];
  expect(
    await run(
      fixture.action,
      (_target, options) => {
        commands.push(options.command.join(" "));
        return Stream.make(
          { kind: "stderr", chunk: new TextEncoder().encode(fixture.stderr) },
          { exitCode: 2 },
        );
      },
      false,
      "previousPassword" in fixture ? fixture.previousPassword : undefined,
    ),
  ).toEqual([]);
  expect(calls).toEqual({ inspect: 0, volume: 0, exec: 0 });
  expect(commands.map((command) => command.includes("SELECT 1"))).toEqual(
    fixture.warning === undefined ? [] : [true],
  );
  expect((await Effect.runPromise(warnings.list)).map(({ code }) => code)).toEqual(
    fixture.warning === undefined ? [] : [fixture.warning],
  );
});

test("waits for the final PostgreSQL listener before inspecting the administrator", async () => {
  const { run, warnings } = activation("postgres");
  let listenerChecks = 0;
  let prematureAdminChecks = 0;
  const reply = (stdout: string, exitCode = 0) =>
    Stream.make({ kind: "stdout" as const, chunk: new TextEncoder().encode(stdout) }, { exitCode });
  const changes = await run(
    "created",
    (_target, options) => {
      if (options.command.some((arg) => arg.includes("pg_isready"))) {
        listenerChecks++;
        return reply("", 2);
      }
      if (options.command.some((arg) => arg.includes("lando-matched")))
        return listenerChecks === 0 ? reply("", 2) : reply("lando-matched\n");
      if (options.command[0] === "psql") {
        prematureAdminChecks++;
        return Stream.make(
          {
            kind: "stderr",
            chunk: new TextEncoder().encode(
              'psql: error: connection to server on socket "/var/run/postgresql/.s.PGSQL.5432" failed: No such file or directory\n',
            ),
          },
          { exitCode: 2 },
        );
      }
      return reply("10.89.0.2\n");
    },
    true,
  );
  expect(prematureAdminChecks).toBe(0);
  expect(listenerChecks).toBe(1);
  expect(changes).toEqual([]);
  expect(await Effect.runPromise(warnings.list)).toEqual([]);
});

test("waits for the final MongoDB listener before inspecting the root catalog", async () => {
  const { run, warnings } = activation("mongodb");
  let listenerChecks = 0;
  let prematureCatalogReads = 0;
  const reply = (stdout: string, exitCode = 0) =>
    Stream.make({ kind: "stdout" as const, chunk: new TextEncoder().encode(stdout) }, { exitCode });
  await run(
    "created",
    (_target, options) => {
      if (options.command.some((arg) => arg.includes("container_address"))) {
        return ++listenerChecks === 1 ? reply("", 1) : reply("");
      }
      if (listenerChecks < 2) prematureCatalogReads++;
      const script = options.env?.LANDO_MONGO_EVAL ?? "";
      return reply(script.includes("ping:1") ? "{ ok: 1 }\n" : "1\n");
    },
    true,
  );

  expect(prematureCatalogReads).toBe(0);
  expect(listenerChecks).toBe(2);
  expect((await Effect.runPromise(warnings.list)).map(({ code }) => code)).toEqual([
    "LANDO_DATABASE_ADMIN_SEED_UNAVAILABLE",
  ]);
});

test.each([false, true])(
  "activation expiry reports write evidence (acknowledged: %s)",
  async (acknowledged) => {
    const { gated } = activation("mssql");
    await Effect.runPromise(
      Effect.gen(function* () {
        const preflight = yield* Deferred.make<void>();
        const wrote = yield* Deferred.make<void>();
        const pending = Stream.unwrap(Deferred.succeed(wrote, undefined).pipe(Effect.as(Stream.never)));
        const state = {
          databaseExists: false,
          ...(acknowledged ? { verificationResponse: pending } : { writeResponse: pending }),
        };
        const exec = mssqlExec(state);
        let delayed = 0;
        const attempt = yield* Effect.forkChild(
          gated({
            execStream: (target, command) => {
              if (delayed++ >= 2) return exec(target, command);
              return Stream.unwrap(
                Deferred.succeed(preflight, undefined).pipe(
                  Effect.andThen(Effect.sleep("10 seconds")),
                  Effect.as(exec(target, command)),
                ),
              );
            },
          }),
        );
        yield* Deferred.await(preflight);
        yield* TestClock.adjust("20 seconds");
        yield* Deferred.await(wrote);
        yield* TestClock.adjust("12 seconds");
        const { attempts } = yield* Fiber.join(attempt);
        expect(state.databaseExists).toBe(true);
        expect(taggedErrorJson(attempts[0])).toMatchObject({
          _tag: "ServiceStartError",
          details: {
            reason: "timeout-after-mutation",
            mutation: acknowledged ? "partial" : "possible",
            completed: acknowledged ? ["database"] : [],
          },
        });
      }).pipe(Effect.provide(TestClock.layer())),
    );
  },
);

test("converges after a transient preflight exec failure", async () => {
  const { run, warnings } = activation("mssql");
  const state = { databaseExists: false };
  const exec = mssqlExec(state);
  let available = false;
  const changes = await run("created", (target, options) => {
    if (available) return exec(target, options);
    available = true;
    return Stream.fail(execUnavailable);
  });

  expect(state.databaseExists).toBe(true);
  expect(changes).toEqual([{ service: "web", family: "mssql", changedMembers: ["database"] }]);
  expect((await Effect.runPromise(warnings.list)).map(({ code }) => code)).not.toContain(
    "LANDO_DATABASE_CREDENTIAL_CONVERGENCE_FAILED",
  );
});

test.each([
  { dispatched: false, retried: true, expected: { kind: "verified" } },
  {
    dispatched: true,
    retried: false,
    expected: { kind: "failed", failure: { reason: "apply", kind: "transient", mutation: "possible" } },
  },
] as const)(
  "a transient refusal of a read is retried only while no write was dispatched (dispatched: $dispatched)",
  async ({ dispatched, retried, expected }) => {
    const { target, db, provider, withServices } = activation("mssql");
    if (db.connection === undefined) throw new TypeError("Expected the fixture connection");
    const desired = db.connection;
    const exec = mssqlExec({ databaseExists: false });
    let refused = 0;
    const attempt = await Effect.runPromise(
      withServices(
        boundCredentialAttempt({
          providerId: provider.id,
          budgetMs: credentialBudgetMs("mssql"),
          work: (evidence) =>
            Effect.gen(function* () {
              // The read below is the first exec this attempt makes; only the evidence differs.
              if (dispatched)
                yield* evidence.run(
                  Effect.succeed({ stdout: "", stderr: "", exitCode: 1, state: "unverified" }),
                );
              return yield* attemptActivationCredential({
                plan: target,
                service: db,
                provider: {
                  ...provider,
                  execStream: (execTarget, options) => {
                    if (refused++ === 0) return sqlcmdReply(sqlServerLoginTimeout);
                    return exec(execTarget, options);
                  },
                },
                desired,
                session: resolvingSession,
                adminSeedRoot: "/nonexistent",
                mutationEvidence: evidence,
              });
            }),
        }),
      ),
    );

    expect(attempt).toMatchObject(expected);
    expect(refused > 1).toBe(retried);
  },
);

test("a refusal while verifying acknowledged writes reports the verify phase and is not retried", async () => {
  const { run, warnings } = activation("mssql");
  const state = {
    databaseExists: false,
    verificationResponse: sqlcmdReply(sqlServerLoginTimeout),
  };
  await run("created", mssqlExec(state));

  expect(await Effect.runPromise(warnings.list)).toMatchObject([
    { code: "LANDO_DATABASE_ADMIN_SEED_UNAVAILABLE" },
    {
      code: "LANDO_DATABASE_CREDENTIAL_CONVERGENCE_FAILED",
      context: { reason: "verify", kind: "transient", mutation: "partial", completed: "database" },
    },
  ]);
});

const sqlcmdReply = (stderr: string, exitCode = 1) =>
  Stream.make({ kind: "stderr" as const, chunk: new TextEncoder().encode(`${stderr}\n`) }, { exitCode });
const sqlServerLoginTimeout =
  "Sqlcmd: Error: Microsoft ODBC Driver 18 for SQL Server : Login timeout expired.\nSqlcmd: Error: Microsoft ODBC Driver 18 for SQL Server : TCP Provider: Error code 0x2749.";
const notReadyAdvice = "The database did not accept connections in time.";

/** Drives the probe's retry delays under the test clock until the gated start settles. */
const settleUnderTestClock = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(effect);
    // Give host I/O such as stdin reads and cold module loads a real tick before each clock step.
    for (let step = 0; step < 2_000 && fiber.pollUnsafe() === undefined; step++) {
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1)));
      yield* TestClock.adjust("50 millis");
    }
    if (fiber.pollUnsafe() === undefined) throw new TypeError("The gated start did not settle");
    return yield* Fiber.join(fiber);
  }).pipe(Effect.provide(TestClock.layer()));

test("retries a SQL Server login timeout in the checks apply repeats before its first write", async () => {
  const { run, warnings, calls } = activation("mssql");
  const state = { databaseExists: false };
  const exec = mssqlExec(state);
  let refused = 0;
  const changes = await run("created", (target, options) => {
    // The second inspection is the target revalidation that opens `apply`.
    if (calls.inspect === 2 && refused === 0) {
      refused++;
      return sqlcmdReply(sqlServerLoginTimeout);
    }
    return exec(target, options);
  });

  expect(refused).toBe(1);
  expect(state.databaseExists).toBe(true);
  expect(changes).toEqual([{ service: "web", family: "mssql", changedMembers: ["database"] }]);
  expect((await Effect.runPromise(warnings.list)).map(({ code }) => code)).not.toContain(
    "LANDO_DATABASE_CREDENTIAL_CONVERGENCE_FAILED",
  );
});

test("retries a SQL Server database that is still recovering until its login opens it", async () => {
  const { run, warnings } = activation("mssql");
  const exec = mssqlExec({ databaseExists: true });
  let recovering = 1;
  const changes = await run("started", (target, options) => {
    if (options.command.includes("appdb") && recovering > 0) {
      recovering--;
      return sqlcmdReply(
        "Msg 922, Level 14, State 1, Server db, Line 1\nDatabase 'appdb' is being recovered. Waiting until recovery is finished.",
      );
    }
    return exec(target, options);
  });

  expect(recovering).toBe(0);
  expect(changes).toEqual([]);
  expect((await Effect.runPromise(warnings.list)).map(({ code }) => code)).toEqual([
    "LANDO_DATABASE_ADMIN_SEED_UNAVAILABLE",
  ]);
});

test("never retries after a credential write was dispatched", async () => {
  const state = { databaseExists: false };
  let creates = 0;
  const { run, warnings, calls } = activation("mssql", { inspectExited: () => state.databaseExists });
  const exec = mssqlExec(state);
  await run("created", (target, options) => {
    if (options.command.includes("master") && state.databaseExists === false) {
      return Stream.unwrap(
        Effect.sync(() => {
          const before = state.databaseExists;
          const reply = exec(target, options);
          return reply.pipe(
            Stream.ensuring(
              Effect.sync(() => {
                if (!before && state.databaseExists) creates++;
              }),
            ),
          );
        }),
      );
    }
    return exec(target, options);
  });

  expect(creates).toBe(1);
  // Prepare, apply's revalidation, the write's own check, then verification.
  expect(calls.inspect).toBe(4);
  expect(await Effect.runPromise(warnings.list)).toMatchObject([
    { code: "LANDO_DATABASE_ADMIN_SEED_UNAVAILABLE" },
    {
      code: "LANDO_DATABASE_CREDENTIAL_CONVERGENCE_FAILED",
      context: { reason: "not-running", mutation: "partial", completed: "database" },
    },
  ]);
});

test("keeps retrying fast refusals until the retry window closes, not an attempt count", async () => {
  const { gated } = activation("postgres");
  let refusals = 0;
  const reply = (stdout: string, exitCode = 0) =>
    Stream.make({ kind: "stdout" as const, chunk: new TextEncoder().encode(stdout) }, { exitCode });
  const { attempts } = await Effect.runPromise(
    settleUnderTestClock(
      gated({
        execStream: (_target, options) => {
          if (options.command.some((arg) => arg.includes("lando-matched")))
            return refusals++ < 20 ? reply("", 2) : reply("lando-matched\n");
          return reply("", 2);
        },
      }),
    ),
  );

  expect(refusals).toBe(21);
  expect(attempts).toEqual([undefined, undefined]);
});

test("reports readiness advice when SQL Server never accepts a login in time", async () => {
  const { gated, warnings, db } = activation("mssql");
  let tries = 0;
  const { attempts } = await Effect.runPromise(
    settleUnderTestClock(
      gated({
        execStream: () => {
          tries++;
          return sqlcmdReply(sqlServerLoginTimeout);
        },
      }),
    ),
  );

  expect(tries).toBeGreaterThan(60);
  expect(taggedErrorJson(attempts[0])).toMatchObject({
    _tag: "ServiceStartError",
    details: { dependency: db.name, reason: "preflight", kind: "transient", mutation: "none" },
    remediation: expect.stringContaining(notReadyAdvice),
  });
  expect(attempts[0]?.remediation).not.toContain("authentication");
  expect(await Effect.runPromise(warnings.list)).toMatchObject([
    { code: "LANDO_DATABASE_ADMIN_SEED_UNAVAILABLE" },
    {
      code: "LANDO_DATABASE_CREDENTIAL_CONVERGENCE_FAILED",
      remediation: expect.stringContaining(notReadyAdvice),
      context: { kind: "transient" },
    },
  ]);
});

test("still reports a wrong SQL Server password as an authentication failure", async () => {
  const { gated, db } = activation("mssql");
  const { attempts } = await Effect.runPromise(
    settleUnderTestClock(
      gated({
        execStream: () =>
          sqlcmdReply(
            "Sqlcmd: Error: Microsoft ODBC Driver 18 for SQL Server : Login failed for user 'sa'..",
          ),
      }),
    ),
  );

  expect(taggedErrorJson(attempts[0])).toMatchObject({
    _tag: "ServiceStartError",
    details: { dependency: db.name, reason: "admin-password-required" },
    remediation: expect.stringContaining("Restore the previous working credentials"),
  });
  expect(attempts[0]?.remediation).not.toContain(notReadyAdvice);
  expect(attempts[0]?.details).not.toHaveProperty("kind");
});

test.each([
  [
    "a credential reference that does not resolve",
    { resolveEnvironment: () => Effect.succeed({}) },
    "Check the database service's `creds` references",
    "credential-reference",
  ],
  [
    "a database name SQL Server cannot represent",
    { database: "d".repeat(200) },
    "Correct the database service's `creds`",
    "credential-config",
  ],
  [
    "a database volume lock held elsewhere",
    {
      stateStore: (store: StateStoreShape): StateStoreShape => ({
        ...store,
        withLock: (key, body, lockOptions) =>
          key === physicalVolumeLockKey("fixture-volume-key")
            ? Effect.fail(
                new StateStoreError({
                  reason: "lock",
                  operation: "lock",
                  lockFailure: "timeout",
                  remediation: "Wait for the lock holder.",
                }),
              )
            : store.withLock(key, body, lockOptions),
      }),
    },
    "Another Lando operation may be holding the database volume.",
    "volume-lock",
  ],
] as const)("advises on %s instead of authentication", async (_case, options, advice, kind) => {
  const { run, warnings } = activation("mssql", options);
  await run("created", mssqlExec({ databaseExists: false }));

  const failed = (await Effect.runPromise(warnings.list)).find(
    ({ code }) => code === "LANDO_DATABASE_CREDENTIAL_CONVERGENCE_FAILED",
  );
  expect(failed?.remediation).toContain(advice);
  expect(failed?.remediation).not.toContain("authentication");
  expect(failed?.context).toMatchObject({ kind });
});

test("keeps observing a custom database that refuses connections until the window closes", async () => {
  const { runEffect, warnings } = activation("postgres", { built: true });
  let checks = 0;
  await Effect.runPromise(
    settleUnderTestClock(
      runEffect("started", () =>
        Stream.make(
          {
            kind: "stderr" as const,
            chunk: new TextEncoder().encode(
              ++checks <= 12
                ? 'psql: error: connection to server at "10.89.0.2", port 5432 failed: Connection refused\n'
                : 'psql: error: connection to server at "10.89.0.2", port 5432 failed: FATAL:  password authentication failed for user "app_user"\n',
            ),
          },
          { exitCode: 2 },
        ),
      ),
    ),
  );

  expect(checks).toBe(13);
  expect((await Effect.runPromise(warnings.list)).map(({ code }) => code)).toEqual([
    "LANDO_DATABASE_CREDENTIALS_REJECTED",
  ]);
});

const systemDatabaseRemediation =
  "Set `creds.database` under `services.web` to a name that is not a SQL Server system database (master, model, msdb, tempdb).";

test("refuses a SQL Server system database on every start, kept or not, with no database contact", async () => {
  const { run, calls, nextInvocation } = activation("mssql", { database: "master" });
  const state = { databaseExists: false };
  const refusal = {
    code: "LANDO_DATABASE_CREDENTIAL_CONVERGENCE_FAILED",
    message: expect.stringContaining("`master` is a SQL Server system database"),
    remediation: `${systemDatabaseRemediation} Retry the same command with the same selection. Do not delete the database volume.`,
    context: { reason: "unsafe-name" },
  };

  for (const action of ["created", "kept"] as const) {
    const warnings = nextInvocation();
    expect(await run(action, mssqlExec(state))).toEqual([]);
    expect(await Effect.runPromise(warnings.list)).toMatchObject([refusal]);
  }
  expect(calls).toEqual({ inspect: 0, volume: 0, exec: 0 });
});

const insufficientPrivilege: RuntimeProviderShape["execStream"] = () =>
  Stream.make({ kind: "stdout", chunk: new TextEncoder().encode("0\n0\n") }, { exitCode: 0 });

const convergenceFailed = async (warnings: ReturnType<typeof makeCommandWarnings>) =>
  (await Effect.runPromise(warnings.list)).some(
    ({ code }) => code === "LANDO_DATABASE_CREDENTIAL_CONVERGENCE_FAILED",
  );

test("retries a kept, unchanged database after a failed convergence until one converges", async () => {
  const { run, calls, nextInvocation } = activation("mssql");
  let warnings = nextInvocation();
  await run("created", insufficientPrivilege);
  const failedAttempt = { ...calls };
  expect(failedAttempt.inspect).toBeGreaterThan(0);
  expect(await convergenceFailed(warnings)).toBe(true);

  // The unchanged start repeats the same attempt and reports it again.
  warnings = nextInvocation();
  await run("kept", insufficientPrivilege);
  expect(calls).toEqual({
    inspect: failedAttempt.inspect * 2,
    volume: failedAttempt.volume * 2,
    exec: failedAttempt.exec * 2,
  });
  expect(await convergenceFailed(warnings)).toBe(true);

  warnings = nextInvocation();
  const state = { databaseExists: false };
  expect(await run("kept", mssqlExec(state))).toEqual([
    { service: "web", family: "mssql", changedMembers: ["database"] },
  ]);
  expect(await convergenceFailed(warnings)).toBe(false);

  // Success cleared the failure, so the next unchanged start does no credential work.
  const converged = { ...calls };
  expect(await run("kept", mssqlExec(state))).toEqual([]);
  expect(calls).toEqual(converged);
});

const retryRecordWarnings = async (warnings: ReturnType<typeof makeCommandWarnings>) =>
  (await Effect.runPromise(warnings.list)).filter(
    ({ code }) => code === "LANDO_DATABASE_CREDENTIAL_RETRY_NOT_RECORDED",
  );

const retryRecord = (fixture: ReturnType<typeof activation>) => {
  const ownerKey = routeOwnerFromPlan(fixture.target).ownerKey;
  const file = () =>
    [...fixture.testStore.snapshot().keys()].find((path) =>
      path.includes(`credential-convergence-failures/${ownerKey}`),
    );
  return {
    file,
    read: () => Effect.runPromise(readCredentialConvergenceFailures(fixture.testStore.service, ownerKey)),
    corrupt: async () => {
      await Effect.runPromise(
        recordCredentialConvergence(
          fixture.testStore.service,
          ownerKey,
          [{ service: fixture.db.name, outcome: "failed" }],
          [],
        ),
      );
      const path = file();
      if (path === undefined) throw new TypeError("Expected the retry record");
      await Effect.runPromise(fixture.testStore.writeRaw(AbsolutePath.make(path), "garbage\n"));
    },
  };
};

test("converges a kept database once when the retry record is corrupt, then removes the record", async () => {
  const fixture = activation("postgres");
  const record = retryRecord(fixture);
  await record.corrupt();
  const warnings = fixture.nextInvocation();

  // An unreadable record fails toward retry: the kept, unchanged database is checked once.
  expect(await fixture.run("kept")).toEqual([]);
  expect(fixture.calls).toEqual({ inspect: 1, volume: 1, exec: 1 });
  expect(await Effect.runPromise(warnings.list)).toEqual([]);
  // Nothing failed, so the repaired record is absent.
  expect(record.file()).toBeUndefined();
  expect(await record.read()).toEqual({ kind: "known", services: new Set() });

  expect(await fixture.run("kept")).toEqual([]);
  expect(fixture.calls).toEqual({ inspect: 1, volume: 1, exec: 1 });
});

test("removes a corrupt retry record even when no database is Lando-managed", async () => {
  const fixture = activation("postgres", { authorOwned: true });
  const record = retryRecord(fixture);
  await record.corrupt();

  expect(await fixture.run("kept")).toEqual([]);

  expect(record.file()).toBeUndefined();
});

test("rewrites a corrupt retry record with a system database refused on the kept start", async () => {
  const fixture = activation("mssql", { database: "master" });
  const record = retryRecord(fixture);
  await record.corrupt();
  const warnings = fixture.nextInvocation();

  expect(await fixture.run("kept", mssqlExec({ databaseExists: false }))).toEqual([]);

  expect(await Effect.runPromise(warnings.list)).toMatchObject([
    { code: "LANDO_DATABASE_CREDENTIAL_CONVERGENCE_FAILED", context: { reason: "unsafe-name" } },
  ]);
  expect(await record.read()).toEqual({ kind: "known", services: new Set([fixture.db.name]) });
});

/** The fixture app plus a second catalog database, `db2`, with storage of its own. */
const withSecondDatabase = (fixture: ReturnType<typeof activation>): AppPlan => {
  const db2 = ServiceName.make("db2");
  return {
    ...fixture.target,
    stores: [...fixture.target.stores, { name: "db2-data", kind: "data", scope: "service" }],
    services: {
      ...fixture.target.services,
      [db2]: {
        ...fixture.db,
        name: db2,
        mounts: fixture.db.mounts.map((mount) =>
          mount.type === "volume" ? { ...mount, store: "db2-data" } : mount,
        ),
      },
    },
  };
};

const resolvingSession = {
  resolveEnvironment: (env: Record<string, unknown>) =>
    Effect.succeed(
      Object.fromEntries(
        Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
      ),
    ),
};

test("keeps an unselected catalog database pending when a selected start rebuilds a corrupt record", async () => {
  const fixture = activation("postgres");
  const record = retryRecord(fixture);
  await record.corrupt();
  const whole = withSecondDatabase(fixture);

  // The selected start executes only the fixture database; db2 is retained.
  await Effect.runPromise(
    fixture.withServices(
      Effect.gen(function* () {
        const worker = yield* makeActivationCredentialWorker({
          plan: fixture.target,
          previousPlan: whole,
          desiredPlan: whole,
          provider: fixture.provider,
          session: resolvingSession,
        });
        if (worker === undefined) throw new TypeError("Expected the activation credential worker");
        return yield* worker.finish({ changed: false, services: { [fixture.db.name]: { action: "kept" } } });
      }),
    ),
  );

  expect(fixture.calls.exec).toBe(1);
  expect(await record.read()).toEqual({ kind: "known", services: new Set([ServiceName.make("db2")]) });
});

test("remembers a warned failure when a sibling database attempt ends in a defect", async () => {
  const fixture = activation("mssql");
  const whole = withSecondDatabase(fixture);
  const record = retryRecord(fixture);
  const collector = makeCommandWarnings();
  const warned = Promise.withResolvers<void>();
  const warnings = fixture.nextInvocation({
    ...collector,
    admit: (warning, safe) => {
      const admitted = collector.admit(warning, safe);
      if (warning.code === "LANDO_DATABASE_CREDENTIAL_CONVERGENCE_FAILED") warned.resolve();
      return admitted;
    },
  });
  const provider: RuntimeProviderShape = {
    ...fixture.provider,
    execStream: insufficientPrivilege,
    // db2 dies only after the fixture database's failure was reported.
    inspect: (target) =>
      target.service === fixture.db.name
        ? fixture.provider.inspect(target)
        : Effect.promise(() => warned.promise).pipe(Effect.andThen(Effect.die("db2 inspection defect"))),
  };

  const exit = await Effect.runPromiseExit(
    fixture.withServices(
      Effect.gen(function* () {
        const worker = yield* makeActivationCredentialWorker({
          plan: whole,
          previousPlan: whole,
          provider,
          session: resolvingSession,
        });
        if (worker === undefined) throw new TypeError("Expected the activation credential worker");
        return yield* worker.finish({
          changed: true,
          services: { [fixture.db.name]: { action: "created" }, db2: { action: "created" } },
        });
      }),
    ),
  );

  expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
  expect(await convergenceFailed(warnings)).toBe(true);
  expect(await record.read()).toEqual({ kind: "known", services: new Set([fixture.db.name]) });
});

const unavailableRecord = new StateStoreError({
  reason: "lock",
  lockFailure: "timeout",
  operation: "mutate",
  remediation: "Retry after the other Lando process finishes.",
});

test.each([
  ["read", "kept"],
  ["write", "created"],
] as const)(
  "warns and still converges and finishes the start when a retry record %s fails",
  async (operation, action) => {
    const { run, nextInvocation, calls } = activation("mssql", {
      stateStore: (store) => ({
        ...store,
        open: (spec) =>
          spec.namespace === "credential-convergence-failures"
            ? Effect.map(store.open(spec), (bucket) =>
                operation === "read"
                  ? { ...bucket, get: Effect.fail(unavailableRecord) }
                  : { ...bucket, mutate: () => Effect.fail(unavailableRecord) },
              )
            : store.open(spec),
      }),
    });
    const warnings = nextInvocation();

    expect(await run(action, insufficientPrivilege)).toEqual([]);

    // An unreadable record fails toward retry, so the kept database is still checked.
    expect(calls.inspect).toBeGreaterThan(0);
    expect(await convergenceFailed(warnings)).toBe(true);
    expect(await retryRecordWarnings(warnings)).toMatchObject([{ context: { operation } }]);
  },
);

test("retries a kept database after a credential gate refused its consumer", async () => {
  const fixture = activation("mssql");
  const client = ServiceName.make("client");
  const target: AppPlan = {
    ...fixture.target,
    services: {
      ...fixture.target.services,
      [client]: {
        ...web,
        name: client,
        dependsOn: [{ service: fixture.db.name, condition: "service_healthy", required: true }],
      },
    },
  };
  const provider = await Effect.runPromise(
    prepareProvider({
      ...fixture.provider,
      execStream: insufficientPrivilege,
      apply: (_plan, options) =>
        (
          options.continueHealthyDependency?.({
            consumer: client,
            dependency: fixture.db.name,
            containerId: "native-db",
            createdVolumes: [],
          }) ?? Effect.succeed(undefined)
        ).pipe(
          Effect.flatMap((refusal) => (refusal === undefined ? Effect.succeed({ changed: true }) : refusal)),
        ),
    }),
  );
  const { certificates } = await Effect.runPromise(prepareServiceCertificates(target));
  const gated = await Effect.runPromise(
    fixture.withServices(
      Effect.flip(
        applyActivation({
          plan: target,
          provider,
          certificates,
          reconcile: false,
          previousPlan: target,
          environment: {
            resolveEnvironment: (env) =>
              Effect.succeed(
                Object.fromEntries(
                  Object.entries(env).filter(
                    (entry): entry is [string, string] => typeof entry[1] === "string",
                  ),
                ),
              ),
          },
        }),
      ).pipe(
        Effect.provide(HostMountPoints.layer),
        Effect.provideService(EnvironmentValueResolver, {
          openSession: () => Effect.die("unexpected session"),
        }),
      ),
    ),
  );
  expect(gated).toMatchObject({ _tag: "ServiceStartError", details: { reason: "insufficient-privilege" } });

  // Nothing changed and the database was kept, yet the next start converges it.
  expect(await fixture.run("kept", mssqlExec({ databaseExists: false }))).toEqual([
    { service: "web", family: "mssql", changedMembers: ["database"] },
  ]);
});

test("fails a gated start on a SQL Server system database with name guidance", async () => {
  const { runGated, calls, db } = activation("mssql", { database: "MASTER" });
  const { attempts } = await runGated({ execStream: mssqlExec({ databaseExists: false }) });

  expect(calls).toEqual({ inspect: 0, volume: 0, exec: 0 });
  expect(attempts.map(taggedErrorJson)).toMatchObject(
    ["client-one", "client-two"].map((service) => ({
      _tag: "ServiceStartError",
      service,
      message: expect.stringContaining("`MASTER` is a SQL Server system database"),
      remediation: expect.stringContaining(systemDatabaseRemediation),
      details: { dependency: db.name, reason: "unsafe-name" },
    })),
  );
});

test.each(["RECOVERING", "ONLINE", "922", "18401"] as const)(
  "waits for SQL Server database recovery (%s) after creation before releasing required consumers",
  async (catalogState) => {
    const { runGated } = activation("mssql");
    const state = { databaseExists: false, recovery: { remaining: 1, creates: 0, state: catalogState } };
    const { attempts } = await runGated({ execStream: mssqlExec(state) });

    expect(attempts).toEqual([]);
    expect(state.recovery).toEqual({ remaining: 0, creates: 1, state: catalogState });
  },
);

test("does not retry when the provider loses the response to a database write", async () => {
  const { runGated, calls, warnings, db } = activation("mssql");
  const state = { databaseExists: false, loseWriteResponse: true };
  const { attempts } = await runGated({ execStream: mssqlExec(state) });

  expect(state.databaseExists).toBe(true);
  expect(calls.inspect).toBe(3);
  expect(attempts.map(taggedErrorJson)).toMatchObject(
    ["client-one", "client-two"].map((service) => ({
      _tag: "ServiceStartError",
      service,
      operation: "database-credential-convergence",
      details: { dependency: db.name, reason: "apply", mutation: "possible", completed: [] },
    })),
  );
  expect(await Effect.runPromise(warnings.list)).toMatchObject([
    { code: "LANDO_DATABASE_ADMIN_SEED_UNAVAILABLE" },
    {
      code: "LANDO_DATABASE_CREDENTIAL_CONVERGENCE_FAILED",
      context: { service: db.name, reason: "apply", mutation: "possible" },
    },
  ]);
});

test("reports acknowledged changes when the database target changes after a write", async () => {
  const state = { databaseExists: false };
  const { runGated, db, warnings } = activation("mssql", {
    inspectContainerId: () => (state.databaseExists ? "replacement-db" : "native-db"),
  });

  const { attempts } = await runGated({ execStream: mssqlExec(state) });

  expect(state.databaseExists).toBe(true);
  expect(taggedErrorJson(attempts[0])).toMatchObject({
    _tag: "ServiceStartError",
    details: { dependency: db.name, reason: "target-changed", mutation: "partial", completed: ["database"] },
  });
  expect(await Effect.runPromise(warnings.list)).toMatchObject([
    { code: "LANDO_DATABASE_ADMIN_SEED_UNAVAILABLE" },
    {
      code: "LANDO_DATABASE_CREDENTIAL_CONVERGENCE_FAILED",
      context: { service: db.name, reason: "target-changed", mutation: "partial", completed: "database" },
    },
  ]);
});

test("rechecks the retained SQL Server managed login once sa has authenticated", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-activation-mssql-"));
  try {
    const { run, warnings } = activation("mssql", { userDataRoot: root, privateFileAccess: true });
    const managed = { ready: false, catalogReads: 0 };
    await run("started", mssqlExec({ databaseExists: true, managed }));

    expect(await Effect.runPromise(warnings.list)).toEqual([]);
    expect(managed.catalogReads).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reports the SQL Server database created with sa on existing storage", async () => {
  const { run, warnings } = activation("mssql");
  const state = { databaseExists: false };
  const changes = await run("created", mssqlExec(state));

  expect(state.databaseExists).toBe(true);
  expect(changes).toEqual([{ service: "web", family: "mssql", changedMembers: ["database"] }]);
  const notices = await Effect.runPromise(warnings.list);
  expect(notices.map(({ code }) => code)).toEqual([
    "LANDO_DATABASE_ADMIN_SEED_UNAVAILABLE",
    "LANDO_DATABASE_CREATED_ON_EXISTING_STORAGE",
  ]);
});

test("does not report SQL Server database creation on positively identified fresh storage", async () => {
  const { run, warnings } = activation("mssql");
  const state = { databaseExists: false };
  const changes = await run("created", mssqlExec(state), true);

  expect(state.databaseExists).toBe(true);
  expect(changes).toEqual([]);
  const notices = await Effect.runPromise(warnings.list);
  expect(notices.map(({ code }) => code)).toEqual(["LANDO_DATABASE_ADMIN_SEED_UNAVAILABLE"]);
});

test.skipIf(process.platform === "win32")(
  "converges with the desired administrator when the seed cannot be read",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-activation-seed-"));
    try {
      const seed = databaseAdminSeedPath(root);
      await mkdir(dirname(seed), { recursive: true, mode: 0o700 });
      await writeFile(seed, "not a seed\n", { mode: 0o600 });
      const { run, warnings } = activation("mssql", {
        userDataRoot: root,
        privateFileAccess: true,
      });
      const state = { databaseExists: false };
      const changes = await run("created", mssqlExec(state));

      expect(state.databaseExists).toBe(true);
      expect(changes).toEqual([{ service: "web", family: "mssql", changedMembers: ["database"] }]);
      const notices = await Effect.runPromise(warnings.list);
      expect(notices.map(({ code }) => code)).toEqual([
        "LANDO_DATABASE_ADMIN_SEED_UNAVAILABLE",
        "LANDO_DATABASE_CREATED_ON_EXISTING_STORAGE",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("keeps public default passwords out of substring redaction", async () => {
  // The catalog default password is published, so registering it as a substring would mask
  // every later "lando" in the command's output, such as "lando_admin" or "lando start".
  const redaction = makeRedactionService();
  const { run } = activation("postgres", { password: "lando", redaction });
  await run("started");
  const secrets = await Effect.runPromise(redaction.forProfile("secrets"));
  expect(secrets.redactString("Run lando start for lando_admin.")).toBe("Run lando start for lando_admin.");
});
