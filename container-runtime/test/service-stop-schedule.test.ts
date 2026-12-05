import { describe, expect, test } from "bun:test";
import { FailureRoleAnnotation } from "@lando/sdk/command-result";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type DependencyPlan,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { Cause, Context, DateTime, Deferred, Effect, Exit, Fiber } from "effect";
import { buildServiceStartGraph } from "../src/service-start-schedule.ts";
import {
  SERVICE_STOP_CONCURRENCY,
  buildServiceStopGraph,
  runServiceStopSchedule,
} from "../src/service-stop-schedule.ts";

const provider = ProviderId.make("test");
const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-07-17T00:00:00Z"),
  source: "service-stop-schedule.test",
  runtime: 4 as const,
};

const service = (name: string, dependsOn: readonly DependencyPlan[] = []): readonly [string, ServicePlan] => {
  const serviceName = ServiceName.make(name);
  return [
    name,
    {
      name: serviceName,
      type: "test",
      provider,
      environment: {},
      mounts: [],
      endpoints: [],
      routes: [],
      dependsOn,
      hostAliases: [],
      metadata,
      extensions: {},
    },
  ];
};

const dependency = (
  name: string,
  condition: DependencyPlan["condition"] = "service_started",
  required = true,
): DependencyPlan => ({ service: ServiceName.make(name), condition, required });

const planOf = (services: ReadonlyArray<readonly [string, ServicePlan]>): AppPlan => ({
  id: AppId.make("stop-schedule"),
  name: "Stop schedule",
  slug: "stop-schedule",
  root: AbsolutePath.make("/tmp/stop-schedule"),
  provider,
  services: Object.fromEntries(services),
  routes: [],
  stores: [],
  fileSync: [],
  metadata,
  extensions: {},
});

const serviceFailure = (message: string) =>
  new ProviderUnavailableError({
    providerId: "test",
    operation: "bringDown.stop",
    message,
    remediation: "Retry.",
  });

const edgePairs = (edges: ReadonlyArray<{ predecessor: string; dependent: string }>) =>
  edges.map((edge) => `${edge.predecessor} -> ${edge.dependent}`).sort();

const gates = (names: readonly string[]): Map<string, Deferred.Deferred<void>> =>
  new Map(names.map((name) => [name, Deferred.makeUnsafe<void>()]));

const gate = (map: Map<string, Deferred.Deferred<void>>, name: string): Deferred.Deferred<void> => {
  const deferred = map.get(name);
  if (deferred === undefined) throw new Error(`missing gate ${name}`);
  return deferred;
};

const within = <A, E, R>(effect: Effect.Effect<A, E, R>, message: string) =>
  Effect.timeoutOrElse(effect, {
    duration: "5 seconds",
    orElse: () => Effect.die(new Error(message)),
  });

describe("buildServiceStopGraph", () => {
  test("collapses start-gate paths into reversed consumer-to-dependency edges", () => {
    // Given one service with three conditions on db, one missing dependency, and one self edge.
    const plan = planOf([
      service("db"),
      service("web", [
        dependency("db", "service_started"),
        dependency("db", "service_healthy", false),
        dependency("db", "service_completed_successfully"),
      ]),
      service("api", [dependency("missing")]),
      service("loop", [dependency("loop")]),
    ]);

    // When
    const graph = buildServiceStopGraph(plan);

    // Then only service nodes exist, and the consumer stops before its dependency.
    expect(graph.nodes.map((node) => node.id).sort()).toEqual(["svc:api", "svc:db", "svc:loop", "svc:web"]);
    expect(new Set(edgePairs(graph.edges))).toEqual(new Set(["svc:web -> svc:db"]));
    expect(graph.edges.every((edge) => edge.required)).toBe(true);
  });

  test("mirrors every start path and adds no other edge", () => {
    const conditions: ReadonlyArray<DependencyPlan["condition"]> = [
      "service_started",
      "service_healthy",
      "service_completed_successfully",
    ];
    for (const condition of conditions) {
      for (const required of [true, false]) {
        // Given
        const plan = planOf([
          service("db"),
          service("cache"),
          service("web", [dependency("db", condition, required), dependency("cache", condition)]),
          service("worker", [dependency("web", condition)]),
        ]);

        // When
        const start = buildServiceStartGraph(plan);
        const stop = buildServiceStopGraph(plan);

        // Then every pruned `dependency -> gate -> consumer` start path reverses, and nothing else.
        const expected: string[] = [];
        for (const node of start.nodes) {
          if (node.value._tag !== "gate") continue;
          const source = start.edges.find((edge) => edge.dependent === node.id);
          if (source === undefined) continue;
          for (const consumer of start.edges.filter((edge) => edge.predecessor === node.id)) {
            if (consumer.dependent === source.predecessor) continue;
            expected.push(`${consumer.dependent} -> ${source.predecessor}`);
          }
        }
        expect(edgePairs(stop.edges)).toEqual(expected.sort());
      }
    }
  });
});

describe("recorded dependency evidence", () => {
  test("recorded edges win for the services the record names", () => {
    const plan = planOf([service("db"), service("web")]);
    const recorded = planOf([service("db"), service("web", [dependency("db")])]);

    const graph = buildServiceStopGraph(plan, recorded);

    expect(edgePairs(graph.edges)).toEqual(["svc:web -> svc:db"]);
  });

  test("a service only the passed plan names keeps its dependencies even if the name is inherited", () => {
    const plan = planOf([service("db"), service("constructor", [dependency("db")]), service("web")]);
    const recorded = planOf([service("db"), service("web")]);

    const graph = buildServiceStopGraph(plan, recorded);

    expect(edgePairs(graph.edges)).toEqual(["svc:constructor -> svc:db"]);
  });

  test("an edge to a service outside the plan is dropped", () => {
    const plan = planOf([service("web")]);
    const recorded = planOf([service("web", [dependency("ghost")])]);

    const graph = buildServiceStopGraph(plan, recorded);

    expect(graph.edges).toEqual([]);
    expect(graph.nodes.map((node) => node.id)).toEqual(["svc:web"]);
  });

  test("a recorded-only service adds no node", () => {
    const plan = planOf([service("web")]);
    const recorded = planOf([service("web"), service("worker", [dependency("web")])]);

    const graph = buildServiceStopGraph(plan, recorded);

    expect(graph.nodes.map((node) => node.id)).toEqual(["svc:web"]);
    expect(graph.edges).toEqual([]);
  });

  test("a record for another app is ignored", () => {
    const plan = planOf([service("db"), service("web")]);
    const recorded: AppPlan = {
      ...planOf([service("db"), service("web", [dependency("db")])]),
      id: AppId.make("another-app"),
    };

    const graph = buildServiceStopGraph(plan, recorded);

    expect(graph.edges).toEqual([]);
  });

  test("a record with the same app id at a different root cannot block an unrelated stop", async () => {
    const plan = planOf([service("db"), service("web")]);
    const recorded = {
      ...planOf([service("db"), service("web", [dependency("db")])]),
      root: AbsolutePath.make("/different-root"),
    };

    const outcomes = await Effect.runPromise(
      runServiceStopSchedule(plan, {
        concurrency: 2,
        recorded,
        stop: (service) => (service.name === "web" ? Effect.fail(serviceFailure("web")) : Effect.void),
      }),
    );

    expect(outcomes.map(({ service, _tag }) => [String(service.name), _tag])).toEqual([
      ["web", "Failed"],
      ["db", "Stopped"],
    ]);
  });
});

describe("runServiceStopSchedule", () => {
  test("independent services are all in flight before any is released", async () => {
    const names = ["alpha", "beta"] as const;
    const begun = gates(names);
    const release = gates(names);
    const outcomes = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          runServiceStopSchedule(planOf(names.map((name) => service(name))), {
            concurrency: SERVICE_STOP_CONCURRENCY,
            stop: (target) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(gate(begun, String(target.name)), undefined);
                yield* Deferred.await(gate(release, String(target.name)));
                return String(target.name);
              }),
          }),
        );
        yield* within(Deferred.await(gate(begun, "alpha")), "alpha never started");
        yield* within(Deferred.await(gate(begun, "beta")), "beta never started");
        yield* Deferred.succeed(gate(release, "alpha"), undefined);
        yield* Deferred.succeed(gate(release, "beta"), undefined);
        return yield* Fiber.join(fiber);
      }),
    );

    expect(outcomes.map((outcome) => outcome._tag)).toEqual(["Stopped", "Stopped"]);
    expect(outcomes.map((outcome) => String(outcome.service.name))).toEqual(["beta", "alpha"]);
  });

  test("the configured bound limits stops in flight and releases the next one on completion", async () => {
    const names = ["first", "second", "third"] as const;
    const begun = gates(names);
    const release = gates(names);
    let inFlight = 0;
    let peak = 0;
    const thirdStartedEarly = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          runServiceStopSchedule(planOf(names.map((name) => service(name))), {
            concurrency: 2,
            stop: (target) =>
              Effect.gen(function* () {
                inFlight += 1;
                peak = Math.max(peak, inFlight);
                yield* Deferred.succeed(gate(begun, String(target.name)), undefined);
                yield* Deferred.await(gate(release, String(target.name)));
                inFlight -= 1;
                return String(target.name);
              }),
          }),
        );
        yield* within(Deferred.await(gate(begun, "first")), "first never started");
        yield* within(Deferred.await(gate(begun, "second")), "second never started");
        yield* Effect.yieldNow;
        const early = yield* Deferred.isDone(gate(begun, "third"));
        yield* Deferred.succeed(gate(release, "first"), undefined);
        yield* within(Deferred.await(gate(begun, "third")), "third never started");
        yield* Deferred.succeed(gate(release, "second"), undefined);
        yield* Deferred.succeed(gate(release, "third"), undefined);
        yield* Fiber.join(fiber);
        return early;
      }),
    );

    expect(thirdStartedEarly).toBe(false);
    expect(peak).toBe(2);
  });

  test("a dependency stops only after its dependent's operation succeeded", async () => {
    // Given a stops before b, and b before c.
    const names = ["a", "b", "c"] as const;
    const begun = gates(names);
    const release = gates(names);
    const calls: string[] = [];
    const order = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          runServiceStopSchedule(
            planOf([service("a", [dependency("b")]), service("b", [dependency("c")]), service("c")]),
            {
              concurrency: SERVICE_STOP_CONCURRENCY,
              stop: (target) =>
                Effect.gen(function* () {
                  calls.push(String(target.name));
                  yield* Deferred.succeed(gate(begun, String(target.name)), undefined);
                  yield* Deferred.await(gate(release, String(target.name)));
                  return { changed: true };
                }),
            },
          ),
        );
        yield* within(Deferred.await(gate(begun, "a")), "a never started");
        yield* Effect.yieldNow;
        expect(yield* Deferred.isDone(gate(begun, "b"))).toBe(false);
        yield* Deferred.succeed(gate(release, "a"), undefined);
        yield* within(Deferred.await(gate(begun, "b")), "b never started");
        yield* Effect.yieldNow;
        expect(yield* Deferred.isDone(gate(begun, "c"))).toBe(false);
        yield* Deferred.succeed(gate(release, "b"), undefined);
        yield* within(Deferred.await(gate(begun, "c")), "c never started");
        yield* Deferred.succeed(gate(release, "c"), undefined);
        const outcomes = yield* Fiber.join(fiber);
        expect(outcomes.map((outcome) => outcome._tag)).toEqual(["Stopped", "Stopped", "Stopped"]);
        return calls;
      }),
    );

    expect(order).toEqual(["a", "b", "c"]);
  });

  test("an ordinary failure stops unrelated services and skips transitive dependencies", async () => {
    const calls: string[] = [];
    const result = await Effect.runPromise(
      runServiceStopSchedule(
        planOf([
          service("db"),
          service("api", [dependency("db")]),
          service("web", [dependency("api")]),
          service("cache"),
        ]),
        {
          concurrency: SERVICE_STOP_CONCURRENCY,
          stop: (target) => {
            calls.push(String(target.name));
            return String(target.name) === "web"
              ? Effect.fail(serviceFailure("web stop failed"))
              : Effect.succeed(String(target.name));
          },
        },
      ),
    );

    expect(calls.sort()).toEqual(["cache", "web"]);
    expect(result.map((outcome) => [String(outcome.service.name), outcome._tag])).toEqual([
      ["cache", "Stopped"],
      ["web", "Failed"],
      ["api", "NotAttempted"],
      ["db", "NotAttempted"],
    ]);
    expect(result.flatMap((outcome) => (outcome._tag === "NotAttempted" ? [outcome.by] : []))).toEqual([
      [ServiceName.make("web")],
      [ServiceName.make("api")],
    ]);
  });

  test("an optional edge orders and blocks exactly like a required one", async () => {
    const plan = planOf([service("db"), service("web", [dependency("db", "service_healthy", false)])]);
    const calls: string[] = [];
    const failed = await Effect.runPromise(
      runServiceStopSchedule(plan, {
        concurrency: SERVICE_STOP_CONCURRENCY,
        stop: (target) => {
          calls.push(String(target.name));
          return String(target.name) === "web"
            ? Effect.fail(serviceFailure("web stop failed"))
            : Effect.succeed(String(target.name));
        },
      }),
    );
    expect(failed.map((outcome) => outcome._tag)).toEqual(["Failed", "NotAttempted"]);
    expect(calls).toEqual(["web"]);

    calls.length = 0;
    const succeeded = await Effect.runPromise(
      runServiceStopSchedule(plan, {
        concurrency: SERVICE_STOP_CONCURRENCY,
        stop: (target) =>
          Effect.sync(() => {
            calls.push(String(target.name));
            return String(target.name);
          }),
      }),
    );
    expect(calls).toEqual(["web", "db"]);
    expect(succeeded.map((outcome) => outcome._tag)).toEqual(["Stopped", "Stopped"]);
  });

  test("outcomes are reported in reverse plan order for any completion order", async () => {
    const names = ["alpha", "beta", "gamma"] as const;
    const release = gates(names);
    const outcomes = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          runServiceStopSchedule(planOf(names.map((name) => service(name))), {
            concurrency: SERVICE_STOP_CONCURRENCY,
            stop: (target) =>
              Deferred.await(gate(release, String(target.name))).pipe(Effect.as(String(target.name))),
          }),
        );
        yield* Effect.yieldNow;
        yield* Deferred.succeed(gate(release, "gamma"), undefined);
        yield* Deferred.succeed(gate(release, "alpha"), undefined);
        yield* Deferred.succeed(gate(release, "beta"), undefined);
        return yield* Fiber.join(fiber);
      }),
    );

    expect(outcomes.map((outcome) => String(outcome.service.name))).toEqual(["gamma", "beta", "alpha"]);
  });

  const failureCause = async (
    stop: (service: ServicePlan) => Effect.Effect<never, ProviderUnavailableError>,
  ): Promise<Cause.Cause<ProviderUnavailableError>> => {
    const exit = await Effect.runPromiseExit(
      runServiceStopSchedule(planOf([service("alpha"), service("beta")]), {
        concurrency: SERVICE_STOP_CONCURRENCY,
        stop,
      }),
    );
    if (!Exit.isFailure(exit)) throw new Error("expected the schedule to fail");
    return exit.cause;
  };

  test("re-fails a defect intact", async () => {
    const cause = await failureCause(() => Effect.die(new Error("stop defect")));

    expect(cause.reasons.some(Cause.isDieReason)).toBe(true);
  });

  test("re-fails an interrupt-only cause intact", async () => {
    const cause = await failureCause(() => Effect.failCause(Cause.interrupt()));

    expect(Cause.hasInterruptsOnly(cause)).toBe(true);
  });

  test("re-fails a mixed cause intact", async () => {
    const cause = await failureCause(() =>
      Effect.failCause(Cause.combine(Cause.fail(serviceFailure("primary")), Cause.die(new Error("sibling")))),
    );

    expect(cause.reasons).toHaveLength(2);
  });

  test("re-fails a role-annotated typed failure intact", async () => {
    const cause = await failureCause(() =>
      Effect.failCause(
        Cause.fromReasons([
          Cause.makeFailReason(serviceFailure("peer")).annotate(Context.make(FailureRoleAnnotation, "peer")),
        ]),
      ),
    );

    expect(cause.reasons).toHaveLength(1);
    const reason = cause.reasons[0];
    if (reason === undefined) throw new Error("missing failure reason");
    expect(Context.getOrUndefined(Cause.reasonAnnotations(reason), FailureRoleAnnotation)).toBe("peer");
  });

  test("a cyclic graph is walked serially in reverse plan order and ends at the first failure", async () => {
    const plan = planOf([service("alpha", [dependency("beta")]), service("beta", [dependency("alpha")])]);
    const calls: string[] = [];
    const outcomes = await Effect.runPromise(
      runServiceStopSchedule(plan, {
        concurrency: SERVICE_STOP_CONCURRENCY,
        stop: (target) => {
          calls.push(String(target.name));
          return String(target.name) === "beta"
            ? Effect.fail(serviceFailure("beta stop failed"))
            : Effect.succeed(String(target.name));
        },
      }),
    );

    expect(calls).toEqual(["beta"]);
    expect(outcomes.map((outcome) => [String(outcome.service.name), outcome._tag])).toEqual([
      ["beta", "Failed"],
      ["alpha", "NotAttempted"],
    ]);
  });

  test("interrupting the schedule aborts active stops and starts neither queued nor waiting work", async () => {
    const independent = Array.from({ length: 8 }, (_, index) => `i${index}`);
    const begun = gates([...independent, "web", "db"]);
    let started = 0;
    const plan = planOf([
      ...independent.map((name) => service(name)),
      service("web", [dependency("db")]),
      service("db"),
    ]);
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          runServiceStopSchedule(plan, {
            concurrency: 8,
            stop: (target) =>
              Effect.gen(function* () {
                started += 1;
                yield* Deferred.succeed(gate(begun, String(target.name)), undefined);
                yield* Effect.never;
              }),
          }),
        );
        for (const name of independent)
          yield* within(Deferred.await(gate(begun, name)), `${name} never started`);
        const startedBeforeInterrupt = started;
        yield* Fiber.interrupt(fiber);
        yield* Effect.yieldNow;
        return {
          exit: yield* Fiber.await(fiber),
          startedBeforeInterrupt,
          startedAfterInterrupt: started,
          dependencyStarted: yield* Deferred.isDone(gate(begun, "db")),
        };
      }),
    );

    expect(result.startedBeforeInterrupt).toBe(8);
    expect(result.startedAfterInterrupt).toBe(8);
    expect(result.dependencyStarted).toBe(false);
    if (!Exit.isFailure(result.exit)) throw new Error("expected the schedule to be interrupted");
    expect(Cause.hasInterruptsOnly(result.exit.cause)).toBe(true);
  });
});
