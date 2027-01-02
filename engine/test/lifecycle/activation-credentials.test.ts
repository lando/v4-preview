import { expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { databaseAdminSeedPath, makeLandoPaths } from "@lando/paths";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { FailureRoleAnnotation, mergeFailure, taggedErrorJson } from "@lando/sdk/command-result";
import { mssqlBootRecoveredFragment } from "@lando/sdk/database-creds";
import { ExecutionSessionClosedError, ProviderInternalError, StateStoreError } from "@lando/sdk/errors";
import { AbsolutePath, type AppPlan, ServiceName } from "@lando/sdk/schema";
import {
  type CommandSpec,
  EnvironmentValueResolver,
  PathsService,
  type RuntimeProviderShape,
  StateStore,
  type StateStoreShape,
  physicalVolumeLockKey,
} from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Cause, Clock, Context, Deferred, Effect, Exit, Fiber, Stream } from "effect";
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
import { makeCredentialClock } from "../../src/operations/database-convergence/credential-clock.ts";
import { prepareProvider } from "../../src/providers/prepared.ts";
import { makeCommandWarnings } from "../../src/services/command-warnings.ts";
import { plan, web } from "../operations/start-progress-topology-support.ts";
import { activation } from "./activation-credentials-support.ts";
import { execUnavailable, mssqlExec } from "./mssql-exec-support.ts";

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
    const target: AppPlan = makeAppPlanFixture({
      ...fixture.target,
      services: {
        ...fixture.target.services,
        [client]: makeServicePlanFixture({
          ...web,
          name: client,
          dependsOn: [{ service: fixture.db.name, condition: "service_healthy", required: true }],
        }),
      },
      primaryService: fixture.target.primaryService,
    });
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
        environment: {
          resolveSecretFiles: () => Effect.succeed([]),
          resolveBuildSecrets: () => Effect.succeed([]),
          resolveEnvironment: () => Effect.succeed({}),
        },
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
              environment: {
                resolveSecretFiles: () => Effect.succeed([]),
                resolveBuildSecrets: () => Effect.succeed([]),
                resolveEnvironment: () => Effect.succeed({ PGPASSWORD: "FixturePassword1!" }),
              },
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
      return reply(
        script.includes("ping:1") ? "{ ok: 1 }\n" : script.includes("usersInfo") ? "user:1\n" : "1\n",
      );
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
        const slow = yield* Deferred.make<void>();
        const beforeWrite = yield* Deferred.make<void>();
        const write = yield* Deferred.make<void>();
        let calls = 0;
        const attempt = yield* Effect.forkChild(
          gated({
            execStream: (target, command) => {
              // The first answer arrives only when the test moves the clock, and the write starts
              // after another gap, so the family budget must be measured from the answer.
              const index = calls++;
              if (index === 0)
                return Stream.unwrap(
                  Deferred.succeed(preflight, undefined).pipe(
                    Effect.andThen(Deferred.await(slow)),
                    Effect.as(exec(target, command)),
                  ),
                );
              if (index >= 2)
                return Stream.unwrap(
                  Deferred.succeed(beforeWrite, undefined).pipe(
                    Effect.andThen(Deferred.await(write)),
                    Effect.as(exec(target, command)),
                  ),
                );
              return exec(target, command);
            },
          }),
        );
        yield* Deferred.await(preflight);
        // The answer lands with the clock at 10 seconds: the family budget starts from there.
        yield* TestClock.adjust("10 seconds");
        yield* Deferred.succeed(slow, undefined);
        yield* Deferred.await(beforeWrite);
        yield* TestClock.adjust("20 seconds");
        yield* Deferred.succeed(write, undefined);
        yield* Deferred.await(wrote);
        // 31 seconds after the answer the budget has not expired, even though 41 seconds have
        // passed since the attempt opened.
        yield* TestClock.adjust("11 seconds");
        const pendingAfterAnswer = attempt.pollUnsafe() === undefined;
        yield* TestClock.adjust("2 seconds");
        const { attempts } = yield* Fiber.join(attempt);
        expect(pendingAfterAnswer).toBe(true);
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

test("a post-answer budget replaces a startup sleep that was set later", async () => {
  const { gated } = activation("mssql");
  await Effect.runPromise(
    Effect.gen(function* () {
      const tick = Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1)));
      const answer = yield* Deferred.make<void>();
      const dispatchWrite = yield* Deferred.make<void>();
      const wrote = yield* Deferred.make<void>();
      const exec = mssqlExec({ databaseExists: false, writeResponse: Stream.never });
      let answering = false;
      let refusals = 0;
      let calls = 0;
      const attempt = yield* Effect.forkChild(
        gated({
          execStream: (target, options) => {
            if (!answering) {
              refusals++;
              return sqlcmdReply(sqlServerLoginTimeout);
            }
            // The proof and the catalog read answer at once; everything after them is the write
            // path, which the test starts late enough that the client's own call bound outlives
            // the credential budget.
            const call = calls++;
            if (call === 0)
              return Stream.unwrap(Deferred.await(answer).pipe(Effect.as(exec(target, options))));
            if (call === 1) return exec(target, options);
            return Stream.unwrap(
              Deferred.succeed(wrote, undefined).pipe(
                Effect.andThen(Deferred.await(dispatchWrite)),
                Effect.as(exec(target, options)),
              ),
            );
          },
        }),
      );
      const advanceTo = Effect.fnUntraced(function* (target: number) {
        for (let step = 0; step < 600; step++) {
          if ((yield* Clock.currentTimeMillis) >= target) return;
          yield* tick;
          yield* TestClock.adjust("100 millis");
        }
      });
      // Startup refusals run past the 32 s family budget while the 120 s ceiling is armed.
      for (let step = 0; step < 600 && refusals < 140; step++) {
        yield* tick;
        yield* TestClock.adjust("250 millis");
      }
      expect(refusals).toBeGreaterThanOrEqual(140);
      expect(yield* Clock.currentTimeMillis).toBeGreaterThan(32_000);
      expect(attempt.pollUnsafe()).toBeUndefined();
      // Hold the first answer until the clock stops, then keep it fixed until the write is ready.
      // Watching the write and sampling the clock afterwards can measure from a later instant.
      answering = true;
      for (let step = 0; step < 40 && calls === 0; step++) {
        yield* tick;
        yield* TestClock.adjust("250 millis");
      }
      if (calls === 0) throw new TypeError("The startup probe never reached the first answer");
      const answeredAt = yield* Clock.currentTimeMillis;
      yield* Deferred.succeed(answer, undefined);
      yield* Deferred.await(wrote);
      yield* advanceTo(answeredAt + 20_000);
      yield* Deferred.succeed(dispatchWrite, undefined);
      // The family budget starts at the answer, so 31 seconds later the attempt is still pending
      // even though `expiry` had been sleeping until the far away startup ceiling.
      yield* advanceTo(answeredAt + 31_000);
      const pendingAfterAnswer = attempt.pollUnsafe() === undefined;
      for (let step = 0; step < 100 && attempt.pollUnsafe() === undefined; step++) {
        yield* tick;
        yield* TestClock.adjust("100 millis");
      }
      if (attempt.pollUnsafe() === undefined) throw new TypeError("The attempt never expired");
      const settledAt = yield* Clock.currentTimeMillis;
      const { attempts } = yield* Fiber.join(attempt);
      expect(pendingAfterAnswer).toBe(true);
      expect(settledAt - answeredAt).toBeGreaterThanOrEqual(32_000);
      expect(settledAt - answeredAt).toBeLessThan(33_000);
      // The answer's own budget, not the startup ceiling the clock had been sleeping on.
      expect(settledAt).toBeLessThan(120_000);
      expect(taggedErrorJson(attempts[0])).toMatchObject({
        _tag: "ServiceStartError",
        details: { reason: "timeout-after-mutation", mutation: "possible" },
      });
    }).pipe(Effect.provide(TestClock.layer())),
  );
});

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
        Effect.gen(function* () {
          const clock = yield* makeCredentialClock({
            budgetMs: credentialBudgetMs("mssql"),
            startupBudgetMs: 120_000,
          });
          return yield* boundCredentialAttempt({
            providerId: provider.id,
            clock,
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
                  clock,
                });
              }),
          });
        }),
      ),
    );

    expect(attempt).toMatchObject(expected);
    expect(refused > 1).toBe(retried);
  },
);

test("a failed read while verifying acknowledged writes reports the verify phase", async () => {
  const { run, warnings } = activation("mssql");
  const state = {
    databaseExists: false,
    verificationResponse: sqlcmdReply(
      "Sqlcmd: Error: Internal error at ReadAndHandleColumnData (Reason: Error reading column data).",
    ),
  };
  await run("created", mssqlExec(state));

  expect(await Effect.runPromise(warnings.list)).toMatchObject([
    { code: "LANDO_DATABASE_ADMIN_SEED_UNAVAILABLE" },
    {
      code: "LANDO_DATABASE_CREDENTIAL_CONVERGENCE_FAILED",
      context: { reason: "verify", mutation: "partial", completed: "database" },
    },
  ]);
});

const sqlcmdReply = (stderr: string, exitCode = 1) =>
  Stream.make({ kind: "stderr" as const, chunk: new TextEncoder().encode(`${stderr}\n`) }, { exitCode });
const sqlServerLoginTimeout =
  "Sqlcmd: Error: Microsoft ODBC Driver 18 for SQL Server : Login timeout expired.\nSqlcmd: Error: Microsoft ODBC Driver 18 for SQL Server : TCP Provider: Error code 0x2749.";
const notReadyAdvice = "The database did not accept connections in time.";

/**
 * Drives the probe's retry delays under the test clock until the gated start settles, and reports
 * the virtual milliseconds it took, which is what the credential clocks measure.
 */
const settleUnderTestClock = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(effect);
    // Give host I/O such as stdin reads and cold module loads a real tick before each clock step.
    for (let step = 0; step < 8_000 && fiber.pollUnsafe() === undefined; step++) {
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1)));
      yield* TestClock.adjust("100 millis");
    }
    if (fiber.pollUnsafe() === undefined) throw new TypeError("The gated start did not settle");
    return { value: yield* Fiber.join(fiber), elapsedMs: yield* Clock.currentTimeMillis };
  }).pipe(Effect.provide(TestClock.layer()));

const insufficientPrivilege: RuntimeProviderShape["execStream"] = () =>
  Stream.make({ kind: "stdout", chunk: new TextEncoder().encode("0\n0\n") }, { exitCode: 0 });

test.each(["negative", "denied"])(
  "retries a %s sa proof during SQL Server recovery before creating the database",
  async (proof) => {
    const { run } = activation("mssql");
    const state = { databaseExists: false, writes: [] as string[] };
    const exec = mssqlExec(state);
    let bootChecks = 0;
    const changes = await run("created", (target, options) => {
      if (options.command.includes(mssqlBootRecoveredFragment)) {
        bootChecks++;
        return Stream.make({ exitCode: bootChecks === 1 ? 1 : 0 });
      }
      if (bootChecks < 2 && options.env?.SQLCMDPASSWORD !== undefined && options.command.includes("sa")) {
        return proof === "denied"
          ? sqlcmdReply("The SELECT permission was denied on the object 'server_principals'.")
          : insufficientPrivilege(target, options);
      }
      return exec(target, options);
    });

    expect(bootChecks).toBe(2);
    expect(changes).toEqual([{ service: "web", family: "mssql", changedMembers: ["database"] }]);
    expect(state.writes).toEqual(["CREATE DATABASE [appdb]"]);
  },
);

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

test("keeps retrying an unanswered database past one retry window until it answers", async () => {
  const { gated } = activation("postgres");
  let refusals = 0;
  const reply = (stdout: string, exitCode = 0) =>
    Stream.make({ kind: "stdout" as const, chunk: new TextEncoder().encode(stdout) }, { exitCode });
  const { value, elapsedMs } = await Effect.runPromise(
    settleUnderTestClock(
      gated({
        execStream: (_target, options) => {
          if (options.command.some((arg) => arg.includes("lando-matched")))
            return refusals++ < 40 ? reply("", 2) : reply("lando-matched\n");
          return reply("", 2);
        },
      }),
    ),
  );

  expect(refusals).toBe(41);
  // 41 attempts at the 250 ms pace outlast PostgreSQL's 8 s window, so nothing but the clock ended it.
  expect(elapsedMs).toBeGreaterThan(8_000);
  expect(value.attempts).toEqual([undefined, undefined]);
});

test("gives up at once on a database that exited and has no restart policy to bring it back", async () => {
  const { gated, warnings, calls } = activation("mysql", { inspectExited: () => true });
  const { value, elapsedMs } = await Effect.runPromise(settleUnderTestClock(gated()));

  expect(elapsedMs).toBeLessThan(5_000);
  expect(calls.exec).toBe(0);
  expect(taggedErrorJson(value.attempts[0])).toMatchObject({
    _tag: "ServiceStartError",
    details: { reason: "not-running", mutation: "none" },
  });
  expect(await Effect.runPromise(warnings.list)).toContainEqual(
    expect.objectContaining({
      code: "LANDO_DATABASE_CREDENTIAL_CONVERGENCE_FAILED",
      context: expect.objectContaining({ reason: "not-running", mutation: "none" }),
    }),
  );
});

test("waits for a database that exited while its restart policy brings it back", async () => {
  let looks = 0;
  const { gated } = activation("postgres", { inspectExited: () => looks++ < 20, restart: "always" });
  const { value } = await Effect.runPromise(settleUnderTestClock(gated()));

  expect(looks).toBeGreaterThan(20);
  expect(value.attempts).toEqual([undefined, undefined]);
});

test("reports readiness advice when SQL Server never accepts a login in time", async () => {
  const { gated, warnings, db } = activation("mssql");
  let tries = 0;
  const { value, elapsedMs } = await Effect.runPromise(
    settleUnderTestClock(
      gated({
        execStream: () => {
          tries++;
          return sqlcmdReply(sqlServerLoginTimeout);
        },
      }),
    ),
  );

  // Nothing ever answered, so the readiness-supervisor bound ends the attempt, not a member count.
  expect(tries).toBeGreaterThan(60);
  expect(elapsedMs).toBeGreaterThanOrEqual(120_000);
  const attempts = value.attempts;
  expect(taggedErrorJson(attempts[0])).toMatchObject({
    _tag: "ServiceStartError",
    details: { dependency: db.name, reason: "timeout", mutation: "none" },
    remediation: expect.stringContaining(notReadyAdvice),
  });
  expect(attempts[0]?.remediation).not.toContain("authentication");
  expect(await Effect.runPromise(warnings.list)).toMatchObject([
    { code: "LANDO_DATABASE_ADMIN_SEED_UNAVAILABLE" },
    {
      code: "LANDO_DATABASE_CREDENTIAL_CONVERGENCE_FAILED",
      remediation: expect.stringContaining(notReadyAdvice),
      context: { reason: "timeout", mutation: "none" },
    },
  ]);
});

test("keeps retrying a SQL Server that only says it is still starting, past the old window", async () => {
  const { gated } = activation("mssql");
  const state = { databaseExists: false };
  const exec = mssqlExec(state);
  let refused = 0;
  // Faster refusals than the family window allowed before, and more of them than its attempt cap.
  const { value, elapsedMs } = await Effect.runPromise(
    settleUnderTestClock(
      gated({
        execStream: (target, options) => {
          if (refused >= 100) return exec(target, options);
          refused++;
          return sqlcmdReply(sqlServerLoginTimeout);
        },
      }),
    ),
  );

  expect(refused).toBe(100);
  expect(elapsedMs).toBeGreaterThan(24_000);
  expect(state.databaseExists).toBe(true);
  expect(value.attempts).toEqual([undefined, undefined]);
});

test("still reports a wrong SQL Server password as an authentication failure", async () => {
  const { gated, db } = activation("mssql");
  const { value, elapsedMs } = await Effect.runPromise(
    settleUnderTestClock(
      gated({
        execStream: (_target, options) => {
          // One stream per client session: the refusal, plus the wrapper's own recovered verdict
          // that says this is a real rejection rather than a boot still recovering.
          const nonce = options.command[3] === "lando-mssql-client" ? options.command[4] : undefined;
          const diagnostic =
            "Sqlcmd: Error: Microsoft ODBC Driver 18 for SQL Server : Login failed for user 'sa'..";
          return sqlcmdReply(nonce === undefined ? diagnostic : `${diagnostic}\n${nonce}=1`);
        },
      }),
    ),
  );

  const attempts = value.attempts;
  expect(taggedErrorJson(attempts[0])).toMatchObject({
    _tag: "ServiceStartError",
    details: { dependency: db.name, reason: "admin-password-required" },
    remediation: expect.stringContaining("Restore the previous working credentials"),
  });
  expect(attempts[0]?.remediation).not.toContain(notReadyAdvice);
  expect(attempts[0]?.details).not.toHaveProperty("kind");
  // The server answered, so the family window ends the retries well inside the activation budget.
  expect(elapsedMs).toBeGreaterThan(8_000);
  expect(elapsedMs).toBeLessThan(32_000);
});

test.each([
  [
    "a credential reference that does not resolve",
    {
      resolveSecretFiles: () => Effect.succeed([]),
      resolveBuildSecrets: () => Effect.succeed([]),
      resolveEnvironment: () => Effect.succeed({}),
    },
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
  return makeAppPlanFixture({
    ...fixture.target,
    stores: [...fixture.target.stores, { name: "db2-data", kind: "data", scope: "service" }],
    services: {
      ...fixture.target.services,
      [db2]: makeServicePlanFixture({
        ...fixture.db,
        name: db2,
        mounts: fixture.db.mounts.map((mount) =>
          mount.type === "volume" ? { ...mount, store: "db2-data" } : mount,
        ),
      }),
    },
    primaryService: fixture.target.primaryService,
  });
};

const resolvingSession = {
  resolveSecretFiles: () => Effect.succeed([]),
  resolveBuildSecrets: () => Effect.succeed([]),
  resolveEnvironment: (env: Record<string, unknown>) =>
    Effect.succeed(
      Object.fromEntries(
        Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
      ),
    ),
};

test("a cold database does not spend the shared activation budget of its sibling", async () => {
  const fixture = activation("mssql");
  const whole = withSecondDatabase(fixture);
  const db2 = ServiceName.make("db2");
  const storeOf = (service: ServiceName) =>
    whole.services[service]?.mounts.find((mount) => mount.type === "volume")?.store ?? "unbound";
  const identity = (store: string) => ({
    nativeName: store,
    ownerRoot: whole.root,
    generation: "fixture-generation",
    coordinationKey: `${store}-key`,
    origin: "created" as const,
  });
  await Effect.runPromise(
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const cold = yield* Deferred.make<void>();
      const exec = mssqlExec({ databaseExists: true });
      const provider: RuntimeProviderShape = {
        ...fixture.provider,
        inspect: (target) =>
          fixture.provider.inspect(target).pipe(Effect.map((info) => ({ ...info, service: target.service }))),
        locateVolume: (ref) =>
          Effect.succeed({
            nativeName: ref.store,
            coordinationKey: `${ref.store}-key`,
            identity: identity(ref.store),
          }),
        observeBoundVolume: (target) =>
          Effect.sync(() => {
            const store = storeOf(target.service);
            return { ref: { app: whole.id, store }, identity: identity(store) };
          }),
        execStream: (target, options) => {
          // The first cold server answers only when the test releases it, well past the budget.
          const coldOnce = target.service === fixture.db.name;
          if (!coldOnce) return exec(target, options);
          return Stream.unwrap(
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(cold)),
              Effect.as(exec(target, options)),
            ),
          );
        },
      };
      const running = yield* Effect.forkChild(
        fixture.withServices(
          Effect.gen(function* () {
            const worker = yield* makeActivationCredentialWorker({
              plan: whole,
              previousPlan: whole,
              provider,
              session: resolvingSession,
            });
            if (worker === undefined) throw new TypeError("Expected the activation credential worker");
            return yield* withPlanVolumeCoordination({
              plan: whole,
              provider,
              stateStore: fixture.stateStore,
              body: () =>
                Effect.forEach([fixture.db.name, db2], (dependency) =>
                  worker.continueHealthyDependency({
                    consumer: ServiceName.make("client"),
                    dependency,
                    containerId: "native-db",
                    createdVolumes: [],
                  }),
                ),
            });
          }),
        ),
      );
      yield* Deferred.await(started);
      // A cold server that takes 100 seconds, far past the 32 second shared budget.
      yield* TestClock.adjust("100 seconds");
      yield* Deferred.succeed(cold, undefined);
      const attempts = yield* Fiber.join(running);
      const elapsedMs = yield* Clock.currentTimeMillis;
      expect(elapsedMs).toBeGreaterThanOrEqual(100_000);
      expect(attempts).toEqual([undefined, undefined]);
    }).pipe(Effect.provide(TestClock.layer())),
  );
});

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
  const target: AppPlan = makeAppPlanFixture({
    ...fixture.target,
    services: {
      ...fixture.target.services,
      [client]: makeServicePlanFixture({
        ...web,
        name: client,
        dependsOn: [{ service: fixture.db.name, condition: "service_healthy", required: true }],
      }),
    },
    primaryService: fixture.target.primaryService,
  });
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
            resolveSecretFiles: () => Effect.succeed([]),
            resolveBuildSecrets: () => Effect.succeed([]),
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

test.each([
  { attempt: "an uncertain write", reason: "apply", mutation: "possible" },
  { attempt: "slow reads", reason: "timeout", mutation: "none" },
] as const)(
  "a later gate continues the activation's credential work after $attempt",
  async ({ reason, mutation }) => {
    const fixture = activation("mssql");
    const exec = mssqlExec({ databaseExists: mutation === "none", loseWriteResponse: true });
    let calls = 0;
    let answers = false;
    await Effect.runPromise(
      Effect.gen(function* () {
        const running = yield* Effect.forkChild(
          fixture.withServices(
            Effect.gen(function* () {
              const worker = yield* makeActivationCredentialWorker({
                plan: fixture.target,
                provider: {
                  ...fixture.provider,
                  // Each attempt is answered at once, which starts its budget; its later reads are slow.
                  execStream: (target, options) => {
                    calls++;
                    const slow = answers && mutation === "none";
                    answers = true;
                    return slow
                      ? Stream.unwrap(Effect.sleep("20 seconds").pipe(Effect.as(exec(target, options))))
                      : exec(target, options);
                  },
                },
                session: resolvingSession,
              });
              if (worker === undefined) throw new TypeError("Expected the activation credential worker");
              yield* worker.finish({ changed: true, services: { [fixture.db.name]: { action: "started" } } });
              answers = false;
              const finished = { calls, at: yield* Clock.currentTimeMillis };
              const refusal = yield* withPlanVolumeCoordination({
                plan: fixture.target,
                provider: fixture.provider,
                stateStore: fixture.stateStore,
                body: () =>
                  worker.continueHealthyDependency({
                    consumer: ServiceName.make("worker"),
                    dependency: fixture.db.name,
                    containerId: "native-db",
                    createdVolumes: [],
                  }),
              });
              return {
                repeated: calls - finished.calls,
                waitedMs: (yield* Clock.currentTimeMillis) - finished.at,
                refusal,
              };
            }),
          ),
        );
        for (let step = 0; step < 60 && running.pollUnsafe() === undefined; step++) {
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1)));
          yield* TestClock.adjust("1 second");
        }
        const { repeated, waitedMs, refusal } = yield* Fiber.join(running);
        if (mutation === "possible") expect(repeated).toBe(0);
        expect(waitedMs).toBeLessThan(credentialBudgetMs("mssql") / 2);
        expect(taggedErrorJson(refusal)).toMatchObject({
          operation: "database-credential-convergence",
          details: { dependency: fixture.db.name, reason, mutation },
        });
      }).pipe(Effect.provide(TestClock.layer())),
    );
  },
);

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

test.skipIf(process.platform === "win32")(
  "warns with the seed refusal reason, redacted path, and remedy and still converges with the desired administrator",
  async () => {
    const parent = await mkdtemp(join(tmpdir(), "lando-activation-seed-"));
    const token = "seed-path-secret-token";
    const root = join(parent, token);
    try {
      await mkdir(root, { mode: 0o700 });
      await chmod(root, 0o777);
      const redaction = makeRedactionService();
      await Effect.runPromise(redaction.registerValues([token]));
      const { run, warnings } = activation("mssql", {
        userDataRoot: root,
        privateFileAccess: true,
        redaction,
      });
      const state = { databaseExists: false };
      const changes = await run("created", mssqlExec(state));

      expect(state.databaseExists).toBe(true);
      expect(changes).toEqual([{ service: "web", family: "mssql", changedMembers: ["database"] }]);
      const notices = await Effect.runPromise(warnings.list);
      expect(notices).toMatchObject([
        {
          code: "LANDO_DATABASE_ADMIN_SEED_UNAVAILABLE",
          context: { reason: "world-writable" },
        },
        { code: "LANDO_DATABASE_CREATED_ON_EXISTING_STORAGE" },
      ]);
      expect(notices[0]?.context?.path).toContain("[redacted]");
      expect(JSON.stringify(notices[0])).not.toContain(token);
      expect(notices[0]?.remediation).toContain("chmod o-w");
      expect(notices[0]?.remediation).not.toContain("Do not replace an existing seed.");
      expect(await readdir(root)).toEqual([]);
    } finally {
      await rm(parent, { recursive: true, force: true });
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

test("a closed session survives credential attempt classification unchanged", async () => {
  const closed = new ExecutionSessionClosedError({ message: "Closed.", remediation: "Open a new session." });
  const attempt = Effect.gen(function* () {
    const clock = yield* makeCredentialClock({ budgetMs: 10000, startupBudgetMs: 10000 });
    return yield* boundCredentialAttempt({ providerId: "fixture", clock, work: () => Effect.fail(closed) });
  });
  expect(
    await Effect.runPromise(
      Effect.flip(attempt).pipe(Effect.provideService(RedactionService, makeRedactionService())),
    ),
  ).toBe(closed);
});
