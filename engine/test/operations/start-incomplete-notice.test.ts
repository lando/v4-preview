import { describe, expect, test } from "bun:test";
import { annotateFailureContext } from "@lando/sdk/command-result";
import {
  ProviderUnavailableError,
  RouteUrlBindingError,
  ServiceNotFoundError,
  ServiceStorageResetError,
} from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  ProviderId,
  ServiceName,
  type ServicePlan,
  type ServiceRunObservation,
} from "@lando/sdk/schema";
import {
  RuntimeProviderRegistry,
  type RuntimeProviderShape,
  type ServiceRuntimeFields,
  type ServiceRuntimeInfo,
} from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { Cause, DateTime, Deferred, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import {
  type IncompleteStartCommand,
  markStartMutation,
  withIncompleteStartNotice,
} from "../../src/operations/start-incomplete-notice.ts";
import { CommandWarnings, makeCommandWarnings } from "../../src/services/command-warnings.ts";

const providerId = ProviderId.make("lando");
const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-10-20T00:00:00Z"),
  source: "start-incomplete-notice.test",
  runtime: 4 as const,
};
const service = (name: string): ServicePlan =>
  makeServicePlanFixture({
    name: ServiceName.make(name),
    type: "node",
    provider: providerId,
    artifact: { kind: "ref", ref: "node:22-alpine" },
  });
const plan: AppPlan = makeAppPlanFixture({
  id: AppId.make("notice"),
  name: "notice",
  slug: "notice",
  root: AbsolutePath.make("/tmp/lando-notice"),
  provider: providerId,
  services: Object.fromEntries(
    ["web", "db", "worker", "cache", "gone"].map((name) => [ServiceName.make(name), service(name)]),
  ),
  metadata,
  primaryService: undefined,
});

type Observed = (Partial<ServiceRuntimeFields> & ServiceRunObservation) | "fails" | "hangs" | "defects";

const runtimeFor = (
  name: string,
  observed: Partial<ServiceRuntimeFields> & ServiceRunObservation,
): ServiceRuntimeInfo => ({
  app: plan.id,
  service: ServiceName.make(name),
  providerId,
  publications: { status: "unknown" },
  ...observed,
});

const makeRegistry = (observations: Readonly<Record<string, Observed>>, inspected: string[]) => {
  const provider: RuntimeProviderShape = {
    ...TestRuntimeProvider,
    inspect: (target) => {
      const name = String(target.service);
      inspected.push(name);
      const observed = observations[name] ?? { status: "absent" as const };
      if (observed === "defects") return Effect.die("inspect defect");
      if (observed === "hangs") return Effect.never;
      if (observed === "fails")
        return Effect.fail(
          new ProviderUnavailableError({
            providerId: "lando",
            operation: "inspect",
            message: "down",
            remediation: "Install or start the `lando` provider and confirm it can perform `inspect`.",
          }),
        );
      return Effect.succeed(runtimeFor(name, observed));
    },
  };
  return makeTestRuntimeProviderRegistry({
    list: Effect.succeed([providerId]),
    select: () => Effect.succeed(provider),
  });
};

const failing = Effect.fail("start failed" as const);
const mutated = markStartMutation(plan);
/** A reset failure as its ledger reports it. */
const failingAfterStorage = (context: {
  readonly storageDeleted?: readonly string[];
  readonly storageCreated?: readonly string[];
  readonly storageDeleteUnconfirmed?: readonly string[];
}) => Effect.failCause(annotateFailureContext(Cause.fail("start failed" as const), context));

const run = <A, E>(
  effect: Effect.Effect<A, E>,
  options: {
    readonly observations?: Readonly<Record<string, Observed>>;
    readonly failureNotices?: boolean;
    readonly command?: IncompleteStartCommand;
  } = {},
) => {
  const warnings = makeCommandWarnings({ failureNotices: options.failureNotices ?? true });
  const inspected: string[] = [];
  return Effect.runPromise(
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        withIncompleteStartNotice(effect, options.command ?? { verb: "start" }),
      );
      return { exit, notices: yield* warnings.failureNotices, inspected };
    }).pipe(
      Effect.provideService(CommandWarnings, warnings),
      Effect.provideService(RuntimeProviderRegistry, makeRegistry(options.observations ?? {}, inspected)),
    ),
  );
};

describe("incomplete start notice", () => {
  test("a successful start adds no notice", async () => {
    // Given / When: a start that mutates and succeeds.
    const { exit, notices } = await run(mutated.pipe(Effect.as("ok")));
    // Then: nothing is reported.
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(notices).toEqual([]);
  });

  test("target resolution failure without a plan says no app resources changed", async () => {
    // Given / When: target resolution fails before producing a plan or marking a mutation.
    const { exit, notices, inspected } = await run(
      failing.pipe(Effect.as(plan), Effect.flatMap(markStartMutation)),
    );
    // Then: the primary failure is unchanged and nothing is observed.
    expect(Exit.isFailure(exit)).toBe(true);
    expect(inspected).toEqual([]);
    expect(notices).toEqual([
      "Start did not complete. No app resources changed. Fix the reported error, then run `lando start`.",
    ]);
  });

  test("a selected rebuild names the command that was run", async () => {
    // Given / When: rebuild of one service fails before it changes anything.
    const { notices } = await run(failing.pipe(Effect.as(plan), Effect.flatMap(markStartMutation)), {
      command: { verb: "rebuild", services: ["web"] },
    });
    // Then: the notice names rebuild and that service, not start.
    expect(notices).toEqual([
      "Rebuild did not complete. No app resources changed. Fix the reported error, then run `lando rebuild -s web`.",
    ]);
  });

  test("defers to an error whose remedy names a different command", async () => {
    // Given a selected restart refused before any change, with a remedy that names another command.
    const refused = Effect.fail({
      _tag: "ProviderUnavailableError" as const,
      remediation: "Run `lando start` to start the app.",
    });
    // When the footer is written.
    const { notices } = await run(refused, { command: { verb: "restart", services: ["web"] } });
    // Then it confirms nothing changed without telling the user to rerun the refused command.
    expect(notices).toEqual(["Restart did not complete. No app resources changed."]);
  });

  test("a storage reset refusal never recommends rerunning the refused command", async () => {
    // Given a reset refused before it stopped or deleted anything, whose remedy names no other command.
    const refused = Effect.fail(
      new ServiceStorageResetError({
        app: "notice",
        reason: "target-not-mounted",
        target: "/nope",
        message: "No volume is mounted at /nope.",
        remediation: "Choose the mount at /root.",
      }),
    );
    // When the footer is written for the command that failed.
    const { notices } = await run(refused, {
      command: { verb: "storage:reset", services: ["db"], paths: ["/nope"] },
    });
    // Then it reports no change and leaves the fix to the error's own remedy.
    expect(notices).toEqual(["Storage reset did not complete. No app resources changed."]);
  });

  test("a refused holder does not recommend repeating storage reset after launch preparation", async () => {
    const refusal = new ServiceStorageResetError({
      app: "notice",
      reason: "unexpected-holder",
      holders: ["old-worker"],
      message: "An unapproved container still holds this volume.",
      remediation: "Remove the unapproved holder before deciding what to reset.",
    });
    const { notices } = await run(mutated.pipe(Effect.andThen(Effect.fail(refusal))), {
      command: { verb: "storage:reset", services: ["web"], paths: ["/app/my venv"] },
      observations: { web: { status: "running", containerId: "web-id" } },
    });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("web");
    expect(notices[0]).not.toContain("lando storage:reset");
  });

  test("a retained route consumer's broader recovery supersedes the original reset", async () => {
    const refusal = new RouteUrlBindingError({
      reason: "retained-consumer",
      service: "web",
      consumers: ["worker"],
      message: "The worker's public route binding would change.",
      remediation: "Run `lando start` or include the worker in the selection.",
    });
    const { notices } = await run(mutated.pipe(Effect.andThen(Effect.fail(refusal))), {
      command: { verb: "storage:reset", services: ["web"] },
      observations: { web: { status: "running", containerId: "web-id" } },
    });
    expect(notices).toEqual([expect.stringContaining("Running: web")]);
    expect(notices[0]).not.toContain("lando storage:reset");
  });

  test.each(["start", "restart"] as const)(
    "%s does not recommend rerunning an invalid service selection",
    async (verb) => {
      const refused = Effect.fail(
        new ServiceNotFoundError({
          providerId,
          operation: "selectServices",
          service: "missing",
          message: "Service is not defined.",
          remediation: "Choose one of: web.",
        }),
      );
      const { notices } = await run(refused, { command: { verb, services: ["missing"] } });
      expect(notices).toEqual([
        `${verb === "start" ? "Start" : "Restart"} did not complete. No app resources changed.`,
      ]);
    },
  );

  test("keeps the rerun advice when the remedy names the same command", async () => {
    // Given a refusal whose remedy itself says to rerun the command that failed.
    const refused = Effect.fail({ _tag: "AppResolveError" as const, remediation: "Then run `lando start`." });
    // When the footer is written.
    const { notices } = await run(refused);
    // Then the rerun advice stays.
    expect(notices).toEqual([
      "Start did not complete. No app resources changed. Fix the reported error, then run `lando start`.",
    ]);
  });

  test.each(["created", "paused", "exited", "dead"] as const)(
    "classifies known %s alongside running and unverified services",
    async (status) => {
      // Given: one running, one created, one stopped, one unobservable, and one missing container.
      const observations = {
        web: { status: "running", containerId: "web-id" },
        db: { status: "exited", containerId: "db-id" },
        worker: { status, containerId: "worker-id" },
        cache: "fails",
        gone: { status: "absent" },
      } as const;
      // When: the start fails after it began changing app resources.
      const { exit, notices } = await run(mutated.pipe(Effect.andThen(failing)), { observations });
      // Then: the failure is unchanged and one notice lists what was left in place.
      expect(Exit.isFailure(exit)).toBe(true);
      expect(notices).toEqual([
        status === "paused"
          ? "Start did not complete. Resources were left in place. Running: web; paused: worker; created/stopped: db; unverified: cache. Agent forwarding/file sync remain active where established. Inspect `lando info` and `lando logs`; fix the reported error, then run `lando start`. Run `lando stop` to shut down or `lando destroy --keep-data` to tear down the app without deleting named data volumes."
          : "Start did not complete. Resources were left in place. Running: web; created/stopped: db, worker; unverified: cache. Agent forwarding/file sync remain active where established. Inspect `lando info` and `lando logs`; fix the reported error, then run `lando start`. Run `lando stop` to shut down or `lando destroy --keep-data` to tear down the app without deleting named data volumes.",
      ]);
    },
  );

  test("an interrupted start still reports what it left in place and stays interrupted", async () => {
    // Given / When: a start interrupted after it began changing app resources.
    const { exit, notices } = await run(mutated.pipe(Effect.andThen(Effect.interrupt)), {
      observations: { web: { status: "running", containerId: "web-id" } },
    });
    // Then: interruption propagates unchanged and the notice is recorded.
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
    expect(notices[0]).toContain("Running: web;");
  });

  test("machine output gets no notice and observes nothing", async () => {
    // Given / When: a failed start whose host prints no failure notices.
    const { notices, inspected } = await run(mutated.pipe(Effect.andThen(failing)), {
      failureNotices: false,
    });
    // Then: the envelope stays unchanged.
    expect(notices).toEqual([]);
    expect(inspected).toEqual([]);
  });

  test.each([false, true])(
    "a nested start reports once and retains the first full plan (outer mark=%s)",
    async (outer) => {
      // Given: a restart-like operation whose inner start marks the mutation and fails.
      const subset = { ...plan, services: { web: service("web") } };
      const inner = withIncompleteStartNotice(
        markStartMutation(outer ? subset : plan).pipe(Effect.andThen(failing)),
        { verb: "start" },
      );
      // When: the outer operation fails with it.
      const { notices, inspected } = await run((outer ? mutated : Effect.void).pipe(Effect.andThen(inner)));
      // Then: exactly one notice reflects the inner mutation.
      expect(notices).toHaveLength(1);
      expect(notices[0]).toContain("Resources were left in place.");
      expect(inspected).toEqual(["web", "db", "worker", "cache", "gone"]);
    },
  );

  test("library callers without a command warning sink are unaffected", async () => {
    // Given / When: a failed start outside the CLI.
    const exit = await Effect.runPromiseExit(
      withIncompleteStartNotice(mutated.pipe(Effect.andThen(failing)), { verb: "start" }).pipe(Effect.scoped),
    );
    // Then: the failure is unchanged.
    expect(Exit.isFailure(exit)).toBe(true);
  });

  test.each([
    ["unknown", "web-id", "unverified: web."],
    ["removing", "web-id", "unverified: web."],
    ["unknown", undefined, "unverified: web."],
    ["absent", undefined, "unverified: none."],
    ["restarting", "web-id", "Running: web (restarting);"],
  ] as const)("does not report %s as stopped", async (status, containerId, expected) => {
    // Given / When: an observed container whose state is not stopped.
    const { notices } = await run(mutated.pipe(Effect.andThen(failing)), {
      observations: { web: { status, ...(containerId === undefined ? {} : { containerId }) } },
    });
    // Then: only positively classified states are reported as stopped.
    expect(notices[0]).toContain("created/stopped: none;");
    expect(notices[0]).toContain(expected);
  });

  test.each([false, true])(
    "inspection defects preserve the primary cause (interrupt=%s)",
    async (interrupted) => {
      // Given: a primary failure or interruption followed by a broken inspection.
      const original = interrupted ? Cause.interrupt(123) : Cause.fail("start failed");
      const primary = Effect.failCause(original);
      // When: inventory runs after mutation.
      const { exit, notices } = await run(mutated.pipe(Effect.andThen(primary)), {
        observations: { web: "defects", db: { status: "running", containerId: "db-id" } },
      });
      // Then: no inventory defect contaminates the primary failure or loses healthy observations.
      expect(exit).toEqual(Exit.failCause(original));
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(interrupted);
      expect(notices[0]).toContain("Running: db;");
      expect(notices[0]).toContain("unverified: web.");
    },
  );

  test.each(["immediate", "slow", "hanging"])(
    "bounds %s provider selection and inspection by one total second",
    async (mode) => {
      // Given: selection consumes part or all of the inventory budget; db never answers.
      const warnings = makeCommandWarnings({ failureNotices: true });
      const inspected: string[] = [];
      const registry = makeRegistry(
        {
          web: { status: "running", containerId: "w" },
          db: "hangs",
          worker: "hangs",
          cache: "hangs",
          gone: "hangs",
        },
        inspected,
      );
      // When: the test clock reaches the single shared deadline.
      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const release = yield* Deferred.make<void>();
          const selection =
            mode === "hanging" ? Deferred.await(release) : Effect.sleep(mode === "slow" ? "750 millis" : 0);
          const fiber = yield* Effect.forkChild(
            Effect.exit(
              withIncompleteStartNotice(mutated.pipe(Effect.andThen(failing)), { verb: "start" }),
            ).pipe(
              Effect.provideService(
                RuntimeProviderRegistry,
                makeTestRuntimeProviderRegistry({
                  base: registry,
                  select: (target) => selection.pipe(Effect.andThen(() => registry.select(target))),
                }),
              ),
            ),
          );
          yield* TestClock.adjust("999 millis");
          const early = yield* warnings.failureNotices;
          yield* TestClock.adjust("1 millis");
          const atDeadline = yield* warnings.failureNotices;
          // Release the old implementation too, so the red test fails without leaking a fiber.
          yield* Deferred.succeed(release, undefined);
          yield* TestClock.adjust("2 seconds");
          const exit = yield* Fiber.join(fiber);
          return { early, atDeadline, exit };
        }).pipe(Effect.provideService(CommandWarnings, warnings), Effect.provide(TestClock.layer())),
      );
      // Then: completed web survives, and selection never gets its own extra budget.
      expect(result.early).toEqual([]);
      expect(result.atDeadline).toHaveLength(1);
      expect(result.atDeadline[0]).toContain(
        mode === "hanging"
          ? "Running: none; created/stopped: none; unverified: web, db, worker, cache, gone."
          : "Running: web; created/stopped: none; unverified: db, worker, cache, gone.",
      );
      expect(result.exit).toEqual(await Effect.runPromiseExit(failing));
    },
  );

  test("after a reset deleted storage the footer names it and advises lando start", async () => {
    // Given a reset that deleted a volume and recorded the fresh one.
    const reset = mutated.pipe(
      Effect.andThen(failingAfterStorage({ storageDeleted: ["db-data"], storageCreated: ["db-data"] })),
    );
    // When the footer is written.
    const { notices } = await run(reset, {
      observations: { web: { status: "running", containerId: "web-id" } },
      command: { verb: "storage:reset", services: ["db"] },
    });
    // Then one footer says what is gone and never sends the user to rerun the reset.
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("Storage already deleted: db-data. New volumes exist for: db-data.");
    expect(notices[0]).toContain("Run `lando start` to recreate the services");
    expect(notices[0]).not.toContain("lando storage:reset");
  });

  test("after an unanswered delete the footer says the storage may already be deleted", async () => {
    // Given a reset that sent a delete and never saw it return.
    const reset = mutated.pipe(
      Effect.andThen(failingAfterStorage({ storageDeleteUnconfirmed: ["db-data"] })),
    );
    // When the footer is written.
    const { notices } = await run(reset, {
      observations: { web: { status: "running", containerId: "web-id" } },
      command: { verb: "storage:reset", services: ["db"] },
    });
    // Then it reports the uncertainty and sends the user to start instead of repeating the reset.
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("Storage may already be deleted: db-data.");
    expect(notices[0]).toContain("Run `lando start` to recreate the services");
    expect(notices[0]).not.toContain("lando storage:reset");
  });

  test("the footer reports confirmed and uncertain deletes separately", async () => {
    // Given a confirmed delete next to one still unanswered.
    const reset = mutated.pipe(
      Effect.andThen(
        failingAfterStorage({ storageDeleted: ["db-data"], storageDeleteUnconfirmed: ["cache-data"] }),
      ),
    );
    // When the footer is written.
    const { notices } = await run(reset, { observations: {} });
    // Then the confirmed store is reported deleted and only the other one as uncertain.
    expect(notices[0]).toContain("Storage already deleted: db-data.");
    expect(notices[0]).toContain("Storage may already be deleted: cache-data.");
    expect(notices[0]).toContain("Run `lando start`");
  });

  test("permitted reset retry repeats all services and shell-quotes every path", async () => {
    const { notices } = await run(failing, {
      command: {
        verb: "storage:reset",
        services: ["web", "worker"],
        paths: ["/app/my venv", "/app/another venv"],
      },
    });
    expect(notices[0]).toContain(
      "lando storage:reset -s web -s worker --path '/app/my venv' --path '/app/another venv'",
    );
  });

  test("reports a foreign-root inspect result as unverified, never running", async () => {
    // Given: provider inspect already refused ownership (no containerId, unknown state).
    const observations = {
      web: { status: "unknown", labels: { "dev.lando.app-root": "/other/app" } },
    } as const;
    // When: start fails after mutation and inventory observes that service.
    const { notices } = await run(mutated.pipe(Effect.andThen(failing)), { observations });
    // Then: the notice must not list it under Running/created/stopped.
    expect(notices[0]).toContain("Running: none;");
    expect(notices[0]).toContain("created/stopped: none;");
    expect(notices[0]).toContain("unverified: web.");
  });
});
