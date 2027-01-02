import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { DEPENDENCY_GATE_OPERATION } from "@lando/container-runtime/start-failure";
import {
  ArtifactBuildError,
  ProviderUnavailableError,
  ScratchAppError,
  ServiceNotReadyError,
  ServiceStartError,
} from "@lando/sdk/errors";
import { ProviderId, SecretReference } from "@lando/sdk/schema";
import {
  BuildOrchestrator,
  type RuntimeProviderShape,
  ScratchAppService,
  type ServiceRuntimeInfo,
} from "@lando/sdk/services";
import { Cause, DateTime, Deferred, Effect, Exit, Fiber, Layer, Scope } from "effect";
import { ScratchRegistry } from "../../src/scratch-app/registry.ts";
import { approvedProjectsLayer } from "../approved-secrets.ts";
import { failureOf } from "../subsystems/healthcheck/support.ts";
import { withStartupFixture } from "./startup-fixture.ts";

const running: RuntimeProviderShape["inspect"] = (target) =>
  Effect.succeed<ServiceRuntimeInfo>({
    app: target.app,
    service: target.service,
    providerId: ProviderId.make("lando"),
    status: "running" as const,
    publications: { status: "unknown" },
    lastStartedAt: DateTime.toDate(DateTime.makeUnsafe(0)),
    containerId: "scratch-web",
  });
const acquire = (options: { readonly keepOnFailure?: boolean; readonly detached?: boolean } = {}) =>
  Effect.flatMap(ScratchAppService, (scratch) =>
    scratch.acquire({
      source: { kind: "fork" },
      isolate: "cwd",
      detached: options.detached ?? false,
      ...(options.keepOnFailure === undefined ? {} : { keepOnFailure: options.keepOnFailure }),
    }),
  );

test.each(["build", "apply", "retained build"] as const)(
  "scratch rolls back a failed %s using only recorded storage claims",
  (phase) =>
    withStartupFixture(
      {
        apply: () =>
          Effect.fail(
            new ProviderUnavailableError({
              providerId: "lando",
              operation: "apply",
              message: "injected failure after recording inventory",
              remediation: "Retry apply.",
            }),
          ),
      },
      async (f) => {
        const retained = phase === "retained build";
        const builder = Layer.succeed(BuildOrchestrator, {
          build: (plan) =>
            f.readMarker.pipe(
              Effect.flatMap((marker) => {
                if (marker === undefined) return Effect.die("Build reached a markerless store");
                return phase === "apply"
                  ? Effect.succeed({ plan, artifacts: new Map() })
                  : Effect.fail(
                      new ArtifactBuildError({
                        providerId: "lando",
                        operation: "build",
                        message: "injected failure before recording inventory",
                        remediation: "Retry the build.",
                      }),
                    );
              }),
            ),
          buildApp: () => Effect.void,
        });
        const failed = await Effect.runPromiseExit(
          acquire({ keepOnFailure: retained }).pipe(
            Effect.scoped,
            Effect.provide(f.layer.pipe(Layer.provide(builder))),
          ),
        );
        expect(failureOf(failed)).toMatchObject({
          _tag: "ScratchAppError",
          cause: { _tag: phase === "apply" ? "ProviderUnavailableError" : "ArtifactBuildError" },
        });
        if (retained) {
          const entry = [...f.entries.values()][0];
          if (entry === undefined) throw new TypeError("Expected a retained scratch");
          await Effect.runPromise(
            ScratchAppService.pipe(
              Effect.flatMap((scratch) => scratch.destroy(entry.id)),
              Effect.provide(f.layer),
            ),
          );
        }
        expect(f.entries.size).toBe(0);
        expect(f.nativeCalls).toEqual(phase === "apply" ? ["inventory cleanup"] : []);
        expect(await readFile(join(f.sourceRoot, "keep.txt"), "utf8")).toBe("source survives");
      },
      { strictStorage: true },
    ),
);

test.each([
  [false, false],
  [true, false],
  [false, true],
  [true, true],
])(
  "scratch readiness failure cleans only its instance unless retained (keep=%s detached=%s)",
  async (keepOnFailure, detached) => {
    // Given an applied scratch fork that uses the source root and fails readiness.
    await withStartupFixture(
      {
        inspect: (target) =>
          Effect.succeed<ServiceRuntimeInfo>({
            app: target.app,
            service: target.service,
            providerId: ProviderId.make("lando"),
            status: "exited" as const,
            publications: { status: "unknown" },
            exitCode: 17,
          }),
      },
      async (f) => {
        // When ordinary acquisition fails after apply.
        const exit = await Effect.runPromiseExit(
          acquire({ keepOnFailure, detached }).pipe(Effect.scoped, Effect.provide(f.layer)),
        );
        // Then cleanup follows retention policy and leaves the source untouched.
        const failure = failureOf(exit);
        expect(failure).toMatchObject({
          _tag: "ScratchAppError",
          cause: { _tag: "ServiceNotReadyError" },
        });
        if (!(failure instanceof ScratchAppError) || !(failure.cause instanceof ServiceNotReadyError))
          throw new TypeError("Expected scratch readiness failure");
        expect(failure.message).toContain(failure.cause.message);
        // The CLI prints the remediation of the whole cause chain, so both must agree.
        expect(failure.remediation).toBe(failure.cause.remediation);
        if (!keepOnFailure) expect(failure.remediation).toContain("--keep-on-failure");
        expect(f.applied).toHaveLength(1);
        expect(f.destroyed).toHaveLength(keepOnFailure ? 0 : 1);
        const id = f.applied[0]?.id;
        if (id === undefined) throw new TypeError("Expected applied scratch plan");
        expect(failure.scratchId).toBe(keepOnFailure ? id : undefined);
        expect(existsSync(join(f.root, "scratch", id))).toBe(keepOnFailure);
        expect(f.entries.size).toBe(keepOnFailure ? 1 : 0);
        expect(await readFile(join(f.sourceRoot, "keep.txt"), "utf8")).toBe("source survives");
        expect(f.events.filter((event) => event._tag === "post-scratch-destroy")).toHaveLength(
          keepOnFailure ? 0 : 1,
        );
      },
    );
  },
);

test.each([false, true])(
  "scratch interruption after apply obeys retention policy (keep=%s)",
  async (keepOnFailure) => {
    // Given readiness held at a deterministic gate after provider apply.
    const entered = Deferred.makeUnsafe<void>();
    await withStartupFixture(
      {
        inspect: running,
        exec: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
      },
      async (f) => {
        // When the acquiring fiber is interrupted while probing.
        const fiber = Effect.runFork(acquire({ keepOnFailure }).pipe(Effect.scoped, Effect.provide(f.layer)));
        await Effect.runPromise(Deferred.await(entered));
        await Effect.runPromise(Fiber.interrupt(fiber));
        const exit = await Effect.runPromise(Fiber.await(fiber));
        // Then cancellation stays cancellation, with exactly one reap unless retained.
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
        expect(f.destroyed).toHaveLength(keepOnFailure ? 0 : 1);
        expect(f.entries.size).toBe(keepOnFailure ? 1 : 0);
        expect(await readFile(join(f.sourceRoot, "keep.txt"), "utf8")).toBe("source survives");
      },
    );
  },
);

test.each([false, true])(
  "successful scratch scope preserves detached ownership (detached=%s)",
  async (detached) => {
    // Given a ready scratch service and a separately controlled acquisition scope.
    await withStartupFixture(
      { inspect: running, exec: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }) },
      async (f) => {
        const scope = await Effect.runPromise(Scope.make());
        try {
          // When successful acquisition transfers ownership to its scope or detached registry.
          const handle = await Effect.runPromise(
            acquire({ detached }).pipe(Effect.provideService(Scope.Scope, scope), Effect.provide(f.layer)),
          );
          expect(f.destroyed).toEqual([]);
          await Effect.runPromise(Scope.close(scope, Exit.void));
          // Then scoped instances reap once, while detached instances remain registered.
          expect(f.destroyed).toEqual(detached ? [] : [handle.id]);
          expect(f.entries.has(handle.id)).toBe(detached);
          expect(existsSync(join(f.root, "scratch", handle.id))).toBe(detached);
          expect(await readFile(join(f.sourceRoot, "keep.txt"), "utf8")).toBe("source survives");
        } finally {
          await Effect.runPromise(Scope.close(scope, Exit.void));
        }
      },
    );
  },
);

test("scratch apply failure uses the same acquisition cleanup boundary", async () => {
  // Given provider mutation followed by an apply error.
  await withStartupFixture(
    {
      apply: () =>
        Effect.fail(
          new ProviderUnavailableError({
            providerId: "lando",
            operation: "apply",
            message: "injected apply failure",
            remediation: "Install or start the `lando` provider and confirm it can perform `apply`.",
          }),
        ),
    },
    async (f) => {
      // When apply fails before completion begins.
      const exit = await Effect.runPromiseExit(acquire().pipe(Effect.scoped, Effect.provide(f.layer)));
      // Then failure retains its cause and reaps the task-owned instance once.
      expect(failureOf(exit)).toMatchObject({
        _tag: "ScratchAppError",
        cause: { _tag: "ProviderUnavailableError" },
        remediation: expect.stringContaining("`lando` provider"),
      });
      expect(f.destroyed).toHaveLength(1);
      expect(f.entries.size).toBe(0);
      expect(await readFile(join(f.sourceRoot, "keep.txt"), "utf8")).toBe("source survives");
    },
  );
});

const sourceAdvice =
  "Correct the source Landofile and retry scratch acquisition. Use --keep-on-failure to retain a failing instance for inspection.";

const startFailure =
  (
    fields: Pick<ConstructorParameters<typeof ServiceStartError>[0], "remediation"> &
      Partial<ConstructorParameters<typeof ServiceStartError>[0]>,
  ): RuntimeProviderShape["apply"] =>
  () =>
    Effect.fail(
      new ServiceStartError({
        providerId: "lando",
        operation: "bringUp.start",
        service: "web",
        message: "injected start failure",
        ...fields,
      }),
    );

test.each([true, false])(
  "a scratch command that stops during apply fails like one readiness catches (keep=%s)",
  async (keepOnFailure) => {
    const failures: string[][] = [];
    for (const provider of [
      {
        apply: startFailure({
          details: { startFailure: { status: "exited", exitCode: 17 } },
          remediation: "Check the container.",
        }),
      },
      {
        inspect: (target: Parameters<RuntimeProviderShape["inspect"]>[0]) =>
          Effect.succeed<ServiceRuntimeInfo>({
            app: target.app,
            service: target.service,
            providerId: ProviderId.make("lando"),
            status: "exited",
            publications: { status: "unknown" },
            exitCode: 17,
          }),
      },
    ])
      await withStartupFixture(provider, async (f) => {
        const failure = failureOf(
          await Effect.runPromiseExit(
            acquire({ keepOnFailure }).pipe(Effect.scoped, Effect.provide(f.layer)),
          ),
        );
        if (!(failure instanceof ScratchAppError)) throw new TypeError("Expected a scratch failure");
        const id = [...f.entries.keys()][0] ?? f.destroyed[0];
        if (id === undefined) throw new TypeError("Expected a scratch id");
        expect(failure.cause).toMatchObject({ _tag: "ServiceNotReadyError", exitCode: 17 });
        failures.push([failure.message, failure.remediation].map((text) => text.replaceAll(id, "<id>")));
      });
    const expected = [
      "Unable to start scratch app <id>. Service web stopped: its command exited with code 17.",
      keepOnFailure
        ? "Run `lando scratch:logs <id> -s web` to diagnose the service and fix it."
        : sourceAdvice,
    ];
    expect(failures).toEqual([expected, expected]);
  },
);

test.each([true, false])(
  "a start failure that printed nothing keeps its own advice (keep=%s)",
  async (keepOnFailure) => {
    await withStartupFixture({ apply: startFailure({ remediation: "Free the port." }) }, async (f) => {
      const failure = failureOf(
        await Effect.runPromiseExit(acquire({ keepOnFailure }).pipe(Effect.scoped, Effect.provide(f.layer))),
      );
      expect(failure).toMatchObject({
        _tag: "ScratchAppError",
        cause: { _tag: "ServiceStartError" },
        remediation: "Free the port.",
      });
    });
  },
);

test.each([true, false])(
  "a scratch that could not be inspected keeps its provider advice (keep=%s)",
  async (keepOnFailure) => {
    const inspect: RuntimeProviderShape["inspect"] = () =>
      Effect.fail(
        new ProviderUnavailableError({
          providerId: "lando",
          operation: "inspect",
          message: "provider unreachable",
          remediation: "Start the provider.",
        }),
      );
    await withStartupFixture({ inspect }, async (f) => {
      const failure = failureOf(
        await Effect.runPromiseExit(acquire({ keepOnFailure }).pipe(Effect.scoped, Effect.provide(f.layer))),
      );
      const remediation = "Run `lando doctor` to diagnose and restore the provider, then retry start.";
      expect(failure).toMatchObject({
        _tag: "ScratchAppError",
        remediation,
        cause: { _tag: "ServiceNotReadyError", reason: "inspect-failed", remediation },
      });
    });
  },
);

const jobLogs = "Run `lando scratch:logs scratch-demo -s job` to diagnose dependency job.";

test.each([
  { keepOnFailure: true, logTail: true, remediation: jobLogs },
  { keepOnFailure: false, logTail: true, remediation: sourceAdvice },
  { keepOnFailure: false, logTail: false, remediation: sourceAdvice },
])(
  "a failed dependency points to logs only while the scratch exists (%j)",
  async ({ keepOnFailure, logTail, remediation }) => {
    const tail = { service: "job", lines: ["boom"], truncated: false, exitCode: 7 };
    await withStartupFixture(
      {
        apply: startFailure({
          operation: DEPENDENCY_GATE_OPERATION,
          remediation: jobLogs,
          ...(logTail ? { logTail: tail } : {}),
        }),
      },
      async (f) => {
        const failure = failureOf(
          await Effect.runPromiseExit(
            acquire({ keepOnFailure }).pipe(Effect.scoped, Effect.provide(f.layer)),
          ),
        );
        if (!(failure instanceof ScratchAppError) || !(failure.cause instanceof ServiceStartError))
          throw new TypeError("Expected a scratch start failure");
        expect(failure.remediation).toBe(remediation);
        expect(failure.cause.remediation).toBe(remediation);
        expect(failure.cause.logTail).toEqual(logTail ? tail : undefined);
        expect(f.entries.size).toBe(keepOnFailure ? 1 : 0);
      },
    );
  },
);

test("scratch interruption during apply reaps the acquiring instance", async () => {
  // Given an apply held after acquisition has taken ownership of the instance.
  const entered = Deferred.makeUnsafe<void>();
  await withStartupFixture(
    { apply: () => Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)) },
    async (f) => {
      // When acquisition is interrupted before completion can run.
      const fiber = Effect.runFork(acquire().pipe(Effect.scoped, Effect.provide(f.layer)));
      await Effect.runPromise(Deferred.await(entered));
      await Effect.runPromise(Fiber.interrupt(fiber));
      const exit = await Effect.runPromise(Fiber.await(fiber));
      // Then the failure boundary reaps once and preserves the interruption and source.
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      const lifecycle = f.events.map(({ _tag }) => _tag);
      const nested = [
        "pre-scratch-acquire",
        "pre-scratch-materialize",
        "post-scratch-materialize",
        "pre-scratch-start",
        "pre-app-start",
        "pre-start",
        "pre-scratch-destroy",
        "pre-stop",
        "post-stop",
        "pre-destroy",
        "post-destroy",
        "post-scratch-destroy",
      ];
      expect(lifecycle.filter((tag) => nested.includes(tag))).toEqual(nested);
      expect(lifecycle).not.toContain("pre-scratch-stop");
      expect(lifecycle).not.toContain("post-scratch-stop");
      expect(f.nativeCalls).toEqual(["inventory cleanup"]);
      expect(lifecycle).not.toContain("post-scratch-start");
      expect(lifecycle).not.toContain("post-start");
      expect(lifecycle).not.toContain("post-app-start");
      expect(lifecycle).not.toContain("post-scratch-acquire");
      expect(f.destroyed).toHaveLength(1);
      expect(f.entries.size).toBe(0);
      expect(await readFile(join(f.sourceRoot, "keep.txt"), "utf8")).toBe("source survives");
    },
  );
});

test("scratch converted to detached during its scope stays registered", async () => {
  // Given a successful foreground acquisition that is retained before scope close.
  await withStartupFixture(
    { inspect: running, exec: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }) },
    async (f) => {
      // When registry ownership becomes detached before the foreground scope closes.
      const handle = await Effect.runPromise(
        Effect.gen(function* () {
          const handle = yield* acquire();
          const registry = yield* ScratchRegistry;
          const entry = yield* registry.get(handle.id);
          if (entry === undefined)
            return yield* Effect.die("Scratch acquisition did not register its instance");
          yield* registry.upsert("detach", entry);
          return handle;
        }).pipe(Effect.scoped, Effect.provide(f.layer)),
      );
      // Then the scope does not reclaim the detached instance or remove the source.
      expect(f.destroyed).toEqual([]);
      expect(f.entries.get(handle.id)?.detached).toBe(true);
      expect(existsSync(join(f.root, "scratch", handle.id))).toBe(true);
      expect(await readFile(join(f.sourceRoot, "keep.txt"), "utf8")).toBe("source survives");
    },
  );
});

test.each([false, true])(
  "scratch registration interruption stays acquisition-owned (keep=%s)",
  async (keepOnFailure) => {
    // Given completed readiness and a pending final registry update.
    const entered = Deferred.makeUnsafe<void>();
    await withStartupFixture(
      { inspect: running, exec: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }) },
      async (f) => {
        // When cancellation arrives before acquisition has returned its handle.
        const fiber = Effect.runFork(acquire({ keepOnFailure }).pipe(Effect.scoped, Effect.provide(f.layer)));
        await Effect.runPromise(Deferred.await(entered));
        await Effect.runPromise(Fiber.interrupt(fiber));
        const exit = await Effect.runPromise(Fiber.await(fiber));
        // Then keep-on-failure wins rather than an already-registered success finalizer.
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
        expect(f.destroyed).toHaveLength(keepOnFailure ? 0 : 1);
        expect(f.entries.size).toBe(keepOnFailure ? 1 : 0);
        expect(await readFile(join(f.sourceRoot, "keep.txt"), "utf8")).toBe("source survives");
      },
      { registration: Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)) },
    );
  },
);

test("real scratch acquisition brackets materialization and app startup exactly once", async () => {
  await withStartupFixture(
    { inspect: running, exec: () => Effect.succeed({ exitCode: 0, stdout: "", stderr: "" }) },
    async (f) => {
      const handle = await Effect.runPromise(
        Effect.gen(function* () {
          const handle = yield* acquire({ detached: true });
          const scratch = yield* ScratchAppService;
          expect(yield* scratch.start(handle.id)).toEqual(handle);
          return handle;
        }).pipe(Effect.scoped, Effect.provide(f.layer)),
      );
      const bracket = [
        "pre-scratch-acquire",
        "pre-scratch-materialize",
        "post-scratch-materialize",
        "pre-scratch-start",
        "pre-app-start",
        "pre-start",
        "post-app-start",
        "post-start",
        "post-scratch-start",
        "post-scratch-acquire",
      ];
      expect(f.events.map(({ _tag }) => _tag).filter((tag) => bracket.includes(tag))).toEqual(bracket);
      expect(f.events.find(({ _tag }) => _tag === "post-scratch-acquire")).toMatchObject({
        scope: "scratch",
        app: handle.app,
        reason: "acquire",
        source: { kind: "fork" },
        isolate: "cwd",
        detached: true,
      });
    },
  );
});

test.skipIf(process.platform === "win32")(
  "a scratch app root is open to container users while its parents follow the umask",
  async () => {
    await withStartupFixture({ inspect: running }, async (f) => {
      const umask = process.umask(0o077);
      try {
        const modes = await Effect.runPromise(
          acquire().pipe(
            Effect.flatMap((handle) =>
              Effect.promise(async () => {
                const instance = join(f.root, "scratch", String(handle.id));
                return Promise.all(
                  [instance, join(instance, "root")].map(async (path) => (await stat(path)).mode & 0o777),
                );
              }),
            ),
            Effect.scoped,
            Effect.provide(f.layer),
          ),
        );
        expect(modes).toEqual([0o700, 0o755]);
      } finally {
        process.umask(umask);
      }
    });
  },
);

test("a scratch start names every missing secret before it builds or applies", async () => {
  const built: string[] = [];
  const builder = Layer.succeed(
    BuildOrchestrator,
    BuildOrchestrator.of({
      build: (plan) =>
        Effect.sync(() => {
          built.push(plan.id);
          return { plan, artifacts: new Map() };
        }),
      buildApp: () => Effect.void,
    }),
  );
  await withStartupFixture(
    {
      previewApply: (plan) =>
        Effect.succeed(
          Object.fromEntries(
            Object.keys(plan.services).map((name) => [name, { change: { action: "create" } as const }]),
          ),
        ),
    },
    async (fixture) => {
      const failure = failureOf(
        await Effect.runPromiseExit(
          acquire().pipe(
            Effect.scoped,
            Effect.provide(approvedProjectsLayer),
            Effect.provide(fixture.layer.pipe(Layer.provide(builder))),
          ),
        ),
      );
      if (!(failure instanceof ScratchAppError)) throw new TypeError("Expected a scratch failure");
      expect(failure.cause).toMatchObject({
        _tag: "SecretsUnavailableError",
        failures: [
          { _tag: "SecretNotFoundError", id: "SCRATCH_A", services: ["web"] },
          { _tag: "SecretNotFoundError", id: "SCRATCH_B", services: ["web"] },
        ],
      });
      expect({ built, applied: fixture.applied }).toEqual({ built: [], applied: [] });
    },
    {
      web: {
        environment: {
          A: { _tag: "SecretRef", reference: SecretReference.make("SCRATCH_A") },
          B: { _tag: "SecretRef", reference: SecretReference.make("SCRATCH_B") },
        },
      },
    },
  );
});
