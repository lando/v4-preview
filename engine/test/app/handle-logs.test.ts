import { expect, test } from "bun:test";
import { AbsolutePath, AppId, type AppPlan, ProviderId, ServiceName } from "@lando/sdk/schema";
import { type LogChunk, RuntimeProviderRegistry, type RuntimeProviderShape } from "@lando/sdk/services";
import {
  TestRuntimeProvider,
  makeAppPlanFixture,
  makeServicePlanFixture,
  makeTestRuntimeProviderRegistry,
} from "@lando/sdk/test";
import { Cause, Context, Deferred, Effect, ErrorReporter, Exit, Fiber, Stream } from "effect";
import { type AppHandleRuntimeServices, makeAppHandle } from "../../src/app/handle.ts";
import { makeAppLifecycle } from "../../src/app/lifecycle.ts";
import { appOperations } from "../../src/app/operations.ts";

const providerId = ProviderId.make("test");
const service = (id: string) =>
  makeServicePlanFixture({
    name: ServiceName.make(id),
    type: "node",
    provider: providerId,
    artifact: { kind: "ref", ref: "node:22-alpine" },
    command: [],
  });
const plan: AppPlan = makeAppPlanFixture({
  id: AppId.make("handle-logs"),
  name: "handle-logs",
  slug: "handle-logs",
  root: AbsolutePath.make("/handle-logs"),
  provider: providerId,
  services: Object.fromEntries(["web", "database"].map((id) => [id, service(id)])),
  primaryService: undefined,
});

type Logs = RuntimeProviderShape["logs"];

const line = (name: ServiceName, text: string): LogChunk => ({ service: name, stream: "stdout", line: text });

/** Runs `use` against a library handle whose provider answers `logs`, recording which streams are open. */
const withHandle = <A, E, R>(
  logs: Logs,
  use: (
    handle: ReturnType<typeof makeAppHandle>,
    streams: { readonly opened: string[]; readonly released: string[] },
  ) => Effect.Effect<A, E, R>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const streams = { opened: [] as string[], released: [] as string[] };
      const provider: RuntimeProviderShape = {
        ...TestRuntimeProvider,
        logs: (target, options) =>
          Stream.suspend(() => {
            streams.opened.push(String(target.service));
            return logs(target, options);
          }).pipe(Stream.ensuring(Effect.sync(() => streams.released.push(String(target.service))))),
      };
      const registry = makeTestRuntimeProviderRegistry({
        list: Effect.succeed([providerId]),
        select: () => Effect.succeed(provider),
      });
      const handle = makeAppHandle(
        { plan, root: plan.root, app: { kind: "user", id: plan.id, root: plan.root } },
        Context.makeUnsafe<AppHandleRuntimeServices>(new Map([[RuntimeProviderRegistry.key, registry]])),
        appOperations,
        yield* makeAppLifecycle(yield* Effect.scope),
      );
      return yield* use(handle, streams);
    }),
  );

test("a library follow delivers lines by arrival while every service's stream is still open", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      // Given: each line after the first is written only once the consumer has the one before it.
      const webSeen = yield* Deferred.make<void>();
      const databaseSeen = yield* Deferred.make<void>();
      const logs: Logs = ({ service: name }) =>
        name === "web"
          ? Stream.make(line(name, "web 1")).pipe(
              Stream.concat(
                Stream.fromEffect(Deferred.await(databaseSeen).pipe(Effect.as(line(name, "web 2")))),
              ),
              Stream.concat(Stream.never),
            )
          : Stream.fromEffect(Deferred.await(webSeen).pipe(Effect.as(line(name, "database 1")))).pipe(
              Stream.concat(Stream.never),
            );
      yield* withHandle(logs, (handle, streams) =>
        Effect.gen(function* () {
          // When: the consumer takes three lines and closes the stream.
          const received: string[] = [];
          yield* handle.logs({ follow: true }).pipe(
            Stream.take(3),
            Stream.runForEach((chunk) =>
              Effect.gen(function* () {
                received.push(chunk.line);
                if (received.length < 3) expect(streams.released).toEqual([]);
                if (chunk.line === "web 1") yield* Deferred.succeed(webSeen, undefined);
                if (chunk.line === "database 1") yield* Deferred.succeed(databaseSeen, undefined);
              }),
            ),
          );
          // Then: the services interleaved, and closing released both provider streams.
          expect(received).toEqual(["web 1", "database 1", "web 2"]);
          expect(streams.released.sort()).toEqual(["database", "web"]);
        }),
      );
    }),
  );
});

test("interrupting a library follow releases every provider log stream", async () => {
  await Effect.runPromise(
    withHandle(
      ({ service: name }) => Stream.concat(Stream.make(line(name, "ready")), Stream.never),
      (handle, streams) =>
        Effect.gen(function* () {
          const bothSeen = yield* Deferred.make<void>();
          const seen = new Set<string>();
          const consumer = yield* handle.logs({ follow: true }).pipe(
            Stream.runForEach((chunk) => {
              seen.add(String(chunk.service));
              return seen.size === 2 ? Deferred.succeed(bothSeen, undefined) : Effect.void;
            }),
            Effect.forkChild,
          );
          yield* Deferred.await(bothSeen);
          expect(streams.released).toEqual([]);

          yield* Fiber.interrupt(consumer);

          expect(streams.released.sort()).toEqual(["database", "web"]);
        }),
    ),
  );
});

test("a library follow stops reading a provider the consumer cannot keep up with", async () => {
  let produced = 0;
  await Effect.runPromise(
    withHandle(
      ({ service: name }) => Stream.fromEffectRepeat(Effect.sync(() => line(name, String(++produced)))),
      (handle) =>
        handle.logs({ follow: true }).pipe(
          Stream.take(1),
          // The consumer holds one line while the producers get a thousand turns.
          Stream.runForEach(() => Effect.yieldNow.pipe(Effect.repeat({ times: 1000 }))),
        ),
    ),
  );
  expect(produced).toBeLessThan(200);
});

test("a library snapshot keeps services in plan order and passes provider chunks through unchanged", async () => {
  // Given: the first service answers only after yielding to the second.
  const timestamp = new Date("2026-08-21T00:00:00.250Z");
  const chunks = await Effect.runPromise(
    withHandle(
      ({ service: name }, options) => {
        expect(options.follow).toBe(false);
        const chunk = { ...line(name, "password=raw"), timestamp };
        return name === "web"
          ? Stream.fromEffect(Effect.yieldNow.pipe(Effect.repeat({ times: 50 }), Effect.as(chunk)))
          : Stream.make(chunk);
      },
      (handle) => Stream.runCollect(handle.logs()),
    ),
  );
  expect(chunks).toEqual([
    { service: ServiceName.make("web"), stream: "stdout", line: "password=raw", timestamp },
    { service: ServiceName.make("database"), stream: "stdout", line: "password=raw", timestamp },
  ]);
});

test.each([
  ["an unknown service", { services: [ServiceName.make("nope")] }, "nope"],
  ["an invalid since", { since: "yesterday" }, "yesterday"],
  ["an unknown source", { source: "nope" }, "nope"],
] as const)(
  "a library follow fails on %s before it opens a provider stream",
  async (_label, options, named) => {
    await Effect.runPromise(
      withHandle(
        () => Stream.never,
        (handle, streams) =>
          Effect.gen(function* () {
            const failure = yield* Effect.flip(Stream.runDrain(handle.logs({ ...options, follow: true })));
            expect(failure).toMatchObject({
              _tag: "ToolingExecError",
              message: expect.stringContaining(named),
            });
            expect(streams.opened).toEqual([]);
          }),
      ),
    );
  },
);

test.each<readonly [string, Logs, string]>([
  ["stream", () => Stream.die("provider-log-defect"), "provider-log-defect"],
  [
    "cleanup",
    ({ service: name }) =>
      Stream.concat(Stream.make(line(name, "ready")), Stream.never).pipe(
        Stream.ensuring(Effect.die("provider-cleanup-defect")),
      ),
    "provider-cleanup-defect",
  ],
])("a provider %s defect reaches the host's error reporter once", async (_label, logs, defect) => {
  const reports: Array<Cause.Cause<unknown>> = [];
  const reporter: ErrorReporter.ErrorReporter = {
    [ErrorReporter.TypeId]: ErrorReporter.TypeId,
    report: ({ cause }) => void reports.push(cause),
  };
  const exit = await Effect.runPromise(
    withHandle(logs, (handle) =>
      handle
        .logs({ follow: true, services: [ServiceName.make("web")] })
        .pipe(Stream.take(1), Stream.runDrain, Effect.exit),
    ).pipe(Effect.provideService(ErrorReporter.CurrentErrorReporters, new Set([reporter]))),
  );
  expect(Exit.isFailure(exit)).toBe(true);
  expect(reports.map(Cause.squash)).toEqual([defect]);
});
