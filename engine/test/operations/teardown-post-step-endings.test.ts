import { describe, expect, test } from "bun:test";
import { failureOutcomeFromCause } from "@lando/sdk/command-result";
import { StateStoreError } from "@lando/sdk/errors";
import { AbsolutePath, AppId, type AppRef } from "@lando/sdk/schema";
import { RouterService } from "@lando/sdk/services";
import { TestRouterService } from "@lando/sdk/test";
import { Cause, Deferred, Effect, Exit, Fiber } from "effect";
import type { ResolvedAppTarget } from "../../src/landofile/app-resolution.ts";
import { destroyAppForTarget } from "../../src/operations/destroy.ts";
import { publishDestroyCompletion } from "../../src/operations/destroy-events.ts";
import type { TeardownPlan } from "../../src/operations/destroy-plan.ts";
import { haltAppRuntime, stopAppForTarget } from "../../src/operations/stop.ts";
import { EventCommandExecutor } from "../../src/services/event-command-executor.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";
import { withAuthoredProjectEvents } from "./event-plan.ts";
import { byTag, makeHarness, plan } from "./start-progress-topology-support.ts";

type CommandEnding = ReturnType<(typeof EventCommandExecutor.Service)["run"]>;

const postStop = "app:info";
const postDestroy = "app:logs";
const crash = Effect.die(new TypeError("post step crashed"));
const succeed = Effect.succeed({ exitCode: 0, stdout: "", stderr: "" });
const buildResultsLocked = new StateStoreError({
  reason: "lock",
  operation: "open",
  message: "build results are locked",
  remediation: "Retry.",
});

/** An app whose post-stop and post-destroy steps each run one command that ends as the test says. */
const makeApp = (
  endings: Readonly<Record<string, CommandEnding>>,
  options: { readonly locked?: boolean } = {},
) => {
  const hooked = withAuthoredProjectEvents(plan, {
    "post-stop": [{ command: postStop }],
    "post-destroy": [{ command: postDestroy }],
  });
  const state = makeTestStateStore();
  const harness = makeHarness({
    plannedApp: hooked,
    appliedPlans: [hooked],
    stateStore: {
      ...state,
      service: {
        ...state.service,
        open: (spec) =>
          options.locked === true && spec.namespace === "build-results-owned"
            ? Effect.fail(buildResultsLocked)
            : state.service.open(spec),
      },
    },
  });
  const commands: string[] = [];
  const withdrawn: string[] = [];
  const target = {
    plan: hooked,
    root: hooked.root,
    app: { kind: "user", id: hooked.id, root: hooked.root },
    landofile: literalTestLandofile({ name: hooked.name, services: {} }, hooked.root),
  } satisfies ResolvedAppTarget;
  const provided = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(EventCommandExecutor, {
        run: ({ command }) => {
          commands.push(command);
          return endings[command] ?? succeed;
        },
      }),
      Effect.provideService(RouterService, {
        ...TestRouterService,
        removeRoutes: ({ ownerKey }) => Effect.sync(() => void withdrawn.push(ownerKey)),
      }),
      Effect.provide(harness.layer),
      Effect.provide(BunFileSystem.layer),
    );
  return {
    commands,
    events: harness.events,
    target,
    withdrawn,
    destroy: provided(destroyAppForTarget({ volumes: true, yes: true }, target)),
    stop: provided(stopAppForTarget({}, target)),
    halt: provided(haltAppRuntime(target)),
  };
};

const failureOf = <A, E>(exit: Exit.Exit<A, E>) => {
  if (!Exit.isFailure(exit)) throw new TypeError("expected the operation to fail");
  return failureOutcomeFromCause(exit.cause);
};

describe("post-destroy", () => {
  test("a crash in its step still tells plugins the app was destroyed", async () => {
    const app = makeApp({ [postDestroy]: crash });

    const exit = await Effect.runPromiseExit(app.destroy);

    expect(byTag(app.events, "post-destroy").map(({ outcome }) => outcome)).toEqual(["destroyed"]);
    expect(failureOf(exit)).toMatchObject({ kind: "defect", error: { message: "post step crashed" } });
  });

  test("a crash in its step still announces every other app the teardown addressed", async () => {
    const { target } = makeApp({});
    const other: AppRef = { kind: "user", id: AppId.make("other"), root: AbsolutePath.make("/srv/other") };
    const teardown = {
      evidence: "applied",
      root: target.root,
      recordRoots: [target.root],
      name: target.plan.name,
      refs: [target.app, other],
      applied: target,
      authored: { plan: target.plan, outcome: { status: "ran" } },
      retained: undefined,
      target,
      groups: [],
      inventory: [],
      workers: [],
      otherProviderWorkers: [],
      snapshots: [],
      leftoverRoots: [],
      followUpOrphans: false,
      options: {},
    } satisfies TeardownPlan;
    const result = {
      app: target.plan.name,
      outcome: "destroyed",
      servicesDestroyed: [],
      dataVolumesRemoved: false,
      cacheVolumesRemoved: false,
      snapshotsRemoved: 0,
    } as const;
    const harness = makeHarness({ plannedApp: target.plan });

    const exit = await Effect.runPromiseExit(
      publishDestroyCompletion(teardown, result).pipe(
        Effect.provideService(EventCommandExecutor, { run: () => crash }),
        Effect.provide(harness.layer),
      ),
    );

    expect(byTag(harness.events, "post-destroy").map(({ app }) => app)).toEqual([target.app, other]);
    expect(failureOf(exit).kind).toBe("defect");
  });

  test("does not run when the build output stays", async () => {
    const app = makeApp({}, { locked: true });

    const exit = await Effect.runPromiseExit(app.destroy);

    expect(app.commands).toEqual([postStop]);
    expect(byTag(app.events, "post-destroy")).toEqual([]);
    expect(failureOf(exit)).toMatchObject({ kind: "typed", error: { _tag: "StateStoreError" } });
  });
});

describe("an interrupted post-stop step", () => {
  type Operation = "destroy" | "stop" | "halt";
  const run = (app: ReturnType<typeof makeApp>, operation: Operation): Effect.Effect<unknown, unknown> =>
    app[operation];

  /** Interrupts the operation from outside while its post-stop command runs. */
  const interruptOutside = (operation: Operation) =>
    Effect.gen(function* () {
      const reached = yield* Deferred.make<void>();
      const app = makeApp({
        [postStop]: Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never)),
      });
      const fiber = yield* Effect.forkChild(run(app, operation));
      yield* Deferred.await(reached);
      yield* Fiber.interrupt(fiber);
      return { app, exit: yield* Fiber.await(fiber) };
    });
  const endedBy = (cause: Cause.Cause<never>) => (operation: Operation) =>
    Effect.gen(function* () {
      const app = makeApp({ [postStop]: Effect.failCause(cause) });
      return { app, exit: yield* Effect.exit(run(app, operation)) };
    });

  describe.each([
    ["from outside", interruptOutside],
    ["by its own command", endedBy(Cause.interrupt(1))],
    ["by its own command as it crashed", endedBy(Cause.combine(Cause.die("crash"), Cause.interrupt(1)))],
  ] as const)("%s", (_name, interrupt) => {
    test.each(["destroy", "stop", "halt"] as const)("ends %s there", async (operation) => {
      const { app, exit } = await Effect.runPromise(interrupt(operation));

      expect(app.commands).toEqual([postStop]);
      expect(byTag(app.events, "post-destroy")).toEqual([]);
      expect(Exit.hasInterrupts(exit)).toBe(true);
      // Destroy withdraws routes with the app, before its post steps. Stop does it after them.
      expect(app.withdrawn).toHaveLength(operation === "destroy" ? 1 : 0);
    });
  });
});
