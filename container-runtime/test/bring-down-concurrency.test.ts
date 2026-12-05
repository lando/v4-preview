import { describe, expect, test } from "bun:test";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type DependencyPlan,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import type { EventService, LandoEvent } from "@lando/sdk/services";
import { Cause, type Context, DateTime, Deferred, Effect, Exit, Fiber } from "effect";
import type { EngineHttpApi, EngineHttpRequest } from "../src/engine-api.ts";
import { bringDown, stopAppContainers } from "../src/podman/bring-down.ts";
import { SERVICE_STOP_CONCURRENCY } from "../src/service-stop-schedule.ts";

const provider = ProviderId.make("lando");
const ctx = { providerId: "lando", remediation: "Retry.", env: {} };
const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-07-17T00:00:00Z"),
  source: "bring-down-concurrency.test",
  runtime: 4 as const,
};

const service = (name: string, dependsOn: readonly DependencyPlan[] = []): ServicePlan => ({
  name: ServiceName.make(name),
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
});

const planOf = (services: readonly ServicePlan[]): AppPlan => ({
  id: AppId.make("concurrency"),
  name: "Concurrency",
  slug: "concurrency",
  root: AbsolutePath.make("/concurrency"),
  provider,
  services: Object.fromEntries(services.map((entry) => [String(entry.name), entry])),
  routes: [],
  stores: [],
  fileSync: [],
  metadata,
  extensions: {},
});

const dependsOn = (name: string): DependencyPlan => ({
  service: ServiceName.make(name),
  condition: "service_started",
  required: true,
});

interface StopBehaviour {
  readonly status?: number;
  readonly state?: "exited" | "running" | "unavailable";
}

interface FakeOptions {
  readonly stale?: ReadonlyArray<{ readonly id: string; readonly service: string; readonly name: string }>;
  readonly stops?: Readonly<Record<string, StopBehaviour>>;
}

const gate = (map: Map<string, Deferred.Deferred<void>>, key: string): Deferred.Deferred<void> => {
  const deferred = map.get(key);
  if (deferred === undefined) throw new Error(`missing gate ${key}`);
  return deferred;
};

const containerIdFor = (serviceName: string) => `id-${serviceName}`;

const makeFake = (plan: AppPlan, options: FakeOptions = {}) => {
  const log: string[] = [];
  const begun = new Map<string, Deferred.Deferred<void>>();
  const release = new Map<string, Deferred.Deferred<void>>();
  const observed = new Map<string, Deferred.Deferred<void>>();
  const interrupted = new Set<string>();
  const finished = new Set<string>();
  const ids = Object.values(plan.services).map((entry) => containerIdFor(String(entry.name)));
  for (const id of [...ids, ...(options.stale ?? []).map((entry) => entry.id)]) {
    begun.set(id, Deferred.makeUnsafe<void>());
    release.set(id, Deferred.makeUnsafe<void>());
    observed.set(id, Deferred.makeUnsafe<void>());
  }
  const labelsFor = (serviceName: string) => ({
    "dev.lando.app": plan.id,
    "dev.lando.app-root": plan.root,
    "dev.lando.service": serviceName,
  });
  const behaviourOf = (id: string): StopBehaviour => options.stops?.[id] ?? {};
  const bodyOf = (input: EngineHttpRequest): string => {
    const observedMatch = /^\/containers\/([^/?]+)\/json$/u.exec(input.path);
    if (observedMatch !== null) {
      const token = observedMatch[1] ?? "";
      return token.startsWith("lando-")
        ? JSON.stringify({
            Id: containerIdFor(token.slice(token.indexOf("--") + 2)),
            Config: { Labels: labelsFor(token.slice(token.indexOf("--") + 2)) },
          })
        : inspectBody(behaviourOf(token).state);
    }
    return "";
  };
  const api: EngineHttpApi = {
    request: (input) =>
      Effect.gen(function* () {
        log.push(`${input.method} ${input.path}`);
        if (input.method === "GET" && input.path.startsWith("/containers/json?")) {
          return {
            status: 200,
            body: JSON.stringify(
              (options.stale ?? []).map((entry) => ({
                Id: entry.id,
                Names: [`/${entry.name}`],
                Labels: labelsFor(entry.service),
              })),
            ),
          };
        }
        const stopMatch = /^\/containers\/([^/?]+)\/stop$/u.exec(input.path);
        if (input.method === "POST" && stopMatch !== null) {
          const id = stopMatch[1] ?? "";
          if (finished.has(id)) return { status: 304, body: "" };
          log.push(`stop-begin ${id}`);
          yield* Deferred.succeed(gate(begun, id), undefined);
          yield* Deferred.await(gate(release, id)).pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                interrupted.add(id);
                finished.add(id);
              }),
            ),
          );
          const status = behaviourOf(id).status ?? 204;
          return { status, body: status >= 400 ? "stop failed" : "" };
        }
        if (input.method === "DELETE" && input.path.startsWith("/containers/"))
          return { status: 204, body: "" };
        if (input.method === "GET" && input.path.startsWith("/networks/")) return { status: 404, body: "" };
        if (input.method === "GET" && input.path === "/volumes")
          return { status: 200, body: JSON.stringify({ Volumes: [] }) };
        const inspectMatch = /^\/containers\/([^/?]+)\/json$/u.exec(input.path);
        if (input.method === "GET" && inspectMatch !== null) {
          const id = inspectMatch[1] ?? "";
          if (!id.startsWith("lando-")) yield* Deferred.succeed(gate(observed, id), undefined);
          return { status: 200, body: bodyOf(input) };
        }
        return { status: 404, body: "" };
      }),
  };
  const requestPaths = () => log.map((entry) => entry);
  const stopsBeganFor = (serviceName: string) => log.includes(`stop-begin ${containerIdFor(serviceName)}`);
  return { api, log, begun, release, observed, interrupted, finished, requestPaths, stopsBeganFor };
};

const inspectBody = (state: StopBehaviour["state"]): string => {
  switch (state) {
    case "running":
      return JSON.stringify({ State: { Status: "running", Running: true, ExitCode: 0 } });
    case "unavailable":
      return JSON.stringify({ State: null });
    case "exited":
    case undefined:
      return JSON.stringify({ State: { Status: "exited", Running: false, ExitCode: 0 } });
    default: {
      const unreachable: never = state;
      return unreachable;
    }
  }
};

const within = <A, E, R>(effect: Effect.Effect<A, E, R>, message: string) =>
  Effect.timeoutOrElse(effect, {
    duration: "5 seconds",
    orElse: () => Effect.die(new Error(message)),
  });

const runStop = (
  plan: AppPlan,
  api: EngineHttpApi,
  eventService?: Pick<Context.Service.Shape<typeof EventService>, "publish">,
) => stopAppContainers(plan, { api, ctx, ...(eventService === undefined ? {} : { eventService }) });
const runRemove = (plan: AppPlan, api: EngineHttpApi) => bringDown(plan, { api, ctx, volumes: false });

describe("bring-down concurrency", () => {
  test("requests store's stop after app finishes without waiting for an unrelated worker", async () => {
    const plan = planOf([service("app", [dependsOn("store")]), service("store"), service("worker")]);
    const fake = makeFake(plan);
    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(runStop(plan, fake.api));
        yield* within(Deferred.await(gate(fake.begun, "id-app")), "app stop never issued");
        yield* within(Deferred.await(gate(fake.begun, "id-worker")), "worker stop never issued");
        expect(fake.stopsBeganFor("store")).toBe(false);
        yield* Deferred.succeed(gate(fake.release, "id-app"), undefined);
        yield* within(Deferred.await(gate(fake.begun, "id-store")), "store stop waited for unrelated worker");
        yield* Deferred.succeed(gate(fake.release, "id-store"), undefined);
        yield* Deferred.succeed(gate(fake.release, "id-worker"), undefined);
        yield* Fiber.join(fiber);
      }),
    );
  }, 10000);

  test("independent services issue their stop requests before either is answered", async () => {
    const plan = planOf([service("alpha"), service("beta")]);
    const fake = makeFake(plan);
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(runStop(plan, fake.api));
        yield* within(Deferred.await(gate(fake.begun, "id-alpha")), "alpha stop never issued");
        yield* within(Deferred.await(gate(fake.begun, "id-beta")), "beta stop never issued");
        yield* Deferred.succeed(gate(fake.release, "id-alpha"), undefined);
        yield* Deferred.succeed(gate(fake.release, "id-beta"), undefined);
        return yield* Fiber.join(fiber);
      }),
    );

    expect(result.receipts.map((receipt) => String(receipt.service))).toEqual(["beta", "alpha"]);
  });

  test("the stop bound holds in-flight requests and starts the next one when a slot frees", async () => {
    const names = Array.from({ length: 10 }, (_, index) => `s${index}`);
    const plan = planOf(names.map((name) => service(name)));
    const fake = makeFake(plan);
    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(runStop(plan, fake.api));
        for (const name of names.slice(0, SERVICE_STOP_CONCURRENCY))
          yield* within(Deferred.await(gate(fake.begun, containerIdFor(name))), `${name} stop never issued`);
        yield* Effect.yieldNow;
        expect(yield* Deferred.isDone(gate(fake.begun, containerIdFor("s8")))).toBe(false);
        expect(yield* Deferred.isDone(gate(fake.begun, containerIdFor("s9")))).toBe(false);
        yield* Deferred.succeed(gate(fake.release, containerIdFor("s0")), undefined);
        yield* within(Deferred.await(gate(fake.begun, containerIdFor("s8"))), "s8 stop never issued");
        for (const name of names)
          yield* Deferred.succeed(gate(fake.release, containerIdFor(name)), undefined);
        const result = yield* Fiber.join(fiber);
        expect(result.receipts).toHaveLength(names.length);
      }),
    );
  });

  test.each([
    ["web first", ["web", "db"]],
    ["db first", ["db", "web"]],
  ] as const)("a dependency stops only after its dependent returned (%s)", async (_label, order) => {
    const services = order.map((name) => service(name, name === "web" ? [dependsOn("db")] : []));
    const plan = planOf(services);
    const fake = makeFake(plan);
    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(runStop(plan, fake.api));
        yield* within(Deferred.await(gate(fake.begun, containerIdFor("web"))), "web stop never issued");
        yield* Effect.yieldNow;
        expect(fake.stopsBeganFor("db")).toBe(false);
        yield* Deferred.succeed(gate(fake.release, containerIdFor("web")), undefined);
        yield* Deferred.succeed(gate(fake.release, containerIdFor("db")), undefined);
        yield* Fiber.join(fiber);
      }),
    );
  });

  test("stale receipts come first and planned receipts follow reverse plan order, not completion order", async () => {
    const plan = planOf([service("web", [dependsOn("db")]), service("db"), service("aux")]);
    const fake = makeFake(plan, {
      stale: [{ id: "stale-web", service: "web", name: "old-web" }],
    });
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(runStop(plan, fake.api));
        yield* within(Deferred.await(gate(fake.begun, "stale-web")), "stale stop never issued");
        yield* Deferred.succeed(gate(fake.release, "stale-web"), undefined);
        yield* within(Deferred.await(gate(fake.begun, containerIdFor("web"))), "web stop never issued");
        yield* Deferred.succeed(gate(fake.release, containerIdFor("web")), undefined);
        yield* within(Deferred.await(gate(fake.begun, containerIdFor("aux"))), "aux stop never issued");
        // aux finishes before db although it is later in the reverse plan order.
        yield* Deferred.succeed(gate(fake.release, containerIdFor("aux")), undefined);
        yield* within(Deferred.await(gate(fake.begun, containerIdFor("db"))), "db stop never issued");
        yield* Deferred.succeed(gate(fake.release, containerIdFor("db")), undefined);
        return yield* Fiber.join(fiber);
      }),
    );

    expect(result.receipts.map((receipt) => String(receipt.service))).toEqual(["web", "aux", "db", "web"]);
  });

  test.each([
    ["304", { status: 304 }],
    ["404", { status: 404 }],
    ["unknown state", { state: "unavailable" }],
  ] as const)("a dependent that answers %s releases its dependency", async (_label, behaviour) => {
    const plan = planOf([service("web", [dependsOn("db")]), service("db")]);
    const fake = makeFake(plan, { stops: { [containerIdFor("web")]: behaviour } });
    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(runStop(plan, fake.api));
        yield* within(Deferred.await(gate(fake.begun, containerIdFor("web"))), "web stop never issued");
        yield* Deferred.succeed(gate(fake.release, containerIdFor("web")), undefined);
        yield* within(Deferred.await(gate(fake.begun, containerIdFor("db"))), "db stop never issued");
        yield* Deferred.succeed(gate(fake.release, containerIdFor("db")), undefined);
        yield* Fiber.join(fiber);
      }),
    );
  });

  test("remove deletes a dependency only after its dependent, and networks after every container", async () => {
    const plan = planOf([service("web", [dependsOn("db")]), service("db")]);
    const fake = makeFake(plan);
    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(runRemove(plan, fake.api));
        yield* within(Deferred.await(gate(fake.begun, containerIdFor("web"))), "web stop never issued");
        yield* Deferred.succeed(gate(fake.release, containerIdFor("web")), undefined);
        yield* within(Deferred.await(gate(fake.begun, containerIdFor("db"))), "db stop never issued");
        yield* Deferred.succeed(gate(fake.release, containerIdFor("db")), undefined);
        yield* Fiber.join(fiber);
      }),
    );

    const webDelete = fake.log.indexOf("DELETE /containers/id-web?force=true&v=true");
    const dbDelete = fake.log.indexOf("DELETE /containers/id-db?force=true&v=true");
    const network = fake.log.indexOf("GET /networks/lando-concurrency");
    expect(webDelete).toBeGreaterThanOrEqual(0);
    expect(dbDelete).toBeGreaterThan(webDelete);
    expect(network).toBeGreaterThan(dbDelete);
  });

  test("interrupting cancels active stops and issues no request for queued or waiting services, then a retry converges", async () => {
    const names = Array.from({ length: 8 }, (_, index) => `i${index}`);
    const plan = planOf([
      ...names.map((name) => service(name)),
      service("web", [dependsOn("db")]),
      service("db"),
    ]);
    const fake = makeFake(plan);
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(runStop(plan, fake.api));
        for (const name of names)
          yield* within(Deferred.await(gate(fake.begun, containerIdFor(name))), `${name} stop never issued`);
        yield* Fiber.interrupt(fiber);
        const exit = yield* Fiber.await(fiber);
        const beforeRetry = [...fake.log];
        const retry = yield* Effect.forkChild(runStop(plan, fake.api));
        yield* within(Deferred.await(gate(fake.begun, containerIdFor("web"))), "web retry never issued");
        yield* Deferred.succeed(gate(fake.release, containerIdFor("web")), undefined);
        yield* within(Deferred.await(gate(fake.begun, containerIdFor("db"))), "db retry never issued");
        yield* Deferred.succeed(gate(fake.release, containerIdFor("db")), undefined);
        return { exit, beforeRetry, receipts: (yield* Fiber.join(retry)).receipts };
      }),
    );

    if (!Exit.isFailure(result.exit)) throw new Error("expected the interrupted bring-down to fail");
    expect(Cause.hasInterruptsOnly(result.exit.cause)).toBe(true);
    expect([...fake.interrupted].sort()).toEqual(names.map(containerIdFor).sort());
    expect(result.beforeRetry.some((entry) => entry.includes("--web/json"))).toBe(false);
    expect(result.beforeRetry.some((entry) => entry.includes("--db/json"))).toBe(false);
    const actions = new Map(result.receipts.map((receipt) => [String(receipt.service), receipt.action]));
    for (const name of names) expect(actions.get(name)).toBe("already-stopped");
    expect(actions.get("web")).toBe("stopped");
    expect(actions.get("db")).toBe("stopped");
  });

  test("an interrupt alone closes the bring-down even after a service already failed", async () => {
    const names = Array.from({ length: 8 }, (_, index) => `i${index}`);
    const plan = planOf([
      ...names.map((name) => service(name)),
      service("web", [dependsOn("db")]),
      service("db"),
    ]);
    const fake = makeFake(plan, {
      stops: { [containerIdFor("i0")]: { status: 500, state: "running" } },
    });
    const exit = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(runStop(plan, fake.api));
        for (const name of names)
          yield* within(Deferred.await(gate(fake.begun, containerIdFor(name))), `${name} stop never issued`);
        yield* Deferred.succeed(gate(fake.release, containerIdFor("i0")), undefined);
        yield* within(Deferred.await(gate(fake.observed, containerIdFor("i0"))), "i0 was not observed");
        yield* Fiber.interrupt(fiber);
        return yield* Fiber.await(fiber);
      }),
    );

    if (!Exit.isFailure(exit)) throw new Error("expected the interrupted bring-down to fail");
    expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true);
  });

  test("each service publishes one paired stop event around its own stop request", async () => {
    const plan = planOf([service("alpha"), service("beta")]);
    const fake = makeFake(plan);
    const eventService = {
      publish: (event: LandoEvent) =>
        Effect.sync(() => {
          fake.log.push(`${event._tag}:${String("serviceName" in event ? event.serviceName : "")}`);
        }).pipe(Effect.asVoid),
    };
    await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(runStop(plan, fake.api, eventService));
        yield* within(Deferred.await(gate(fake.begun, "id-alpha")), "alpha stop never issued");
        yield* within(Deferred.await(gate(fake.begun, "id-beta")), "beta stop never issued");
        yield* Deferred.succeed(gate(fake.release, "id-alpha"), undefined);
        yield* Deferred.succeed(gate(fake.release, "id-beta"), undefined);
        yield* Fiber.join(fiber);
      }),
    );

    for (const name of ["alpha", "beta"]) {
      expect(fake.log.filter((entry) => entry === `pre-service-stop:${name}`)).toHaveLength(1);
      expect(fake.log.filter((entry) => entry === `post-service-stop:${name}`)).toHaveLength(1);
      const stop = fake.log.indexOf(`stop-begin id-${name}`);
      expect(stop).toBeGreaterThan(fake.log.indexOf(`pre-service-stop:${name}`));
      expect(fake.log.indexOf(`post-service-stop:${name}`)).toBeGreaterThan(stop);
    }
  });
});
