import { expect, onTestFinished, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { FailureRoleAnnotation } from "@lando/sdk/command-result";
import { ExecutionEvent } from "@lando/sdk/events";
import { ExecutionSessionOptions } from "@lando/sdk/execution";
import { REDACTED } from "@lando/sdk/secrets";
import { EventService, HostEnvironment } from "@lando/sdk/services";
import {
  Cause,
  Context,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Queue,
  Schema,
  Scope,
} from "effect";
import { retainExecutionOwner } from "../../src/runtime/execution-owner.ts";
import { commitExecutionEvent } from "../../src/services/event-delivery.ts";
import * as Events from "../../src/services/event-service.ts";

const fixture = async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "private-event-root-")));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  return Schema.decodeUnknownSync(ExecutionSessionOptions)({
    workspaceRoot: root,
    label: "sentinel-label",
    policy: {
      operations: ["host-argv"],
      sourceRoots: [root],
      mountRoots: [root],
      secretReferences: ["sentinel-ref"],
    },
  });
};
const tags = [
  "execution-session-opened",
  "execution-operation-started",
  "execution-operation-finished",
  "execution-session-closing",
  "execution-session-closed",
] as const;
const [opened, starting, finished, closing, closed] = tags;

test("the retained event service sees only metadata and receives finished after observation commit", async () => {
  const options = await fixture();
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* EventService;
        const live = yield* events.subscribeQueue;
        const { entry, delivered: beforeClose } = yield* Effect.scoped(
          Effect.gen(function* () {
            const owner = yield* retainExecutionOwner(options, (input: string) =>
              Effect.succeed({ input, output: "sentinel-output" }),
            ).pipe(Effect.provideService(HostEnvironment, { SYNTHETIC: "sentinel-environment" }));
            const pending = yield* Effect.forkScoped(
              owner
                .invoke({ name: "sentinel-name", source: options.workspaceRoot }, "sentinel-input")
                .pipe(
                  Effect.provideService(EventService, { ...events, publish: () => Effect.die("wrong bus") }),
                ),
            );
            const delivered = yield* Effect.forEach(tags.slice(0, 3), () => Queue.take(live));
            const [entry] = (yield* owner.observations).records;
            if (!entry) return yield* Effect.die("missing observation");
            const started = delivered[1];
            if (!Schema.is(ExecutionEvent)(started) || started._tag !== starting)
              return yield* Effect.die("missing start");
            expect(Reflect.set(started.metadata, "name", "sentinel-mutation")).toBe(false);
            expect(Reflect.set(started.timestamp, "epochMilliseconds", 0)).toBe(false);
            expect(delivered[2]).toMatchObject({ _tag: finished, operationId: entry.operationId });
            expect(entry.sessionId).toBe(owner.id);
            expect((yield* Fiber.join(pending)).output).toBe("sentinel-output");
            return { entry, delivered };
          }),
        );
        const delivered = [
          ...beforeClose,
          ...(yield* Effect.forEach([closing, closed], () =>
            Effect.map(Queue.poll(live), Option.getOrThrow),
          )),
        ];
        expect(Option.isNone(yield* Queue.poll(live))).toBe(true);
        const { history } = yield* events.subscribeWithHistory();
        for (const stream of [delivered, history]) {
          expect(stream.map((e) => e._tag)).toEqual([...tags]);
          expect(stream.every((e) => Schema.is(ExecutionEvent)(e))).toBe(true);
          expect(stream.every((e) => e.sessionId === entry.sessionId)).toBe(true);
          expect(stream[0]).toMatchObject({ policy: { operations: ["host-argv"] } });
          expect(stream[1]).toMatchObject({
            operationId: entry.operationId,
            timestamp: entry.startedAt,
          });
          expect(stream[2]).toMatchObject({
            operationId: entry.operationId,
            timestamp: entry.finishedAt,
            outcome: "succeeded",
          });
          expect(stream[4]).toMatchObject({ cleanup: "complete" });
          expect(JSON.stringify(stream)).not.toContain("sentinel-");
          expect(JSON.stringify(stream)).not.toContain("private-event-root-");
        }
      }).pipe(Effect.provide(Events.layerWith())),
    ),
  );
});

test("close publishes before cancellation, waits for descendants and reports successful drain", async () => {
  const options = await fixture();
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* EventService;
        const scope = yield* Scope.fork(yield* Effect.scope, "sequential");
        const started = yield* Deferred.make<void>();
        const draining = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const owner = yield* Scope.provide(
          retainExecutionOwner(options, () =>
            Effect.gen(function* () {
              yield* Effect.forkScoped(
                Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.ensuring(
                    Deferred.succeed(draining, undefined).pipe(Effect.andThen(Deferred.await(release))),
                  ),
                ),
              );
              return yield* Effect.never;
            }),
          ),
          scope,
        );
        const worker = yield* Effect.forkScoped(owner.invoke({ name: "blocked" }, undefined));
        yield* Deferred.await(started);
        const close = yield* Effect.forkScoped(Scope.close(scope, Exit.void));
        yield* Effect.gen(function* () {
          yield* Deferred.await(draining);
          expect((yield* events.query("*")).map((e) => e._tag)).toEqual([opened, starting, closing]);
          expect(close.pollUnsafe()).toBeUndefined();
        }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
        yield* Fiber.join(close);
        expect(Exit.hasInterrupts(yield* Fiber.await(worker))).toBe(true);
        const history = yield* events.query("*");
        expect(history.map((e) => e._tag)).toEqual([opened, starting, closing, finished, closed]);
        expect(history[3]).toMatchObject({ outcome: "cancelled" });
        expect(history[4]).toMatchObject({ cleanup: "complete" });
      }).pipe(Effect.provide(Events.layerWith())),
    ),
  );
});

test("a failed invocation finalizer preserves the primary failure and marks cleanup incomplete", async () => {
  const options = await fixture();
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* EventService;
        const exit = yield* Effect.scoped(
          Effect.gen(function* () {
            const owner = yield* retainExecutionOwner(options, () =>
              Effect.gen(function* () {
                yield* Effect.addFinalizer(() => Effect.die("sentinel-cleanup"));
                return yield* Effect.fail("sentinel-primary");
              }),
            );
            return yield* Effect.exit(owner.invoke({ name: "failed" }, undefined));
          }),
        );
        if (!Exit.isFailure(exit)) return yield* Effect.die("expected failure");
        expect(Cause.findErrorOption(exit.cause)).toEqual(Option.some("sentinel-primary"));
        expect(Cause.hasDies(exit.cause)).toBe(true);
        expect(
          exit.cause.reasons.map((reason) =>
            Context.getOrUndefined(Cause.reasonAnnotations(reason), FailureRoleAnnotation),
          ),
        ).toEqual([undefined, "cleanup"]);
        const history = yield* events.query("*");
        expect(history[2]).toMatchObject({ outcome: "failed" });
        expect(history[4]).toMatchObject({ cleanup: "incomplete" });
        expect(JSON.stringify(history)).not.toContain("sentinel-");
      }).pipe(Effect.provide(Events.layerWith())),
    ),
  );
});

test.each(["ignores interruption", "awaits owner release", "throws"] as const)(
  "an injected publisher that %s cannot block cleanup or replace failures",
  async (behavior) => {
    const options = await fixture();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const events = yield* EventService;
          const scope = yield* Scope.fork(yield* Effect.scope, "sequential");
          const released = yield* Deferred.make<void>();
          const unblock = yield* Deferred.make<void>();
          const attempted = yield* Deferred.make<void>();
          yield* Scope.addFinalizer(scope, Deferred.succeed(released, undefined));
          let calls = 0;
          let finalizers = 0;
          const injected = EventService.of({
            ...events,
            publish: (event) => {
              calls++;
              Deferred.doneUnsafe(attempted, Effect.void);
              if (event._tag !== closing) return Effect.void;
              if (behavior === "throws") throw Error("unexpected publication");
              return Effect.uninterruptible(
                Deferred.await(behavior === "ignores interruption" ? unblock : released),
              );
            },
          });
          const owner = yield* Scope.provide(
            retainExecutionOwner(options, () =>
              Effect.gen(function* () {
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    finalizers++;
                  }),
                );
                return yield* Effect.fail("primary");
              }),
            ).pipe(Effect.provideService(EventService, injected)),
            scope,
          );
          expect(yield* Effect.flip(owner.invoke({ name: "failure" }, undefined))).toBe("primary");
          const close = yield* Effect.forkScoped(Scope.close(scope, Exit.void), { startImmediately: true });
          yield* Effect.gen(function* () {
            yield* Effect.raceFirst(Deferred.await(attempted), Deferred.await(released));
            expect(calls).toBe(0);
            expect(yield* Deferred.isDone(released)).toBe(true);
          }).pipe(
            Effect.ensuring(
              Effect.all([Deferred.succeed(unblock, undefined), Deferred.succeed(released, undefined)]),
            ),
          );
          yield* Fiber.join(close);
          expect(finalizers).toBe(1);
          expect(yield* owner.delivery).toEqual({
            unavailableEvents: 5,
            rejectedDeliveries: 0,
            cleanup: "complete",
          });
          expect(yield* events.query("*")).toEqual([]);
        }).pipe(Effect.provide(Events.layerWith())),
      ),
    );
  },
);

test("bounded private delivery counts overflow and never runs publisher hooks", async () => {
  const options = await fixture();
  let calls = 0;
  const unexpected = (): never => {
    calls++;
    throw Error("unexpected hook");
  };
  const bus = Events.layerWith(2, { onPayloadDecode: unexpected, onPubSubPublish: unexpected }, 1).pipe(
    Layer.provide(Layer.succeed(RedactionService, { ...makeRedactionService(), forProfile: unexpected })),
  );
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* EventService;
        const metrics = yield* Events.EventDeliveryMetrics;
        yield* (yield* Events.EventDispatchControl).install({
          hasSubscribers: unexpected,
          dispatch: unexpected,
        });
        const slow = yield* events.subscribeWithHistory();
        const queue = yield* events.subscribeQueue;
        const owner = yield* Effect.scoped(
          Effect.gen(function* () {
            const owner = yield* retainExecutionOwner(options, () => Effect.void);
            yield* owner.invoke({ name: "sentinel-name" }, undefined);
            return owner;
          }),
        );
        expect(calls).toBe(0);
        expect(yield* slow.dropped).toBe(4);
        expect((yield* Queue.take(slow.queue))._tag).toBe(opened);
        expect((yield* Queue.take(queue))._tag).toBe(opened);
        expect(yield* metrics.snapshot).toEqual({ capacity: 1, droppedEvents: 8 });
        expect(yield* owner.delivery).toEqual({
          unavailableEvents: 0,
          rejectedDeliveries: 8,
          cleanup: "complete",
        });
        const { history } = yield* events.subscribeWithHistory();
        expect(history.map((event) => event._tag)).toEqual([closing, closed]);
      }).pipe(
        Effect.provideService(Events.EventCommitObserver, unexpected),
        Effect.provideService(Events.EventPublicationObserver, unexpected),
        Effect.provide(bus),
      ),
    ),
  );
});

test("unmasked or malformed private events never enter the queue or history", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* EventService;
        const live = yield* events.subscribeQueue;
        const event = {
          _tag: opened,
          scope: "execution",
          sessionId: "fixture",
          timestamp: yield* DateTime.now,
          policy: { operations: [] },
        } as const;
        const malformed = { ...event, extra: "sentinel-extra" };
        const operation = {
          _tag: starting,
          scope: "execution",
          sessionId: "fixture",
          operationId: "operation",
          metadata: { name: "sentinel-name" },
          timestamp: yield* DateTime.now,
        } as const;
        expect(commitExecutionEvent(events, operation)).toBeUndefined();
        const masked = { ...operation, metadata: { name: REDACTED } };
        const counts = { capturedBytes: 1, droppedBytes: 0 };
        const unsupported = [
          { ...masked, environmentId: "fixture" },
          { ...masked, _tag: finished, outcome: "succeeded", truncation: { stdout: counts, stderr: counts } },
        ] as const;
        for (const event of unsupported) {
          expect(Schema.is(ExecutionEvent)(event)).toBe(true);
          expect(commitExecutionEvent(events, event)).toBeUndefined();
        }
        expect(commitExecutionEvent(events, malformed)).toBeUndefined();
        expect(commitExecutionEvent(events, { ...event, label: "sentinel-label" })).toBeUndefined();
        expect(Option.isNone(yield* Queue.poll(live))).toBe(true);
        expect((yield* events.subscribeWithHistory()).history).toEqual([]);
      }).pipe(Effect.provide(Events.layerWith())),
    ),
  );
});

test("concurrent closure drains once before the retained service releases", async () => {
  const options = await fixture();
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* EventService;
        const scope = yield* Scope.fork(yield* Effect.scope, "sequential");
        const releases: string[][] = [];
        yield* Scope.addFinalizer(
          scope,
          Effect.gen(function* () {
            releases.push((yield* events.query("*")).map((e) => e._tag));
          }),
        );
        const owner = yield* Scope.provide(
          retainExecutionOwner(options, () => Effect.die("unused")),
          scope,
        );
        yield* Effect.all([Scope.close(scope, Exit.void), Scope.close(scope, Exit.void)], {
          concurrency: "unbounded",
        });
        expect(releases).toEqual([[opened, closing, closed]]);
        expect((yield* Effect.flip(owner.invoke({ name: "closed" }, undefined)))._tag).toBe(
          "ExecutionSessionClosedError",
        );
      }).pipe(Effect.provide(Events.layerWith())),
    ),
  );
});

test("a released bus cannot receive more private observations", async () => {
  const options = await fixture();
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* Effect.scoped(EventService.pipe(Effect.provide(Events.layerWith())));
        const owner = yield* Effect.scoped(
          retainExecutionOwner(options, () => Effect.void).pipe(Effect.provideService(EventService, service)),
        );
        expect(yield* owner.delivery).toEqual({
          unavailableEvents: 3,
          rejectedDeliveries: 0,
          cleanup: "complete",
        });
        expect(yield* service.query("*")).toEqual([]);
      }),
    ),
  );
});

test("cancellation after opened still closes the owner without waiting on the consumer", async () => {
  const options = await fixture();
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const events = yield* EventService;
        const queue = yield* events.subscribeQueue;
        const opening = yield* Effect.forkScoped(
          Effect.scoped(
            retainExecutionOwner(options, () => Effect.die("unused")).pipe(Effect.andThen(Effect.never)),
          ),
        );
        expect((yield* Queue.take(queue))._tag).toBe(opened);
        yield* Fiber.interrupt(opening);
        expect(Exit.hasInterrupts(yield* Fiber.await(opening))).toBe(true);
        expect((yield* events.query("*")).map((e) => e._tag)).toEqual([opened, closing, closed]);
      }).pipe(Effect.provide(Events.layerWith())),
    ),
  );
});
